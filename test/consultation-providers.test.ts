import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { generateArtifacts, generationMetadata } from '../src/application/generation/artifacts.ts';
import { blockIndex } from '../src/application/local/blocks.ts';
import { localEvidenceRef } from '../src/application/local/retrieval.ts';
import { hashIdentity, sha256 } from '../src/shared/identity.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import { compareProviders, controlHash, reviewFields } from '../tools/compare-consultation-providers.ts';
import { integrationFixture } from './helpers/integration-fixture.ts';
import cases from '../eval/notebook-cases.json' with { type: 'json' };

const read = (name: string) => fs.readFileSync(path.join(projectRoot, 'eval/fixtures/revision-a', name), 'utf8');
const territory = 'a'.repeat(16);

function generate(root: string, packaging: 'hybrid' | 'consolidated', different = false, compact = false) {
    const input = integrationFixture({
        'orders.js': read('orders.js'),
        'payments.js': read('payments.js'),
        'shipping.js': read('shipping.js'),
    });
    const { snapshot, selected } = input;
    if (different) snapshot.meta.commit = 'b'.repeat(40);
    const task = {
        sourceName: 'sample',
        profile: 'fixture',
        enableRepomix: true,
        enableCodegraph: compact,
        ...(compact && { graphFormat: 'compact' as const }),
        moduleRoots: [],
        limits: { rmMaxBytes: 20000, rmMaxWords: 10000, dbMaxBytes: 20000, dbMaxWords: 10000 },
        packaging,
    };
    const meta = generationMetadata(snapshot, task, {}, {}, 'fixture');
    const generation = meta.generation_id;
    const dir = path.join(root, 'repos', '.artifacts', territory, generation);
    fs.mkdirSync(dir, { recursive: true });
    const graph = compact
        ? {
              symbols: [{ name: 'orders.js', file: 'orders.js', line: null }],
              relations: [],
              coverage: { enabled: true },
          }
        : null;
    const manifest = generateArtifacts({ task, snapshot, selected, directory: dir, meta, graph });
    const project = hashIdentity([territory, generation]);
    const source = { territory, generation, project, manifest: hashIdentity(manifest), selected: true };
    const index = blockIndex(project, manifest);
    let disk = 0;
    for (const a of manifest.artifacts) {
        const bytes = fs.readFileSync(path.join(dir, a.localPath));
        disk += bytes.length;
        index.index(a.artifactKey, bytes);
    }
    const block = index.finish().blocks.find((b) => b.path === 'orders.js' && b.kind === 'code')!;
    return { source, manifest, dir, block, disk };
}

function observation(
    fixture: ReturnType<typeof generate>,
    arm: string,
    question: string,
    controls: string,
    suffix: string,
) {
    const { block: b, source, manifest, disk } = fixture;
    const local = arm === 'F' || arm === 'G';
    const attempt = {
        workflow_id: arm + '-workflow-' + suffix,
        handoff_id: 'T1-03-01',
        request_id: arm + '-request-' + suffix,
    };
    const catalog_id = hashIdentity([source.project]);
    const evidence_ref = localEvidenceRef(attempt, catalog_id, b.ref);
    const point = {
        repository: manifest.repo_identity,
        snapshot: manifest.snapshot_id,
        path: b.path,
        id: b.id,
        first: b.first,
        last: b.last,
    };
    const entry = {
        ...point,
        project: b.project,
        block: b.ref,
        manifest: source.manifest,
        artifact: b.artifact,
        kind: b.kind,
        generation: source.generation,
        digest: b.digest,
        bytes: b.size,
        evidence_ref,
    };
    const empty = suffix === 'sem-evidencia';
    return {
        ...attempt,
        ...(local
            ? { provider: 'local', model: 'MAI Code 2', catalog_id, delivered: empty ? [] : [entry] }
            : {
                  provider: 'notebooklm',
                  model: 'synthetic',
                  notebook_id: '22222222-1111-4444-8444-111111111111',
                  strategy: 'intelligent',
                  history: 'fresh',
              }),
        question,
        question_sha256: sha256(question),
        controls_sha256: controls,
        status: empty ? 'BLOQUEADO' : 'OK',
        gaps: empty ? ['Sem evidência'] : [],
        citation_count: empty ? 0 : 1,
        verified_citations: empty ? 0 : 1,
        citations: empty ? [] : local ? [evidence_ref] : [point],
        review: Object.fromEntries(reviewFields.map((field) => [field, null])),
        manifests: [source],
        metrics: {
            latency_ms: null,
            generation_ms: null,
            index_ms: null,
            disk_bytes: disk,
            search_ms: null,
            read_ms: null,
            mcp_ms: null,
            preparation_ms: null,
            inference_ms: null,
            model_calls: 0,
            searches: null,
            reads: local ? (empty ? 0 : 1) : null,
            expansions: null,
            bytes_retrieved: local ? (empty ? 0 : b.size) : null,
            failures: 0,
            human_interventions: 0,
            budget_exhausted: false,
            tokens: null,
            credits: null,
            model_observed: null,
            billing: null,
            cost_unit: null,
            preparation_cost: null,
            inference_cost: null,
            total_cost: null,
        },
    };
}

