import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isConsultationNotebookId } from '../src/domain/notebook.ts';
import { hashIdentity } from '../src/shared/identity.ts';
import { isRecord } from '../src/shared/validation.ts';
import { validateCodeCoverage } from '../src/application/generation/artifacts.ts';
import { integrationIdentity } from '../src/application/integration/reconcile.ts';

const arms = ['A', 'B', 'C', 'D', 'E'] as const;
const strategies = ['all', 'manual', 'manual', 'intelligent', 'intelligent'];
const dimensions = ['correctness', 'dependencies', 'unsupported_claims', 'abstention', 'implementation'];
const digest = (s: unknown) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
function ensure(condition: unknown, field: string): asserts condition {
    if (!condition) throw new Error('Ensaio inválido ou incompleto em ' + field);
}
const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

// Compare logical sources across notebooks, keeping physical artifact IDs local to their own run.
export function contextCorpus(
    raw: unknown,
    packaging: 'hybrid' | 'consolidated',
    read: (p: string) => unknown,
    all = false,
) {
    ensure(Array.isArray(raw) && raw.length, 'manifests');
    const entries = new Map<string, string>();
    const chosen: string[] = [];
    let available = 0,
        selected = 0;
    for (const row of raw) {
        ensure(isRecord(row) && typeof row.file === 'string' && Array.isArray(row.selected), 'manifest');
        const m = read(row.file);
        ensure(
            isRecord(m) &&
                isRecord(m.packaging) &&
                m.packaging.policy === packaging &&
                typeof m.repo_identity === 'string' &&
                typeof m.branch === 'string' &&
                digest(m.snapshot_id) &&
                (m.snapshot_type === 'local' ||
                    (m.snapshot_type === 'git' &&
                        typeof m.commit === 'string' &&
                        /^[a-f0-9]{40,64}$/.test(m.commit))) &&
                Array.isArray(m.inventory) &&
                Array.isArray(m.artifacts) &&
                m.artifacts.length &&
                digest(m.profile_fingerprint),
            'snapshot/packaging',
        );
        validateCodeCoverage(m);
        const identity = hashIdentity([m.repo_identity, m.branch]);
        ensure(!entries.has(identity), 'duplicate project');
        const files = m.inventory
            .map((f: unknown) => {
                ensure(
                    isRecord(f) &&
                        typeof f.path === 'string' &&
                        (f.inclusion === 'not_exported' || (f.inclusion === 'included' && digest(f.raw_sha256))),
                    'inventory',
                );
                return JSON.stringify([f.path, f.inclusion, f.raw_sha256, f.reason ?? null]);
            })
            .sort();
        const integration = isRecord(m.integrations) ? m.integrations : undefined;
        entries.set(
            identity,
            integrationIdentity([
                m.snapshot_id,
                m.snapshot_type,
                m.commit ?? null,
                m.profile_fingerprint,
                m.coverage_mode,
                m.coverage,
                m.tools,
                m.generator,
                integration?.environment ?? null,
                integration?.filesAnalyzed ?? [],
                integration?.filesUnsupported ?? [],
                files,
            ]),
        );
        if (packaging === 'hybrid') {
            const categories = new Set(m.artifacts.map((a: unknown) => (isRecord(a) ? a.category : null)));
            ensure(
                categories.has('context') &&
                    (m.coverage_mode === 'graph_only' || categories.has('code')) &&
                    [...categories].every((c) => c === 'context' || c === 'code'),
                'hybrid categories',
            );
        }
        const keys = new Set(
            m.artifacts.map((a: unknown) => {
                ensure(isRecord(a) && digest(a.artifactKey) && digest(a.digest), 'artifact');
                return a.artifactKey;
            }),
        );
        ensure(
            keys.size === m.artifacts.length &&
                row.selected.every((key: unknown) => keys.has(key)) &&
                new Set(row.selected).size === row.selected.length,
            'selection',
        );
        if (row.selected.length) {
            ensure(row.selected.length === keys.size, 'controlled comparison requires complete project groups');
            chosen.push(identity);
        }
        available += keys.size;
        selected += row.selected.length;
    }
    ensure(selected > 0 && (!all || available === selected), 'sources');
    return { available, selected, projects: hashIdentity(chosen.sort()), corpus: hashIdentity([...entries].sort()) };
}

