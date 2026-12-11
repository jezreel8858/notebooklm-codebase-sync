import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import {
    ensureWritableDirectory,
    prepareNlmStorage,
    resolveNlmStorage,
} from '../src/infrastructure/runtime/nlm-storage.ts';

function fixture(t: TestContext): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nlm storage '));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const root = path.join(directory, 'projeto ação');
    fs.mkdirSync(root);
    return root;
}

test('storage defaults are project-local, pure and independent of home, cwd and OS profile directories', (t) => {
    const projectRoot = fixture(t);
    const env = Object.freeze({
        HOME: '/blocked-home',
        USERPROFILE: 'C:\\blocked-profile',
        APPDATA: 'C:\\blocked-appdata',
        LOCALAPPDATA: 'C:\\blocked-local',
        TEMP: 'C:\\blocked-temp',
    });
    const before = { ...process.env };
    const storage = resolveNlmStorage({ projectRoot, env });
    assert.equal(storage.dataDir, path.join(projectRoot, '.pipeline-runtime', 'notebooklm'));
    assert.equal(storage.source, 'default');
    assert.deepEqual(storage.warnings, []);
    assert.equal(fs.existsSync(storage.dataDir), false, 'resolution must not create directories');
    assert.equal(storage.environment.NOTEBOOKLM_MCP_CLI_PATH, storage.dataDir);
    for (const key of ['TMP', 'TEMP', 'TMPDIR']) assert.equal(storage.environment[key], storage.tmpDir);
    assert.equal(storage.environment.XDG_CACHE_HOME, storage.cacheDir);
    for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'NLM_AUTH_STORAGE']) {
        assert.equal(storage.environment[key], undefined);
    }
    assert.deepEqual({ ...process.env }, before);
    assert.equal(env.TEMP, 'C:\\blocked-temp');
});

test('canonical NLM_DATA_DIR has precedence and relative paths stay anchored to the project', (t) => {
    const projectRoot = fixture(t);
    const storage = resolveNlmStorage({
        projectRoot,
        env: {
            NLM_DATA_DIR: '"./dados com ação"',
            NOTEBOOKLM_MCP_CLI_PATH: '/do-not-select-legacy',
        },
    });
    assert.equal(storage.source, 'NLM_DATA_DIR');
    assert.equal(storage.dataDir, path.join(projectRoot, 'dados com ação'));
    assert.deepEqual(storage.warnings, []);
    const legacy = resolveNlmStorage({ projectRoot, env: { NOTEBOOKLM_MCP_CLI_PATH: "'./perfil existente'" } });
    assert.equal(legacy.source, 'NOTEBOOKLM_MCP_CLI_PATH');
    assert.equal(legacy.dataDir, path.join(projectRoot, 'perfil existente'));
    assert.equal(resolveNlmStorage({ projectRoot, env: { NOTEBOOKLM_MCP_CLI_PATH: '' } }).source, 'default');
});

test('the legacy cygpath expression is never evaluated and recovers with a visible project-default warning', (t) => {
    const projectRoot = fixture(t);
    const sentinel = path.join(projectRoot, 'SHELL_MUST_NOT_RUN');
    for (const legacy of [
        '$(cygpath -w "$LOCALAPPDATA\\notebooklm-cli")',
        `$(touch "${sentinel}")`,
        '`touch SHELL_MUST_NOT_RUN`',
        '%LOCALAPPDATA%/notebooklm-cli',
    ]) {
        const env = Object.freeze({ NOTEBOOKLM_MCP_CLI_PATH: legacy });
        const storage = resolveNlmStorage({ projectRoot, env });
        assert.equal(storage.source, 'default');
        assert.equal(storage.dataDir, path.join(projectRoot, '.pipeline-runtime', 'notebooklm'));
        assert.equal(storage.warnings.length, 1);
        assert.match(storage.warnings[0] ?? '', /expressão de shell.*não foi executada/);
        assert(!storage.warnings.join('').includes(legacy), 'unsafe expressions are not echoed in diagnostics');
        prepareNlmStorage(storage);
        assert.equal(env.NOTEBOOKLM_MCP_CLI_PATH, legacy);
        assert.equal(fs.existsSync(sentinel), false);
    }
});

