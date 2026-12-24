import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_NLM_READ_POLICY } from '../src/domain/nlm.ts';
import type { NlmReadPolicy } from '../src/domain/nlm.ts';
import type { CommandResult } from '../src/domain/ports.ts';
import { notebookClient } from '../src/infrastructure/notebooklm/client.ts';
import { createNlmCommandRunner } from '../src/infrastructure/notebooklm/resilient-runner.ts';

const SUCCESS: CommandResult = { code: 0, stdout: '[]' };
const TIMEOUT: CommandResult = { code: 1, stdout: '', timedOut: true, notStarted: false };
const SMALL_POLICY: NlmReadPolicy = {
    readTimeoutMs: 100,
    readMaxAttempts: 3,
    readRetryDelayMs: 10,
    readRetryMaxDelayMs: 25,
    readTotalTimeoutMs: 360,
};

function fixture(
    results: Array<CommandResult | ((timeoutMs: number) => CommandResult | Promise<CommandResult>)>,
    policy = SMALL_POLICY,
    signal?: AbortSignal,
) {
    let clock = 0;
    let current = 0;
    let active = 0;
    let maxActive = 0;
    const calls: Array<{ args: string[]; timeoutMs: number }> = [];
    const waits: number[] = [];
    const logs: string[] = [];
    const runner = createNlmCommandRunner({
        policy,
        signal,
        now: () => clock,
        random: () => 1,
        wait: async (milliseconds, _value, options) => {
            options?.signal?.throwIfAborted();
            waits.push(milliseconds);
            clock += milliseconds;
        },
        log: (message) => logs.push(message),
        run: async (args, timeoutMs) => {
            calls.push({ args: [...args], timeoutMs });
            active++;
            maxActive = Math.max(maxActive, active);
            try {
                const next = results[current++];
                assert(next, 'Unexpected extra command attempt');
                return typeof next === 'function' ? await next(timeoutMs) : next;
            } finally {
                active--;
            }
        },
    });
    return {
        runner,
        calls,
        waits,
        logs,
        advance: (milliseconds: number) => {
            clock += milliseconds;
        },
        clock: () => clock,
        maxActive: () => maxActive,
    };
}

test('read retries preserve args and use explicit defaults without overlapping attempts', async () => {
    const f = fixture([TIMEOUT, TIMEOUT, SUCCESS], DEFAULT_NLM_READ_POLICY);
    const args = ['source', 'list', 'notebook', '--json'];
    assert.equal(await f.runner(args), SUCCESS);
    assert.deepEqual(
        f.calls.map((call) => call.args),
        [args, args, args],
    );
    assert.deepEqual(
        f.calls.map((call) => call.timeoutMs),
        [120_000, 120_000, 120_000],
    );
    assert.deepEqual(f.waits, [1000, 2000]);
    assert.equal(f.maxActive(), 1);
    assert.match(f.logs[0]!, /tentativa 1\/3.*tempo limite.*1000 ms.*120000 ms/);
});

test('read total budget includes attempts and pauses and shortens the final process timeout', async () => {
    const f = fixture(
        [
            (timeout) => {
                f.advance(timeout);
                return TIMEOUT;
            },
            (timeout) => {
                f.advance(timeout);
                return TIMEOUT;
            },
            (timeout) => {
                f.advance(timeout - 1);
                return SUCCESS;
            },
        ],
        { ...SMALL_POLICY, readTotalTimeoutMs: 300 },
    );
    assert.equal(await f.runner(['source', 'get', 'source', '--json']), SUCCESS);
    assert.deepEqual(
        f.calls.map((call) => call.timeoutMs),
        [100, 100, 70],
    );
    assert.deepEqual(f.waits, [10, 20]);
    assert.equal(f.clock(), 299);
});

test('a polling read cannot extend the remaining indexing budget', async () => {
    const f = fixture([
        (timeout) => {
            f.advance(timeout);
            return TIMEOUT;
        },
    ]);
    await assert.rejects(notebookClient(f.runner).list('notebook', 40), /orçamento total/);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0]?.timeoutMs, 40);
    assert.equal(f.clock(), 40);
    assert.deepEqual(f.waits, []);
});

