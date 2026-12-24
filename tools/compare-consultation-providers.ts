import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { hashIdentity, sha256 } from '../src/shared/identity.ts';
import { isRecord } from '../src/shared/validation.ts';
import { isConsultationNotebookId } from '../src/domain/notebook.ts';
import type { GeneratedManifest } from '../src/domain/artifact.ts';
import { validateManifest } from '../src/application/generation/artifacts.ts';
import { blockIndex, type LocalBlock } from '../src/application/local/blocks.ts';
import { verifiedFile } from '../src/application/local/verified-file.ts';
import { localEvidenceRef } from '../src/application/local/retrieval.ts';
import { contextCorpus } from './compare-notebook-context.ts';

const arms = ['D', 'E', 'F', 'G'] as const;
export const reviewFields = [
    'correctness',
    'root_cause',
    'dependencies',
    'citation_support',
    'coordinates',
    'unsupported_claims',
    'abstention',
    'requirements',
    'implementation',
    'rework',
] as const;
const counts = [
    'model_calls',
    'searches',
    'reads',
    'expansions',
    'bytes_retrieved',
    'disk_bytes',
    'failures',
    'human_interventions',
    'tokens',
];
const amounts = [
    'latency_ms',
    'generation_ms',
    'index_ms',
    'search_ms',
    'read_ms',
    'mcp_ms',
    'preparation_ms',
    'inference_ms',
    'credits',
    'preparation_cost',
    'inference_cost',
    'total_cost',
];
type Fields = Record<string, unknown>;
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const texts = (value: unknown): value is string[] => Array.isArray(value) && value.every(text);
const digest = (value: unknown): value is string => text(value) && /^[0-9a-f]{64}$/.test(value);
function check(ok: unknown, field: string): asserts ok {
    if (!ok) throw new Error('Ensaio inválido em ' + field);
}

// Compare the frozen inputs, never an earlier answer, a reference answer or a model's confidence.
export function controlHash(item: Fields) {
    const { question, objective, environment, requirements, external_conditions, criteria } = item;
    check(
        [question, objective, environment, external_conditions, criteria].every(text) && texts(requirements),
        'controls',
    );
    return hashIdentity([question, objective, environment, requirements, external_conditions, criteria]);
}

function measures(raw: unknown) {
    check(isRecord(raw), 'metrics');
    const values: Record<string, number | null> = {};
    for (const field of [...counts, ...amounts]) {
        const v = raw[field];
        check(
            v === null ||
                (typeof v === 'number' &&
                    Number.isFinite(v) &&
                    v >= 0 &&
                    (!counts.includes(field) || Number.isSafeInteger(v))),
            field,
        );
        values[field] = v;
    }
    const { billing, cost_unit, model_observed, budget_exhausted } = raw;
    check(
        [billing, cost_unit, model_observed].every((v) => v === null || text(v)) &&
            (typeof budget_exhausted === 'boolean' || budget_exhausted === null),
        'billing/model/budget',
    );
    if (amounts.some((f) => f.endsWith('_cost') && values[f] !== null))
        check(text(cost_unit) && text(billing), 'cost basis');
    return { values, billing, cost_unit, model_observed, budget_exhausted };
}

// Offline audit over a frozen copy. Validate the full files once per generation per comparison.
function archive(root: string) {
    const cache = new Map<string, { manifest: GeneratedManifest; blocks: LocalBlock[] }>();
    return (item: unknown) => {
        check(
            isRecord(item) &&
                digest(item.project) &&
                digest(item.generation) &&
                text(item.territory) &&
                digest(item.manifest),
            'generation',
        );
        const { project, territory, generation } = item;
        const key = hashIdentity([project, territory, generation, item.manifest]);
        const prior = cache.get(key);
        if (prior) return prior;
        const read = (name: string) => verifiedFile(root, territory, generation, name).bytes;
        const document = validateManifest(JSON.parse(read('manifest.json').toString()), generation);
        check(hashIdentity(document) === item.manifest, 'manifest digest');
        const manifest = document as unknown as GeneratedManifest;
        const index = blockIndex(project, manifest);
        for (const a of manifest.artifacts) {
            const bytes = read(a.localPath);
            check(sha256(bytes) === a.digest, 'artifact digest');
            index.index(a.artifactKey, bytes);
        }
        const result = { manifest, blocks: index.finish().blocks };
        cache.set(key, result);
        return result;
    };
}

