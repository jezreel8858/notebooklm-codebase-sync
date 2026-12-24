import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createCommandRunner } from '../src/infrastructure/runtime/command-runner.ts';
import { commandEnvironment, commandInvocation, resolveExecutable } from '../src/infrastructure/runtime/runtime.ts';

const windows = process.platform === 'win32';

function temporaryDirectory(t: TestContext): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nlm runtime ç & '));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    return directory;
}

function withEnvironment(t: TestContext, values: NodeJS.ProcessEnv): void {
    const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
    Object.assign(process.env, values);
    t.after(() => {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
}

function runner(
    baseDir: string,
    executable = process.execPath,
    signal = new AbortController().signal,
    onLog?: (text: string) => void,
) {
    const logs: string[] = [];
    const run = createCommandRunner({
        baseDir,
        executables: { git: executable, nlm: executable, codegraph: executable, repomix: executable },
        signal,
        isInterrupted: () => false,
        logRaw: (text) => {
            logs.push(text);
            onLog?.(text);
        },
        sanitizeLog: (text) => text,
        verbose: false,
    });
    return { run, logs };
}

test('nlm receives UTF-8 defaults and its profile/proxy/cert settings without Git credentials', async (t) => {
    const directory = temporaryDirectory(t);
    withEnvironment(t, {
        GIT_TOKEN: 'git-private-token',
        NLM_TOKEN: 'notebook-private-token',
        NLM_PROFILE: 'perfil-de-teste',
        HTTPS_PROXY: 'http://proxy.invalid:8080',
        SSL_CERT_FILE: path.join(directory, 'certificado.pem'),
        PYTHONUTF8: '0',
        PYTHONIOENCODING: 'cp1252',
        PYTHONUNBUFFERED: '0',
    });
    const script = path.join(directory, 'environment.cjs');
    fs.writeFileSync(
        script,
        `const keys = ['GIT_TOKEN', 'NLM_TOKEN', 'NLM_PROFILE', 'HTTPS_PROXY', 'SSL_CERT_FILE',
            'PYTHONUTF8', 'PYTHONIOENCODING', 'PYTHONUNBUFFERED'];
        process.stdout.write(JSON.stringify(Object.fromEntries(keys.map(key => [key, process.env[key] ?? null]))));`,
    );
    const { run } = runner(directory);
    const nlm = await run('nlm', [script], { quiet: true });
    assert.equal(nlm.code, 0);
    assert.deepEqual(JSON.parse(nlm.stdout), {
        GIT_TOKEN: null,
        NLM_TOKEN: 'notebook-private-token',
        NLM_PROFILE: 'perfil-de-teste',
        HTTPS_PROXY: 'http://proxy.invalid:8080',
        SSL_CERT_FILE: path.join(directory, 'certificado.pem'),
        PYTHONUTF8: '1',
        PYTHONIOENCODING: 'utf-8',
        PYTHONUNBUFFERED: '1',
    });
    for (const tool of ['git', 'codegraph', 'repomix', 'node']) {
        const environment = commandEnvironment(tool);
        assert.equal(environment.GIT_TOKEN, undefined);
        assert.equal(environment.NLM_TOKEN, undefined);
        assert.equal(environment.NLM_PROFILE, undefined);
        assert.equal(environment.PYTHONUTF8, undefined);
        assert.equal(environment.PYTHONIOENCODING, undefined);
        assert.equal(environment.PYTHONUNBUFFERED, undefined);
    }
    assert.equal(process.env.PYTHONUTF8, '0');
});

test('native commands preserve spaces, Unicode and shell metacharacters as literal arguments', async (t) => {
    const directory = temporaryDirectory(t);
    const script = path.join(directory, 'argumentos.cjs');
    fs.writeFileSync(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
    const args = [
        'texto com espaço',
        'ação 日本語',
        'a&b|c<d>e^f!g',
        '%PATH%',
        '$(echo should-not-execute)',
        '"quoted"',
        'line\nbreak',
        'C:\\pasta com espaço\\',
    ];
    const invocation = commandInvocation(process.execPath, [script, ...args]);
    assert.equal(invocation.executable, process.execPath);
    assert.deepEqual(invocation.args, [script, ...args]);
    assert.deepEqual(invocation.options, {});
    const result = await runner(directory).run('nlm', [script, ...args], { quiet: true });
    assert.equal(result.code, 0);
    assert.deepEqual(JSON.parse(result.stdout), args);
});

test('configured executable paths accept matching outer quotes without executing shell syntax', (t) => {
    const directory = temporaryDirectory(t);
    assert.equal(resolveExecutable(`"${process.execPath}"`, directory), process.execPath);
    assert.equal(resolveExecutable(`'${process.execPath}'`, directory), process.execPath);
    assert.equal(resolveExecutable(`"${process.execPath}" --help`, directory), null);
    assert.equal(resolveExecutable(`"${process.execPath}`, directory), null);
    assert.equal(resolveExecutable('$(echo nlm)', directory), null);
});

test('Windows resolves native, forward-slash and explicit Git Bash drive paths', { skip: !windows }, (t) => {
    const directory = temporaryDirectory(t);
    const forwardSlashes = process.execPath.replaceAll('\\', '/');
    const gitBashPath = forwardSlashes.replace(/^([a-z]):/i, '/$1');
    for (const executable of [process.execPath, forwardSlashes, gitBashPath, `"${gitBashPath}"`]) {
        assert.equal(resolveExecutable(executable, directory)?.toLowerCase(), process.execPath.toLowerCase());
    }
    assert.equal(resolveExecutable('/usr/bin/nonexistent-nlm.exe', directory), null);
    for (const extension of ['.exe', '.com']) {
        const executable = path.join(directory, `nlm${extension}`);
        const invocation = commandInvocation(executable, ['login', 'ação & x']);
        assert.equal(invocation.executable, executable);
        assert.deepEqual(invocation.args, ['login', 'ação & x']);
        assert.deepEqual(invocation.options, {});
    }
});

test('Windows child PATH overrides remain unambiguous across key casing', { skip: !windows }, (t) => {
    const directory = temporaryDirectory(t);
    const original = process.env.PATH;
    const environment = commandEnvironment('nlm', { Path: directory });
    assert.deepEqual(
        Object.keys(environment).filter((key) => key.toUpperCase() === 'PATH'),
        ['PATH'],
    );
    assert.equal(environment.PATH, directory);
    assert.equal(process.env.PATH, original);
    const removed = commandEnvironment('nlm', { pAtH: undefined });
    assert.equal(
        Object.keys(removed).some((key) => key.toUpperCase() === 'PATH'),
        false,
    );
});

test(
    'Windows batch launchers preserve supported arguments and disable delayed expansion',
    { skip: !windows },
    async (t) => {
        const directory = temporaryDirectory(t);
        fs.writeFileSync(
            path.join(directory, 'echo.cjs'),
            'process.stdout.write(JSON.stringify(process.argv.slice(2)));',
        );
        const args = ['texto com espaço', 'ação 日本語', 'a&b|c<d>e^f!g', 'literal!NLM_TEST_NODE!'];
        for (const extension of ['.cmd', '.bat']) {
            const executable = path.join(directory, `lançador & teste${extension}`);
            fs.writeFileSync(executable, '@echo off\r\n"%NLM_TEST_NODE%" "%~dp0echo.cjs" %*\r\n');
            const invocation = commandInvocation(executable, args);
            assert.match(invocation.executable, /cmd\.exe$/i);
            assert.deepEqual(invocation.args.slice(0, 4), ['/d', '/v:off', '/s', '/c']);
            assert.equal(invocation.options.windowsVerbatimArguments, true);
            const result = await runner(directory, executable).run('nlm', args, {
                quiet: true,
                env: { NLM_TEST_NODE: process.execPath },
            });
            assert.equal(result.code, 0, result.failure);
            assert.deepEqual(JSON.parse(result.stdout), args);
        }
    },
);

test('Windows batch launchers reject expansion and quoting bypasses before starting', { skip: !windows }, (t) => {
    const directory = temporaryDirectory(t);
    for (const extension of ['.cmd', '.bat']) {
        const executable = path.join(directory, `nlm${extension}`);
        for (const argument of ['%PATH%', '" & echo injected', 'line\rbreak', 'line\nbreak', '\0']) {
            assert.throws(() => commandInvocation(executable, [argument]), /Argumento incompatível/);
        }
    }
});

test('quiet failures retain sanitized stderr across chunks without logging stdout source bodies', async (t) => {
    const directory = temporaryDirectory(t);
    withEnvironment(t, { NLM_TOKEN: 'secret-split-between-stderr-chunks' });
    const script = path.join(directory, 'failure.cjs');
    fs.writeFileSync(
        script,
        `process.stdout.write(JSON.stringify({body: 'PRIVATE_SOURCE_BODY'}));
        process.stderr.write('UnicodeEncodeError: ação token=' + process.env.NLM_TOKEN.slice(0, 10));
        setTimeout(() => {
            process.stderr.write(process.env.NLM_TOKEN.slice(10) + '\\n');
            process.exitCode = 7;
        }, 25);`,
    );
    const { run, logs } = runner(directory);
    const result = await run('nlm', [script], { quiet: true });
    assert.equal(result.code, 7);
    assert.equal(result.notStarted, false);
    assert.deepEqual(JSON.parse(result.stdout), { body: 'PRIVATE_SOURCE_BODY' });
    assert.match(result.stderr ?? '', /UnicodeEncodeError: ação token=\*\*\*/);
    assert.match(result.failure ?? '', /terminou com código 7/);
    assert.match(logs.join(''), /UnicodeEncodeError/);
    assert.doesNotMatch(logs.join(''), /PRIVATE_SOURCE_BODY|secret-split-between-stderr-chunks/);
    assert.doesNotMatch(JSON.stringify(result.stderr), /secret-split-between-stderr-chunks/);
});

test('failure diagnostics are bounded after redaction and preserve the error tail', async (t) => {
    const directory = temporaryDirectory(t);
    const script = path.join(directory, 'long-error.cjs');
    fs.writeFileSync(
        script,
        `process.stderr.write('contexto '.repeat(1000) + '\\nRuntimeError: causa final\\n'); process.exitCode = 2;`,
    );
    const result = await runner(directory).run('nlm', [script], { quiet: true });
    assert.equal(result.code, 2);
    assert.ok((result.stderr?.length ?? 0) < 2100);
    assert.match(result.stderr ?? '', /RuntimeError: causa final/);
});

test('quiet diagnostics redact credentials supplied only in command environment overrides', async (t) => {
    const directory = temporaryDirectory(t);
    const script = path.join(directory, 'override-secret.cjs');
    fs.writeFileSync(script, 'process.stderr.write(`token=${process.env.NLM_TOKEN}`); process.exitCode = 1;');
    const { run, logs } = runner(directory);
    const result = await run('nlm', [script], {
        quiet: true,
        env: { NLM_TOKEN: 'secret-present-only-in-command-override' },
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr ?? '', /token=\*\*\*/);
    assert.doesNotMatch(
        JSON.stringify({ failure: result.failure, stderr: result.stderr, logs }),
        /secret-present-only-in-command-override/,
    );
});

test('oversized stderr is omitted instead of exposing a partially captured secret', async (t) => {
    const directory = temporaryDirectory(t);
    const script = path.join(directory, 'overflow.cjs');
    fs.writeFileSync(script, "process.stderr.write('sensitive-'.repeat(8000)); process.exitCode = 3;");
    const { run, logs } = runner(directory);
    const result = await run('nlm', [script], { quiet: true });
    assert.equal(result.code, 3);
    assert.match(result.stderr ?? '', /stderr excedeu 64 KiB/);
    assert.doesNotMatch(logs.join(''), /sensitive-/);
});

test('timeout identifies the actual cause and keeps a started process distinguishable from spawn failure', async (t) => {
    const directory = temporaryDirectory(t);
    const script = path.join(directory, 'timeout.cjs');
    fs.writeFileSync(script, 'setInterval(() => {}, 1000);');
    const { run, logs } = runner(directory);
    const result = await run('nlm', [script], { quiet: true, timeout: 1000 });
    assert.notEqual(result.code, 0);
    assert.equal(result.notStarted, false);
    assert.equal(result.timedOut, true);
    assert.notEqual(result.aborted, true);
    assert.match(result.failure ?? '', /tempo limite excedido \(1000 ms\)/);
    assert.match(logs.join(''), /tempo limite excedido/);
});

test('missing executables and an already aborted invocation are reported as not started', async (t) => {
    const directory = temporaryDirectory(t);
    const result = await runner(directory, path.join(directory, 'absent.exe')).run('nlm', ['login'], {
        quiet: true,
    });
    assert.equal(result.notStarted, true);
    assert.notEqual(result.code, 0);
    assert.match(result.failure ?? '', /executável não encontrado/);
    const controller = new AbortController();
    controller.abort();
    const interrupted = await runner(directory, process.execPath, controller.signal).run('nlm', ['--version']);
    assert.equal(interrupted.notStarted, true);
    assert.equal(interrupted.code, 130);
    assert.equal(interrupted.aborted, true);
    assert.notEqual(interrupted.timedOut, true);
});

test('NLM cancellation closes descendant streams before returning even when SIGTERM is ignored', async (t) => {
    const directory = temporaryDirectory(t);
    const script = path.join(directory, 'parent.cjs');
    const child = path.join(directory, 'child.cjs');
    fs.writeFileSync(
        child,
        'process.on("SIGTERM", () => {}); console.log("NLM_CHILD_READY"); setTimeout(() => process.exit(0), 8000);',
    );
    fs.writeFileSync(
        script,
        `require('node:child_process').spawn(process.execPath, [${JSON.stringify(child)}], { stdio: 'inherit' });
        process.on('SIGTERM', () => {});
        setTimeout(() => process.exit(0), 8000);`,
    );
    const launcher = path.join(directory, 'nlm.cmd');
    // Keep batch contents ASCII: CMD otherwise decodes literal Unicode paths using its active code page.
    if (windows) fs.writeFileSync(launcher, '@echo off\r\n"%NLM_FIXTURE_NODE%" %*\r\n');
    const controller = new AbortController();
    let abortedAt = 0;
    const { run } = runner(directory, windows ? launcher : process.execPath, controller.signal, (text) => {
        if (text.includes('NLM_CHILD_READY') && !controller.signal.aborted) {
            abortedAt = performance.now();
            controller.abort();
        }
    });
    const result = await run('nlm', [script], {
        timeout: 12000,
        ...(windows ? { env: { NLM_FIXTURE_NODE: process.execPath } } : {}),
    });
    assert(
        abortedAt > 0,
        ['the child must be running before cancellation', result.failure, result.stdout].filter(Boolean).join('\n'),
    );
    assert.equal(result.code, 130);
    assert.equal(result.aborted, true);
    assert.notEqual(result.timedOut, true);
    assert.equal(result.notStarted, false);
    assert(performance.now() - abortedAt < 6000, 'cancellation must not wait for the child natural exit');
});

test(
    'NLM cancellation kills descendants that close their streams before the launcher exits',
    { skip: windows },
    async (t) => {
        const directory = temporaryDirectory(t);
        const script = path.join(directory, 'launcher.cjs');
        const child = path.join(directory, 'detached-streams.cjs');
        const heartbeat = path.join(directory, 'heartbeat');
        const pidFile = path.join(directory, 'child.pid');
        fs.writeFileSync(
            child,
            `const fs = require('node:fs');
        process.on('SIGTERM', () => {});
        fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
        let ticks = 0;
        const tick = () => fs.writeFileSync(${JSON.stringify(heartbeat)}, String(++ticks));
        tick();
        setInterval(tick, 20);
        process.send('ready');
        setTimeout(() => process.exit(0), 8000);`,
        );
        fs.writeFileSync(
            script,
            `const child = require('node:child_process').spawn(process.execPath, [${JSON.stringify(child)}],
            { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
        child.on('message', () => console.log('NLM_CHILD_READY'));
        setTimeout(() => process.exit(0), 8000);`,
        );
        const controller = new AbortController();
        const { run } = runner(directory, process.execPath, controller.signal, (text) => {
            if (text.includes('NLM_CHILD_READY')) controller.abort();
        });
        try {
            const result = await run('nlm', [script], { timeout: 12000 });
            assert.equal(result.aborted, true);
            assert.equal(result.code, 130);
            const finalHeartbeat = fs.readFileSync(heartbeat, 'utf8');
            await delay(200);
            assert.equal(
                fs.readFileSync(heartbeat, 'utf8'),
                finalHeartbeat,
                'no descendant may keep running after return',
            );
        } finally {
            if (fs.existsSync(pidFile)) {
                try {
                    process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL');
                } catch {
                    // The successful path has already terminated the child.
                }
            }
        }
    },
);

test('successful quiet commands keep JSON stdout intact and do not publish stderr warnings', async (t) => {
    const directory = temporaryDirectory(t);
    const script = path.join(directory, 'success.cjs');
    fs.writeFileSync(script, `process.stdout.write('{"ok":true}'); process.stderr.write('quiet warning');`);
    const { run, logs } = runner(directory);
    const result = await run('nlm', [script], { quiet: true });
    assert.equal(result.code, 0);
    assert.equal(result.stdout, '{"ok":true}');
    assert.equal(result.stderr, undefined);
    assert.equal(result.failure, undefined);
    assert.doesNotMatch(logs.join(''), /quiet warning|"ok"/);
});