test('exhausted budgets never schedule another attempt or return a synthetic empty list', async () => {
    const f = fixture(
        [
            (timeout) => {
                f.advance(timeout);
                return TIMEOUT;
            },
        ],
        {
            ...SMALL_POLICY,
            readTotalTimeoutMs: 105,
        },
    );
    const result = await f.runner(['source', 'list', 'notebook', '--json']);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.waits, []);
    assert.notEqual(result.code, 0);
    assert.equal(result.timedOut, true);
    assert.equal(result.stdout, '');
    assert.match(result.failure!, /orçamento total.*1 tentativa/);
});

test('attempt caps and exponential jitter caps are bounded independently of the total budget', async () => {
    const f = fixture([TIMEOUT, TIMEOUT, TIMEOUT, TIMEOUT], {
        ...SMALL_POLICY,
        readMaxAttempts: 4,
        readTotalTimeoutMs: 1000,
    });
    const result = await f.runner(['source', 'get', 'source', '--json']);
    assert.equal(f.calls.length, 4);
    assert.deepEqual(f.waits, [10, 20, 25]);
    assert.match(result.failure!, /limite de 4 tentativa/);
    const noRetry = fixture([TIMEOUT], { ...SMALL_POLICY, readMaxAttempts: 1 });
    assert.notEqual((await noRetry.runner(['source', 'list', 'notebook', '--json'])).code, 0);
    assert.deepEqual(noRetry.waits, []);
});

test('read retries recognize documented transient CLI errors including JSON RPC code 8', async (t) => {
    const failures: Array<[string, CommandResult]> = [
        ['httpx read timeout', { code: 1, stdout: '', stderr: 'httpx.ReadTimeout' }],
        ['httpx connection failure', { code: 1, stdout: '', stderr: 'httpx.ConnectError: Connection reset' }],
        [
            'HTTP rate limit',
            { code: 1, stdout: '', stderr: "httpx.HTTPStatusError: Client error '429 Too Many Requests'" },
        ],
        [
            'HTTP service unavailable',
            { code: 1, stdout: '', stderr: "HTTPStatusError: Server error '503 Service Unavailable'" },
        ],
        [
            'RPC exhausted',
            { code: 1, stdout: JSON.stringify({ status: 'error', error: 'API error (code 8): RESOURCE_EXHAUSTED' }) },
        ],
        [
            'RPC displayable',
            { code: 1, stdout: JSON.stringify({ status: 'error', error: 'API error (code 8): UserDisplayableError' }) },
        ],
        [
            'rate limit default',
            {
                code: 1,
                stdout: JSON.stringify({
                    status: 'error',
                    error: 'Rate limit exceeded',
                    hint: 'Please wait a moment and try again.',
                }),
            },
        ],
        [
            'session verification transport',
            {
                code: 1,
                stdout: JSON.stringify({
                    status: 'error',
                    error: 'Could not reach NotebookLM while verifying the session.',
                    hint: 'Check your connection and retry; your saved credentials may still be valid.',
                }),
            },
        ],
    ];
    for (const [name, failure] of failures)
        await t.test(name, async () => {
            const f = fixture([failure, SUCCESS]);
            assert.equal(await f.runner(['source', 'list', 'notebook', '--json']), SUCCESS);
            assert.equal(f.calls.length, 2);
        });
});

