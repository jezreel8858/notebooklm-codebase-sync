import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { createDiagnosticSanitizer, formatProcessFailure } from '../src/infrastructure/runtime/process-diagnostics.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import { loadEnvFile } from '../src/infrastructure/config/environment.ts';

test('NLM storage paths and modes remain visible while actual credentials stay redacted', (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nlm-storage-diagnostic-'));
    const previous = process.env.NLM_AUTH_STORAGE;
    t.after(() => {
        fs.rmSync(directory, { recursive: true, force: true });
        if (previous === undefined) delete process.env.NLM_AUTH_STORAGE;
        else process.env.NLM_AUTH_STORAGE = previous;
    });
    const envFile = path.join(directory, '.env');
    fs.writeFileSync(envFile, 'NLM_AUTH_STORAGE=file\n');
    const loaded = loadEnvFile(envFile, { override: true });
    assert.deepEqual(loaded.secrets, []);
    const sanitize = createDiagnosticSanitizer(loaded.secrets, {
        NLM_AUTH_STORAGE: 'file',
        NLM_DATA_DIR: '/project/runtime',
        NOTEBOOKLM_MCP_CLI_PATH: '/project/runtime',
        NLM_TOKEN: 'private-auth-cookie',
    });
    assert.equal(
        sanitize('mode=file dir=/project/runtime cookie=private-auth-cookie'),
        'mode=file dir=/project/runtime cookie=***',
    );
});

test('process diagnostics distinguish timeout, launch failure, signal and exit without exposing stdout by default', () => {
    assert.match(
        formatProcessFailure(
            'nlm --version',
            { error: Object.assign(new Error('expired'), { code: 'ETIMEDOUT' }) },
            { timeoutMs: 60000 },
        ),
        /nlm --version.*tempo limite excedido \(60000 ms\)/,
    );
    assert.match(
        formatProcessFailure('nlm --version', { error: Object.assign(new Error('missing'), { code: 'ENOENT' }) }),
        /executável não encontrado/,
    );
    assert.match(
        formatProcessFailure('nlm --version', { error: Object.assign(new Error('denied'), { code: 'EACCES' }) }),
        /não foi possível iniciar.*denied/,
    );
    assert.match(formatProcessFailure('nlm --version', { signal: 'SIGTERM' }), /sinal SIGTERM/);
    const result = { status: 7, stdout: 'captured probe output' };
    assert.equal(formatProcessFailure('nlm source get', result), 'comando "nlm source get": terminou com código 7');
    assert.match(formatProcessFailure('nlm --help', result, { includeStdout: true }), /captured probe output/);
    assert.doesNotMatch(
        formatProcessFailure('nlm --help', { ...result, stderr: 'preferred stderr' }, { includeStdout: true }),
        /captured probe output/,
    );
});

test('diagnostics sanitize credentials before truncation and retain a bounded traceback tail', () => {
    const dotenvSecret = 'dotenv-only-password';
    const shortSecret = 'xy';
    const env = {
        NLM_TOKEN: 'nlm-token-private',
        NOTEBOOKLM_PROFILE: 'private-profile-value',
        OTHER_AUTH: 'other-auth-private',
    };
    const sanitize = createDiagnosticSanitizer([dotenvSecret, shortSecret], env);
    const text = [
        '\u001b[31mtrace start\u001b[0m',
        ...Array.from({ length: 30 }, (_, index) => `frame ${index} ${'x'.repeat(160)}`),
        `${dotenvSecret} ${env.NLM_TOKEN} ${env.NOTEBOOKLM_PROFILE} ${env.OTHER_AUTH} ${shortSecret}`,
        'https://user:pass@example.invalid Authorization: Bearer unknown-bearer-token',
        'UnicodeEncodeError: useful final diagnostic',
    ].join('\n');
    const result = formatProcessFailure('nlm source add --help', { status: 1, stderr: text }, { sanitize });
    assert.match(result, /saída truncada/);
    assert.match(result, /UnicodeEncodeError: useful final diagnostic/);
    assert.ok(result.length < 2200);
    for (const secret of [dotenvSecret, ...Object.values(env), 'user:pass', 'unknown-bearer-token', '\u001b']) {
        assert.ok(!result.includes(secret), `unexpected diagnostic content: ${secret}`);
    }
});

interface ToolSettings {
    fail?: boolean;
    delay?: boolean;
    loginExit?: number;
}

