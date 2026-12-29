import assert from 'node:assert/strict';
import test from 'node:test';
import { publicationTarget, queryMode } from '../src/domain/notebook.ts';
import type { IntegrationRelation } from '../src/domain/integration.ts';
import { resolveContext, signals, matchSignals, type ContextProject } from '../src/application/context/resolution.ts';
import { parseCliArgs } from '../src/presentation/cli/arguments.ts';
import { compareContext } from '../tools/compare-notebook-context.ts';
import { contextTarget } from '../tools/consultation-target.ts';
import { consultationTargetPolicy } from '../tools/consultation-preparation.ts';

const baseline = '11000000-1111-4444-8444-111111111111',
    experimental = '22000000-1111-4444-8444-111111111111';
const env = {
    NOTEBOOK_ID: baseline,
    NOTEBOOK_INTELLIGENT_ID: experimental,
    CONSULT_ALLOWED_NOTEBOOK_IDS: experimental,
    NOTEBOOK_QUERY_MODE: 'intelligent',
};
test('baseline default, explicit targets and independent publication policy', () => {
    assert.equal(queryMode({}), 'baseline');
    assert.throws(() => queryMode({ NOTEBOOK_QUERY_MODE: 'auto' }));
    assert.equal(publicationTarget('baseline', env).notebookId, baseline);
    assert.equal(publicationTarget('baseline', env).packaging, 'hybrid');
    assert.equal(publicationTarget('intelligent', { ...env, NOTEBOOK_QUERY_MODE: 'baseline' }).packaging, 'hybrid');
    assert.equal(
        publicationTarget('intelligent', { ...env, NOTEBOOK_INTELLIGENT_PACKAGING: 'hybrid' }).packaging,
        'hybrid',
    );
    assert.throws(() => publicationTarget('intelligent', { ...env, NOTEBOOK_INTELLIGENT_PACKAGING: 'other' }));
    assert.throws(() => parseCliArgs(['--publication-target', 'other']));
    assert.throws(() => parseCliArgs(['--publication-target', 'intelligent', '--publication-target', 'baseline']));
    const policy = consultationTargetPolicy(env);
    assert.deepEqual(contextTarget('.', policy, env, undefined, baseline), {
        notebook_id: baseline,
        query_mode: 'baseline',
    });
    assert.equal(contextTarget('.', policy, env)?.notebook_id, experimental);
    assert.equal(
        contextTarget('.', policy, { ...env, NOTEBOOK_QUERY_MODE: 'baseline' }, undefined, experimental)?.query_mode,
        'baseline',
    );
    for (const overrides of [
        { NOTEBOOK_INTELLIGENT_ID: '' },
        { NOTEBOOK_INTELLIGENT_ID: 'bad' },
        { NOTEBOOK_INTELLIGENT_ID: baseline },
        { CONSULT_ALLOWED_NOTEBOOK_IDS: '' },
        { EVIDENCE_ISOLATED_NOTEBOOK_IDS: experimental },
    ]) {
        const settings = { ...env, ...overrides };
        assert.throws(() => publicationTarget('intelligent', settings));
        assert.throws(() => contextTarget('.', consultationTargetPolicy(settings), settings));
    }
});

const project = (key: string, i: number): ContextProject => ({
    key,
    name: key,
    repository: key,
    environment: 'test',
    notebook: experimental,
    commit: 'ab'.repeat(20),
    snapshot: key,
    generation: key,
    matches: i === 1 ? ['project'] : [],
    groups: [{ number: i }],
    gaps: [],
});
const a = project('a', 1),
    b = project('b', 2),
    c = project('c', 3);
const reference = (p: ContextProject) => ({
    projectKey: p.key,
    sourceName: p.name,
    repoIdentity: p.repository,
    snapshotId: p.snapshot,
    commit: p.commit!,
    factId: p.key,
});
function edge(
    protocol: IntegrationRelation['protocol'],
    from: ContextProject,
    to: ContextProject,
): IntegrationRelation {
    return {
        id: from.key + to.key,
        protocol,
        resolution: 'resolved',
        source: reference(from),
        targets: [reference(to)],
        rule: 'test',
        transport: {},
        evidence: [],
        limitations: [],
        configuredBy: [],
    };
}
for (const protocol of ['http', 'soap', 'amqp'] as const)
    test(protocol + ' expands only verified neighbors, including consumers, even with cycles', () => {
        const input = signals({ intent: protocol, terms: ['Orders'] });
        const resolve = (other: ContextProject) =>
            resolveContext(
                input,
                experimental,
                [a, other, c],
                [edge(protocol, a, b), edge(protocol, b, a), edge(protocol, b, c)],
            );
        assert.deepEqual(resolve(b).recommended_groups, [1, 2]);
        assert.deepEqual(
            resolveContext(input, experimental, [a, b], [edge(protocol, b, a)]).recommended_groups,
            [1, 2],
        );
        for (const other of [
            { ...b, notebook: baseline },
            { ...b, environment: 'dev' },
            { ...b, snapshot: 'new' },
            { ...b, commit: 'changed' },
        ]) {
            const result = resolve(other);
            assert.deepEqual(result.recommended_groups, [1]);
            assert(result.coverage_gaps.includes('dependency_unavailable'));
        }
        const partial = resolveContext(
            input,
            experimental,
            [a, b],
            [{ ...edge(protocol, a, b), resolution: 'ambiguous' }],
        );
        assert.deepEqual(partial.recommended_groups, [1]);
        assert(partial.coverage_gaps.includes('relation_ambiguous'));
    });
