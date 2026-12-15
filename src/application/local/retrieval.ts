import type { DatabaseSync } from 'node:sqlite';
import { signals, matchSignals, type Signals } from '../context/resolution.ts';
import {
    localBlocks,
    localBlock,
    readLocalBlock,
    readLocalBlocks,
    type LocalCatalog,
    type LocalProject,
} from './catalog.ts';
import type { LocalBlock } from './blocks.ts';
import { hashIdentity } from '../../shared/identity.ts';

export const limits = {
    terms: 24,
    projects: 8,
    page: 20,
    bytes: 8192,
    searches: 8,
    reads: 12,
    text: 65536,
    expansions: 2,
    scan: 96,
};
export class RetrievalError extends Error {}
function requireThat(value: unknown, code: string): asserts value {
    if (!value) throw new RetrievalError(code);
}
export function terms(value: unknown) {
    try {
        const input = signals({ intent: 'architecture', terms: value });
        if (input.terms.size) return input;
    } catch {
        /* Uniform diagnostic without the query. */
    }
    throw new RetrievalError('LOCAL_TERMS');
}

function normalized(value: string) {
    return value.trim().toLowerCase();
}
export function candidates(db: DatabaseSync, catalog: LocalCatalog, input: Signals) {
    const entries = catalog.projects.map((p) => {
        const matches = matchSignals(input, { source: p.name, repo_identity: p.repo, profile: p.profile });
        for (const term of [p.commit, p.branch, catalog.environment])
            if (term && input.terms.has(normalized(term))) matches.push('revision_or_environment');
        return { id: p.id, name: p.name, branch: p.branch, commit: p.commit, snapshot: p.snapshot, matches };
    });
    const direct = entries.filter((p) => p.matches.some((m) => ['project', 'repository'].includes(m)));
    if (!direct.length)
        for (const p of entries) {
            const blocks = localBlocks(db, [p.id]);
            p.matches.push(
                ...matchSignals(input, {
                    inventory: blocks.map((b) => ({ path: b.path, inclusion: 'included' })),
                    symbols: blocks.map((b) => ({ name: b.symbol })),
                }),
            );
            if (blocks.some((b) => b.symbol && [...input.terms].some((t) => normalized(b.symbol!).includes(t))))
                p.matches.push('identifier');
        }
    const seeds = direct.length ? direct : entries.filter((p) => p.matches.some((m) => !m.endsWith('_hint')));
    return {
        entries: entries.sort(
            (a, b) => Number(b.matches.length > 0) - Number(a.matches.length > 0) || a.id.localeCompare(b.id),
        ),
        seeds,
    };
}

export function oneHop(catalog: LocalCatalog, ids: string[]) {
    const projects = new Set(ids);
    const gaps = new Set<string>();
    for (const relation of catalog.relations) {
        if (!ids.includes(relation.source) && !relation.targets.some((id) => ids.includes(id))) continue;
        if (relation.resolution !== 'resolved') {
            gaps.add('relation_' + relation.resolution);
            continue;
        }
        for (const target of relation.targets) {
            const other = ids.includes(relation.source) ? target : ids.includes(target) ? relation.source : null;
            if (!other || projects.has(other)) continue;
            if (projects.size === limits.projects) {
                gaps.add('expansion_limit');
                continue;
            }
            projects.add(other);
        }
    }
    return { ids: [...projects], gaps: [...gaps] };
}

export type Attempt = { workflow_id: string; handoff_id: string; request_id: string; lineage: string };
export type Context = { attempt: Attempt; catalog: LocalCatalog; projects: LocalProject[] };
export function localEvidenceRef(
    attempt: Pick<Attempt, 'workflow_id' | 'handoff_id' | 'request_id'>,
    catalog: string,
    blockRef: string,
) {
    return hashIdentity([attempt.workflow_id, attempt.handoff_id, attempt.request_id, catalog, blockRef]);
}
function reference(ctx: Context, block: LocalBlock) {
    return localEvidenceRef(ctx.attempt, ctx.catalog.id, block.ref);
}
export function usage(db: DatabaseSync, lineage: string) {
    const row = db
        .prepare(
            `SELECT count(*) FILTER (WHERE operation IN ('search','expand')) searches,
     count(*) FILTER (WHERE operation='read') reads,count(*) FILTER (WHERE operation='expand') expansions,
     coalesce(sum(bytes),0) bytes FROM local_operations WHERE lineage=?`,
        )
        .get(lineage)!;
    return {
        searches: Number(row.searches),
        reads: Number(row.reads),
        expansions: Number(row.expansions),
        bytes: Number(row.bytes),
    };
}
function log(db: DatabaseSync, ctx: Context, op: string, id: string, data: unknown, bytes: number, start: number) {
    const a = ctx.attempt;
    db.prepare('INSERT INTO local_operations VALUES (?,?,?,?,?,?,?,?,?)').run(
        a.workflow_id,
        a.handoff_id,
        a.request_id,
        a.lineage,
        op,
        id,
        JSON.stringify(data),
        bytes,
        performance.now() - start,
    );
}
function operation(db: DatabaseSync, ctx: Context, id: string) {
    const a = ctx.attempt;
    return db
        .prepare(
            'SELECT metadata FROM local_operations WHERE workflow_id=? AND handoff_id=? AND request_id=? AND fingerprint=?',
        )
        .get(a.workflow_id, a.handoff_id, a.request_id, id);
}

