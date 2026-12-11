import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createProjectProcessor } from '../src/application/pipeline/project.ts';
import { loadPipelineConfig } from '../src/infrastructure/config/config.ts';
import { notebookClient } from '../src/infrastructure/notebooklm/client.ts';
import { createStateRepository } from '../src/infrastructure/persistence/state-repository.ts';
import {
    createCommandRunner,
    type CommandOptions,
    type ProcessRunner,
} from '../src/infrastructure/runtime/command-runner.ts';
import {
    commandEnvironment,
    gitAuthEnvironment,
    gitBrowserAuthRequested,
    gitCommandTimeout,
} from '../src/infrastructure/runtime/runtime.ts';
import { parseCliArgs } from '../src/presentation/cli/arguments.ts';
import { createKeyedMutex, createSemaphore } from '../src/shared/concurrency.ts';

test('Git preserves GCM browser preferences without leaking credentials to other tools', (t) => {
    const env = {
        GCM_GITHUB_AUTHMODES: 'browser',
        GCM_INTERACTIVE: 'true',
        GCM_GUI_PROMPT: 'true',
        GCM_GITHUB_CLIENTSECRET: 'fixture-secret',
        GIT_TOKEN: 'fixture-token',
    };
    const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    t.after(() => {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    const git = commandEnvironment('git');
    assert.equal(git.GCM_GITHUB_AUTHMODES, 'browser');
    assert.equal(git.GCM_INTERACTIVE, 'true');
    assert.equal(git.GCM_GUI_PROMPT, 'true');
    assert.equal(git.GCM_GITHUB_CLIENTSECRET, undefined);
    assert.equal(git.GIT_TOKEN, undefined);
    assert.equal(commandEnvironment('repomix').GCM_GITHUB_AUTHMODES, undefined);
    assert.equal(commandEnvironment('nlm').GCM_GITHUB_AUTHMODES, undefined);
    assert.deepEqual(gitAuthEnvironment('https://github.com/example/repo.git', false), {});
    assert.equal(gitAuthEnvironment('https://github.com/example/repo.git', true).GIT_CONFIG_COUNT, '2');
    assert.equal(gitBrowserAuthRequested(), true);
    assert.equal(gitBrowserAuthRequested({ GCM_GITHUB_AUTHMODES: 'device,pat' }), false);
    assert.equal(gitBrowserAuthRequested({ GCM_GITHUB_AUTHMODES: 'oauth' }), true);
});

test('Git deadlines are bounded and reject invalid configuration', () => {
    assert.equal(gitCommandTimeout({}), 300_000);
    assert.equal(gitCommandTimeout({ GIT_TIMEOUT_MS: '12345' }), 12_345);
    for (const invalid of ['0', '-1', '1.5', 'abc', '', '1800001']) {
        assert.throws(() => gitCommandTimeout({ GIT_TIMEOUT_MS: invalid }), /GIT_TIMEOUT_MS/);
    }
});

test('Git timeout terminates a subprocess with a descendant sharing its pipes and allows further commands', {
    timeout: 15_000,
}, async () => {
    const signal = new AbortController().signal;
    const run = createCommandRunner({
        baseDir: process.cwd(),
        executables: { git: process.execPath, nlm: null, codegraph: null, repomix: null },
        signal,
        isInterrupted: () => false,
        logRaw: () => {},
        sanitizeLog: (value) => value,
        verbose: false,
        gitTimeoutMs: 1_500,
    });
    const result = await run(
        'git',
        [
            '-e',
            "require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'inherit'}); setInterval(() => {}, 1000)",
        ],
        { quiet: true },
    );
    assert.equal(result.timedOut, true);
    assert.notEqual(result.code, 0);
    assert.match(result.failure ?? '', /tempo limite excedido \(1500 ms\)/);
    const next = await run('git', ['-e', "console.log('ok')"], { quiet: true, timeout: 5_000 });
    assert.equal(next.code, 0);
    assert.equal(next.stdout.trim(), 'ok');
});

test('explicit browser mode serializes HTTPS Git tasks but other modes keep parallel workers', async (t) => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-gcm-'));
    const previous = process.env.GCM_GITHUB_AUTHMODES;
    t.after(() => {
        if (previous === undefined) delete process.env.GCM_GITHUB_AUTHMODES;
        else process.env.GCM_GITHUB_AUTHMODES = previous;
        fs.rmSync(baseDir, { recursive: true, force: true });
    });
    const configPath = path.join(baseDir, 'config.json');
    fs.writeFileSync(
        configPath,
        JSON.stringify({
            baseDir,
            defaults: {
                enableCodegraph: false,
                enableRepomix: false,
                enableUpload: false,
                gitAuthFromEnv: false,
            },
            profiles: { springboot: {} },
            groups: [
                {
                    id: 'test',
                    repos: ['https://github.com/example/one.git', 'https://github.com/example/two.git'],
                },
            ],
        }),
    );
    const cli = parseCliArgs(['--config', configPath, '--dry-run', '--concurrency', '2']);
    const { config, tasks } = await loadPipelineConfig(configPath, cli);
    assert.equal(tasks.length, 2);

    for (const [mode, expected] of [
        ['browser', 1],
        ['device', 2],
    ] as const) {
        process.env.GCM_GITHUB_AUTHMODES = mode;
        let active = 0;
        let maximum = 0;
        const runCmd = (async (tool: string, args: string[], options?: CommandOptions) => {
            assert.equal(tool, 'git');
            assert.equal(args[0], 'clone');
            assert.deepEqual(options?.env, {});
            active++;
            maximum = Math.max(maximum, active);
            await delay(30);
            active--;
            return {
                code: 128,
                stdout: options?.binary ? Buffer.alloc(0) : '',
                notStarted: false,
                failure: 'Authentication failed',
            };
        }) as ProcessRunner;
        const logs: string[] = [];
        const processTask = createProjectProcessor({
            config,
            cli,
            runCmd,
            log: (message) => logs.push(message),
            readProfile: () => ({}),
            repository: createStateRepository(config.runtime.stateFile),
            notebookPublishMutex: createKeyedMutex(),
            uploadLimiter: createSemaphore(1),
            client: notebookClient(async () => {
                throw new Error('Unexpected NotebookLM call');
            }),
            signal: new AbortController().signal,
            isInterrupted: () => false,
            executables: { git: 'git', nlm: null, codegraph: null, repomix: null },
            generator: 'fixture',
        });
        const results = await Promise.all(tasks.map((task, index) => processTask(task, index + 1, tasks.length)));
        assert.equal(maximum, expected);
        assert.ok(results.every((result) => 'status' in result && result.status === 'ERRO_GIT'));
        assert.equal(logs.filter((line) => line.includes('Authentication failed')).length, 2);
    }
});
