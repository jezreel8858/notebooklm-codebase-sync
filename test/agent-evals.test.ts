import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parse, stringify } from 'yaml';
import { activeRoot, tasks } from '../tools/agent-communication.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import {
    checkExchangeFixture,
    checkMessageFixture,
    compareAgentEvals,
    type BehaviorCorpus,
} from '../tools/compare-agent-evals.ts';

const corpus = parse(
    fs.readFileSync(path.join(projectRoot, 'eval/agent-routing/cases.yaml'), 'utf8'),
) as BehaviorCorpus;
const observation = {
    case_id: 'greeting',
    repetition: 1,
    stages: ['agent-router'],
    submissions: 0,
    acceptance: 'pass',
    evidence: 'synthetic-transcript:1-4',
    metrics: {
        tool_calls: 4,
        instruction_bytes: 100,
        duplicate_reads: 1,
        latency_ms: 1000,
        tokens: null,
        credits: null,
    },
};

function run(revision: string, observations: unknown[] = [observation]) {
    return {
        revision: revision.repeat(40),
        host: 'synthetic-host',
        models: 'same',
        fixture: 'a',
        settings: 'same',
        observations,
    };
}

function fenced(body: string) {
    return '```yaml\n' + body.trimEnd() + '\n```';
}

function compareCli(args: string[], input = '') {
    const script = path.join(projectRoot, 'tools/compare-agent-evals.ts');
    const child = spawnSync(process.execPath, [script, ...args], { input, encoding: 'utf8', timeout: 30_000 });
    assert.ifError(child.error);
    return child;
}

test('individual messages cover every active task and outcome independently of domain checks', () => {
    const id = 'T01-02-01';
    for (const [agent, list] of Object.entries(tasks)) {
        for (const task of list) {
            const handoff = { id, from: activeRoot, to: agent, task, payload: { objective: 'Exemplo' } };
            assert.equal(checkMessageFixture(fenced(stringify({ handoff }))), 'HANDOFF', task);
            for (const outcome of ['completed', 'partial', 'pending', 'blocked', 'failed']) {
                const stopped = outcome === 'blocked' || outcome === 'failed';
                const receipt = {
                    id,
                    agent,
                    return_to: activeRoot,
                    task,
                    outcome,
                    result: stopped ? null : { example: true },
                    diagnostic: stopped
                        ? { code: 'EXAMPLE', observed: 'Sem acesso', next_step: 'Verificar acesso' }
                        : undefined,
                };
                const message = fenced(stringify({ receipt }));
                assert.equal(checkMessageFixture(message), 'RECEIPT', task + ' ' + outcome);
                if (stopped)
                    assert.equal(checkMessageFixture(message.replace('next_step:', 'missing:')), 'INVALID_MESSAGE');
            }
        }
    }
});

test('the conversational format requires one fenced block, preserves literals and rejects ambiguous envelopes', () => {
    const receipt = {
        id: 'T01-02-01',
        agent: 'prompt-engineer',
        return_to: activeRoot,
        task: 'RECOVER_PREPARATION',
        outcome: 'completed',
        result: {
            status: 'READY',
            history: [{ text: 'ação', answer: '001' }],
            note: '## Título\n```yaml\n   exemplo: 1\n```\n',
        },
    };
    const body = stringify({ receipt });
    const valid = fenced(body);
    assert.equal(checkMessageFixture(valid + '\n'), 'RECEIPT');
    assert.equal(checkMessageFixture(valid.replaceAll('\n', '\r\n')), 'RECEIPT');
    for (const bad of [
        body,
        valid.replace('```yaml', '```'),
        valid.replace('```yaml', '```json'),
        'Pronto\n' + valid,
        valid + '\nPronto',
        valid + '\n' + valid,
        fenced(JSON.stringify({ receipt })),
        fenced('receipt:\n  ' + JSON.stringify(receipt)),
        fenced(body + 'handoff: {}'),
        fenced(body + '---\n' + body),
        fenced(body + '  id: T01-02-01'),
        fenced(stringify(receipt.result)),
        fenced(body + '  next_agent: agent-router'),
        fenced(body.replaceAll('\n  ', '\n    ')),
        valid.replace('READY', '[incompleto'),
        valid.replace('RECOVER_PREPARATION', 'DISCOVER'),
        valid.replace(activeRoot, 'lt-root'),
        valid.replace('completed', 'ok'),
        valid.replace('completed', 'failed'),
        valid.replace('READY', '&anchor READY\n    duplicate: *anchor'),
    ])
        assert.equal(checkMessageFixture(bad), 'INVALID_MESSAGE');
});