function fixture(t: TestContext, compact = false) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-comparison-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const consolidated = generate(root, 'consolidated', false, compact),
        hybrid = generate(root, 'hybrid', false, compact);
    function scenario(id: string) {
        const question = cases.find((c) => c.id === id)!.question;
        const conditions = {
            id,
            question,
            objective: question,
            environment: 'test',
            requirements: ['Citar arquivo e linhas ou declarar lacuna.'],
            external_conditions: 'fixture A',
            criteria: 'revisão humana v1',
        };
        const controls = controlHash(conditions);
        return {
            ...conditions,
            runs: {
                D: observation(consolidated, 'D', question, controls, id),
                E: observation(hybrid, 'E', question, controls, id),
                F: observation(consolidated, 'F', question, controls, id),
                G: observation(hybrid, 'G', question, controls, id),
            },
        };
    }
    const input = { synthetic: true, cases: ['localizacao', 'condicao', 'sem-evidencia'].map(scenario) };
    return {
        root,
        input,
        runs: input.cases[0]!.runs,
        hybrid,
        consolidated,
        compare: () => compareProviders(input, root),
    };
}

test('provider audit indexes generated compact graphs in both packaging modes', (t) => {
    const { consolidated, hybrid, compare } = fixture(t, true);
    for (const { manifest, dir } of [consolidated, hybrid]) {
        assert.equal(manifest.packaging.graphFormat, 'compact-v1');
        assert(
            manifest.artifacts.some((a) =>
                fs.readFileSync(path.join(dir, a.localPath), 'utf8').includes('Símbolo S1 '),
            ),
        );
    }
    assert.equal(compare().comparable, true);
});

test('paired D/E/F/G audit uses real generated fixtures and disjoint synthetic attempts without inference', (t) => {
    const { root, input, compare } = fixture(t);
    const result = compare();
    assert.equal(result.comparable, true);
    assert.equal(result.synthetic, true);
    assert.equal(result.cases.length, 3);
    for (const item of result.cases) {
        assert.equal(item.review_pending, true);
        assert.deepEqual(
            item.comparisons.map((c) => c.pair),
            ['D/F', 'E/G', 'F/G'],
        );
        for (const pair of item.comparisons) {
            assert.equal(pair.comparison, 'controlled_inputs');
            assert.equal(pair.delta.credits, null);
            assert.equal(pair.delta.total_cost, null);
        }
        for (const row of item.observations) {
            assert.equal(row.metrics.values.model_calls, 0);
            assert.equal(row.metrics.values.tokens, null);
            assert.equal(row.reference_rate, item.id === 'sem-evidencia' ? null : 1);
        }
    }
    const file = path.join(root, 'trial.json');
    fs.writeFileSync(file, JSON.stringify(input));
    const cmd = spawnSync(process.execPath, ['tools/compare-consultation-providers.ts', file], {
        encoding: 'utf8',
        cwd: projectRoot,
    });
    assert.equal(cmd.status, 0, cmd.stderr);
    assert.deepEqual(JSON.parse(cmd.stdout), result);
    assert(!cmd.stdout.includes(input.cases[0]!.question));
    const observations = result.cases.flatMap((item) => item.observations);
    t.diagnostic(
        JSON.stringify({
            cases: result.cases.length,
            runs: observations.length,
            citations: observations.reduce((sum, o) => sum + o.verified_citations, 0),
            local_bytes: observations.reduce((sum, o) => sum + (o.metrics.values.bytes_retrieved ?? 0), 0),
            artifacts_bytes_by_arm: result.cases[0]!.observations.map((o) => o.metrics.values.disk_bytes),
        }),
    );
});