function fixture(t: TestContext) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nlm doctor fixture '));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    for (const name of [
        'setup.ts',
        'package.json',
        '.env.example',
        'pipeline.config.example.ts',
        'pipeline.types.ts',
        'src',
    ]) {
        fs.cpSync(path.join(projectRoot, name), path.join(directory, name), { recursive: true });
    }
    const script = path.join(directory, 'fake tool.cjs');
    fs.writeFileSync(
        script,
        String.raw`
const fs = require('node:fs');
const path = require('node:path');
const [tool, ...args] = process.argv.slice(2);
const settings = JSON.parse(fs.readFileSync(path.join(__dirname, 'settings.json'), 'utf8'));
fs.appendFileSync(path.join(__dirname, 'events'), tool + ' ' + args.join(' ') + '\n');
if (tool === 'nlm' && args[0] === 'login') {
    process.exitCode = settings.loginExit || 0;
} else if (tool === 'nlm' && settings.delay) {
    setTimeout(() => console.log('late result'), 1000);
} else if (tool === 'nlm' && settings.fail && args.join(' ') === 'source add --help') {
    console.error('Traceback: fixture dotenv-password-private ' + process.env.NLM_TOKEN + ' ' + process.env.NOTEBOOKLM_PROFILE);
    console.error('UnicodeEncodeError: fixture diagnostic');
    process.exitCode = 7;
} else {
    console.log('fixture version graph.db --json --file --db --user-config --notebook --confirm');
}
`,
    );
    const launch = (name: string) => {
        const executable = path.join(directory, name + (process.platform === 'win32' ? '.cmd' : ''));
        const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
        const contents =
            process.platform === 'win32'
                ? `@echo off\r\n"${process.execPath}" "${script}" ${name} %*\r\n`
                : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} ${name} "$@"\n`;
        fs.writeFileSync(executable, contents, { mode: 0o700 });
        return executable;
    };
    const config = {
        baseDir: directory,
        defaults: { enableCodegraph: false, enableRepomix: false, enableUpload: true, notebookId: 'fixture' },
        runtime: { binaries: { git: launch('git'), nlm: launch('nlm') } },
        profiles: {},
        groups: [{ id: 'fixture', repos: ['https://example.invalid/fixture.git'] }],
    };
    fs.writeFileSync(path.join(directory, 'pipeline.config.ts'), `export default ${JSON.stringify(config)};`);
    fs.writeFileSync(path.join(directory, '.env'), 'DIAGNOSTIC_PASSWORD=dotenv-password-private\n');
    const settingsFile = path.join(directory, 'settings.json');
    fs.writeFileSync(settingsFile, '{}');
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        NLM_TOKEN: 'nlm-private-token',
        NOTEBOOKLM_PROFILE: 'private-profile',
    };
    delete env.DIAGNOSTIC_PASSWORD;
    const invoke = (...args: string[]) =>
        spawnSync(process.execPath, [path.join(directory, 'setup.ts'), ...args], {
            env,
            encoding: 'utf8',
            timeout: 30000,
            windowsHide: true,
        });
    return {
        root: directory,
        invoke,
        configure: (settings: ToolSettings) => fs.writeFileSync(settingsFile, JSON.stringify(settings)),
        events: () => fs.readFileSync(path.join(directory, 'events'), 'utf8'),
    };
}

test('setup preserves an activated release when its probe fails and directs repair to update', (t) => {
    const f = fixture(t);
    const configFile = path.join(f.root, 'pipeline.config.ts');
    const source = fs.readFileSync(configFile, 'utf8');
    const config = JSON.parse(source.slice('export default '.length, -1)) as {
        runtime: { binaries: { nlm: string } };
    };
    const tools = path.join(f.root, '.pipeline-tools');
    const releaseId = '00000000-0000-4000-8000-000000000001';
    const bin = path.join(tools, 'nlm-releases', releaseId, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    const extension = process.platform === 'win32' ? '.cmd' : '';
    for (const name of ['nlm', 'notebooklm-mcp']) {
        const target = path.join(bin, name + extension);
        fs.copyFileSync(config.runtime.binaries.nlm, target);
        fs.chmodSync(target, 0o700);
    }
    config.runtime.binaries.nlm = 'nlm';
    fs.writeFileSync(configFile, `export default ${JSON.stringify(config)};`);
    const manifest = path.join(tools, 'nlm-active.json');
    const contents = JSON.stringify({ schemaVersion: 1, releaseId, version: '0.18.2' });
    fs.writeFileSync(manifest, contents);
    f.configure({ fail: true });
    const result = f.invoke('install');
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /npm run update para reparar/);
    assert.doesNotMatch(result.stdout, /\[INSTALAÇÃO\]/);
    assert.doesNotMatch(f.events(), /login|install/);
    assert.equal(fs.readFileSync(manifest, 'utf8'), contents);
});

test('doctor identifies the failing subcommand, redacts project/env credentials and never logs in or replaces a binary', (t) => {
    const f = fixture(t);
    f.configure({ fail: true });
    const result = f.invoke('doctor');
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /nlm source add --help/);
    assert.match(result.stderr, /código 7/);
    assert.match(result.stderr, /UnicodeEncodeError: fixture diagnostic/);
    assert.match(result.stderr, /npm run nlm -- --version/);
    for (const value of ['dotenv-password-private', 'nlm-private-token', 'private-profile']) {
        assert.ok(!result.stderr.includes(value), `unmasked ${value}`);
    }
    assert.doesNotMatch(f.events(), /login|install/);
    assert.equal(
        f
            .events()
            .split('\n')
            .filter((line) => line === 'nlm --version').length,
        1,
    );
});

test('doctor enforces an explicit short timeout and provides a bounded recovery command', (t) => {
    const f = fixture(t);
    f.configure({ delay: true });
    const result = f.invoke('doctor', '--probe-timeout-ms', '1');
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /nlm --version.*tempo limite excedido \(1 ms\)/);
    assert.match(result.stderr, /npm run doctor -- --probe-timeout-ms 120000/);
});

test('doctor and setup accept valid probes and preserve explicit login compatibility', (t) => {
    const f = fixture(t);
    for (const args of [['doctor'], ['install'], ['install', '--login']]) {
        const result = f.invoke(...args);
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stdout + result.stderr);
        if (args.length === 1 && args[0] === 'install') assert.match(result.stdout, /npm run nlm -- login/);
    }
    assert.equal(
        f
            .events()
            .split('\n')
            .filter((line) => line === 'nlm login').length,
        1,
    );
    f.configure({ loginExit: 9 });
    const result = f.invoke('install', '--login');
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /nlm login.*código 9/);
});

test('setup rejects invalid probe timeout values before executing tools', (t) => {
    const f = fixture(t);
    for (const value of ['0', '-1', '1.5', '600001', 'Infinity', 'abc']) {
        const result = f.invoke('doctor', `--probe-timeout-ms=${value}`);
        assert.ifError(result.error);
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.match(result.stderr, /inteiro entre 1 e 600000/);
        assert.doesNotMatch(result.stdout, /\[OK\]/);
    }
});