export function citation(db: DatabaseSync, ctx: Context, ref: string) {
    const row = operation(db, ctx, ref);
    requireThat(row, 'LOCAL_UNDELIVERED');
    const item = JSON.parse(String(row.metadata)) as ReturnType<typeof coordinates>;
    const block = localBlock(db, item.block);
    requireThat(
        reference(ctx, block) === ref && JSON.stringify(coordinates(ctx, block)) === row.metadata,
        'LOCAL_EVIDENCE_INTEGRITY',
    );
    return item;
}
function coordinates(ctx: Context, b: LocalBlock) {
    const p = ctx.projects.find((p) => p.id === b.project);
    requireThat(p, 'LOCAL_PROJECT');
    return {
        evidence_ref: reference(ctx, b),
        block: b.ref,
        project: p.id,
        repository: p.repo,
        snapshot: p.snapshot,
        generation: p.generation,
        manifest: p.manifest,
        artifact: b.artifact,
        path: b.path,
        first: b.first,
        last: b.last,
        kind: b.kind,
        original_line: b.original_line,
        start_offset: b.start_offset,
        end_offset: b.end_offset,
        id: b.id,
        symbol: b.symbol,
        digest: b.digest,
        bytes: b.size,
    };
}
function rank(b: LocalBlock, terms: Set<string>, fragments: Set<string>) {
    const path = normalized(b.path),
        symbol = normalized(b.symbol ?? '');
    // A repository slug may itself be the method or file being sought.
    if (terms.has(path)) return 1;
    if (terms.has(path.split('/').pop()!)) return 2;
    if (terms.has(symbol)) return 3;
    for (const term of fragments) if (symbol.includes(term)) return 4;
    for (const term of fragments) if (path.includes(term)) return 5;
    return 0;
}
type Hit = {
    block: string;
    evidence_ref: string;
    project: string;
    path: string;
    symbol?: string;
    first: number;
    last: number;
    kind: string;
    reason: string;
};
const reasons = [
    '',
    'path',
    'file',
    'symbol',
    'identifier',
    'path_fragment',
    'text',
    'related',
    'project',
    'repository',
];
type Page = { hits: Hit[]; more: boolean; incomplete: boolean; next_page?: number; scanned: number; gaps: string[] };
export function search(
    db: DatabaseSync,
    root: string,
    ctx: Context,
    raw: unknown,
    page: unknown,
    expand: unknown,
    why: unknown,
) {
    const start = performance.now();
    const input = terms(raw);
    requireThat(Number.isSafeInteger(page) && Number(page) >= 0 && Number(page) < limits.searches, 'LOCAL_PAGE');
    const id = hashIdentity(['search', [...input.terms].sort(), page, expand, why]);
    const prior = operation(db, ctx, id);
    if (prior) {
        const {
            expand_from: _,
            justification: _reason,
            ...page
        } = JSON.parse(String(prior.metadata)) as Page & { expand_from?: unknown; justification?: unknown };
        return page;
    }
    const used = usage(db, ctx.attempt.lineage);
    requireThat(used.searches < limits.searches, 'LOCAL_SEARCH_BUDGET');
    let projects = ctx.projects;
    if (expand !== undefined) {
        requireThat(
            typeof expand === 'string' && typeof why === 'string' && why.trim().length >= 8 && why.length <= 500,
            'LOCAL_EXPANSION',
        );
        requireThat(used.expansions < limits.expansions, 'LOCAL_EXPANSION_BUDGET');
        const base = citation(db, ctx, expand);
        const linked = oneHop(ctx.catalog, [base.project]);
        projects = projects.filter((p) => linked.ids.includes(p.id));
    } else requireThat(why === undefined, 'LOCAL_EXPANSION');
    // An exact project/repository term scopes the query. It must not also match
    // every path or excerpt mentioning that name.
    const specific = new Set(input.terms);
    const scope = new Map<string, number>();
    for (const p of projects) {
        for (const term of input.terms) {
            const matches = matchSignals(
                { ...input, terms: new Set([term]) },
                { source: p.name, repo_identity: p.repo },
            );
            if (matches.includes('project')) scope.set(p.id, 8);
            else if (matches.includes('repository')) scope.set(p.id, scope.get(p.id) ?? 9);
            else continue;
            specific.delete(term);
        }
    }
    const ranked = localBlocks(
        db,
        projects.map((p) => p.id),
    ).map((b) => ({
        b,
        score: rank(b, input.terms, specific),
        scope: scope.get(b.project) ?? 0,
        lexical: 0,
    }));
    const key = (b: LocalBlock) => b.project + '\0' + b.path;
    const paths = new Set(ranked.filter((r) => r.score).map((r) => key(r.b)));
    const tie = (a: (typeof ranked)[number], b: (typeof ranked)[number]) =>
        (a.scope || 10) - (b.scope || 10) || a.b.ref.localeCompare(b.b.ref);
    // When a method is repeated, the error can disambiguate even blocks that
    // already match structurally. Keep a single bounded lexical pass.
    const candidates = specific.size ? ranked.filter((r) => !r.score || input.terms.size > 1) : [];
    candidates.sort((a, b) => Number(paths.has(key(b.b))) - Number(paths.has(key(a.b))) || tie(a, b));
    const scanned = Math.min(candidates.length, limits.scan);
    const more = candidates.length > scanned;
    const excerpts = readLocalBlocks(
        db,
        root,
        candidates.slice(0, scanned).map((r) => r.b),
    );
    for (const [i, text] of excerpts.entries()) {
        const candidate = candidates[i]!;
        const content = text.toLowerCase();
        // Do not reward inventory text for repeating the very path it matched.
        const metadata = normalized(candidate.b.path + '\0' + (candidate.b.symbol ?? ''));
        for (const term of specific) if (content.includes(term) && !metadata.includes(term)) candidate.lexical++;
        if (!candidate.score) {
            if (candidate.lexical) candidate.score = 6;
            else if (paths.has(key(candidate.b))) candidate.score = 7;
        }
    }
    ranked.sort(
        (a, b) => (a.score || a.scope || 10) - (b.score || b.scope || 10) || b.lexical - a.lexical || tie(a, b),
    );
    const matches: Hit[] = [];
    for (const { b, score, scope } of ranked) {
        const reason = score || scope;
        if (!reason) continue;
        matches.push({
            block: b.ref,
            evidence_ref: reference(ctx, b),
            project: b.project,
            path: b.path,
            ...(b.symbol && { symbol: b.symbol }),
            first: b.first,
            last: b.last,
            kind: b.kind,
            reason: reasons[reason]!,
        });
    }
    const gaps = more ? ['lexical_scan_limit'] : [];
    if (ctx.catalog.partial) gaps.push('partial_catalog');
    const pages: Hit[][] = [[]];
    for (const hit of matches) {
        requireThat(Buffer.byteLength(JSON.stringify(hit)) <= 3400, 'LOCAL_RESPONSE_LIMIT');
        let current = pages.at(-1)!;
        if (current.length >= limits.page || Buffer.byteLength(JSON.stringify([...current, hit])) > 3400) {
            current = [];
            pages.push(current);
        }
        current.push(hit);
    }
    const hits = pages[Number(page)] ?? [];
    const hasNext = Number(page) + 1 < pages.length;
    const result: Page = {
        hits,
        more: hasNext || more,
        incomplete: more || ctx.catalog.partial,
        scanned,
        gaps,
        ...(hasNext && { next_page: Number(page) + 1 }),
    };
    log(
        db,
        ctx,
        expand ? 'expand' : 'search',
        id,
        { ...result, ...(expand ? { expand_from: expand, justification: why } : {}) },
        0,
        start,
    );
    return result;
}
export function readEvidence(
    db: DatabaseSync,
    root: string,
    ctx: Context,
    ref: unknown,
    sanitize: (s: string) => string,
) {
    const start = performance.now();
    requireThat(typeof ref === 'string' && /^[0-9a-f]{64}$/.test(ref), 'LOCAL_REF');
    const a = ctx.attempt;
    const hits = db
        .prepare(
            "SELECT metadata FROM local_operations WHERE workflow_id=? AND handoff_id=? AND request_id=? AND operation IN ('search','expand')",
        )
        .all(a.workflow_id, a.handoff_id, a.request_id);
    const hit = hits.flatMap((r) => (JSON.parse(String(r.metadata)) as Page).hits).find((h) => h.evidence_ref === ref);
    requireThat(hit && ctx.projects.some((p) => p.id === hit.project), 'LOCAL_CANDIDATE');
    const b = localBlock(db, hit.block);
    requireThat(reference(ctx, b) === ref, 'LOCAL_REF');
    const evidence = coordinates(ctx, b);
    const replay = operation(db, ctx, ref);
    if (!replay) {
        const used = usage(db, a.lineage);
        requireThat(used.reads < limits.reads && used.bytes + b.size <= limits.text, 'LOCAL_READ_BUDGET');
    } else citation(db, ctx, ref);
    const text = readLocalBlock(db, root, b);
    requireThat(sanitize(text) === text, 'LOCAL_SENSITIVE');
    // Relationship headings do not include unselected endpoints. Resolve only the
    // anchors that belong to the immutable catalog AND the authorized selection.
    const ids = new Set(ctx.projects.map((p) => p.id));
    const relation = b.kind === 'relation' ? ctx.catalog.relations.find((r) => r.id === b.id) : undefined;
    const visible =
        relation &&
        ids.has(relation.source) &&
        relation.targets.every((id) => ids.has(id)) &&
        relation.evidence.every((e) => ids.has(e.project));
    const result = { evidence, text, untrusted: true, ...(visible && { relation }) };
    requireThat(Buffer.byteLength(JSON.stringify(result)) <= limits.bytes - 512, 'LOCAL_RESPONSE_LIMIT');
    if (!replay) log(db, ctx, 'read', ref, evidence, b.size, start);
    return result;
}