function sources(run: Fields, load: ReturnType<typeof archive>, hybrid: boolean, environment: unknown) {
    check(Array.isArray(run.manifests) && run.manifests.length, 'manifests');
    const docs = new Map<string, GeneratedManifest>();
    const blocks = new Map<string, { block: LocalBlock; manifest: GeneratedManifest; digest: string }>();
    const rows = run.manifests.map((entry: unknown) => {
        check(
            isRecord(entry) &&
                typeof entry.selected === 'boolean' &&
                digest(entry.project) &&
                digest(entry.manifest) &&
                !docs.has(entry.project),
            'selection',
        );
        const { manifest, blocks: index } = load(entry);
        check(!manifest.integrations || manifest.integrations.environment === environment, 'environment');
        docs.set(entry.project, manifest);
        if (entry.selected)
            for (const block of index) blocks.set(block.ref, { block, manifest, digest: entry.manifest });
        return { file: entry.project, selected: entry.selected ? manifest.artifacts.map((a) => a.artifactKey) : [] };
    });
    const corpus = contextCorpus(rows, hybrid ? 'hybrid' : 'consolidated', (p) => docs.get(p));
    return { blocks, corpus };
}

function localAbstention(run: Fields, metrics: ReturnType<typeof measures>) {
    if (run.abstention !== true) return false;
    const empty = (value: unknown) => Array.isArray(value) && value.length === 0;
    check(
        run.status === 'PARCIAL' &&
            empty(run.citations) &&
            empty(run.findings) &&
            run.conclusion === undefined &&
            run.flow === undefined &&
            run.diagram === undefined,
        'local abstention',
    );
    for (const field of [
        'claims',
        'refs',
        'evidence',
        'relationships',
        'hypotheses',
        'impacts',
        'business_rules',
        'data_lineage',
        'alternatives',
        'validation',
        'recommended_actions',
    ]) {
        check(run[field] === undefined || empty(run[field]), 'abstention claims');
    }
    // These counters belong to this workflow/handoff/request, never to the whole lineage.
    const { searches, expansions } = metrics.values;
    check((searches ?? 0) > 0 || (expansions ?? 0) > 0, 'abstention search');
    return true;
}

