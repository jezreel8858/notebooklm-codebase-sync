import { isRecord } from '../../shared/validation.ts';
import type { IntegrationRelation } from '../../domain/integration.ts';

export interface ContextProject {
    key: string;
    name: string;
    repository: string;
    notebook: string;
    environment: string | null;
    commit?: string;
    snapshot: string;
    generation: string;
    groups: { number: number; category?: 'code' | 'context' }[];
    matches: string[];
    gaps: string[];
}

const intents = ['visual', 'bug', 'business', 'impact', 'architecture', 'integration', 'http', 'soap', 'amqp'];
export function signals(value: unknown) {
    if (
        !isRecord(value) ||
        typeof value.intent !== 'string' ||
        !intents.includes(value.intent) ||
        !Array.isArray(value.terms) ||
        value.terms.length > 24 ||
        !value.terms.every(
            (t: unknown) =>
                typeof t === 'string' && t.trim().length >= 2 && t.length <= 256 && !/[\p{Cc}\p{Cf}]/u.test(t),
        ) ||
        (value.environment !== undefined &&
            (typeof value.environment !== 'string' || !value.environment || value.environment.length > 80)) ||
        (value.revision !== undefined &&
            (typeof value.revision !== 'string' || !/^([a-f0-9]{7,64})$/.test(value.revision))) ||
        Object.keys(value).some((k) => !['intent', 'terms', 'environment', 'revision'].includes(k))
    )
        throw new Error('Sinais inválidos.');
    return {
        intent: value.intent,
        terms: new Set<string>(value.terms.map((s: string) => s.trim().toLowerCase())),
        environment: value.environment,
        revision: value.revision,
    };
}

export type Signals = ReturnType<typeof signals>;
export function matchSignals(input: Signals, manifest: Record<string, unknown>) {
    const hits = new Set<string>();
    const exact = (kind: string, v: unknown) => {
        if (typeof v === 'string' && input.terms.has(v.toLowerCase())) hits.add(kind);
    };
    exact('project', manifest.source);
    // Functional names and layer hints narrow the displayed candidates only.
    if (typeof manifest.source === 'string') {
        const tokens = manifest.source.toLowerCase().split(/[-_. ]+/);
        for (const token of tokens) {
            if (input.terms.has(token)) hits.add('name_hint');
        }
    }
    exact('profile_hint', manifest.profile);
    exact('repository', manifest.repo_identity);
    if (typeof manifest.repo_identity === 'string')
        exact(
            'repository',
            manifest.repo_identity
                .split('/')
                .pop()
                ?.replace(/\.git$/i, ''),
        );
    if (Array.isArray(manifest.inventory))
        for (const row of manifest.inventory) {
            if (!isRecord(row) || row.inclusion !== 'included' || typeof row.path !== 'string') continue;
            exact('path', row.path);
            const file = row.path.split('/').pop();
            exact('file', file);
            if (file && /\.(java|kt|cs|tsx?|jsx?|py)$/i.test(file)) exact('class_file', file.replace(/\.[^.]+$/, ''));
        }
    if (Array.isArray(manifest.symbols))
        for (const symbol of manifest.symbols)
            if (isRecord(symbol)) {
                exact('symbol', symbol.name);
                exact('symbol', symbol.qualified_name);
            }
    const projection = manifest.integrations;
    if (isRecord(projection) && Array.isArray(projection.facts))
        for (const fact of projection.facts)
            if (isRecord(fact)) {
                for (const key of [
                    'symbol',
                    'path',
                    'url',
                    'operation',
                    'soapAction',
                    'targetService',
                    'queue',
                    'exchange',
                    'routingKey',
                ])
                    exact(key === 'path' ? 'endpoint' : key, fact[key]);
                if (isRecord(fact.service)) exact('service', fact.service.local);
            }
    if (hits.has('project') || hits.has('repository')) hits.delete('name_hint');
    return [...hits].sort();
}