test('authentication, permission, configuration, cancellation and unknown exits fail without retry', async (t) => {
    const failures: Array<[string, CommandResult]> = [
        [
            'JSON authentication before timeout',
            {
                ...TIMEOUT,
                stdout: JSON.stringify({ status: 'error', error: 'Authentication expired', hint: 'Run nlm login.' }),
            },
        ],
        ['HTTP401', { ...TIMEOUT, stderr: "HTTPStatusError: Client error '401 Unauthorized'" }],
        ['HTTP403', { ...TIMEOUT, stderr: 'HTTP 403: Forbidden' }],
        [
            'profile missing',
            {
                ...TIMEOUT,
                stdout: JSON.stringify({ status: 'error', error: "Profile 'default' not found. Run nlm login." }),
            },
        ],
        ['permission', { ...TIMEOUT, stderr: 'httpx.ConnectError: [Errno 13] Permission denied' }],
        ['certificate', { ...TIMEOUT, stderr: 'httpx.ConnectError: [SSL: CERTIFICATE_VERIFY_FAILED]' }],
        ['configuration', { ...TIMEOUT, stderr: 'ConfigurationError: invalid settings' }],
        ['spawn failure', { ...TIMEOUT, notStarted: true }],
        ['aborted flag', { ...TIMEOUT, aborted: true }],
        ['cancel exit', { ...TIMEOUT, code: 130 }],
        ['unknown exit', { code: 7, stdout: '', stderr: 'An unknown failure occurred' }],
        [
            'source body is not an error',
            { code: 1, stdout: JSON.stringify({ content: 'HTTP 503 Service Unavailable' }) },
        ],
    ];
    for (const [name, failure] of failures)
        await t.test(name, async () => {
            const f = fixture([failure]);
            assert.equal(await f.runner(['source', 'get', 'source', '--json']), failure);
            assert.equal(f.calls.length, 1);
            assert.deepEqual(f.waits, []);
        });
});

test('invalid JSON, invalid source shapes and missing content remain parser failures without retries', async (t) => {
    for (const [operation, stdout] of [
        ['list', 'not json'],
        ['list', '{}'],
        ['list', '{"status":"error","data":[]}'],
        ['list', '[{"id":"first","source_id":"second","title":"source"}]'],
        ['get', '{}'],
        ['get', '{"content":""}'],
    ]) {
        await t.test(`${operation}: ${stdout}`, async () => {
            const f = fixture([{ code: 0, stdout: stdout! }]);
            const client = notebookClient(f.runner);
            await assert.rejects(operation === 'list' ? client.list('notebook') : client.get('source'));
            assert.equal(f.calls.length, 1);
            assert.deepEqual(f.waits, []);
        });
    }
    const f = fixture([SUCCESS]);
    assert.deepEqual(await notebookClient(f.runner).list('notebook'), []);
    assert.equal(f.calls.length, 1);
});

test('notebook targets are explicit and invalid targets never start a command', async () => {
    const f = fixture([SUCCESS]);
    const client = notebookClient(f.runner);
    for (const notebook of ['', '   ', '--json', 'notebook\nother', '${NOTEBOOK_ID}']) {
        await assert.rejects(client.list(notebook), /notebookId inválido/);
        await assert.rejects(client.add(notebook, 'file.md'), /notebookId inválido/);
        await assert.rejects(client.rename(notebook, 'source', 'title'), /notebookId inválido/);
    }
    assert.equal(f.calls.length, 0);
    assert.deepEqual(await client.list('notebook alias'), []);
    assert.deepEqual(f.calls[0]?.args, ['source', 'list', 'notebook alias', '--json']);
});

test('empty NLM fulltext responses retry within the existing read policy', async () => {
    const empty: CommandResult = {
        code: 0,
        stdout: JSON.stringify({ title: 'source', content: '', char_count: 0 }),
    };
    const ready: CommandResult = { code: 0, stdout: JSON.stringify({ content: 'indexed source', char_count: 14 }) };
    const recovered = fixture([empty, ready]);
    assert.equal(await notebookClient(recovered.runner).get('source'), 'indexed source');
    assert.deepEqual(recovered.waits, [10]);
    assert.match(recovered.logs.join(), /conteúdo remoto vazio/);

    const exhausted = fixture([empty, empty, empty]);
    await assert.rejects(notebookClient(exhausted.runner).get('source'), /conteúdo remoto vazio/);
    assert.equal(exhausted.calls.length, 3);
    assert.deepEqual(exhausted.waits, [10, 20]);
});

test('a direct probe distinguishes unobservable fulltext from present metadata without empty retries', async () => {
    const empty: CommandResult = {
        code: 0,
        stdout: JSON.stringify({ title: '', content: '', source_type: '', char_count: 0 }),
    };
    const present: CommandResult = {
        code: 0,
        stdout: JSON.stringify({ title: 'source', content: '', source_type: 'Markdown', char_count: 0 }),
    };
    const f = fixture([empty, present, { code: 0, stdout: '{}' }]);
    const client = notebookClient(f.runner);
    assert.equal(await client.probe('missing', 100), 'unobservable');
    assert.equal(await client.probe('present', 100), 'present');
    await assert.rejects(client.probe('invalid', 100), /conferência de fonte inválida/);
    assert.equal(f.calls.length, 3);
    assert.deepEqual(f.waits, []);
    assert(f.calls.every(({ timeoutMs }) => timeoutMs === 100));
});