test('discovery keeps homonyms, weak text and absent coverage open for manual selection', () => {
    const input = signals({ intent: 'business', terms: ['Orders', '/orders', 'com.acme.Check'] });
    const hints = matchSignals(input, { source: 'orders-other' });
    assert.deepEqual(hints, ['name_hint']);
    assert.deepEqual(resolveContext(input, experimental, [{ ...a, matches: hints }], []).recommended_groups, []);
    assert.deepEqual(matchSignals(input, { source: 'preorders-other' }), []);
    const matches = matchSignals(input, {
        symbols: [{ qualified_name: 'com.acme.Check' }],
        integrations: { facts: [{ path: '/orders' }] },
    });
    assert.deepEqual(matches, ['endpoint', 'symbol']);
    const result = resolveContext(
        input,
        experimental,
        [
            { ...a, matches: ['symbol'] },
            { ...b, matches: ['symbol'] },
        ],
        [],
    );
    assert.equal(result.ambiguities.length, 2);
    assert.deepEqual(result.recommended_groups, []);
    assert.equal(result.manual_selection, true);
    assert.equal(resolveContext(input, experimental, [], []).confidence, 'low');
    assert.throws(() => signals({ intent: 'impact', terms: ['a'.repeat(300)] }));
});

const sha = 'a'.repeat(64);
const contextKey = (arm: string) => (arm === 'E' ? 'e' : 'b').repeat(64);
function matrix() {
    const runs = Object.fromEntries(
        ['A', 'B', 'C', 'E'].map((arm, i) => [
            arm,
            {
                notebook_id: i < 2 ? baseline : experimental,
                strategy: ['all', 'manual', 'manual', 'intelligent'][i],
                history: 'fresh',
                model: 'fixture',
                question_sha256: sha,
                conditions_sha256: sha,
                latency_ms: 10,
                remote_queries: 1,
                expansions: 0,
                failures: 0,
                citations: 0,
                verified_citations: 0,
                review: {
                    correctness: null,
                    dependencies: null,
                    unsupported_claims: null,
                    abstention: null,
                    implementation: null,
                },
                manifests: [{ file: arm, selected: [sha, contextKey(arm)] }],
                available: 2,
                selected: 2,
            },
        ]),
    );
    return { cases: [{ id: 'localizacao', runs }] };
}
const manifest = (arm: string) => ({
    repo_identity: 'repo',
    snapshot_type: 'git',
    snapshot_id: sha,
    commit: 'a'.repeat(40),
    branch: 'main',
    profile_fingerprint: sha,
    artifact_schema_version: 2,
    coverage_mode: 'code_only',
    coverage: { code: { enabled: true, included: 1, not_exported: 0 } },
    packaging: { policy: 'hybrid' },
    artifacts: [
        {
            artifactKey: sha,
            digest: sha,
            kind: 'projeto',
            sections: ['codigo'],
            category: 'code',
        },
        { artifactKey: contextKey(arm), digest: sha, kind: 'projeto', sections: ['indice'], category: 'context' },
    ],
    inventory: [{ path: 'x', inclusion: 'included', raw_sha256: sha }],
});
test('A/B/C/E comparison verifies logical content and conditions independently of physical IDs', () => {
    const equal = compareContext(matrix(), manifest);
    assert(equal.comparable);
    assert.deepEqual(
        equal.cases[0]!.comparisons.map((row) => row.pair),
        ['A/B', 'B/C', 'C/E'],
    );
    assert(equal.cases[0]!.review_pending);
    for (const diff of [
        { snapshot_id: 'c'.repeat(64) },
        { commit: 'b'.repeat(40) },
        { inventory: [{ path: 'x', inclusion: 'included', raw_sha256: 'd'.repeat(64) }] },
    ]) {
        const result = compareContext(matrix(), (arm) => (arm === 'C' ? { ...manifest(arm), ...diff } : manifest(arm)));
        assert(!result.comparable);
        assert.deepEqual(result.cases[0]!.differences, ['C:snapshot_or_coverage']);
        assert.deepEqual(result.cases[0]!.comparisons, []);
    }
    const changed = matrix();
    changed.cases[0]!.runs.E!.model = 'other';
    assert(!compareContext(changed, manifest).comparable);
    changed.cases[0]!.runs.B!.history = 'old';
    assert.throws(() => compareContext(changed, manifest));
});

test('every context observation requires complete hybrid groups and compact graphs when enabled', () => {
    const withGraph = (arm: string) => ({
        ...manifest(arm),
        coverage_mode: 'code_and_graph',
        packaging: { policy: 'hybrid', graphFormat: 'compact-v1' },
    });
    assert(compareContext(matrix(), withGraph).comparable);
    for (const change of [
        { packaging: { policy: 'other' } },
        { packaging: { policy: 'hybrid' } },
        { packaging: { policy: 'hybrid', graphFormat: 'compact-v2' } },
        { packaging: { policy: 'hybrid', graphFormat: 'other' } },
        { artifacts: manifest('A').artifacts.slice(0, 1) },
    ]) {
        assert.throws(
            () => compareContext(matrix(), (arm) => (arm === 'A' ? { ...withGraph(arm), ...change } : withGraph(arm))),
            /snapshot\/packaging|hybrid categories/,
        );
    }
    const extra = matrix();
    extra.cases[0]!.runs.D = extra.cases[0]!.runs.E!;
    assert.throws(() => compareContext(extra, manifest), /arms/);
});