test('invalid explicit canonical paths fail without falling back to a different account directory', (t) => {
    const projectRoot = fixture(t);
    for (const value of [
        '',
        '   ',
        '""',
        '$(cygpath -w "$LOCALAPPDATA")',
        '${HOME}/nlm',
        '$HOME/nlm',
        '~/nlm',
        'bad\0path',
    ]) {
        assert.throws(
            () => resolveNlmStorage({ projectRoot, env: { NLM_DATA_DIR: value, NOTEBOOKLM_MCP_CLI_PATH: './valid' } }),
            /NLM_DATA_DIR:.*Configure NLM_DATA_DIR/,
        );
    }
    assert.equal(fs.existsSync(path.join(projectRoot, '.pipeline-runtime')), false);
});

test('native Windows resolution accepts native, forward slash, UNC and explicit Git Bash drive paths', () => {
    const projectRoot = 'D:\\Projetos\\ação';
    const values = new Map([
        ['D:\\Dados com espaço\\nlm', 'D:\\Dados com espaço\\nlm'],
        ['D:/Dados com espaço/nlm', 'D:\\Dados com espaço\\nlm'],
        ['/d/Dados com espaço/nlm', 'd:\\Dados com espaço\\nlm'],
        ['"/d/Dados com espaço/nlm"', 'd:\\Dados com espaço\\nlm'],
        ['\\\\servidor\\share\\nlm', '\\\\servidor\\share\\nlm'],
        ['./perfis/ação', 'D:\\Projetos\\ação\\perfis\\ação'],
    ]);
    for (const [value, expected] of values) {
        const storage = resolveNlmStorage({ projectRoot, platform: 'win32', env: { NLM_DATA_DIR: value } });
        assert.equal(storage.dataDir, expected);
        assert.equal(storage.environment.NOTEBOOKLM_MCP_CLI_PATH, expected);
    }
});

test('storage paths reject foreign OS syntax, drive-relative names and Windows-invalid components', () => {
    for (const value of ['D:relative', '/usr/local/nlm', '\\relative-root', 'D:/bad:name', 'D:/NUL/profiles']) {
        assert.throws(
            () => resolveNlmStorage({ projectRoot: 'D:\\project', platform: 'win32', env: { NLM_DATA_DIR: value } }),
            /NLM_DATA_DIR:/,
        );
    }
    for (const platform of ['linux', 'darwin'] as const) {
        for (const value of ['D:\\Dados\\nlm', 'D:/Dados/nlm', '\\\\server\\share']) {
            assert.throws(
                () => resolveNlmStorage({ projectRoot: '/project', platform, env: { NLM_DATA_DIR: value } }),
                /caminho Windows não pode ser usado/,
            );
        }
        assert.equal(
            resolveNlmStorage({ projectRoot: '/project', platform, env: { NLM_DATA_DIR: '/d/native-posix' } }).dataDir,
            '/d/native-posix',
        );
        assert.equal(
            resolveNlmStorage({ projectRoot: '/project', platform, env: { NLM_DATA_DIR: './literal & directory' } })
                .dataDir,
            '/project/literal & directory',
        );
    }
});

test('Windows storage selection folds env-key casing and honors later override spellings only on Windows', () => {
    const storage = resolveNlmStorage({
        projectRoot: 'D:\\project',
        platform: 'win32',
        env: {
            NLM_DATA_DIR: '$(obsolete)',
            nlm_data_dir: './override',
            notebooklm_mcp_cli_path: 'C:/do-not-select',
            NLM_AUTH_STORAGE: 'protected',
            nlm_auth_storage: ' FILE ',
        },
    });
    assert.equal(storage.dataDir, 'D:\\project\\override');
    assert.equal(storage.environment.NLM_AUTH_STORAGE, 'file');
    const posix = resolveNlmStorage({ projectRoot: '/project', platform: 'linux', env: { nlm_data_dir: './ignored' } });
    assert.equal(posix.source, 'default');
});

test('auth storage defaults preserve upstream profile selection and explicit valid modes', (t) => {
    const projectRoot = fixture(t);
    assert.equal(resolveNlmStorage({ projectRoot, env: {} }).environment.NLM_AUTH_STORAGE, undefined);
    assert.equal(
        resolveNlmStorage({ projectRoot, env: { NLM_AUTH_STORAGE: '' } }).environment.NLM_AUTH_STORAGE,
        undefined,
    );
    for (const mode of ['file', 'protected']) {
        const storage = resolveNlmStorage({ projectRoot, env: { NLM_AUTH_STORAGE: mode.toUpperCase() } });
        assert.equal(storage.environment.NLM_AUTH_STORAGE, mode);
    }
    for (const mode of ['   ', 'auto', 'dpapi', 'shell']) {
        assert.throws(() => resolveNlmStorage({ projectRoot, env: { NLM_AUTH_STORAGE: mode } }), /file ou protected/);
    }
});