test('different preparations are end-to-end and different billing units suppress cost deltas', (t) => {
    const { runs, compare } = fixture(t);
    runs.F.question += ' Explique também a condição.';
    runs.F.question_sha256 = sha256(runs.F.question);
    Object.assign(runs.D.metrics, {
        latency_ms: 100,
        credits: 2,
        billing: 'unit1',
        cost_unit: 'points',
        total_cost: 25,
    });
    Object.assign(runs.F.metrics, {
        latency_ms: 105,
        credits: 0.25,
        billing: 'unit2',
        cost_unit: 'BRL',
        total_cost: 30,
    });
    const pair = compare().cases[0]!.comparisons[0]!;
    assert.equal(pair.comparison, 'end_to_end');
    assert.equal(pair.delta.latency_ms, 5);
    assert.equal(pair.delta.credits, null);
    assert.equal(pair.delta.total_cost, null);
    runs.E.question = runs.F.question;
    runs.E.question_sha256 = runs.F.question_sha256;
    assert.deepEqual(compare().cases[0]!.differences, ['D/E:conditions']);
});

test('changed revisions are not comparable and artifact or manifest tampering invalidates the trial', (t) => {
    const { root, compare, runs, hybrid, consolidated } = fixture(t);
    const other = generate(root, 'hybrid', true);
    runs.E.manifests = [other.source];
    assert.deepEqual(compare().cases[0]!.differences, ['E:snapshot_or_coverage']);
    assert.deepEqual(compare().cases[0]!.comparisons, []);
    runs.E.manifests = [hybrid.source];
    const file = path.join(hybrid.dir, 'manifest.json');
    const original = fs.readFileSync(file);
    fs.writeFileSync(file, JSON.stringify({ ...hybrid.manifest, branch: 'other' }));
    assert.throws(compare, /manifest digest/);
    fs.writeFileSync(file, original);
    fs.appendFileSync(path.join(consolidated.dir, consolidated.manifest.artifacts[0]!.localPath), 'x');
    assert.throws(compare, /artifact digest/);
});

test('rejects reused attempts, fabricated citations, stale ledger entries and missing measurements', (t) => {
    const { root, input } = fixture(t);
    const run = input.cases[0]!.runs.F;
    assert('delivered' in run);
    for (const [field, change] of Object.entries({
        attempts: { workflow_id: input.cases[1]!.runs.G.workflow_id },
        request: { request_id: input.cases[0]!.runs.D.request_id },
        invented: { citations: ['f'.repeat(64)] },
        duplicate: { citations: Array(2).fill(input.cases[0]!.runs.F.citations[0]) },
        delivered: { delivered: [] },
        count: { verified_citations: 0 },
        other: { handoff_id: 'T1-03-02' },
        coordinates: { delivered: [{ ...run.delivered[0]!, first: 900 }] },
        controls: { controls_sha256: 'a'.repeat(64) },
        question: { question: 'Cópia diferente' },
        model: { model: 'other' },
        budget: { metrics: { ...input.cases[0]!.runs.F.metrics, budget_exhausted: true } },
        partial: { status: 'PARCIAL' },
        measurements: { metrics: {} },
        review: { review: {} },
        missing: { status: 'unknown' },
    })) {
        const altered = structuredClone(input);
        Object.assign(altered.cases[0]!.runs.F, change);
        assert.throws(() => compareProviders(altered, root), /Ensaio inválido/, field);
    }
});
