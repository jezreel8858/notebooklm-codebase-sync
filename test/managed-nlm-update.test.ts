import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { isolatedNlmProbeOverrides, updateManagedNlm } from '../src/application/setup/update-managed-nlm.ts';
import type { UpdateManagedNlmOptions } from '../src/application/setup/update-managed-nlm.ts';
import {
    compareNlmVersions,
    managedNlmManifestPath,
    managedNlmReleasePaths,
    readManagedNlmRelease,
    resolveManagedNlmExecutables,
    validateNlmVersion,
} from '../src/infrastructure/runtime/managed-nlm.ts';
import { acquireLock, resolveExecutable, writeJsonAtomic } from '../src/infrastructure/runtime/runtime.ts';
import { resolveNlmStorage } from '../src/infrastructure/runtime/nlm-storage.ts';
import { required } from './helpers/required.ts';

const oldReleaseId = '11111111-1111-4111-8111-111111111111';
const executableName = (name: string): string => name + (process.platform === 'win32' ? '.exe' : '');

function writeExecutables(directory: string): void {
    fs.mkdirSync(directory, { recursive: true });
    for (const name of ['nlm', 'notebooklm-mcp']) {
        fs.writeFileSync(path.join(directory, executableName(name)), 'fixture executable', { mode: 0o700 });
    }
}

function fixture(t: TestContext) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'managed nlm update '));
    const toolsDir = path.join(directory, '.pipeline-tools');
    fs.mkdirSync(toolsDir);
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const authDirectory = path.join(directory, '.pipeline-runtime', 'notebooklm');
    fs.mkdirSync(authDirectory, { recursive: true });
    const authFile = path.join(authDirectory, 'credentials.enc');
    fs.writeFileSync(authFile, 'existing account credentials must stay untouched');
    const installs: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv }> = [];
    const logs: string[] = [];
    const installerEnv = {
        PATH: process.env.PATH,
        NLM_TOKEN: 'private-nlm-token',
        NOTEBOOKLM_PROFILE: 'personal-profile',
        GIT_TOKEN: 'private-git-token',
        UV_INDEX_URL: 'https://private-user:private-password@packages.invalid/simple',
        HTTPS_PROXY: 'https://proxy.invalid',
        SSL_CERT_FILE: '/approved/ca.pem',
        uv_tool_dir: '/must-not-be-used',
    };
    const base: UpdateManagedNlmOptions = {
        toolsDir,
        cwd: directory,
        uvExecutable: process.execPath,
        installerEnv,
        log: (message) => logs.push(message),
        runInstall: (_executable, args, options) => {
            installs.push({ args, env: options.env });
            writeExecutables(required(options.env.UV_TOOL_BIN_DIR));
        },
        verify: (candidate, environment) => {
            assert(candidate.nlmExecutable.startsWith(candidate.releaseDir + path.sep));
            assert(candidate.mcpExecutable.startsWith(candidate.releaseDir + path.sep));
            assert(environment.NLM_DATA_DIR?.endsWith(path.join('probe-data')));
            assert.equal(environment.NOTEBOOKLM_MCP_CLI_PATH, environment.NLM_DATA_DIR);
            assert.notEqual(environment.NLM_DATA_DIR, authDirectory);
            for (const key of Object.keys(environment)) {
                if (/^(?:NLM_|NOTEBOOKLM_)/i.test(key)) {
                    assert(['NLM_DATA_DIR', 'NOTEBOOKLM_MCP_CLI_PATH'].includes(key), `unexpected key ${key}`);
                }
            }
            assert(fs.existsSync(required(environment.TEMP)));
            assert.equal(fs.readFileSync(authFile, 'utf8'), 'existing account credentials must stay untouched');
            return '0.18.2';
        },
    };
    const seed = (version = '0.16.9') => {
        const directories = managedNlmReleasePaths(toolsDir, oldReleaseId);
        writeExecutables(directories.binDir);
        writeJsonAtomic(managedNlmManifestPath(toolsDir), { schemaVersion: 1, releaseId: oldReleaseId, version });
        return directories;
    };
    return {
        directory,
        toolsDir,
        authFile,
        installerEnv,
        base,
        installs,
        logs,
        seed,
        update: (overrides: Partial<UpdateManagedNlmOptions> = {}) => updateManagedNlm({ ...base, ...overrides }),
    };
}

