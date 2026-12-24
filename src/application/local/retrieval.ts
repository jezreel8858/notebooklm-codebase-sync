import type { DatabaseSync } from 'node:sqlite';
import { signals, matchSignals, type Signals } from '../context/resolution.ts';
import {
    localBlockBatches,
    localBlock,
    readLocalBlock,
    readLocalExcerpts,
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

// Engineering baseline, separate from the immutable budgets in historical preparations.
export const activeTimeLimitMs = 30_000;
function activeTime(db: DatabaseSync, lineage: string) {
    return Number(db.prepare('SELECT active_ms FROM local_time_budget WHERE lineage=?').get(lineage)?.active_ms ?? 0);
}

/** The MCP caller translates budget errors into a result inside its transaction.
 * Roll back the refused work, then record the elapsed time outside its savepoint. */
export function timedRetrieval<T>(
    db: DatabaseSync,
    attempt: Omit<Attempt, 'request_id'> & { request_id?: string },
    operation: 'resolve' | 'search' | 'expand' | 'read',
    action: (check: () => void) => T,
): T {
    const { workflow_id, handoff_id, request_id, lineage } = attempt;
    const interrupt = (reason: string) =>
        db
            .prepare(
                `INSERT INTO local_interruptions(workflow_id,handoff_id,request_id,lineage,operation,reason)
         VALUES(?,?,?,?,?,?) ON CONFLICT(workflow_id,handoff_id,operation,reason) DO NOTHING`,
            )
            .run(workflow_id, handoff_id, request_id ?? null, lineage, operation, reason).changes;
    const available = activeTimeLimitMs - activeTime(db, lineage);
    if (available <= 0) {
        interrupt('LOCAL_TIME_BUDGET');
        throw new RetrievalError('LOCAL_TIME_BUDGET');
    }
    const debit = db.prepare(
        `INSERT INTO local_time_budget(lineage,active_ms) VALUES(?,?)
        ON CONFLICT(lineage) DO UPDATE SET active_ms=active_ms+excluded.active_ms`,
    );
    const start = performance.now();
    const check = () => {
        const elapsed = performance.now() - start;
        requireThat(elapsed < available, 'LOCAL_TIME_BUDGET');
        return elapsed;
    };
    db.exec('SAVEPOINT local_retrieval');
    try {
        check();
        const result = action(check);
        debit.run(lineage, check());
        return result;
    } catch (error) {
        db.exec('ROLLBACK TO local_retrieval');
        const elapsed = performance.now() - start;
        // Only a budget refusal may survive the savepoint. It is neither a
        // completed operation nor proof of a search or delivered evidence.
        const failure = elapsed >= available ? new RetrievalError('LOCAL_TIME_BUDGET') : error;
        if (!(failure instanceof RetrievalError && failure.message.endsWith('_BUDGET')) || interrupt(failure.message))
            debit.run(lineage, elapsed);
        throw failure;
    } finally {
        db.exec('RELEASE local_retrieval');
    }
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
export function candidates(db: DatabaseSync, catalog: LocalCatalog, input: Signals, check?: () => void) {
    const entries = catalog.projects.map((p) => {
        check?.();
        const matches = matchSignals(input, { source: p.name, repo_identity: p.repo, profile: p.profile });
        for (const term of [p.commit, p.branch, catalog.environment])
            if (term && input.terms.has(normalized(term))) matches.push('revision_or_environment');
        return { id: p.id, name: p.name, branch: p.branch, commit: p.commit, snapshot: p.snapshot, matches };
    });
    const direct = entries.filter((p) => p.matches.some((m) => ['project', 'repository'].includes(m)));
    if (!direct.length)
        for (const p of entries) {
            const matches = new Set<string>();
            let identifier = false;
            for (const blocks of localBlockBatches(db, [p.id], check)) {
                for (const match of matchSignals(input, {
                    inventory: blocks.map((b) => ({ path: b.path, inclusion: 'included' })),
                    symbols: blocks.map((b) => ({ name: b.symbol })),
                }))
                    matches.add(match);
                identifier ||= blocks.some(
                    (b) => b.symbol && [...input.terms].some((t) => normalized(b.symbol!).includes(t)),
                );
            }
            p.matches.push(...[...matches].sort());
            if (identifier) p.matches.push('identifier');
        }
    const seeds = direct.length ? direct : entries.filter((p) => p.matches.some((m) => !m.endsWith('_hint')));
    return {
        entries: entries.sort(
            (a, b) => Number(b.matches.length > 0) - Number(a.matches.length > 0) || a.id.localeCompare(b.id),
        ),
        seeds,
    };
}

export function oneHop(catalog: LocalCatalog, ids: string[], allowed?: ReadonlySet<string>, check?: () => void) {
    const projects = new Set(ids);
    const gaps = new Set<string>();
    for (const relation of catalog.relations) {
        check?.();
        if (!ids.includes(relation.source) && !relation.targets.some((id) => ids.includes(id))) continue;
        if (relation.resolution !== 'resolved') {
            gaps.add('relation_' + relation.resolution);
            continue;
        }
        for (const target of relation.targets) {
            check?.();
            const other = ids.includes(relation.source) ? target : ids.includes(target) ? relation.source : null;
            if (!other || projects.has(other)) continue;
            if (allowed && !allowed.has(other)) {
                gaps.add('expansion_restricted');
                continue;
            }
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
        active_ms: activeTime(db, lineage),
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
type Ranked = { ref: string; key: string; score: number; scope: number; lexical: number };
type Projection = { pages: [string, number][][]; overflow: boolean; lexicalLimit: boolean };
const pageBytes = 3400;

function hit(ctx: Context, b: LocalBlock, reason: number): Hit {
    requireThat(ctx.projects.some((p) => p.id === b.project) && reasons[reason], 'LOCAL_EVIDENCE_INTEGRITY');
    return {
        block: b.ref,
        evidence_ref: reference(ctx, b),
        project: b.project,
        path: b.path,
        ...(b.symbol && { symbol: b.symbol }),
        first: b.first,
        last: b.last,
        kind: b.kind,
        reason: reasons[reason]!,
    };
}

// Only the lexical window and the reachable pages need a sorted prefix.
// Sorting bounded runs also keeps deadline checks out of the comparison function.
function best(rows: Ranked[], keep: number, compare: (a: Ranked, b: Ranked) => number, check: () => void) {
    const result: Ranked[] = [];
    for (const row of rows) {
        result.push(row);
        if (result.length === keep * 2) {
            check();
            result.sort(compare).length = keep;
        }
    }
    check();
    return result.sort(compare).slice(0, keep);
}

function rankPages(
    db: DatabaseSync,
    root: string,
    ctx: Context,
    projects: LocalProject[],
    input: Signals,
    page: number,
    check: () => void,
) {
    // An exact project/repository term scopes the query, not every path or excerpt.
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
    const paths = new Set<string>();
    const ranked = new Map<Ranked, LocalBlock>();
    const candidates: Ranked[] = [];
    const tie = (a: Ranked, b: Ranked) => (a.scope || 10) - (b.scope || 10) || a.ref.localeCompare(b.ref);
    const order = (a: Ranked, b: Ranked) =>
        (a.score || a.scope || 10) - (b.score || b.scope || 10) || b.lexical - a.lexical || tie(a, b);
    const keep = limits.page * limits.searches + 1;
    for (const blocks of localBlockBatches(
        db,
        projects.map((p) => p.id),
        check,
    )) {
        for (const b of blocks) {
            const score = rank(b, input.terms, specific);
            const key = specific.size ? b.project + '\0' + b.path : '';
            if (score) paths.add(key);
            const row = { ref: b.ref, key, score, scope: scope.get(b.project) ?? 0, lexical: 0 };
            if (score || row.scope) ranked.set(row, b);
            if (specific.size && (!score || input.terms.size > 1)) candidates.push(row);
        }
        // Retain only reachable structural hits. Lexical matches are promoted
        // below, including any that fell outside this prefix before scanning.
        if (ranked.size >= 2 * keep) {
            for (const row of [...ranked.keys()].sort(order).slice(keep)) ranked.delete(row);
        }
    }
    const lexical = best(
        candidates,
        limits.scan,
        (a, b) => Number(paths.has(b.key)) - Number(paths.has(a.key)) || tie(a, b),
        check,
    );
    const { descriptors, texts } = readLocalExcerpts(
        db,
        root,
        lexical.map((row) => row.ref),
        check,
    );
    for (const [i, text] of texts.entries()) {
        const candidate = lexical[i]!;
        const b = descriptors[i]!;
        const content = text.toLowerCase();
        const metadata = normalized(b.path + '\0' + (b.symbol ?? ''));
        for (const term of specific) if (content.includes(term) && !metadata.includes(term)) candidate.lexical++;
        if (!candidate.score) {
            if (candidate.lexical) candidate.score = 6;
            else if (paths.has(candidate.key)) candidate.score = 7;
        }
        if (candidate.score || candidate.scope) ranked.set(candidate, b);
    }
    check();
    const ordered = [...ranked.keys()].sort(order).slice(0, keep);
    const projection: Projection = { pages: [[]], overflow: false, lexicalLimit: candidates.length > lexical.length };
    const hits: Hit[] = [];
    let bytes = 2;
    for (const [i, row] of ordered.entries()) {
        if (i % 16 === 0) check();
        const reason = row.score || row.scope;
        const result = hit(ctx, ranked.get(row)!, reason);
        const size = Buffer.byteLength(JSON.stringify(result));
        requireThat(size + 2 <= pageBytes, 'LOCAL_RESPONSE_LIMIT');
        let current = projection.pages.at(-1)!;
        if (current.length >= limits.page || bytes + size + Number(!!current.length) > pageBytes) {
            if (projection.pages.length === limits.searches) {
                projection.overflow = true;
                break;
            }
            current = [];
            bytes = 2;
            projection.pages.push(current);
        }
        bytes += size + Number(!!current.length);
        current.push([row.ref, reason]);
        if (page === projection.pages.length - 1) hits.push(result);
    }
    return { projection, scanned: lexical.length, hits };
}

export function search(
    db: DatabaseSync,
    root: string,
    ctx: Context,
    raw: unknown,
    page: unknown,
    expand: unknown,
    why: unknown,
) {
    const input = terms(raw);
    requireThat(Number.isSafeInteger(page) && Number(page) >= 0 && Number(page) < limits.searches, 'LOCAL_PAGE');
    const a = ctx.attempt;
    const query = [...input.terms].sort();
    const key = [a.workflow_id, a.handoff_id, a.request_id];
    const fingerprint = hashIdentity([
        'local-ranking-v1',
        key,
        a.lineage,
        ctx.catalog.id,
        ctx.catalog.scope,
        ctx.projects.map((p) => p.id).sort(),
        query,
        expand,
        why,
    ]);
    const id = hashIdentity([fingerprint, page]);
    // Old pages remain replayable under their original attempt without inventing a projection.
    const prior = operation(db, ctx, id) ?? operation(db, ctx, hashIdentity(['search', query, page, expand, why]));
    if (prior) {
        const {
            expand_from: _,
            justification: _reason,
            ...saved
        } = JSON.parse(String(prior.metadata)) as Page & { expand_from?: unknown; justification?: unknown };
        return saved;
    }
    return timedRetrieval(db, a, expand === undefined ? 'search' : 'expand', (check) => {
        const start = performance.now();
        const used = usage(db, a.lineage);
        requireThat(used.searches < limits.searches, 'LOCAL_SEARCH_BUDGET');
        let projects = ctx.projects;
        if (expand !== undefined) {
            requireThat(
                typeof expand === 'string' && typeof why === 'string' && why.trim().length >= 8 && why.length <= 500,
                'LOCAL_EXPANSION',
            );
            requireThat(used.expansions < limits.expansions, 'LOCAL_EXPANSION_BUDGET');
            const base = citation(db, ctx, expand);
            const linked = oneHop(ctx.catalog, [base.project], new Set(projects.map((p) => p.id)), check);
            projects = projects.filter((p) => linked.ids.includes(p.id));
        } else requireThat(why === undefined, 'LOCAL_EXPANSION');
        const existing = db
            .prepare(
                `SELECT projection FROM local_search_pages
            WHERE workflow_id=? AND handoff_id=? AND request_id=? AND fingerprint=?`,
            )
            .get(...key, fingerprint);
        let projection: Projection;
        let hits: Hit[];
        let scanned = 0;
        if (existing) {
            const saved = JSON.parse(String(existing.projection)) as { data: Projection; digest: string };
            requireThat(saved.digest === hashIdentity([fingerprint, saved.data]), 'LOCAL_EVIDENCE_INTEGRITY');
            projection = saved.data;
            hits = (projection.pages[Number(page)] ?? []).map(([ref, reason]) => hit(ctx, localBlock(db, ref), reason));
        } else {
            ({ projection, scanned, hits } = rankPages(db, root, ctx, projects, input, Number(page), check));
            const encoded = JSON.stringify({ data: projection, digest: hashIdentity([fingerprint, projection]) });
            db.prepare('INSERT INTO local_search_pages VALUES (?,?,?,?,?)').run(...key, fingerprint, encoded);
        }
        requireThat(Buffer.byteLength(JSON.stringify(hits)) <= pageBytes, 'LOCAL_RESPONSE_LIMIT');
        const next = Number(page) + 1 < projection.pages.length;
        const gaps = projection.lexicalLimit ? ['lexical_scan_limit'] : [];
        if (ctx.catalog.partial) gaps.push('partial_catalog');
        if (!next && projection.overflow) gaps.push('search_page_limit');
        const result: Page = {
            hits,
            more: next || projection.overflow || projection.lexicalLimit,
            incomplete: !!gaps.length,
            scanned,
            gaps,
            ...(next && { next_page: Number(page) + 1 }),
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
    });
}
export function readEvidence(
    db: DatabaseSync,
    root: string,
    ctx: Context,
    ref: unknown,
    sanitize: (s: string) => string,
) {
    requireThat(typeof ref === 'string' && /^[0-9a-f]{64}$/.test(ref), 'LOCAL_REF');
    const a = ctx.attempt;
    const replay = operation(db, ctx, ref);
    const deliver = (check?: () => void) => {
        const start = performance.now();
        const hits = db
            .prepare(
                "SELECT metadata FROM local_operations WHERE workflow_id=? AND handoff_id=? AND request_id=? AND operation IN ('search','expand')",
            )
            .all(a.workflow_id, a.handoff_id, a.request_id);
        const hit = hits
            .flatMap((r) => (JSON.parse(String(r.metadata)) as Page).hits)
            .find((h) => h.evidence_ref === ref);
        requireThat(hit && ctx.projects.some((p) => p.id === hit.project), 'LOCAL_CANDIDATE');
        const b = localBlock(db, hit.block);
        requireThat(reference(ctx, b) === ref, 'LOCAL_REF');
        const evidence = coordinates(ctx, b);
        if (!replay) {
            const used = usage(db, a.lineage);
            requireThat(used.reads < limits.reads && used.bytes + b.size <= limits.text, 'LOCAL_READ_BUDGET');
        } else citation(db, ctx, ref);
        check?.();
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
    };
    return replay ? deliver() : timedRetrieval(db, a, 'read', deliver);
}