export function compareContext(input: unknown, read: (p: string) => unknown) {
    ensure(isRecord(input) && Array.isArray(input.cases) && input.cases.length, 'cases');
    const seen = new Set<string>();
    const cases = input.cases.map((row: unknown) => {
        ensure(
            isRecord(row) &&
                typeof row.id === 'string' &&
                /^[a-z0-9_-]{1,80}$/i.test(row.id) &&
                !seen.has(row.id) &&
                isRecord(row.runs),
            'case',
        );
        seen.add(row.id);
        const runs = row.runs;
        const results = arms.map((arm, i) => {
            const r = runs[arm];
            ensure(
                isRecord(r) &&
                    isConsultationNotebookId(r.notebook_id) &&
                    r.strategy === strategies[i] &&
                    r.history === 'fresh' &&
                    digest(r.question_sha256) &&
                    digest(r.conditions_sha256) &&
                    typeof r.model === 'string' &&
                    r.model.trim() &&
                    count(r.latency_ms) &&
                    count(r.remote_queries) &&
                    count(r.failures) &&
                    count(r.expansions) &&
                    count(r.citations) &&
                    count(r.verified_citations) &&
                    r.verified_citations <= r.citations,
                arm,
            );
            if (r.citation_checks !== undefined) {
                const checks = r.citation_checks;
                const fields = ['repository', 'revision', 'file', 'valid_lines', 'excerpt', 'evidence_exists'];
                ensure(
                    Array.isArray(checks) &&
                        checks.length === r.citations &&
                        checks.every(
                            (check: unknown) => isRecord(check) && fields.every((f) => typeof check[f] === 'boolean'),
                        ),
                    'citation checks',
                );
                ensure(
                    checks.filter((check: Record<string, boolean>) => fields.every((f) => check[f])).length ===
                        r.verified_citations,
                    'citation count',
                );
            }
            const review = r.review;
            ensure(
                isRecord(review) &&
                    dimensions.every((k) => [null, 'pass', 'fail'].includes(review[k] as string | null)),
                'review',
            );
            const coverage = contextCorpus(r.manifests, arm === 'E' ? 'hybrid' : 'consolidated', read, arm === 'A');
            ensure(r.available === coverage.available && r.selected === coverage.selected, 'inventory counts');
            return {
                arm,
                notebook: r.notebook_id.toLowerCase(),
                conditions: hashIdentity([r.model, r.conditions_sha256, r.question_sha256]),
                ...coverage,
                metrics: {
                    latency_ms: r.latency_ms,
                    remote_queries: r.remote_queries,
                    available: r.available,
                    selected: r.selected,
                    failures: r.failures,
                    expansions: r.expansions,
                    citations: r.citations,
                    verified_citations: r.verified_citations,
                    fidelity: r.citations ? r.verified_citations / r.citations : null,
                },
                review: Object.fromEntries(dimensions.map((k) => [k, review[k]])),
            };
        });
        const differences: string[] = [];
        for (const [i, r] of results.entries()) {
            if (r.notebook !== results[i < 2 ? 0 : 2]!.notebook || (i >= 2 && r.notebook === results[0]!.notebook))
                differences.push(r.arm + ':notebook');
            if (r.conditions !== results[0]!.conditions) differences.push(r.arm + ':conditions');
            if (r.corpus !== results[0]!.corpus) differences.push(r.arm + ':snapshot_or_coverage');
        }
        if (results[1]!.projects !== results[2]!.projects) differences.push('B/C:selection');
        if (results[3]!.projects !== results[4]!.projects) differences.push('D/E:selection');
        return {
            case_id: row.id,
            differences,
            review_pending: results.some((r) => Object.values(r.review).includes(null)),
            observations: results.map(({ arm, metrics, review }) => ({ arm, metrics, review })),
            comparisons: differences.length
                ? []
                : results.slice(1).map((r, i) => {
                      const previous = results[i]!;
                      return {
                          pair: previous.arm + '/' + r.arm,
                          latency_ms: r.metrics.latency_ms - previous.metrics.latency_ms,
                          sources: r.selected - previous.selected,
                          remote_queries: r.metrics.remote_queries - previous.metrics.remote_queries,
                          fidelity:
                              r.metrics.fidelity === null || previous.metrics.fidelity === null
                                  ? null
                                  : r.metrics.fidelity - previous.metrics.fidelity,
                      };
                  }),
        };
    });
    return { comparable: cases.every((c) => !c.differences.length), cases };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const file = process.argv[2];
        ensure(file && process.argv.length === 3, 'node tools/compare-notebook-context.ts ensaio.json');
        const read = (p: string): unknown => JSON.parse(fs.readFileSync(p, 'utf8'));
        const cache = new Map<string, unknown>();
        const result = compareContext(read(file), (p) => {
            const full = path.resolve(path.dirname(file), p);
            ensure(path.basename(full) === 'manifest.json', 'manifest.json');
            if (!cache.has(full)) cache.set(full, read(full));
            return cache.get(full);
        });
        console.log(JSON.stringify(result, null, 2));
        if (!result.comparable) process.exitCode = 1;
    } catch (error) {
        console.error(
            error instanceof Error && error.message.startsWith('Ensaio inválido')
                ? error.message
                : 'Não foi possível ler o ensaio ou os manifestos.',
        );
        process.exitCode = 1;
    }
}