test('an update validates both commands in their final immutable directory before atomically selecting the release', async (t) => {
    const f = fixture(t);
    const legacy = path.join(f.toolsDir, 'bin');
    writeExecutables(legacy);
    const result = await f.update();
    assert.equal(result.changed, true);
    assert.equal(result.version, '0.18.2');
    const receipt = readManagedNlmRelease(f.toolsDir);
    assert.deepEqual(receipt, { schemaVersion: 1, releaseId: result.releaseId, version: '0.18.2' });
    const selected = resolveManagedNlmExecutables(f.toolsDir, (filename) => resolveExecutable(filename, f.directory));
    assert.equal(selected?.nlmExecutable, result.nlmExecutable);
    assert.equal(selected?.mcpExecutable, result.mcpExecutable);
    assert(fs.existsSync(path.join(legacy, executableName('nlm'))));
    const installation = required(f.installs[0]);
    assert.deepEqual(installation.args, [
        'tool',
        'install',
        '--refresh',
        '--prerelease',
        'disallow',
        '--resolution',
        'highest',
        'notebooklm-mcp-cli',
    ]);
    assert.equal(installation.env.UV_TOOL_DIR, path.join(result.releaseDir, 'uv'));
    assert.equal(installation.env.UV_TOOL_BIN_DIR, path.join(result.releaseDir, 'bin'));
    assert.equal(installation.env.uv_tool_dir, undefined);
    assert.equal(installation.env.NLM_TOKEN, undefined);
    assert.equal(installation.env.NOTEBOOKLM_PROFILE, undefined);
    assert.equal(installation.env.GIT_TOKEN, undefined);
    assert.equal(installation.env.UV_INDEX_URL, f.installerEnv.UV_INDEX_URL);
    assert.equal(installation.env.HTTPS_PROXY, f.installerEnv.HTTPS_PROXY);
    assert.equal(installation.env.SSL_CERT_FILE, f.installerEnv.SSL_CERT_FILE);
    assert.equal(fs.existsSync(path.join(f.toolsDir, 'nlm-update.lock')), false);
});

test('network, installer, missing companion, probe and version failures preserve the previous release and account', async (t) => {
    for (const failure of ['network', 'partial install', 'missing mcp', 'probe', 'version']) {
        await t.test(failure, async (child) => {
            const f = fixture(child);
            const old = f.seed();
            const before = fs.readFileSync(managedNlmManifestPath(f.toolsDir), 'utf8');
            const overrides: Partial<UpdateManagedNlmOptions> = {};
            if (failure === 'network')
                overrides.runInstall = () => {
                    throw new Error('network unavailable');
                };
            if (failure === 'partial install') {
                overrides.runInstall = async (executable, args, options) => {
                    await f.base.runInstall?.(executable, args, options);
                    throw new Error('installer failed after writing candidate files');
                };
            }
            if (failure === 'missing mcp') {
                overrides.runInstall = async (executable, args, options) => {
                    await f.base.runInstall?.(executable, args, options);
                    fs.unlinkSync(path.join(required(options.env.UV_TOOL_BIN_DIR), executableName('notebooklm-mcp')));
                };
            }
            if (failure === 'probe')
                overrides.verify = () => {
                    throw new Error('candidate failed capability check');
                };
            if (failure === 'version') overrides.version = '0.19.0';
            await assert.rejects(f.update(overrides));
            assert.equal(fs.readFileSync(managedNlmManifestPath(f.toolsDir), 'utf8'), before);
            assert(fs.existsSync(path.join(old.binDir, executableName('nlm'))));
            assert(fs.existsSync(path.join(old.binDir, executableName('notebooklm-mcp'))));
            assert.deepEqual(fs.readdirSync(path.join(f.toolsDir, 'nlm-releases')), [oldReleaseId]);
            assert.equal(fs.readFileSync(f.authFile, 'utf8'), 'existing account credentials must stay untouched');
            assert.equal(fs.existsSync(path.join(f.toolsDir, 'nlm-update.lock')), false);
        });
    }
});

test('an activation write failure leaves the old pointer byte-for-byte intact', async (t) => {
    const f = fixture(t);
    f.seed();
    const manifest = managedNlmManifestPath(f.toolsDir);
    const before = fs.readFileSync(manifest, 'utf8');
    const rename = fs.renameSync.bind(fs);
    t.mock.method(fs, 'renameSync', (source: fs.PathLike, target: fs.PathLike) => {
        if (target === manifest) throw Object.assign(new Error('atomic activation denied'), { code: 'EACCES' });
        return rename(source, target);
    });
    await assert.rejects(f.update(), /atomic activation denied/);
    assert.equal(fs.readFileSync(manifest, 'utf8'), before);
    assert.deepEqual(fs.readdirSync(path.join(f.toolsDir, 'nlm-releases')), [oldReleaseId]);
});

