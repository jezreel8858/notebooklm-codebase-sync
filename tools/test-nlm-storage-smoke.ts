import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { projectRoot } from '../src/shared/project-root.ts';
import { transportMarker } from '../src/application/generation/artifacts.ts';
import { parseTransportIdentity } from '../src/application/publication/transport-identity.ts';
import type { TransportIdentity } from '../src/domain/artifact.ts';

/** Focused CI smoke against the pinned Python CLI. Never logs in or accesses a notebook. */
const discovered = spawnSync(
    'python',
    [
        '-c',
        [
            'import importlib.metadata, json, os, pathlib, sysconfig',
            'version = importlib.metadata.version("notebooklm-mcp-cli")',
            'executable = pathlib.Path(sysconfig.get_path("scripts")) / ("nlm.exe" if os.name == "nt" else "nlm")',
            'print(json.dumps({"version": version, "executable": str(executable)}))',
        ].join('\n'),
    ],
    { encoding: 'utf8', timeout: 30_000 },
);
assert.ifError(discovered.error);
assert.equal(discovered.status, 0, discovered.stderr);
const installation: unknown = JSON.parse(discovered.stdout);
assert(installation !== null && typeof installation === 'object');
assert('version' in installation && installation.version === '0.16.9', 'Instale notebooklm-mcp-cli==0.16.9.');
assert('executable' in installation && typeof installation.executable === 'string');
assert(fs.statSync(installation.executable).isFile(), 'O entrypoint nlm instalado não existe.');