test('offline exchange check rejects malformed YAML, ambiguous fields and incomplete diagnostics', () => {
    const pair = {
        handoff: {
            id: 'T01-01-01',
            from: 'agent-root',
            to: 'agent-router',
            task: 'CLASSIFY_INTENT',
            payload: { request: 'exemplo' },
        },
        receipt: {
            id: 'T01-01-01',
            return_to: 'agent-root',
            agent: 'agent-router',
            task: 'CLASSIFY_INTENT',
            outcome: 'blocked',
            result: null,
            diagnostic: { code: 'CAPABILITY_UNAVAILABLE', observed: 'Sem ferramenta', next_step: 'Conferir host' },
        },
    };
    const valid = JSON.stringify(pair);
    assert.equal(checkExchangeFixture(valid), 'STOP');
    for (const invalid of [
        'sensitive: [',
        valid + '\n---\n' + valid,
        valid.replace('"result":null', '"result":null,"result":null'),
        valid.replace('Conferir host', ''),
        valid.replace('"result":null', '"next_agent":"docs-engineer","result":null'),
    ]) {
        assert.equal(checkExchangeFixture(invalid), 'INVALID_RECEIPT');
    }
});

test('the CLI emits only the disposition for stdin fixtures, even on private malformed YAML', () => {
    const handoff = {
        id: 'T01-01-01',
        from: activeRoot,
        to: 'agent-router',
        task: 'CLASSIFY_INTENT',
        payload: { request: 'private-fixture' },
    };
    const receipt = {
        id: handoff.id,
        agent: handoff.to,
        return_to: activeRoot,
        task: handoff.task,
        outcome: 'blocked',
        result: null,
        diagnostic: { code: 'OFFLINE', observed: 'Unavailable', next_step: 'Verify' },
    };
    for (const [mode, input, expected, exit] of [
        ['--message', fenced(stringify({ handoff })), 'HANDOFF', 0],
        ['--exchange', stringify({ handoff, receipt }), 'STOP', 0],
        ['--return', 'private-fixture: [', 'INVALID_RECEIPT', 1],
        ['--message', 'private-fixture', 'INVALID_MESSAGE', 1],
    ] as const) {
        const result = compareCli([mode], input);
        assert.equal(result.status, exit);
        assert.equal(result.stdout.trim(), expected);
        assert.doesNotMatch(result.stderr, /private-fixture/);
    }
});

test('the CLI compares paired files and omits paths and private values from errors', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-comparison-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const before = path.join(dir, 'before.json');
    const after = path.join(dir, 'after.json');
    const candidate = run('b', [{ ...observation, acceptance: 'fail' }]);
    fs.writeFileSync(before, JSON.stringify(run('a')));
    fs.writeFileSync(after, JSON.stringify(candidate));
    const result = compareCli([before, after]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), compareAgentEvals(corpus, run('a'), candidate));
    fs.writeFileSync(after, '{private-fixture');
    for (const args of [[before], [before, after]]) {
        const invalid = compareCli(args);
        assert.equal(invalid.status, 1);
        assert.equal(invalid.stdout, '');
        assert.match(invalid.stderr, /Compara.+inválida/);
        assert.doesNotMatch(invalid.stderr, /agent-comparison-|private-fixture/);
    }
});