test('a healthy active version is kept when the resolved candidate has the same version', async (t) => {
    const f = fixture(t);
    f.seed('0.18.2');
    const before = fs.readFileSync(managedNlmManifestPath(f.toolsDir), 'utf8');
    const checked: string[] = [];
    const result = await f.update({
        verify: async (candidate, env) => {
            checked.push(candidate.releaseId);
            return f.base.verify(candidate, env);
        },
    });
    assert.equal(result.changed, false);
    assert.equal(result.releaseId, oldReleaseId);
    assert.equal(checked.length, 2);
    assert.equal(checked[1], oldReleaseId);
    assert.equal(fs.readFileSync(managedNlmManifestPath(f.toolsDir), 'utf8'), before);
    assert.deepEqual(fs.readdirSync(path.join(f.toolsDir, 'nlm-releases')), [oldReleaseId]);
});

test('a broken active installation is repaired even when its version is unchanged', async (t) => {
    const f = fixture(t);
    const old = f.seed('0.18.2');
    fs.unlinkSync(path.join(old.binDir, executableName('notebooklm-mcp')));
    const result = await f.update({ version: '0.18.2' });
    assert.equal(result.changed, true);
    assert.notEqual(result.releaseId, oldReleaseId);
    assert.equal(f.installs[0]?.args.at(-1), 'notebooklm-mcp-cli==0.18.2');
    assert(fs.existsSync(old.releaseDir));
    assert.equal(fs.readdirSync(path.join(f.toolsDir, 'nlm-releases')).length, 2);
});

test('a live updater lock prevents a second installation without touching the selected version', async (t) => {
    const f = fixture(t);
    f.seed();
    const release = acquireLock(path.join(f.toolsDir, 'nlm-update.lock'), () => true);
    try {
        await assert.rejects(f.update(), /execucao/);
        assert.equal(f.installs.length, 0);
        assert.equal(readManagedNlmRelease(f.toolsDir)?.releaseId, oldReleaseId);
    } finally {
        release();
    }
});

test('malformed pointers fail closed, while an absent pointer permits legacy discovery', async (t) => {
    const f = fixture(t);
    assert.equal(readManagedNlmRelease(f.toolsDir), null);
    assert.equal(
        resolveManagedNlmExecutables(f.toolsDir, () => {
            throw new Error('must not resolve');
        }),
        null,
    );
    for (const contents of [
        '{',
        JSON.stringify({ schemaVersion: 1, releaseId: '../outside', version: '0.18.2' }),
        JSON.stringify({ schemaVersion: 1, releaseId: oldReleaseId, version: '0.19.0rc1' }),
        JSON.stringify({ schemaVersion: 1, releaseId: oldReleaseId, version: '0.18.2', executable: '/arbitrary' }),
    ]) {
        fs.writeFileSync(managedNlmManifestPath(f.toolsDir), contents);
        await assert.rejects(f.update(), /Manifesto.*inválido/);
        assert.equal(fs.readFileSync(managedNlmManifestPath(f.toolsDir), 'utf8'), contents);
    }
    assert.equal(f.installs.length, 0);
});

test('candidate probes remove inherited profiles and auth overrides without mutating the parent environment', async (t) => {
    const f = fixture(t);
    const keys = ['NLM_TOKEN', 'NLM_AUTH_STORAGE', 'NLM_DATA_DIR', 'NOTEBOOKLM_MCP_CLI_PATH', 'NOTEBOOKLM_PROFILE'];
    const prior = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    t.after(() => {
        for (const key of keys) {
            if (prior[key] === undefined) delete process.env[key];
            else process.env[key] = prior[key];
        }
    });
    Object.assign(process.env, {
        NLM_TOKEN: 'existing-auth-token',
        NLM_AUTH_STORAGE: 'invalid-production-setting',
        NLM_DATA_DIR: path.dirname(f.authFile),
        NOTEBOOKLM_MCP_CLI_PATH: '$(do-not-execute)',
        NOTEBOOKLM_PROFILE: 'private-profile',
    });
    const before = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    await f.update();
    assert.deepEqual(Object.fromEntries(keys.map((key) => [key, process.env[key]])), before);
});

test('only exact stable versions are accepted', () => {
    for (const version of ['0.16.9', '0.18.2', '1.0.0.post1']) assert.equal(validateNlmVersion(version), version);
    for (const version of ['latest', '>=0.18.2', '0.19.0rc1', '0.19.0.dev1', '1.0.0+local', '--help', '$(command)']) {
        assert.throws(() => validateNlmVersion(version), /versão estável/);
    }
});

