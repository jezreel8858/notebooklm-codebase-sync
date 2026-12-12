import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { projectRoot } from '../src/shared/project-root.ts';
import { compareAgentEvals, type BehaviorCorpus } from '../tools/compare-agent-evals.ts';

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
    assert.throws(() => compareAgentEvals(corpus, run('a'), run('b', [{ ...observation, repetition: 2 }])));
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