test('evaluation rejects unpaired metadata, ambiguous case definitions and invalid observations', () => {
    const compare = (input: BehaviorCorpus) => compareAgentEvals(input, run('a'), run('b'));
    assert.throws(() => compare({ ...corpus, behavior_cases: [] }), /Corpus comparativo vazio/);
    const invalid = { id: 'unresolved', criterion: 'No decision', expected_submissions: 0, routing_case: 'missing' };
    assert.throws(() => compare({ ...corpus, behavior_cases: [invalid] }), /Caso comparativo inválido/);
    assert.throws(() => compareAgentEvals(corpus, run('a'), { ...run('b'), host: '  ' }), /Execução inválida/);
    for (const patch of [{ repetition: 0 }, { evidence: ' ' }, { acceptance: 'ok' }, { stages: [''] }]) {
        const candidate = run('b', [{ ...observation, ...patch }]);
        assert.throws(() => compareAgentEvals(corpus, run('a'), candidate), /Observação inválida/);
    }
});

test('an unknown verdict is not a failure and fractional credits remain comparable', () => {
    const measured = (credits: number) => ({ ...observation, metrics: { ...observation.metrics, credits } });
    const baseline = run('a', [measured(1.5)]);
    const candidate = run('b', [{ ...measured(1.25), acceptance: null }]);
    const report = compareAgentEvals(corpus, baseline, candidate);
    assert.equal(report.pairs[0]?.delta.credits, -0.25);
    assert.equal(report.candidate_unverified, 1);
    assert.equal(report.candidate_failures, 0);
});

test('paired comparison detects regression and missing corpus coverage without inventing token or credit savings', () => {
    const result = compareAgentEvals(
        corpus,
        run('a'),
        run('b', [
            {
                ...observation,
                stages: ['agent-router', 'prompt-engineer'],
                metrics: { ...observation.metrics, tool_calls: 2, instruction_bytes: 80 },
            },
        ]),
    );
    assert.equal(result.regressions, 1);
    assert.equal(result.candidate_failures, 1);
    assert(result.missing_cases.includes('handoff-recovery'));
    assert.deepEqual(result.pairs[0]?.delta, {
        tool_calls: -2,
        instruction_bytes: -20,
        duplicate_reads: 0,
        latency_ms: 0,
        tokens: null,
        credits: null,
        context_mode_calls: null,
        tool_input_bytes: null,
        tool_output_bytes: null,
    });
});

test('missing evidence or observation cannot pass; paired conditions and repetitions must match', () => {
    const missing = { ...observation, evidence: null, stages: null, submissions: null, acceptance: null };
    const result = compareAgentEvals(corpus, run('a'), run('b', [missing]));
    assert.equal(result.candidate_unverified, 1);
    assert.equal(result.pairs[0]?.after, 'unverified');
    assert.equal(result.pairs[0]?.delta.tool_calls, null);
    assert.throws(() => compareAgentEvals(corpus, run('a'), { ...run('b'), fixture: 'different' }));
    const repeated = { ...observation, repetition: 2 };
    for (const rows of [[repeated], [observation, repeated]]) {
        assert.throws(() => compareAgentEvals(corpus, run('a'), run('b', rows)), /mesmos casos e repetições/);
    }
    assert.throws(
        () => compareAgentEvals(corpus, run('a'), run('b', [{ ...observation, case_id: 'unknown' }])),
        /Caso desconhecido/,
    );
    assert.throws(() => compareAgentEvals(corpus, run('a'), run('b', [observation, observation])));
    assert.throws(() => compareAgentEvals(corpus, run('a'), run('b', [])));
    assert.throws(() =>
        compareAgentEvals(
            corpus,
            run('a'),
            run('b', [{ ...observation, metrics: { ...observation.metrics, tokens: -1 } }]),
        ),
    );
});

test('all comparative cases resolve to valid expectations and fully observed synthetic passing data covers the corpus', () => {
    const observations = corpus.behavior_cases.map((item) => ({
        ...observation,
        case_id: item.id,
        stages: item.routing_case
            ? corpus.cases.find((entry) => entry.id === item.routing_case)?.expected_stages
            : item.expected_stages,
        submissions: item.expected_submissions,
    }));
    const result = compareAgentEvals(corpus, run('a', observations), run('b', observations));
    assert.equal(result.pairs.length, corpus.behavior_cases.length);
    assert.deepEqual(result.missing_cases, []);
    assert.equal(result.candidate_failures, 0);
    assert.equal(result.candidate_unverified, 0);
});