function evidence(
    run: Fields,
    local: boolean,
    blocks: ReturnType<typeof sources>['blocks'],
    metrics: ReturnType<typeof measures>,
) {
    const { workflow_id, handoff_id, request_id, catalog_id, citations, delivered } = run;
    check(Array.isArray(citations), 'citations');
    const abstention = local && localAbstention(run, metrics);
    let verified = 0;
    if (local) {
        check(
            text(workflow_id) && text(handoff_id) && text(request_id) && digest(catalog_id) && Array.isArray(delivered),
            'local ledger',
        );
        const refs = new Set<string>();
        for (const e of delivered) {
            check(isRecord(e) && digest(e.block) && digest(e.evidence_ref) && !refs.has(e.evidence_ref), 'delivery');
            const record = blocks.get(e.block);
            check(record, 'block');
            const { block: b, manifest: m } = record;
            check(
                localEvidenceRef({ workflow_id, handoff_id, request_id }, catalog_id, b.ref) === e.evidence_ref &&
                    e.project === b.project &&
                    e.repository === m.repo_identity &&
                    e.snapshot === m.snapshot_id &&
                    e.generation === m.generation_id &&
                    e.manifest === record.digest &&
                    e.artifact === b.artifact &&
                    e.path === b.path &&
                    e.first === b.first &&
                    e.last === b.last &&
                    e.kind === b.kind &&
                    e.id === b.id &&
                    e.symbol === b.symbol &&
                    e.original_line === b.original_line &&
                    e.start_offset === b.start_offset &&
                    e.end_offset === b.end_offset &&
                    e.bytes === b.size &&
                    e.digest === b.digest,
                'evidence identity',
            );
            refs.add(e.evidence_ref);
        }
        check(
            citations.every(digest) &&
                new Set(citations).size === citations.length &&
                citations.every((ref) => refs.has(ref)),
            'undelivered citation',
        );
        verified = citations.length;
        if (run.status === 'OK' || (run.status === 'PARCIAL' && !abstention)) check(verified > 0, 'missing evidence');
    } else {
        // Do not manufacture a local delivery ledger for NotebookLM. Incomplete transcriptions remain unverified.
        check(delivered === undefined && citations.every(isRecord), 'remote citations');
        for (const e of citations)
            if (
                [...blocks.values()].some(
                    ({ block: b, manifest: m }) =>
                        text(e.id) &&
                        e.id === b.id &&
                        e.repository === m.repo_identity &&
                        e.snapshot === m.snapshot_id &&
                        e.path === b.path &&
                        Number.isSafeInteger(e.first) &&
                        Number.isSafeInteger(e.last) &&
                        Number(e.first) > 0 &&
                        b.first <= Number(e.first) &&
                        Number(e.first) <= Number(e.last) &&
                        Number(e.last) <= b.last,
                )
            )
                verified++;
    }
    check(run.verified_citations === verified && run.citation_count === citations.length, 'citation counts');
    return {
        ...(local && { abstention }),
        citations: citations.length,
        citation_count: citations.length,
        verified_citations: verified,
        reference_rate: citations.length ? verified / citations.length : null,
    };
}

