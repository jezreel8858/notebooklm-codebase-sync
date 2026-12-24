import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { commandEnvironment } from '../src/infrastructure/runtime/runtime.ts';
import { projectRoot } from '../src/shared/project-root.ts';

interface Capture {
    tool: string;
    args: string[];
    environment: Record<string, string | null>;
}

const windows = process.platform === 'win32';
const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

function fixture(t: TestContext, install = false) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nlm portable ação '));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const name of [
        'setup.ts',
        'nlm.ts',
        'package.json',
        'pipeline.types.ts',
        '.env.example',
        'pipeline.config.example.ts',
    ]) {
        fs.copyFileSync(path.join(projectRoot, name), path.join(root, name));
    }
    // Node 22's native cpSync path cannot copy a Unicode Windows destination.
    fs.cpSync(path.join(projectRoot, 'src'), path.join(root, 'src'), { recursive: true, filter: () => true });
    const script = path.join(root, 'fake-tools.cjs');
    fs.writeFileSync(
        script,
        String.raw`
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const [tool, ...args] = process.argv.slice(2);
const keys = ['NOTEBOOKLM_MCP_CLI_PATH', 'NLM_AUTH_STORAGE', 'TEMP', 'TMP', 'TMPDIR', 'XDG_CACHE_HOME',
    'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'UV_TOOL_DIR', 'UV_TOOL_BIN_DIR', 'UV_CACHE_DIR',
    'UV_PYTHON_INSTALL_DIR', 'npm_config_cache', 'NPM_CONFIG_CACHE'];
const environment = Object.fromEntries(keys.map(key => [key, process.env[key] ?? null]));
fs.appendFileSync(path.join(__dirname, 'events.jsonl'), JSON.stringify({ tool, args, environment }) + '\n');
const windows = process.platform === 'win32';
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
function installLauncher(directory, name) {
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, name + (windows ? '.cmd' : ''));
    const relative = path.relative(directory, __filename);
    const contents = windows
        ? '@echo off\r\n"' + process.execPath + '" "%~dp0' + relative + '" ' + name + ' %*\r\n'
        : '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(__filename) + ' ' + name + ' "$@"\n';
    fs.writeFileSync(file, contents, { mode: 0o700 });
}
if (tool === 'uv') {
    installLauncher(process.env.UV_TOOL_BIN_DIR, 'nlm');
} else if (tool === 'npm') {
    const prefix = args[args.indexOf('--prefix') + 1];
    const name = args.some(arg => arg.startsWith('@optave/codegraph@')) ? 'codegraph' : 'repomix';
    installLauncher(path.join(prefix, 'node_modules', '.bin'), name);
} else if (tool === 'nlm') {
    const root = process.env.NOTEBOOKLM_MCP_CLI_PATH;
    if (!root || !path.isAbsolute(root) || root.includes('$(')) throw new Error('Invalid storage path passed to CLI');
    fs.writeFileSync(path.join(root, 'fake-nlm-write'), 'writable');
    if (os.tmpdir() !== path.join(root, 'tmp')) throw new Error('Temporary directory escaped project storage');
    if (args[0] === 'source' && args[1] === 'list' && !args.includes('--help')) console.log('[]');
    else console.log('fixture version graph.db --json --file --db --user-config --notebook --confirm');
} else {
    console.log('fixture version graph.db --json --file --db --user-config --notebook --confirm');
}
`,
    );
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(binDir);
    const launcher = (name: string) => {
        const file = path.join(binDir, name + (windows ? '.cmd' : ''));
        const relative = path.relative(binDir, script);
        fs.writeFileSync(
            file,
            windows
                ? `@echo off\r\n"${process.execPath}" "%~dp0${relative}" ${name} %*\r\n`
                : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} ${name} "$@"\n`,
            { mode: 0o700 },
        );
        return file;
    };
    const nlm = install ? 'nlm' : launcher('nlm');
    launcher('npm');
    launcher('uv');
    const config = {
        baseDir: path.join(root, 'external base'),
        defaults: { enableCodegraph: install, enableRepomix: install, enableUpload: true, notebookId: 'fixture' },
        runtime: { binaries: { git: launcher('git'), nlm, codegraph: 'codegraph', repomix: 'repomix' } },
        profiles: { springboot: {} },
        groups: [{ id: 'fixture', repos: ['https://example.invalid/fixture.git'] }],
    };
    const configPath = path.join(root, 'pipeline.config.ts');
    fs.writeFileSync(configPath, `export default ${JSON.stringify(config)};\n`);
    const envPath = path.join(root, '.env');
    fs.writeFileSync(
        envPath,
        'NOTEBOOKLM_MCP_CLI_PATH=\'$(cygpath -w "$LOCALAPPDATA")/notebooklm-cli\'\nNLM_AUTH_STORAGE=file\n',
    );
    const blocked = path.join(root, 'blocked system profile');
    fs.writeFileSync(blocked, 'corporate profile is unavailable for writes');
    const env: NodeJS.ProcessEnv = Object.fromEntries(
        Object.entries(process.env).filter(
            ([key]) =>
                !/^(?:NLM_|NOTEBOOKLM_|UV_|XDG_|HOME$|USERPROFILE$|LOCALAPPDATA$|APPDATA$|TEMP$|TMP$|TMPDIR$|PATH$|NPM_CONFIG_CACHE$|NODE_OPTIONS$|NODE_COMPILE_CACHE$)/i.test(
                    key,
                ),
        ),
    );
    Object.assign(env, {
        HOME: blocked,
        USERPROFILE: blocked,
        LOCALAPPDATA: blocked,
        APPDATA: blocked,
        TEMP: blocked,
        TMP: blocked,
        TMPDIR: blocked,
        PATH: binDir,
        NPM_CONFIG_CACHE: path.join(blocked, 'old-npm-cache'),
    });
    fs.writeFileSync(
        path.join(root, 'runner.ts'),
        `
import { createCommandRunner } from './src/infrastructure/runtime/command-runner.ts';
import { resolvePipelineExecutable } from './src/infrastructure/runtime/runtime.ts';
import { projectRoot } from './src/shared/project-root.ts';
import { loadEnvFile } from './src/infrastructure/config/environment.ts';
loadEnvFile(projectRoot + '/.env');
const run = createCommandRunner({
    baseDir: projectRoot,
    executables: { git: null, nlm: resolvePipelineExecutable('nlm', ${JSON.stringify(nlm)}, projectRoot), codegraph: null, repomix: null },
    signal: new AbortController().signal, isInterrupted: () => false,
    logRaw: text => process.stderr.write(text), sanitizeLog: text => text, verbose: false,
});
if (process.argv.includes('--construct-only')) console.log('{"ready":true}');
else console.log(JSON.stringify(await run('nlm', ['source', 'list', 'fixture', '--json'], { quiet: true })));
`,
    );
    const invoke = (file: string, args: string[] = []) =>
        spawnSync(process.execPath, [path.join(root, file), ...args], {
            cwd: path.dirname(root),
            env,
            encoding: 'utf8',
            timeout: 30000,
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
    return {
        root,
        blocked,
        configPath,
        envPath,
        env,
        invoke,
        captures,
        dataDir: path.join(root, '.pipeline-runtime', 'notebooklm'),
    };
}

test('doctor, login, manual CLI and pipeline runner use one writable root without touching system profiles', (t) => {
    const f = fixture(t);
    for (const [file, args] of [
        ['setup.ts', ['doctor']],
        ['setup.ts', ['install', '--login']],
        ['nlm.ts', ['--version']],
        ['nlm.ts', ['login']],
    ] as const) {
        const result = f.invoke(file, [...args]);
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.match(result.stderr, /expressão de shell/);
        assert(result.stderr.includes(f.dataDir));
    }
    const json = f.invoke('nlm.ts', ['source', 'list', 'fixture', '--json']);
    assert.ifError(json.error);
    assert.equal(json.status, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout), []);
    const command = f.invoke('runner.ts');
    assert.ifError(command.error);
    assert.equal(command.status, 0, command.stderr);
    assert.deepEqual(JSON.parse(JSON.parse(command.stdout).stdout), []);
    const captured = f.captures().filter((record) => record.tool === 'nlm');
    assert(captured.length >= 8);
    for (const record of captured) {
        assert.equal(record.environment.NOTEBOOKLM_MCP_CLI_PATH, f.dataDir);
        for (const key of ['TEMP', 'TMP', 'TMPDIR']) assert.equal(record.environment[key], path.join(f.dataDir, 'tmp'));
        assert.equal(record.environment.XDG_CACHE_HOME, path.join(f.dataDir, 'cache'));
        assert.equal(record.environment.NLM_AUTH_STORAGE, 'file');
        for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'])
            assert.equal(record.environment[key], f.blocked);
    }
    assert.equal(fs.readFileSync(f.blocked, 'utf8'), 'corporate profile is unavailable for writes');
});

test('unwritable canonical storage fails before probes, installers or upload subprocess creation', (t) => {
    const f = fixture(t);
    fs.appendFileSync(f.envPath, `NLM_DATA_DIR='${f.blocked}'\n`);
    for (const [file, args] of [
        ['setup.ts', ['doctor']],
        ['setup.ts', ['install']],
        ['nlm.ts', ['login']],
    ] as const) {
        const result = f.invoke(file, [...args]);
        assert.ifError(result.error);
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.match(result.stderr, /NLM_DATA_DIR/);
        assert.match(result.stderr, /indisponível para escrita/);
    }
    const command = f.invoke('runner.ts');
    assert.ifError(command.error);
    const result = JSON.parse(command.stdout);
    assert.equal(result.notStarted, true);
    assert.equal(result.code, 1);
    assert.equal(f.captures().length, 0);
    assert.equal(fs.existsSync(f.dataDir), false);
});

test('local-only doctor, pipeline validation and unused command runner do not prepare NLM storage', (t) => {
    const f = fixture(t);
    fs.appendFileSync(f.envPath, `NLM_DATA_DIR='${f.blocked}'\n`);
    for (const [file, args] of [
        ['setup.ts', ['doctor', '--local-only']],
        ['runner.ts', ['--construct-only']],
    ] as const) {
        const result = f.invoke(file, [...args]);
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stdout + result.stderr);
    }
    const validated = spawnSync(
        process.execPath,
        [path.join(projectRoot, 'pipeline.ts'), '--config', f.configPath, '--env', f.envPath, '--validate-only'],
        {
            env: f.env,
            encoding: 'utf8',
            timeout: 30000,
            windowsHide: true,
        },
    );
    assert.ifError(validated.error);
    assert.equal(validated.status, 0, validated.stdout + validated.stderr);
    assert.equal(fs.existsSync(f.dataDir), false);
    assert(!f.captures().some((record) => record.tool === 'nlm'));
});

test('managed installers keep uv, Python, npm caches and temporary files inside the project', (t) => {
    const f = fixture(t, true);
    const result = f.invoke('setup.ts', ['install']);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const installs = f.captures().filter((record) => record.tool === 'uv' || record.tool === 'npm');
    assert.equal(installs.length, 3);
    const toolsRoot = path.join(f.root, '.pipeline-tools');
    for (const record of installs) {
        for (const key of ['TEMP', 'TMP', 'TMPDIR']) assert.equal(record.environment[key], path.join(toolsRoot, 'tmp'));
        assert.equal(record.environment.HOME, f.blocked);
        if (record.tool === 'uv') {
            assert.equal(record.environment.UV_CACHE_DIR, path.join(toolsRoot, 'cache', 'uv'));
            assert.equal(record.environment.UV_PYTHON_INSTALL_DIR, path.join(toolsRoot, 'python'));
            assert.equal(record.environment.UV_TOOL_DIR, path.join(toolsRoot, 'uv'));
            assert.equal(record.environment.UV_TOOL_BIN_DIR, path.join(toolsRoot, 'bin'));
        } else {
            assert.equal(record.environment.npm_config_cache, path.join(toolsRoot, 'cache', 'npm'));
            if (!windows) assert.equal(record.environment.NPM_CONFIG_CACHE, null);
        }
    }
    assert.equal(fs.readFileSync(f.blocked, 'utf8'), 'corporate profile is unavailable for writes');
});

test('Windows child storage variables do not retain conflicting case variants', { skip: !windows }, () => {
    const directory = path.join(os.tmpdir(), 'nlm storage environment');
    const environment = commandEnvironment('nlm', {
        NLM_DATA_DIR: directory,
        notebooklm_mcp_cli_path: '$(cygpath bad)',
        temp: 'C:/blocked',
        Tmp: 'C:/blocked',
        tmpdir: 'C:/blocked',
        xdg_cache_home: 'C:/blocked',
        NLM_AUTH_STORAGE: 'protected',
        nlm_auth_storage: '',
    });
    for (const key of ['NOTEBOOKLM_MCP_CLI_PATH', 'TEMP', 'TMP', 'TMPDIR', 'XDG_CACHE_HOME']) {
        assert.deepEqual(
            Object.keys(environment).filter((name) => name.toUpperCase() === key),
            [key],
        );
        assert(environment[key]?.startsWith(directory));
    }
    assert.equal(
        Object.keys(environment).some((name) => name.toUpperCase() === 'NLM_AUTH_STORAGE'),
        false,
    );
});
