import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { projectRoot } from '../src/shared/project-root.ts';

interface Settings {
    latest?: string;
    reportedVersion?: string;
    failInstall?: boolean;
    failMcp?: boolean;
    missingMcp?: boolean;
    badCapabilities?: boolean;
    badMcpHelp?: boolean;
}

interface Capture {
    tool: string;
    args: string[];
    version: string;
    env: Record<string, string | null>;
}

interface ActiveRelease {
    schemaVersion: number;
    releaseId: string;
    version: string;
}

const projectSecret = 'fixture-project-secret-123';

function fixture(t: TestContext, withConfig = true) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nlm update ação '));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const name of ['package.json', 'pipeline.types.ts', 'update.ts', 'nlm.ts', 'mcp.ts'])
        fs.copyFileSync(path.join(projectRoot, name), path.join(root, name));
    fs.cpSync(path.join(projectRoot, 'src'), path.join(root, 'src'), { recursive: true, filter: () => true });
    const mock = path.join(root, 'mock tool.cjs');
    fs.writeFileSync(
        mock,
        String.raw`
const fs = require('node:fs');
const path = require('node:path');
const [tool, version, ...args] = process.argv.slice(2);
const settings = JSON.parse(fs.readFileSync(path.join(__dirname, 'settings.json'), 'utf8'));
const keys = ['HOME', 'USERPROFILE', 'TMP', 'TEMP', 'TMPDIR', 'UV_TOOL_DIR', 'UV_TOOL_BIN_DIR',
    'UV_CACHE_DIR', 'UV_PYTHON_INSTALL_DIR', 'GIT_TOKEN', 'NLM_TOKEN', 'UPDATE_API_KEY',
    'NLM_DATA_DIR', 'NOTEBOOKLM_MCP_CLI_PATH'];
const env = Object.fromEntries(keys.map(key => [key, process.env[key] ?? null]));
fs.appendFileSync(path.join(__dirname, 'events.jsonl'), JSON.stringify({tool, version, args, env}) + '\n');
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
function launcher(directory, name, installed) {
    fs.mkdirSync(directory, {recursive: true});
    const destination = path.join(directory, name + (process.platform === 'win32' ? '.cmd' : ''));
    const relativeScript = path.relative(directory, __filename);
    const contents = process.platform === 'win32'
        ? '@echo off\r\n"' + process.execPath + '" "%~dp0' + relativeScript + '" ' + name + ' ' + installed + ' %*\r\n'
        : '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(__filename) + ' ' + name + ' ' + installed + ' "$@"\n';
    fs.writeFileSync(destination, contents, {mode: 0o700});
}
if (tool === 'uv') {
    if (settings.failInstall) {
        console.error('mock installer failed fixture-project-secret-123');
        process.exitCode = 7;
    } else {
        const spec = args.find(arg => arg.startsWith('notebooklm-mcp-cli'));
        if (!spec || !process.env.UV_TOOL_BIN_DIR) throw new Error('unexpected installer arguments');
        const installed = settings.reportedVersion || (spec.includes('==') ? spec.split('==')[1] : settings.latest || '0.17.0');
        launcher(process.env.UV_TOOL_BIN_DIR, 'nlm', installed);
        if (!settings.missingMcp) launcher(process.env.UV_TOOL_BIN_DIR, 'notebooklm-mcp', installed);
    }
} else if (tool === 'nlm' && args[0] === '--version') {
    console.log('nlm version ' + version);
} else if (tool === 'nlm' && args.at(-1) === '--help') {
    console.log(settings.badCapabilities ? 'Usage: nlm' : 'Usage: nlm --json --file --notebook --confirm');
} else if (tool === 'notebooklm-mcp' && args[0] === '--help') {
    if (settings.failMcp) {
        console.error('mock MCP failed fixture-project-secret-123');
        process.exitCode = 8;
    } else console.log('notebooklm-mcp ' + version + (settings.badMcpHelp ? '' : ' --transport stdio'));
} else throw new Error('unexpected command; update must not log in or access a notebook');
`,
    );
    const bin = path.join(root, 'mock bin');
    fs.mkdirSync(bin);
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    // CMD reads batch text using its codepage; expand the Unicode root through %~dp0 instead.
    fs.writeFileSync(
        path.join(bin, process.platform === 'win32' ? 'uv.cmd' : 'uv'),
        process.platform === 'win32'
            ? `@echo off\r\n"${process.execPath}" "%~dp0${path.relative(bin, mock)}" uv unused %*\r\n`
            : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(mock)} uv unused "$@"\n`,
        { mode: 0o700 },
    );
    const settingsFile = path.join(root, 'settings.json');
    const configure = (settings: Settings) => fs.writeFileSync(settingsFile, JSON.stringify(settings));
    configure({});
    const config = {
        defaults: { enableUpload: false, enableRepomix: false, enableCodegraph: false },
        runtime: { binaries: { nlm: 'nlm' } },
        groups: [{ id: 'disabled', enabled: false, repos: ['https://example.invalid/fixture.git'] }],
    };
    const configFile = path.join(root, 'pipeline.config.ts');
    const saveConfig = () => fs.writeFileSync(configFile, `export default ${JSON.stringify(config)};\n`);
    const envFile = path.join(root, '.env');
    if (withConfig) {
        saveConfig();
        fs.writeFileSync(
            envFile,
            `NLM_BIN=nlm\nNLM_DATA_DIR=account-data\nGIT_TOKEN=fixture-git-token\nNLM_TOKEN=fixture-nlm-token\nUPDATE_API_KEY=${projectSecret}\n`,
        );
    }
    const preserved = new Map<string, Buffer>();
    for (const name of [
        '.pipeline-state.json',
        'account-data/profiles/default/cookies.json',
        'repos/.artifacts/keep.md',
        'node_modules/preserved.txt',
    ]) {
        const filename = path.join(root, name);
        fs.mkdirSync(path.dirname(filename), { recursive: true });
        fs.writeFileSync(filename, `preserve ${name}`);
    }
    for (const filename of [
        envFile,
        configFile,
        path.join(root, '.pipeline-state.json'),
        path.join(root, 'account-data/profiles/default/cookies.json'),
        path.join(root, 'repos/.artifacts/keep.md'),
        path.join(root, 'node_modules/preserved.txt'),
    ])
        if (fs.existsSync(filename)) preserved.set(filename, fs.readFileSync(filename));
    const blockedProfile = path.join(root, 'unwritable-system-profile');
    fs.writeFileSync(blockedProfile, 'system-profile-sentinel');
    const env: NodeJS.ProcessEnv = Object.fromEntries(
        Object.entries(process.env).filter(
            ([key]) =>
                !/^(?:PATH$|NLM_|NOTEBOOKLM_|UV_|GIT_|HOME$|USERPROFILE$|APPDATA$|LOCALAPPDATA$|XDG_|TEMP$|TMP$|TMPDIR$|NODE_OPTIONS$|NODE_COMPILE_CACHE$|UPDATE_API_KEY$)/i.test(
                    key,
                ),
        ),
    );
    Object.assign(env, {
        PATH: bin + path.delimiter + path.dirname(process.execPath),
        HOME: blockedProfile,
        USERPROFILE: blockedProfile,
        APPDATA: blockedProfile,
        LOCALAPPDATA: blockedProfile,
        TMP: blockedProfile,
        TEMP: blockedProfile,
        TMPDIR: blockedProfile,
    });
    const invoke = (file: string, args: string[] = []) =>
        spawnSync(process.execPath, [path.join(root, file), ...args], {
            cwd: path.dirname(root),
            env,
            encoding: 'utf8',
            timeout: 30_000,
            windowsHide: true,
        });
    const captures = (): Capture[] =>
        fs.existsSync(path.join(root, 'events.jsonl'))
            ? fs
                  .readFileSync(path.join(root, 'events.jsonl'), 'utf8')
                  .trim()
                  .split('\n')
                  .filter(Boolean)
                  .map((line) => JSON.parse(line) as Capture)
            : [];
    const manifestFile = path.join(root, '.pipeline-tools', 'nlm-active.json');
    const active = (): ActiveRelease => JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as ActiveRelease;
    const assertPreserved = () => {
        for (const [filename, contents] of preserved) assert.deepEqual(fs.readFileSync(filename), contents);
        assert.equal(fs.readFileSync(blockedProfile, 'utf8'), 'system-profile-sentinel');
    };
    return {
        root,
        env,
        config,
        configFile,
        envFile,
        saveConfig,
        configure,
        invoke,
        captures,
        manifestFile,
        active,
        assertPreserved,
    };
}

function expectExit(result: SpawnSyncReturns<string>, code: number): void {
    assert.ifError(result.error);
    assert.equal(result.status, code, result.stdout + result.stderr);
}

test('update activates both managed entrypoints with isolated installer/probe data and preserves project files', (t) => {
    const f = fixture(t);
    const result = f.invoke('update.ts');
    expectExit(result, 0);
    assert.equal(f.active().version, '0.17.0');
    const captures = f.captures();
    const installer = captures.find(({ tool }) => tool === 'uv');
    assert(installer);
    assert(installer.args.includes('notebooklm-mcp-cli'));
    assert(captures.some(({ tool, args }) => tool === 'notebooklm-mcp' && args.join(' ') === '--help'));
    assert(captures.some(({ tool, args }) => tool === 'nlm' && args.join(' ') === 'source add --help'));
    for (const capture of captures) {
        for (const key of ['GIT_TOKEN', 'NLM_TOKEN', 'UPDATE_API_KEY']) assert.equal(capture.env[key], null);
        for (const key of ['TMP', 'TEMP', 'TMPDIR'])
            assert(path.resolve(capture.env[key] ?? '').startsWith(path.join(f.root, '.pipeline-tools') + path.sep));
    }
    for (const key of ['UV_TOOL_DIR', 'UV_TOOL_BIN_DIR', 'UV_CACHE_DIR', 'UV_PYTHON_INSTALL_DIR'])
        assert(path.resolve(installer.env[key] ?? '').startsWith(path.join(f.root, '.pipeline-tools') + path.sep));
    for (const capture of captures.filter(({ tool }) => tool !== 'uv'))
        assert.notEqual(capture.env.NOTEBOOKLM_MCP_CLI_PATH, path.join(f.root, 'account-data'));
    assert.doesNotMatch(result.stdout + result.stderr, /fixture-(?:project-secret|git-token|nlm-token)/);
    f.assertPreserved();
    const nlm = f.invoke('nlm.ts', ['--version']);
    expectExit(nlm, 0);
    assert.match(nlm.stdout, /nlm version 0\.17\.0/);
    const mcp = f.invoke('mcp.ts', ['--help']);
    expectExit(mcp, 0);
    assert.match(mcp.stdout, /^notebooklm-mcp 0\.17\.0 --transport stdio\s*$/);
});

test('update selects exact versions, keeps old releases and leaves a healthy same-version pointer unchanged', (t) => {
    const f = fixture(t);
    expectExit(f.invoke('update.ts', ['--version', '0.16.9']), 0);
    const first = f.active();
    const pointer = fs.readFileSync(f.manifestFile);
    const repeated = f.invoke('update.ts', ['--version', '0.16.9']);
    expectExit(repeated, 0);
    assert.match(repeated.stdout, /já está atualizado/);
    assert.deepEqual(fs.readFileSync(f.manifestFile), pointer);
    const releases = path.join(f.root, '.pipeline-tools', 'nlm-releases');
    assert.deepEqual(fs.readdirSync(releases), [first.releaseId]);
    expectExit(f.invoke('update.ts', ['--version', '0.17.0']), 0);
    assert.equal(f.active().version, '0.17.0');
    assert.notEqual(f.active().releaseId, first.releaseId);
    assert(fs.statSync(path.join(releases, first.releaseId)).isDirectory());
    f.assertPreserved();
});

test('update can run before setup without generating configuration or requesting authentication', (t) => {
    const f = fixture(t, false);
    expectExit(f.invoke('update.ts', ['--version', '0.16.9']), 0);
    assert(!fs.existsSync(f.envFile));
    assert(!fs.existsSync(f.configFile));
    assert(f.captures().every(({ args }) => !args.includes('login')));
    f.assertPreserved();
});

test('update rejects custom executables and invalid arguments before invoking package managers', async (t) => {
    for (const source of ['env', 'process', 'config'])
        await t.test(source, (t) => {
            const f = fixture(t);
            if (source === 'env')
                fs.writeFileSync(
                    f.envFile,
                    fs.readFileSync(f.envFile, 'utf8').replace('NLM_BIN=nlm', 'NLM_BIN=/external/nlm'),
                );
            else if (source === 'process') f.env.NLM_BIN = '/external/nlm';
            else {
                f.config.runtime.binaries.nlm = '/external/nlm';
                f.saveConfig();
            }
            const result = f.invoke('update.ts');
            expectExit(result, 1);
            assert.match(result.stderr, /executável personalizado/);
            assert.deepEqual(f.captures(), []);
            assert(!fs.existsSync(f.manifestFile));
        });
    const f = fixture(t);
    for (const args of [
        ['--version', '0.17.0rc1'],
        ['--version', 'package;bad'],
        ['--probe-timeout-ms', '0'],
        ['--probe-timeout-ms', '600001'],
        ['--install-timeout-ms', '3600001'],
        ['--login'],
    ]) {
        expectExit(f.invoke('update.ts', args), 1);
        assert.deepEqual(f.captures(), []);
    }
    expectExit(f.invoke('update.ts', ['--help']), 0);
    assert.deepEqual(f.captures(), []);
    f.assertPreserved();
});

test('update honors its own lock without modifying the active installation or launching uv', (t) => {
    const f = fixture(t);
    expectExit(f.invoke('update.ts', ['--version', '0.16.9']), 0);
    const pointer = fs.readFileSync(f.manifestFile);
    const lock = path.join(f.root, '.pipeline-tools', 'nlm-update.lock');
    const owner = `PID=${process.pid} TOKEN=fixture-owner\n`;
    fs.writeFileSync(lock, owner);
    const before = f.captures();
    const result = f.invoke('update.ts');
    expectExit(result, 1);
    assert.deepEqual(f.captures(), before);
    assert.equal(fs.readFileSync(lock, 'utf8'), owner);
    assert.deepEqual(fs.readFileSync(f.manifestFile), pointer);
    f.assertPreserved();
});

test('failed installation or candidate checks preserve the previous active pair and redact diagnostics', async (t) => {
    const f = fixture(t);
    expectExit(f.invoke('update.ts', ['--version', '0.16.9']), 0);
    const pointer = fs.readFileSync(f.manifestFile);
    for (const settings of [
        { failInstall: true },
        { missingMcp: true },
        { failMcp: true },
        { badCapabilities: true },
        { badMcpHelp: true },
        { reportedVersion: '0.18.0' },
    ] satisfies Settings[]) {
        await t.test(JSON.stringify(settings), () => {
            f.configure(settings);
            const failed = f.invoke('update.ts', ['--version', '0.17.0']);
            expectExit(failed, 1);
            assert(!`${failed.stdout}${failed.stderr}`.includes(projectSecret));
            assert.deepEqual(fs.readFileSync(f.manifestFile), pointer);
            f.assertPreserved();
            f.configure({});
            const old = f.invoke('nlm.ts', ['--version']);
            expectExit(old, 0);
            assert.match(old.stdout, /nlm version 0\.16\.9/);
            const mcp = f.invoke('mcp.ts', ['--help']);
            expectExit(mcp, 0);
            assert.match(mcp.stdout, /notebooklm-mcp 0\.16\.9/);
        });
    }
});