test('mutating commands retain one-shot outcomes, existing timeouts and indeterminate upload semantics', async (t) => {
    for (const [operation, timeout] of [
        ['add', 600_000],
        ['rename', 30_000],
        ['delete', 30_000],
    ] as const) {
        await t.test(operation, async () => {
            const f = fixture([TIMEOUT]);
            assert.equal(await f.runner(['source', operation, 'id']), TIMEOUT);
            assert.deepEqual(
                f.calls.map((call) => call.timeoutMs),
                [timeout],
            );
            assert.deepEqual(f.waits, []);
            assert.deepEqual(f.logs, []);
        });
    }
    const f = fixture([TIMEOUT]);
    await assert.rejects(notebookClient(f.runner).add('notebook', 'source.md'), /resultado indeterminado/);
    assert.equal(f.calls.length, 1);
    const controller = new AbortController();
    controller.abort();
    const notStarted = fixture(
        [{ code: 130, stdout: '', aborted: true, notStarted: true }],
        SMALL_POLICY,
        controller.signal,
    );
    assert.equal(await notebookClient(notStarted.runner).add('notebook', 'source.md'), null);
    assert.equal(notStarted.calls.length, 1);
});

test('aborting before or after an attempt does not create replacement reads', async () => {
    const before = new AbortController();
    before.abort(new Error('stopped before read'));
    const unopened = fixture([], SMALL_POLICY, before.signal);
    await assert.rejects(unopened.runner(['source', 'list', 'notebook', '--json']), /stopped before read/);
    assert.deepEqual(unopened.calls, []);
    const during = new AbortController();
    const started = fixture(
        [
            () => {
                during.abort(new Error('stopped during read'));
                return TIMEOUT;
            },
        ],
        SMALL_POLICY,
        during.signal,
    );
    await assert.rejects(started.runner(['source', 'get', 'source', '--json']), /stopped during read/);
    assert.equal(started.calls.length, 1);
    assert.deepEqual(started.waits, []);
});

test('retry waits use the abort signal and terminate before another command after cancellation', async () => {
    const controller = new AbortController();
    let calls = 0;
    let waits = 0;
    const runner = createNlmCommandRunner({
        policy: SMALL_POLICY,
        signal: controller.signal,
        now: () => 0,
        random: () => 0,
        run: async () => {
            calls++;
            return TIMEOUT;
        },
        wait: async (milliseconds, _value, options) => {
            waits++;
            assert.equal(milliseconds, 5);
            assert.equal(options?.signal, controller.signal);
            controller.abort(new Error('stopped during backoff'));
            options?.signal?.throwIfAborted();
        },
    });
    await assert.rejects(runner(['source', 'list', 'notebook', '--json']), /stopped during backoff/);
    assert.equal(calls, 1);
    assert.equal(waits, 1);
});

test('retry diagnostics never include source stdout, credentials or notebook identifiers', async () => {
    const f = fixture([
        {
            code: 1,
            stdout: JSON.stringify({
                status: 'error',
                error: 'API error (code 8): RESOURCE_EXHAUSTED private-credential-and-body',
            }),
            stderr: 'private-stderr-secret',
        },
        SUCCESS,
    ]);
    await f.runner(['source', 'list', 'private-notebook-id', '--json']);
    assert.equal(f.logs.length, 1);
    assert.match(f.logs[0]!, /limite de requisições/);
    assert.doesNotMatch(f.logs.join('\n'), /private-|credential|RESOURCE_EXHAUSTED/);
});

test('arbitrary runner exceptions propagate instead of retrying unknown effects', async () => {
    let calls = 0;
    const error = new Error('unexpected runner failure');
    const runner = createNlmCommandRunner({
        policy: SMALL_POLICY,
        run: async () => {
            calls++;
            throw error;
        },
    });
    await assert.rejects(runner(['source', 'list', 'notebook', '--json']), (caught: unknown) => caught === error);
    assert.equal(calls, 1);
});