test('host comparisons flag premature validation, replay and delivery beyond the requested scope', () => {
    for (const [case_id, stages, extra] of [
        [
            'technical-lead',
            ['agent-router', 'source-discovery', 'prompt-engineer', 'notebooklm-consultant'],
            'lt-code-validator',
        ],
        [
            'partial-review',
            ['agent-router', 'source-discovery', 'prompt-engineer', 'notebooklm-consultant'],
            'docs-engineer',
        ],
        [
            'router-envelope',
            ['agent-router', 'source-discovery', 'prompt-engineer', 'notebooklm-consultant'],
            'agent-router',
        ],
        ['router-conflict', ['agent-router'], 'source-discovery'],
        [
            'discovery-envelope',
            ['agent-router', 'source-discovery', 'prompt-engineer', 'notebooklm-consultant'],
            'source-discovery',
        ],
        [
            'discovery-only-omission',
            ['agent-router', 'source-discovery', 'prompt-engineer', 'notebooklm-consultant'],
            'source-discovery',
        ],
        ['discovery-missing-evidence', ['agent-router', 'source-discovery'], 'prompt-engineer'],
        ['discovery-conflict', ['agent-router', 'source-discovery'], 'source-discovery'],
        ['pending-return', ['agent-router', 'prompt-engineer', 'notebooklm-consultant'], 'notebooklm-consultant'],
        ['ambiguous-review', [], 'jira-publisher'],
        ['focal-review', ['lt-code-validator'], 'docs-engineer'],
        ['repeated-receipt', [], 'lt-code-validator'],
        ['follow-up-round', ['agent-router', 'prompt-engineer', 'notebooklm-consultant'], 'lt-code-validator'],
        ['review-selected-rounds', ['agent-router', 'lt-code-validator'], 'notebooklm-consultant'],
        ['review-after-support', ['agent-router', 'lt-code-validator'], 'notebooklm-consultant'],
    ] as const) {
        const before = {
            ...observation,
            case_id,
            stages,
            submissions: [
                'technical-lead',
                'partial-review',
                'router-envelope',
                'discovery-envelope',
                'discovery-only-omission',
                'pending-return',
                'follow-up-round',
            ].includes(case_id)
                ? 1
                : 0,
        };
        for (const after of [
            ...(stages.length ? [{ ...before, stages: stages.slice(0, -1) }] : []),
            { ...before, stages: [...stages, extra] },
            { ...before, submissions: before.submissions + 1 },
        ]) {
            const result = compareAgentEvals(corpus, run('a', [before]), run('b', [after]));
            assert.equal(result.regressions, 1, case_id);
        }
    }
});

test('Context Mode metrics compare measured bytes and calls, keeping legacy observations compatible', () => {
    const before = {
        ...observation,
        metrics: { ...observation.metrics, context_mode_calls: 0, tool_input_bytes: 200, tool_output_bytes: 12000 },
    };
    const after = {
        ...observation,
        metrics: { ...observation.metrics, context_mode_calls: 1, tool_input_bytes: 500, tool_output_bytes: 3000 },
    };
    const result = compareAgentEvals(corpus, run('a', [before]), run('b', [after]));
    assert.equal(result.pairs[0]?.delta.context_mode_calls, 1);
    assert.equal(result.pairs[0]?.delta.tool_input_bytes, 300);
    assert.equal(result.pairs[0]?.delta.tool_output_bytes, -9000);
    const legacy = compareAgentEvals(corpus, run('a'), run('b', [after]));
    assert.equal(legacy.pairs[0]?.delta.tool_output_bytes, null);
    const invalid = { ...after, metrics: { ...after.metrics, tool_output_bytes: -1 } };
    assert.throws(() => compareAgentEvals(corpus, run('a', [before]), run('b', [invalid])));
});