const runtimeRoot = path.join(projectRoot, '.pipeline-runtime');
fs.mkdirSync(runtimeRoot, { recursive: true, mode: 0o700 });
const fixtureRoot = fs.mkdtempSync(path.join(runtimeRoot, 'real-smoke ação '));
try {
    for (const name of ['package.json', 'pipeline.types.ts', 'nlm.ts']) {
        fs.copyFileSync(path.join(projectRoot, name), path.join(fixtureRoot, name));
    }
    // Keep Unicode coverage without the native Windows cpSync regression present in older Node releases.
    fs.cpSync(path.join(projectRoot, 'src'), path.join(fixtureRoot, 'src'), {
        recursive: true,
        filter: () => true,
    });
    const blockedHome = path.join(fixtureRoot, 'perfil indisponível');
    fs.writeFileSync(blockedHome, 'blocked-home-sentinel', { mode: 0o600 });
    const environment: NodeJS.ProcessEnv = Object.fromEntries(
        Object.entries(process.env).filter(
            ([key]) =>
                !/^(?:NLM_|NOTEBOOKLM_|HOME$|USERPROFILE$|APPDATA$|LOCALAPPDATA$|XDG_|TMP$|TEMP$|TMPDIR$|GIT_TOKEN$|NODE_OPTIONS$)/i.test(
                    key,
                ),
        ),
    );
    Object.assign(environment, {
        NLM_BIN: installation.executable,
        NOTEBOOKLM_MCP_CLI_PATH: '$(cygpath -w "$LOCALAPPDATA")\\notebooklm-cli',
        HOME: blockedHome,
        USERPROFILE: blockedHome,
        APPDATA: blockedHome,
        LOCALAPPDATA: blockedHome,
        XDG_CONFIG_HOME: blockedHome,
        XDG_CACHE_HOME: blockedHome,
        XDG_DATA_HOME: blockedHome,
        TMP: blockedHome,
        TEMP: blockedHome,
        TMPDIR: blockedHome,
    });
    const invoke = (args: readonly string[], overrides: NodeJS.ProcessEnv = {}): string => {
        const result = spawnSync(process.execPath, [path.join(fixtureRoot, 'nlm.ts'), ...args], {
            cwd: fixtureRoot,
            env: { ...environment, ...overrides },
            encoding: 'utf8',
            timeout: 120_000,
            maxBuffer: 1024 * 1024,
            windowsHide: true,
        });
        assert.ifError(result.error);
        assert.equal(result.status, 0, `${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
        return result.stdout;
    };

    assert.match(invoke(['--version']), /nlm version 0\.16\.9/);
    const status: unknown = JSON.parse(invoke(['auth', 'storage', 'status', '--json']));
    assert(status !== null && typeof status === 'object');
    assert('profile' in status && status.profile === 'default');
    assert('mode' in status && status.mode === 'file');
    for (const key of ['has_marker', 'has_ciphertext', 'has_legacy', 'has_pending_op'] as const) {
        assert(Object.hasOwn(status, key) && Reflect.get(status, key) === false, `Estado inicial inesperado: ${key}.`);
    }
    const defaultDataDir = path.join(fixtureRoot, '.pipeline-runtime', 'notebooklm');
    assert(fs.statSync(defaultDataDir).isDirectory(), 'O NLM deve usar o diretório local do projeto.');
    assert(fs.statSync(path.join(defaultDataDir, 'cache')).isDirectory(), 'O cache real do NLM deve ser local.');
    assert(!fs.existsSync(path.join(defaultDataDir, 'auth.json')), 'O smoke não deve criar credenciais.');

    // Exercise the pinned extractor itself; bypass the client constructor/auth and stub only its RPC boundary.
    const identity: TransportIdentity = {
        owner: '0123456789abcdef',
        operationId: '01234567-89ab-4cde-8fab-0123456789ab',
        artifactKey: 'a'.repeat(64),
        snapshotId: 'b'.repeat(64),
        generationId: 'c'.repeat(64),
        digest: 'd'.repeat(64),
    };
    const fragments = [...transportMarker(identity).split(' '), '# Projeto\nL000001 | const value = 42;'];
    const extraction = spawnSync(
        'python',
        [
            '-c',
            [
                'import json, sys',
                'from notebooklm_tools.core.sources import SourceMixin',
                'fragments = json.load(sys.stdin)',
                'source = object.__new__(SourceMixin)',
                'blocks = [[0, len(fragment), [fragment]] for fragment in fragments]',
                'def rpc(method, params, source_path):',
                '    assert method == source.RPC_GET_SOURCE and params == [["source-smoke"], [2], [2]] and source_path == "/"',
                '    return [[["source-smoke"], "smoke.md", []], None, None, [blocks]]',
                'source._call_rpc = rpc',
                'print(json.dumps(source.get_source_fulltext("source-smoke")))',
            ].join('\n'),
        ],
        {
            input: JSON.stringify(fragments),
            encoding: 'utf8',
            timeout: 30_000,
            env: { ...environment, NOTEBOOKLM_MCP_CLI_PATH: defaultDataDir, PYTHONUTF8: '1' },
        },
    );
    assert.ifError(extraction.error);
    assert.equal(extraction.status, 0, extraction.stderr);
    const extracted: unknown = JSON.parse(extraction.stdout);
    assert(extracted !== null && typeof extracted === 'object' && 'content' in extracted);
    assert(typeof extracted.content === 'string');
    assert.match(extracted.content, /NLM_SYNC_V1\n\nowner=/);
    assert.deepEqual(parseTransportIdentity(extracted.content), identity);

    // A marker without credentials lets the real status command verify storage selection without an OS keystore.
    const explicitDataDir = path.join(fixtureRoot, 'dados permitidos ação');
    const profileDir = path.join(explicitDataDir, 'profiles', 'smoke-existing');
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const marker = path.join(profileDir, 'storage-mode.json');
    const markerContents = JSON.stringify({ version: 1, mode: 'protected' });
    fs.writeFileSync(marker, markerContents, { mode: 0o600 });
    const explicitStatus: unknown = JSON.parse(
        invoke(['auth', 'storage', 'status', '--profile', 'smoke-existing', '--json'], {
            NLM_DATA_DIR: explicitDataDir,
        }),
    );
    assert(explicitStatus !== null && typeof explicitStatus === 'object');
    assert('mode' in explicitStatus && explicitStatus.mode === 'protected');
    assert('has_marker' in explicitStatus && explicitStatus.has_marker === true);
    assert('has_ciphertext' in explicitStatus && explicitStatus.has_ciphertext === false);
    assert.equal(fs.readFileSync(marker, 'utf8'), markerContents, 'O wrapper não deve reescrever o modo salvo.');
    assert.equal(fs.readFileSync(blockedHome, 'utf8'), 'blocked-home-sentinel');
    console.log(
        `NLM 0.16.9 real: ${process.platform}; versão, status e contrato de extração aprovados; armazenamento local e modo existente preservados.`,
    );
} finally {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
}