test('Windows environment key variants cannot redirect a candidate probe to production storage', () => {
    const original = {
        NLM_DATA_DIR: 'C:\\production',
        nlm_data_dir: undefined,
        NOTEBOOKLM_MCP_CLI_PATH: 'C:\\another-production-profile',
        notebooklm_mcp_cli_path: 'C:\\last-production-profile',
        NLM_AUTH_STORAGE: 'protected',
        nlm_auth_storage: 'invalid',
        NLM_TOKEN: 'private-token',
    };
    const candidate = 'D:\\project\\.pipeline-tools\\nlm-releases\\candidate\\probe-data';
    const overrides = isolatedNlmProbeOverrides(original, candidate);
    assert.equal(overrides.NLM_DATA_DIR, candidate);
    assert.equal(overrides.nlm_data_dir, candidate);
    const storage = resolveNlmStorage({
        projectRoot: 'D:\\project',
        platform: 'win32',
        env: { ...original, ...overrides },
    });
    assert.equal(storage.dataDir, candidate);
    assert.equal(storage.environment.NOTEBOOKLM_MCP_CLI_PATH, candidate);
    assert.equal(storage.environment.NLM_AUTH_STORAGE, undefined);
    assert.equal(overrides.NLM_TOKEN, undefined);
    assert.equal(original.NLM_DATA_DIR, 'C:\\production');
    assert.equal(original.nlm_data_dir, undefined);
});

test('oversized installer diagnostics are omitted rather than exposing a partially captured credential', async (t) => {
    const f = fixture(t);
    f.seed();
    const before = fs.readFileSync(managedNlmManifestPath(f.toolsDir), 'utf8');
    // Node acts as the fake uv executable: its first argument is the fixture script named "tool".
    fs.writeFileSync(path.join(f.directory, 'tool'), "process.stderr.write('partial-secret-'.repeat(300000));");
    const { runInstall: _runner, ...productionRunner } = f.base;
    await assert.rejects(
        updateManagedNlm({ ...productionRunner, installerEnv: { ...process.env, ...f.installerEnv } }),
        (error: unknown) => {
            assert(error instanceof Error);
            assert.match(error.message, /saída omitida: limite de captura excedido/);
            assert(!error.message.includes('partial-secret'));
            return true;
        },
    );
    assert.equal(fs.readFileSync(managedNlmManifestPath(f.toolsDir), 'utf8'), before);
});

test('an older default candidate is rejected without changing the active release or retaining the candidate', async (t) => {
    const f = fixture(t);
    const previous = f.seed('0.18.3');
    const manifest = managedNlmManifestPath(f.toolsDir);
    const before = fs.readFileSync(manifest, 'utf8');
    await assert.rejects(f.update(), /0\.18\.2.*inferior.*0\.18\.3/);
    assert.equal(fs.readFileSync(manifest, 'utf8'), before);
    assert(fs.existsSync(path.join(previous.binDir, executableName('nlm'))));
    assert(fs.existsSync(path.join(previous.binDir, executableName('notebooklm-mcp'))));
    assert.deepEqual(fs.readdirSync(path.join(f.toolsDir, 'nlm-releases')), [oldReleaseId]);
    assert.equal(fs.existsSync(path.join(f.toolsDir, 'nlm-update.lock')), false);
});

test('an explicitly requested older version can replace the active selection while preserving the newer installation', async (t) => {
    const f = fixture(t);
    const previous = f.seed('0.18.3');
    const result = await f.update({ version: '0.18.2' });
    assert.equal(result.changed, true);
    assert.equal(result.version, '0.18.2');
    assert.equal(readManagedNlmRelease(f.toolsDir)?.releaseId, result.releaseId);
    assert(fs.existsSync(previous.releaseDir));
    assert.equal(fs.readdirSync(path.join(f.toolsDir, 'nlm-releases')).length, 2);
});

test('stable version ordering is numeric, preserves .post ordering and does not lose large integer precision', () => {
    const orderedPairs = [
        ['0.9.9', '0.10.0'],
        ['0.18.2', '0.18.2.post0'],
        ['0.18.2.post0', '0.18.2.post1'],
        ['0.18.2.post2', '0.18.2.post10'],
        ['0.18.2.post999', '0.18.3'],
        ['9007199254740992.0.0', '9007199254740993.0.0'],
        ['1.9007199254740992.0', '1.9007199254740993.0'],
        ['1.0.9007199254740992', '1.0.9007199254740993'],
        ['1.0.0.post9007199254740992', '1.0.0.post9007199254740993'],
    ] as const;
    for (const [before, after] of orderedPairs) {
        assert.equal(compareNlmVersions(before, after), -1);
        assert.equal(compareNlmVersions(after, before), 1);
        assert.equal(compareNlmVersions(before, before), 0);
    }
});
