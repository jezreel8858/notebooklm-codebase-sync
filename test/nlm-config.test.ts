import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_NLM_READ_POLICY, type NlmReadPolicy } from '../src/domain/nlm.ts';
import { loadPipelineConfig } from '../src/infrastructure/config/config.ts';
import { isPublicNlmConfigurationKey, loadEnvFile } from '../src/infrastructure/config/environment.ts';
import { nlmReadPolicy } from '../src/infrastructure/config/nlm.ts';
import { createDiagnosticSanitizer } from '../src/infrastructure/runtime/process-diagnostics.ts';

const environment: NodeJS.ProcessEnv = {
    NLM_READ_TIMEOUT_MS: '240000',
    NLM_READ_MAX_ATTEMPTS: '4',
    NLM_READ_RETRY_DELAY_MS: '2000',
    NLM_READ_RETRY_MAX_DELAY_MS: '20000',
    NLM_READ_TOTAL_TIMEOUT_MS: '700000',
};
const expected: NlmReadPolicy = {
    readTimeoutMs: 240_000,
    readMaxAttempts: 4,
    readRetryDelayMs: 2_000,
    readRetryMaxDelayMs: 20_000,
    readTotalTimeoutMs: 700_000,
};

test('NLM read policy preserves bounded defaults and resolves explicit configuration before environment', () => {
    assert.deepEqual(nlmReadPolicy(undefined, {}), DEFAULT_NLM_READ_POLICY);
    assert.deepEqual(nlmReadPolicy({}, {}), DEFAULT_NLM_READ_POLICY);
    assert.deepEqual(nlmReadPolicy(undefined, environment), expected);
    assert.deepEqual(nlmReadPolicy({ readTimeoutMs: 300_000, readMaxAttempts: 1 }, environment), {
        ...expected,
        readTimeoutMs: 300_000,
        readMaxAttempts: 1,
    });
    assert.deepEqual(nlmReadPolicy({ readTimeoutMs: '300000', readRetryDelayMs: '0' }, environment), {
        ...expected,
        readTimeoutMs: 300_000,
        readRetryDelayMs: 0,
    });
    assert.deepEqual(
        nlmReadPolicy({ readTimeoutMs: 120_000 }, { NLM_READ_TIMEOUT_MS: 'invalid' }),
        DEFAULT_NLM_READ_POLICY,
    );
});

test('NLM read policy enforces integer boundaries and rejects inconsistent deadlines or backoff', () => {
    const limits: Array<[keyof NlmReadPolicy, number, number]> = [
        ['readTimeoutMs', 1, 600_000],
        ['readMaxAttempts', 1, 5],
        ['readRetryDelayMs', 0, 60_000],
        ['readRetryMaxDelayMs', 0, 60_000],
        ['readTotalTimeoutMs', 1, 1_800_000],
    ];
    const baseline: NlmReadPolicy = {
        readTimeoutMs: 1,
        readMaxAttempts: 1,
        readRetryDelayMs: 0,
        readRetryMaxDelayMs: 60_000,
        readTotalTimeoutMs: 1_800_000,
    };
    for (const [field, minimum, maximum] of limits) {
        for (const value of [minimum, maximum])
            assert.equal(nlmReadPolicy({ ...baseline, [field]: value }, {})[field], value);
        for (const value of [minimum - 1, maximum + 1])
            assert.throws(
                () => nlmReadPolicy({ ...baseline, [field]: value }, {}),
                new RegExp(`runtime\\.nlm\\.${field}`),
            );
    }
    for (const value of [
        null,
        '',
        ' 120000 ',
        '1.5',
        '1e3',
        '0x10',
        true,
        [],
        {},
        NaN,
        Infinity,
        Number.MAX_SAFE_INTEGER + 1,
    ])
        assert.throws(() => nlmReadPolicy({ readTimeoutMs: value }, {}), /runtime\.nlm\.readTimeoutMs/);
    for (const value of [null, [], false, 0, ''])
        assert.throws(() => nlmReadPolicy(value, {}), /runtime\.nlm deve ser um objeto/);
    assert.throws(() => nlmReadPolicy({ timeout: 120_000 }, {}), /Campo runtime\.nlm\.timeout desconhecido/);
    assert.throws(() => nlmReadPolicy({ readTotalTimeoutMs: 100_000 }, {}), /readTotalTimeoutMs.*readTimeoutMs/);
    assert.throws(() => nlmReadPolicy({ readRetryDelayMs: 20_000 }, {}), /readRetryMaxDelayMs.*readRetryDelayMs/);
    for (const key of Object.keys(environment)) {
        assert.throws(
            () => nlmReadPolicy(undefined, { [key]: 'mistaken-private-token' }),
            (error: unknown) => {
                assert(error instanceof Error);
                assert.match(error.message, /runtime\.nlm\./);
                assert(!error.message.includes('mistaken-private-token'));
                return true;
            },
        );
    }
});

test('an existing pipeline configuration reads NLM policy from dotenv without changing task identity', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nlm policy '));
    const original = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
    for (const key of Object.keys(environment)) delete process.env[key];
    t.after(() => {
        fs.rmSync(directory, { recursive: true, force: true });
        for (const [key, value] of Object.entries(original)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    const filename = path.join(directory, 'pipeline.json');
    const config = {
        defaults: { enableCodegraph: false, enableRepomix: false, enableUpload: false },
        profiles: {},
        groups: [{ id: 'fixture', repos: ['https://example.invalid/team/sample.git'] }],
    };
    fs.writeFileSync(filename, JSON.stringify(config));
    const before = await loadPipelineConfig(filename);
    assert.deepEqual(before.config.runtime.nlm, DEFAULT_NLM_READ_POLICY);
    const dotenv = path.join(directory, '.env');
    fs.writeFileSync(
        dotenv,
        Object.entries(environment)
            .map(([key, value]) => `${key}=${value}`)
            .join('\n'),
    );
    assert.deepEqual(loadEnvFile(dotenv).secrets, []);
    const configured = await loadPipelineConfig(filename);
    assert.deepEqual(configured.config.runtime.nlm, expected);
    assert.deepEqual(configured.tasks, before.tasks);
    fs.writeFileSync(
        filename,
        JSON.stringify({
            ...config,
            runtime: { nlm: { readTimeoutMs: '${NLM_READ_TIMEOUT_MS}', readMaxAttempts: 2 } },
        }),
    );
    const overridden = await loadPipelineConfig(filename);
    assert.deepEqual(overridden.config.runtime.nlm, { ...expected, readMaxAttempts: 2 });
    assert.deepEqual(overridden.tasks, before.tasks);
});

test('NLM read policy values remain visible in sanitized diagnostics while nearby credential names stay private', () => {
    for (const key of Object.keys(environment)) {
        assert.equal(isPublicNlmConfigurationKey(key), true);
        assert.equal(isPublicNlmConfigurationKey(key.toLowerCase()), true);
        assert.equal(isPublicNlmConfigurationKey(`${key}_TOKEN`), false);
    }
    assert.equal(isPublicNlmConfigurationKey('NLM_READ_UNKNOWN'), false);
    const sanitize = createDiagnosticSanitizer([], {
        ...environment,
        NLM_TOKEN: 'fixture-private-token',
        NLM_READ_TIMEOUT_MS_TOKEN: 'fixture-nearby-secret',
    });
    const message = `timeout=240000 attempts=4 delay=2000 maxDelay=20000 total=700000 fixture-private-token fixture-nearby-secret`;
    assert.equal(sanitize(message), 'timeout=240000 attempts=4 delay=2000 maxDelay=20000 total=700000 *** ***');
});