export function resolveContext(
    input: Signals,
    notebook: string,
    projects: ContextProject[],
    relations: IntegrationRelation[],
    limitations: string[] = [],
) {
    const gaps = new Set(limitations);
    const scope = projects.filter(
        (p) => p.notebook === notebook && (!input.environment || input.environment === p.environment),
    );
    const candidates = scope.filter(
        (p) => p.matches.length && (!input.revision || p.commit?.startsWith(input.revision)),
    );
    const direct = candidates.filter((p) => p.matches.some((m) => ['project', 'repository'].includes(m)));
    const seeds = direct.length ? direct : candidates.filter((p) => p.matches.some((m) => !m.endsWith('_hint')));
    const ambiguous =
        seeds.length > 1 &&
        (!direct.length ||
            new Set(seeds.map((p) => p.repository)).size !== seeds.length ||
            new Set(seeds.map((p) => p.name)).size !== seeds.length ||
            new Set(seeds.map((p) => p.environment)).size !== 1 ||
            seeds.some((p) => !p.environment));
    const chosen = new Map((ambiguous ? [] : seeds).map((p) => [p.key, p]));
    const byKey = new Map(scope.map((p) => [p.key, p]));
    const dependencies: { from: string; to: string; protocol: string; relation: string; evidence: number }[] = [];
    if (!seeds.length) gaps.add('no_exact_match');
    if (ambiguous) gaps.add('ambiguous_identity');
    const protocols = ['http', 'soap', 'amqp'];
    // One hop from verified seeds only. Never traverse newly discovered neighbors.
    if (input.intent !== 'visual' && chosen.size) {
        const seedKeys = new Set(chosen.keys());
        const matches = (ref: IntegrationRelation['source']) => {
            const p = byKey.get(ref.projectKey);
            return p && p.repository === ref.repoIdentity && p.snapshot === ref.snapshotId && p.commit === ref.commit
                ? p
                : undefined;
        };
        for (const r of relations) {
            if (protocols.includes(input.intent) && input.intent !== r.protocol) continue;
            if (!seedKeys.has(r.source.projectKey) && !r.targets.some((t) => seedKeys.has(t.projectKey))) continue;
            if (r.resolution !== 'resolved' || !r.targets.length) {
                gaps.add('relation_' + r.resolution);
                continue;
            }
            const a = matches(r.source);
            for (const t of r.targets) {
                if (!seedKeys.has(r.source.projectKey) && !seedKeys.has(t.projectKey)) continue;
                const b = matches(t);
                if (!a || !b || !a.environment || a.environment !== b.environment) {
                    gaps.add('dependency_unavailable');
                    continue;
                }
                if (a.key === b.key) continue;
                if (chosen.size >= 8 && (!chosen.has(a.key) || !chosen.has(b.key))) {
                    gaps.add('expansion_limit');
                    continue;
                }
                chosen.set(a.key, a);
                chosen.set(b.key, b);
                if (dependencies.length < 16)
                    dependencies.push({
                        from: a.name,
                        to: b.name,
                        protocol: r.protocol,
                        relation: r.id,
                        evidence: r.evidence.length,
                    });
                else gaps.add('relations_truncated');
            }
        }
        if (!dependencies.length) gaps.add('no_verified_relation');
    }
    const recommended = [...chosen.values()];
    for (const p of recommended) for (const gap of p.gaps) gaps.add(gap);
    const groups = recommended
        .flatMap((p) =>
            p.groups
                .filter(
                    (g) =>
                        input.intent !== 'architecture' ||
                        g.category !== 'code' ||
                        !p.groups.some((v) => v.category === 'context'),
                )
                .map((g) => g.number),
        )
        .sort((a, b) => a - b);
    const project = (p: ContextProject) => ({
        project: p.name,
        groups: p.groups.slice(0, 64).map((g) => g.number),
        environment: p.environment,
        ...(p.commit && { commit: p.commit }),
        reasons: p.matches.length ? p.matches : ['dependency'],
        snapshot_id: p.snapshot,
        generation_id: p.generation,
    });
    const overflow = groups.length > 64 || recommended.length > 8;
    if (overflow) gaps.add('selection_limit');
    return {
        candidates: candidates.slice(0, 12).map(project),
        candidate_count: candidates.length,
        recommended_projects: overflow ? [] : recommended.map(project),
        dependencies,
        recommended_groups: overflow ? [] : groups,
        ambiguities: ambiguous ? seeds.slice(0, 12).map((p) => p.name) : [],
        coverage_gaps: [...gaps].sort(),
        confidence_reasons:
            !chosen.size || overflow ? [...gaps].sort() : [direct.length ? 'named_project' : 'exact_metadata', ...gaps],
        confidence: !chosen.size || overflow ? 'low' : gaps.size || !direct.length ? 'medium' : 'high',
        manual_selection: true,
        available_projects: scope.length,
    };
}