test('preparation uses private new directories and leaves existing credentials, modes and operations untouched', (t) => {
    const projectRoot = fixture(t);
    const storage = resolveNlmStorage({ projectRoot, env: { NLM_DATA_DIR: './dados existentes' } });
    const profile = path.join(storage.dataDir, 'profiles', 'default');
    const operations = path.join(storage.dataDir, 'operations');
    fs.mkdirSync(profile, { recursive: true });
    fs.mkdirSync(operations);
    const preserved = new Map([
        [path.join(profile, 'credentials.enc'), 'opaque existing encrypted credentials'],
        [path.join(profile, 'storage-mode.json'), '{"version":1,"mode":"protected"}'],
        [path.join(operations, 'pending.json'), '{"pending":true}'],
    ]);
    for (const [file, content] of preserved) fs.writeFileSync(file, content);
    const modeBefore = fs.statSync(storage.dataDir).mode;
    prepareNlmStorage(storage);
    prepareNlmStorage(storage);
    for (const [file, content] of preserved) assert.equal(fs.readFileSync(file, 'utf8'), content);
    for (const directory of [storage.dataDir, storage.tmpDir, storage.cacheDir]) {
        assert(fs.statSync(directory).isDirectory());
        assert(fs.readdirSync(directory).every((name) => !name.startsWith('.nlm-write-probe-')));
    }
    assert.equal(fs.statSync(storage.dataDir).mode, modeBefore, 'existing permissions are not changed');
    if (process.platform !== 'win32') {
        assert.equal(fs.statSync(storage.tmpDir).mode & 0o777, 0o700);
        assert.equal(fs.statSync(storage.cacheDir).mode & 0o777, 0o700);
    }
});

test('a regular-file destination fails without selecting or creating the default storage', (t) => {
    const projectRoot = fixture(t);
    const blocked = path.join(projectRoot, 'blocked');
    fs.writeFileSync(blocked, 'keep existing file');
    const storage = resolveNlmStorage({ projectRoot, env: { NOTEBOOKLM_MCP_CLI_PATH: blocked } });
    assert.throws(() => prepareNlmStorage(storage), /Diretório do NLM indisponível.*\n?|NLM_DATA_DIR/);
    assert.equal(fs.readFileSync(blocked, 'utf8'), 'keep existing file');
    assert.equal(fs.existsSync(path.join(projectRoot, '.pipeline-runtime')), false);
});

test('write permission failures are actionable even when tests run as an administrator', (t) => {
    const projectRoot = fixture(t);
    const storage = resolveNlmStorage({ projectRoot, env: { NLM_DATA_DIR: './explicit' } });
    const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    const mock = t.mock.method(fs, 'openSync', () => {
        throw denied;
    });
    try {
        assert.throws(
            () => prepareNlmStorage(storage),
            (error: unknown) => {
                assert(error instanceof Error);
                assert.match(error.message, /indisponível para escrita \(EACCES\)/);
                assert.match(error.message, /Configure NLM_DATA_DIR/);
                assert.equal(error.cause, denied);
                return true;
            },
        );
    } finally {
        mock.mock.restore();
    }
    assert.deepEqual(fs.readdirSync(storage.dataDir), []);
    assert.equal(fs.existsSync(path.join(projectRoot, '.pipeline-runtime')), false);
});

test('write probes are exclusive, private and cleaned up after a write error', (t) => {
    const projectRoot = fixture(t);
    const directory = path.join(projectRoot, 'probe');
    const originalOpen = fs.openSync;
    const opened: { file: string; flags: string | number; mode: fs.Mode | undefined }[] = [];
    const mockOpen = t.mock.method(fs, 'openSync', (file: fs.PathLike, flags: string | number, mode?: fs.Mode) => {
        opened.push({ file: String(file), flags, mode });
        return originalOpen(file, flags, mode);
    });
    const mockWrite = t.mock.method(fs, 'writeSync', () => {
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    });
    try {
        assert.throws(() => ensureWritableDirectory(directory), /disk full/);
    } finally {
        mockOpen.mock.restore();
        mockWrite.mock.restore();
    }
    assert.equal(opened.length, 1);
    assert.equal(opened[0]?.flags, 'wx');
    assert.equal(opened[0]?.mode, 0o600);
    assert.deepEqual(fs.readdirSync(directory), []);
});
