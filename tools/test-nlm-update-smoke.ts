import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commandInvocation, resolveExecutable } from '../src/infrastructure/runtime/runtime.ts';
import { projectRoot } from '../src/shared/project-root.ts';

/** Real uv/package contract in CI; only version/help probes, never authentication or notebook RPCs. */
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nlm-update ação '));
try {
    for (const name of ['package.json', 'pipeline.types.ts', 'update.ts', 'nlm.ts', 'mcp.ts']) {
        fs.copyFileSync(path.join(projectRoot, name), path.join(fixtureRoot, name));
    }
    fs.cpSync(path.join(projectRoot, 'src'), path.join(fixtureRoot, 'src'), {
        recursive: true,
        filter: () => true,
    });
    const environment: NodeJS.ProcessEnv = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !/^(?:NLM_|NOTEBOOKLM_|UV_|GIT_TOKEN$|NODE_OPTIONS$)/i.test(key)),
    );
    const dataDir = path.join(fixtureRoot, 'dados preservados');
    const profile = path.join(dataDir, 'profiles', 'default');
    fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
    const preserved = new Map([
        [path.join(profile, 'storage-mode.json'), JSON.stringify({ version: 1, mode: 'protected' })],
        [path.join(profile, 'credentials.enc'), 'smoke-placeholder-not-real-credentials'],
    ]);
    for (const [file, contents] of preserved) fs.writeFileSync(file, contents, { mode: 0o600 });
    environment.NLM_DATA_DIR = dataDir;
    environment.NOTEBOOKLM_MCP_CLI_PATH = dataDir;
    environment.PYTHONUTF8 = '1';
    environment.PYTHONIOENCODING = 'utf-8';
    const toolsDir = path.join(fixtureRoot, '.pipeline-tools');
    const pointer = path.join(toolsDir, 'nlm-active.json');
    const invoke = (executable: string, args: string[], success = true) => {
        const invocation = commandInvocation(executable, args);
        const result = spawnSync(invocation.executable, invocation.args, {
            ...invocation.options,
            cwd: fixtureRoot,
            env: environment,
            encoding: 'utf8',
            timeout: 300_000,
            maxBuffer: 4 * 1024 * 1024,
            windowsHide: true,
        });
        assert.ifError(result.error);
        if (success) assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
        else assert.notEqual(result.status, 0, 'A versão inexistente não deve ativar uma instalação.');
        return result;
    };
    const cli = (entry: string, args: string[], success = true) =>
        invoke(process.execPath, [path.join(fixtureRoot, entry), ...args], success);
    const release = (version: string): string => {
        const value: unknown = JSON.parse(fs.readFileSync(pointer, 'utf8'));
        assert(value !== null && typeof value === 'object');
        assert('schemaVersion' in value && value.schemaVersion === 1);
        assert('version' in value && value.version === version);
        assert('releaseId' in value && typeof value.releaseId === 'string');
        assert.match(value.releaseId, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i);
        return path.join(toolsDir, 'nlm-releases', value.releaseId);
    };
    const checkWrappers = (version: string): void => {
        assert(cli('nlm.ts', ['--version']).stdout.includes(`nlm version ${version}`));
        const mcp = cli('mcp.ts', ['--help']);
        assert.match(mcp.stdout, /^usage:.*notebooklm-mcp/im);
        assert.match(mcp.stdout, /--transport/);
        assert.match(mcp.stdout, /stdio/);
        assert.match(mcp.stdout, /--port/);
        assert.doesNotMatch(mcp.stdout, /\[(?:NLM|UPDATE|OK|AVISO)\]/, 'O wrapper MCP deve manter stdout limpo.');
    };

    const npm = resolveExecutable('npm', fixtureRoot);
    assert(npm, 'O npm precisa estar disponível no PATH do job.');
    invoke(npm, ['run', '--silent', 'update', '--', '--version', '0.16.9']);
    const previous = release('0.16.9');
    checkWrappers('0.16.9');
    cli('update.ts', ['--version', '0.18.2']);
    const current = release('0.18.2');
    assert.notEqual(current, previous);
    checkWrappers('0.18.2');

    // Entrypoints contain absolute interpreter paths: the previous environment must remain in place.
    const extension = process.platform === 'win32' ? '.exe' : '';
    assert(invoke(path.join(previous, 'bin', `nlm${extension}`), ['--version']).stdout.includes('nlm version 0.16.9'));
    assert.match(invoke(path.join(previous, 'bin', `notebooklm-mcp${extension}`), ['--help']).stdout, /--transport/);
    const activeContents = fs.readFileSync(pointer, 'utf8');
    cli('update.ts', ['--version', '9999.9999.9999'], false);
    assert.equal(fs.readFileSync(pointer, 'utf8'), activeContents, 'Uma instalação rejeitada não troca o ponteiro.');
    assert.equal(release('0.18.2'), current);
    checkWrappers('0.18.2');
    for (const [file, contents] of preserved) {
        assert.equal(fs.readFileSync(file, 'utf8'), contents, 'A atualização não modifica o perfil existente.');
    }
    console.log(
        `Update real: ${process.platform}; NLM/MCP 0.16.9 → 0.18.2, versão anterior preservada e falha sem trocar instalação ativa.`,
    );
} finally {
    fs.rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