export function compareProviders(input: unknown, root: string) {
    check(
        isRecord(input) && typeof input.synthetic === 'boolean' && Array.isArray(input.cases) && input.cases.length,
        'cases',
    );
    const load = archive(root),
        seen = new Set<string>(),
        workflows = new Set<string>(),
        requests = new Set<string>();
    const cases = input.cases.map((item: unknown) => {
        check(
            isRecord(item) &&
                text(item.id) &&
                /^[a-z0-9_-]{1,80}$/i.test(item.id) &&
                !seen.has(item.id) &&
                isRecord(item.runs),
            'case',
        );
        seen.add(item.id);
        const controls = controlHash(item),
            runs = item.runs;
        check(Object.keys(runs).length === arms.length, 'arms');
        const observations = arms.map((arm) => {
            const run = runs[arm],
                local = arm === 'F' || arm === 'G';
            check(
                isRecord(run) &&
                    text(run.workflow_id) &&
                    !workflows.has(run.workflow_id) &&
                    text(run.request_id) &&
                    !requests.has(run.request_id),
                'independent runs',
            );
            workflows.add(run.workflow_id);
            requests.add(run.request_id);
            check(
                run.controls_sha256 === controls && text(run.question) && sha256(run.question) === run.question_sha256,
                'prepared question or controls',
            );
            check(
                local
                    ? run.provider === 'local' && run.model === 'MAI Code 2' && run.notebook_id === undefined
                    : run.provider === 'notebooklm' &&
                          isConsultationNotebookId(run.notebook_id) &&
                          run.strategy === 'intelligent' &&
                          run.history === 'fresh' &&
                          text(run.model),
                'provider',
            );
            const { blocks, corpus } = sources(run, load, arm === 'E' || arm === 'G', item.environment);
            const metrics = measures(run.metrics);
            const { review, status, gaps } = run;
            check(
                isRecord(review) &&
                    reviewFields.every((field) => [null, 'pass', 'fail'].includes(review[field] as string | null)),
                'human review',
            );
            check(
                text(status) &&
                    ['OK', 'PARCIAL', 'BLOQUEADO', 'PENDENTE'].includes(status) &&
                    texts(gaps) &&
                    (status === 'OK' ? !metrics.budget_exhausted : gaps.length > 0),
                'classification',
            );
            const citations = evidence(run, local, blocks, metrics);
            const observed = metrics.model_observed;
            return {
                arm,
                corpus,
                question_sha256: run.question_sha256,
                model: run.model,
                model_status: observed === null ? 'unknown' : observed === run.model ? 'matched' : 'mismatch',
                notebook: run.notebook_id,
                status,
                gaps: gaps.length,
                ...citations,
                metrics,
                review: Object.fromEntries(reviewFields.map((field) => [field, review[field]])),
            };
        });
        const [d, e] = observations;
        const differences: string[] = [];
        if (d!.notebook !== e!.notebook || d!.model !== e!.model || d!.question_sha256 !== e!.question_sha256)
            differences.push('D/E:conditions');
        for (const row of observations) {
            if (row.model_status === 'mismatch') differences.push(row.arm + ':model_mismatch');
        }
        for (const [left, right] of [
            [0, 1],
            [2, 3],
        ] as const) {
            const x = observations[left]!,
                y = observations[right]!;
            if (
                x.model_status !== 'unknown' &&
                y.model_status !== 'unknown' &&
                x.metrics.model_observed !== y.metrics.model_observed
            )
                differences.push(x.arm + '/' + y.arm + ':observed_model');
        }
        for (const row of observations.slice(1)) {
            if (row.corpus.corpus !== d!.corpus.corpus) differences.push(row.arm + ':snapshot_or_coverage');
            if (row.corpus.projects !== d!.corpus.projects) differences.push(row.arm + ':selection');
        }
        const comparisons = differences.length
            ? []
            : [
                  [0, 2],
                  [1, 3],
                  [2, 3],
              ].map(([a, b]) => {
                  const x = observations[a!]!,
                      y = observations[b!]!;
                  const delta: Record<string, number | null> = {};
                  for (const key of [...counts, ...amounts]) {
                      const left = x.metrics.values[key],
                          right = y.metrics.values[key];
                      const cost = key.endsWith('_cost') || key === 'credits';
                      const matched =
                          !cost ||
                          (text(x.metrics.billing) &&
                              x.metrics.billing === y.metrics.billing &&
                              x.metrics.cost_unit === y.metrics.cost_unit);
                      delta[key] = matched && left != null && right != null ? right - left : null;
                  }
                  return {
                      pair: x.arm + '/' + y.arm,
                      comparison: x.question_sha256 === y.question_sha256 ? 'controlled_inputs' : 'end_to_end',
                      models_verified: !input.synthetic && x.model_status === 'matched' && y.model_status === 'matched',
                      delta,
                  };
              });
        return {
            id: item.id,
            differences,
            comparisons,
            review_pending: observations.some((run) => Object.values(run.review).includes(null)),
            observations: observations.map(({ corpus, notebook, ...row }) => row),
        };
    });
    return {
        synthetic: input.synthetic,
        comparable: cases.every((item) => item.differences.length === 0),
        models_verified:
            !input.synthetic && cases.every((item) => item.observations.every((row) => row.model_status === 'matched')),
        cases,
    };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const file = process.argv[2];
        check(file && process.argv.length === 3, 'node tools/compare-consultation-providers.ts ensaio.json');
        const result = compareProviders(JSON.parse(fs.readFileSync(file, 'utf8')), path.dirname(path.resolve(file)));
        console.log(JSON.stringify(result, null, 2));
        if (!result.comparable) process.exitCode = 1;
    } catch (error) {
        console.error(
            error instanceof Error && error.message.startsWith('Ensaio inválido em ')
                ? error.message
                : 'Falha ao verificar o ensaio congelado.',
        );
        process.exitCode = 1;
    }
}
