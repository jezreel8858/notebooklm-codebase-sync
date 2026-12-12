import assert from 'node:assert/strict';
import test from 'node:test';
import { compareNotebookProviders } from '../tools/compare-notebook-providers.ts';

const digest = 'a'.repeat(64);
const answer = 'b'.repeat(64);
const fullReview = { correctness: 2, coverage: 2, traceability: 2, relationships: 2, depth: 2 };

function experiment() {
    return {
        schema_version: 1,
        repetitions: 1,
        cases: [{ case_id: 'flow', conditions_sha256: digest }],
        observations: ['web-manual', 'mcp', 'cli', 'browser'].map((provider) => ({
            provider,
            case_id: 'flow',
            repetition: 1,
            conditions_sha256: digest,
            status: provider === 'browser' ? 'PARCIAL' : 'OK',
            latency_ms: 1000,
            answer_sha256: answer,
            integrity: 'pass',
            review: { ...fullReview, coverage: provider === 'mcp' ? 1 : 2 },
        })),
    };
}

test('compares the predeclared matrix with weighted scores and observed partial results', () => {
    const report = compareNotebookProviders(experiment());
    assert.equal(report.comparable, true);
    assert.equal(report.meets_proposed_quality_gate, true);
    assert.equal(report.metrics.find((item) => item.provider === 'mcp')?.quality_0_to_100, 87.5);
    assert.equal(report.metrics.find((item) => item.provider === 'browser')?.partial, 1);
});

test('missing providers and unreviewed results cannot pass the gate', () => {
    const incomplete = experiment();
    incomplete.observations.pop();
    const report = compareNotebookProviders(incomplete);
    assert.equal(report.comparable, false);
    assert.deepEqual(report.missing, ['flow:1:browser']);
    assert.equal(report.meets_proposed_quality_gate, false);
    const data = experiment();
    const unreviewed = {
        ...data,
        observations: data.observations.map((item) =>
            item.provider === 'browser' ? { ...item, integrity: null } : item,
        ),
    };
    assert.deepEqual(compareNotebookProviders(unreviewed).unreviewed, ['flow:1:browser']);
});

test('rejects conditions mismatch and duplicate observations; does not discard blocked trials', () => {
    const data = experiment();
    const mismatch = {
        ...data,
        observations: data.observations.map((item) =>
            item.provider === 'cli' ? { ...item, conditions_sha256: 'c'.repeat(64) } : item,
        ),
    };
    assert.throws(() => compareNotebookProviders(mismatch), /divergentes/);
    assert.throws(
        () => compareNotebookProviders({ ...data, observations: [...data.observations, ...data.observations] }),
        /duplicada/,
    );
    const blocked = {
        ...data,
        observations: data.observations.map((item) =>
            item.provider === 'browser'
                ? {
                      ...item,
                      status: 'BLOQUEADO',
                      integrity: null,
                      answer_sha256: null,
                      review: Object.fromEntries(Object.keys(fullReview).map((key) => [key, null])),
                  }
                : item,
        ),
    };
    const report = compareNotebookProviders(blocked);
    assert.equal(report.comparable, true);
    assert.equal(report.metrics.find((item) => item.provider === 'browser')?.quality_0_to_100, 0);
    assert.equal(report.meets_proposed_quality_gate, false);
});

test('required Mermaid must be reviewed, syntactically valid and preserved; a failed diagram blocks promotion', () => {
    const baseline = experiment();
    const matrix = {
        ...baseline,
        cases: baseline.cases.map((item) => ({ ...item, diagram_required: true })),
        observations: baseline.observations.map((item) => ({
            ...item,
            diagram_integrity: 'pass',
            review: { ...item.review, diagram: 2 },
        })),
    };
    assert.equal(compareNotebookProviders(matrix).meets_proposed_quality_gate, true);
    const failed = {
        ...matrix,
        observations: matrix.observations.map((item) =>
            item.provider === 'browser' ? { ...item, diagram_integrity: 'fail' } : item,
        ),
    };
    const report = compareNotebookProviders(failed);
    assert.equal(report.metrics.find((item) => item.provider === 'browser')?.diagram_failures, 1);
    assert.equal(report.meets_proposed_quality_gate, false);
    const missing = {
        ...matrix,
        observations: matrix.observations.map((item) =>
            item.provider === 'browser' ? { ...item, diagram_integrity: null } : item,
        ),
    };
    assert.equal(compareNotebookProviders(missing).comparable, false);
});
