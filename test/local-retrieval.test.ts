import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { StatementSync, type DatabaseSync } from 'node:sqlite';
import { createWorkflowDb, openWorkflowDb, transaction } from '../src/infrastructure/persistence/workflow-db.ts';
import { historySchema } from '../tools/workflow-schema.ts';
import { loadPipelineConfig } from '../src/infrastructure/config/config.ts';
import { generateArtifacts, generationMetadata, selectCode } from '../src/application/generation/artifacts.ts';
import { localCatalog, pinLocalCatalog, registerLocalCatalog } from '../src/application/local/catalog.ts';
import { activeTimeLimitMs, limits, readEvidence, search, usage } from '../src/application/local/retrieval.ts';
import type { Snapshot } from '../src/domain/snapshot.ts';
import { hashIdentity, sha256 } from '../src/shared/identity.ts';

async function fixture(t: TestContext, extraFiles: number, repository = 'shop') {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ranking-')));
    createWorkflowDb(root, (db) => db.exec(historySchema));
    const db = openWorkflowDb(root)!;
    t.after(() => {
        if (db.isOpen) db.close();
        fs.rmSync(root, { recursive: true, force: true });
    });
    const config = path.join(root, 'pipeline.config.ts');
    const url = 'https://example.invalid/' + repository;
    fs.writeFileSync(
        config,
        'export default ' +
            JSON.stringify({
                profiles: { springboot: {} },
                groups: [{ id: 'group', repos: [{ name: 'orders', url }] }],
            }),
    );
    const { tasks } = await loadPipelineConfig(config, { skipUpload: true });
    const task = tasks[0]!;
    const tree = sha256('tree').slice(0, 40);
    const snapshot: Snapshot = {
        root,
        inventory: new Map(),
        meta: {
            repo_identity: url,
            branch: task.branch,
            snapshot_type: 'git',
            tree,
            commit: sha256(tree).slice(0, 40),
            snapshot_id: hashIdentity(['git-tree', tree]),
        },
    };
    const files = {
        ...Object.fromEntries(
            Array.from({ length: extraFiles }, (_, i) => ['orders' + i + '.ts', 'export const item = ' + i]),
        ),
        'purchase.ts': 'function approve() { checkTotal(); }',
        'guard.ts': 'throw new Error("MINIMUM_ORDER");',
    };
    for (const [name, body] of Object.entries(files)) {
        fs.writeFileSync(path.join(root, name), body);
        snapshot.inventory.set(name, { path: name, raw_sha256: sha256(body), reason: null });
    }
    const meta = generationMetadata(snapshot, task, {}, {}, 'fixture');
    const directory = path.join(
        root,
        'repos',
        '.artifacts',
        hashIdentity(task.stateKey).slice(0, 16),
        meta.generation_id,
    );
    fs.mkdirSync(directory, { recursive: true });
    const manifest = generateArtifacts({
        task,
        directory,
        meta,
        snapshot,
        selected: selectCode(snapshot, { files }),
        graph: {
            coverage: { enabled: true, symbols: 1, relations: 0 },
            symbols: [{ name: 'approve', file: 'purchase.ts', line: 1 }],
            relations: [],
        },
    });
    const [id] = registerLocalCatalog(
        db,
        root,
        tasks,
        [{ task, directory, manifestSha256: hashIdentity(manifest) }],
        false,
    );
    const catalog = localCatalog(db, id!);
    const ctx = round(db, catalog, 'w', 'r');
    const run = (terms: string[], page = 0) =>
        transaction(db, () => search(db, root, ctx, terms, page, undefined, undefined));
    return { root, db, task, run, ctx, url };
}

function round(db: DatabaseSync, catalog: ReturnType<typeof localCatalog>, workflow: string, request: string) {
    const attempt = { workflow_id: workflow, handoff_id: 'h', request_id: request, lineage: 'w' };
    db.prepare(
        "INSERT INTO investigations (id,route_id,delivery_mode,revision,status,updated_at,provider) VALUES(?,'SUPPORT_NOTEBOOK','CHAT',1,'ACTIVE',1,'local')",
    ).run(workflow);
    db.prepare(
        `INSERT INTO workflow_attempts(workflow_id,handoff_id,revision,agent,task,handoff,handoff_sha256,status,created_at,updated_at)
        VALUES(?,'h',1,'artifact-consultant','CONSULT_ARTIFACTS','{}',?,'RESERVED',1,1)`,
    ).run(workflow, sha256('{}'));
    db.prepare("INSERT INTO local_preparations VALUES(?,'h',?,'{}',?,'w')").run(workflow, request, sha256('{}'));
    pinLocalCatalog(db, workflow, catalog.id, [catalog.projects[0]!.id]);
    return { catalog, attempt, projects: catalog.projects };
}

test('project and repository signals leave method, path and error evidence ahead of generic pages', async (t) => {
    // The repository slug is also the exact method. It must still identify the symbol.
    const { root, db, task, run, ctx, url } = await fixture(t, 16, 'approve');
    const query = [task.sourceName, 'approve', 'MINIMUM_ORDER'];
    const first = run(query);
    assert(first.hits.some((h) => h.reason === 'symbol' && h.symbol === 'approve'));
    const error = first.hits.find((h) => h.reason === 'text' && h.path === 'guard.ts');
    assert(error);
    assert.equal(first.hits[0]?.reason, 'symbol');
    assert(first.hits.indexOf(error) < first.hits.findIndex((h) => h.reason === 'project'));
    assert.match(readEvidence(db, root, ctx, error.evidence_ref, (value) => value).text, /MINIMUM_ORDER/);
    assert(first.scanned > 0 && first.scanned <= limits.scan && !first.incomplete);
    assert(first.more && first.next_page === 1);
    assert.deepEqual(run([...query].reverse()), first);
    assert.equal(usage(db, 'w').searches, 1);
    const next = run(query, 1);
    assert(next.hits.every((h) => h.reason === 'project'));
    assert.equal(new Set([...first.hits, ...next.hits].map((h) => h.block)).size, first.hits.length + next.hits.length);
    const byRepo = run([url, 'purchase.ts', 'MINIMUM_ORDER']);
    assert.equal(byRepo.hits[0]?.reason, 'path');
    assert(byRepo.hits.some((h) => h.reason === 'text' && h.path === 'guard.ts'));
    assert(byRepo.hits.some((h) => h.reason === 'repository'));
    const exact = run([task.sourceName, 'guard.ts', 'MINIMUM_ORDER']);
    assert.equal(exact.hits[0]?.kind, 'code');
    assert.equal(exact.hits[0]?.reason, 'path');
    assert.equal(exact.hits[1]?.kind, 'inventory');
    const generic = run([task.sourceName]);
    assert.equal(generic.scanned, 0);
    assert(generic.hits.every((h) => h.reason === 'project'));
});

test('method-only lookup still reaches the lexical limit and recorded pre-upgrade pages replay verbatim', async (t) => {
    const { db, run, task } = await fixture(t, 55);
    const method = run(['approve']);
    assert.equal(method.hits[0]?.reason, 'symbol');
    assert.equal(method.scanned, limits.scan);
    assert(method.incomplete && method.more && method.gaps.includes('lexical_scan_limit'));
    const mixed = run([task.sourceName, 'approve', 'MINIMUM_ORDER']);
    assert.equal(mixed.hits[0]?.reason, 'symbol');
    assert.equal(mixed.scanned, limits.scan);
    assert(mixed.incomplete && mixed.gaps.includes('lexical_scan_limit'));

    // Before the ranking fix, an exact project term made every hit a project hit,
    // including for a mixed query. Persist such a page using the original operation key.
    const old = run([task.sourceName]);
    const terms = [task.sourceName, 'MINIMUM_ORDER'];
    const key = hashIdentity(['search', terms.map((term) => term.toLowerCase()).sort(), 0, undefined, undefined]);
    db.prepare("INSERT INTO local_operations VALUES ('w','h','r','w','search',?,?,0,0)").run(key, JSON.stringify(old));
    const before = usage(db, 'w');
    assert.deepEqual(run(terms), old);
    assert.deepEqual(usage(db, 'w'), before);
});

test('large catalog pagination reuses the ordered search without rescanning files', async (t) => {
    const { db, root, ctx, run, task } = await fixture(t, 500);
    const query = [task.sourceName, 'approve', 'MINIMUM_ORDER'];
    const batches = t.mock.method(StatementSync.prototype, 'all').mock;
    const points = t.mock.method(StatementSync.prototype, 'get').mock;
    const reads = t.mock.method(fs, 'readSync').mock;
    function measure(page: number) {
        batches.resetCalls();
        points.resetCalls();
        reads.resetCalls();
        const result = run(query, page);
        const loaded = batches.calls
            .filter((call) => call.this instanceof StatementSync && call.this.sourceSQL.includes('FROM local_blocks b'))
            .reduce((n, call) => n + call.result!.length, 0);
        const lookups = points.calls.filter(
            (call) => call.this instanceof StatementSync && call.this.sourceSQL.includes('FROM local_blocks b'),
        ).length;
        const work = { loaded, reads: reads.callCount(), hits: result.hits.length, lookups };
        t.diagnostic(JSON.stringify({ page, ...work }));
        return { result, work };
    }
    const first = measure(0);
    const second = measure(1);
    assert.equal(first.work.loaded, 1006);
    assert.equal(first.work.reads, limits.scan);
    assert.equal(first.work.lookups, limits.scan);
    assert.equal(second.work.loaded, 0);
    assert.equal(second.work.reads, 0);
    assert.equal(second.work.lookups, second.work.hits);
    assert.equal(first.result.hits[0]?.reason, 'symbol');
    assert.equal(first.result.next_page, 1);
    assert.equal(second.result.scanned, 0);
    assert(second.result.gaps.includes('lexical_scan_limit'));
    assert(first.work.hits > 0 && second.work.hits > 0);
    const hits = [...first.result.hits, ...second.result.hits];
    assert.equal(new Set(hits.map((h) => h.block)).size, hits.length);
    assert.deepEqual(run([...query].reverse(), 1), second.result);
    assert.equal(usage(db, 'w').searches, 2);
    assert.equal(db.prepare('SELECT count(*) n FROM local_search_pages').get()?.n, 1);
    const changed = run([task.sourceName, 'guard.ts'], 0);
    assert.equal(changed.hits[0]?.path, 'guard.ts');
    assert.equal(changed.scanned, limits.scan);
    const narrowed = search(db, root, { ...ctx, projects: [] }, query, 0, undefined, undefined);
    assert.deepEqual(narrowed.hits, []);
    assert.equal(db.prepare('SELECT count(*) n FROM local_search_pages').get()?.n, 3);
    const cached = String(
        db.prepare('SELECT projection FROM local_search_pages ORDER BY rowid LIMIT 1').get()?.projection,
    );
    assert.doesNotMatch(cached, /MINIMUM_ORDER|purchase\.ts|export const/);
    db.prepare("UPDATE local_search_pages SET projection='{}'").run();
    assert.throws(() => run(query, 2), /LOCAL_EVIDENCE_INTEGRITY/);
});

test('active time survives restart, ignores human waits, and is shared by rounds but never charged twice', async (t) => {
    const { db, root, ctx, run, task } = await fixture(t, 20);
    let now = 0;
    t.mock.method(performance, 'now', () => ++now);
    const query = [task.sourceName, 'approve'];
    const page = run(query);
    const searched = usage(db, 'w').active_ms;
    assert(searched > 0);
    const ref = page.hits[0]!.evidence_ref;
    const content = readEvidence(db, root, ctx, ref, (value) => value);
    const used = usage(db, 'w');
    assert(used.active_ms > searched);
    db.close();
    now += 86_400_000;
    const reopened = openWorkflowDb(root)!;
    try {
        assert.deepEqual(usage(reopened, 'w'), used);
        assert.deepEqual(search(reopened, root, ctx, query, 0, undefined, undefined), page);
        assert.deepEqual(
            readEvidence(reopened, root, ctx, ref, (value) => value),
            content,
        );
        assert.deepEqual(usage(reopened, 'w'), used);
        const next = search(reopened, root, ctx, query, 1, undefined, undefined);
        assert(next.hits.length && next.scanned === 0);
        const billed = usage(reopened, 'w').active_ms;
        assert(billed > used.active_ms && billed < activeTimeLimitMs);
        const reason = 'Trace the related project';
        search(reopened, root, ctx, query, 0, ref, reason);
        const expanded = usage(reopened, 'w');
        assert(expanded.active_ms > billed && expanded.expansions === 1);
        const otherRound = round(reopened, ctx.catalog, 'followup', 'next');
        const nextRound = search(reopened, root, otherRound, query, 0, undefined, undefined);
        assert(nextRound.scanned > 0);
        assert.notEqual(nextRound.hits[0]?.evidence_ref, ref);
        const shared = usage(reopened, 'w');
        assert(shared.active_ms > expanded.active_ms && shared.searches === expanded.searches + 1);
        const writes = t.mock.method(StatementSync.prototype, 'run').mock;
        // Cross the deadline after the page and operation have been written, before release.
        t.mock.method(performance, 'now', () => {
            const logged = writes.calls.some(
                (call) =>
                    call.this instanceof StatementSync && call.this.sourceSQL.includes('INSERT INTO local_operations'),
            );
            return now + (logged ? activeTimeLimitMs - shared.active_ms : 0);
        });
        assert.throws(
            () => search(reopened, root, otherRound, ['guard.ts'], 0, undefined, undefined),
            /LOCAL_TIME_BUDGET/,
        );
        const exhausted = usage(reopened, 'w');
        assert.equal(exhausted.active_ms, activeTimeLimitMs);
        assert.equal(exhausted.searches, shared.searches);
        assert.equal(
            reopened.prepare("SELECT count(*) n FROM local_search_pages WHERE workflow_id='followup'").get()?.n,
            1,
        );
        assert.throws(() => search(reopened, root, ctx, query, 2, undefined, undefined), /LOCAL_TIME_BUDGET/);
        assert.throws(
            () => readEvidence(reopened, root, ctx, page.hits[1]!.evidence_ref, (s) => s),
            /LOCAL_TIME_BUDGET/,
        );
        assert.deepEqual(search(reopened, root, ctx, query, 0, undefined, undefined), page);
        assert.deepEqual(
            readEvidence(reopened, root, ctx, ref, (s) => s),
            content,
        );
        assert.deepEqual(usage(reopened, 'w'), exhausted);
    } finally {
        reopened.close();
    }
});

test('a deadline interrupts a catalog batch and persists the debit without materializing a page', async (t) => {
    const { db, root, ctx } = await fixture(t, 100);
    const batches = t.mock.method(StatementSync.prototype, 'all').mock;
    const reads = t.mock.method(fs, 'readSync').mock;
    t.mock.method(performance, 'now', () => (batches.callCount() ? activeTimeLimitMs + 5 : 0));
    const perform = () => search(db, root, ctx, ['approve'], 0, undefined, undefined);
    // Capture the diagnostic inside the enclosing transaction, just like localAction.
    transaction(db, () => assert.throws(perform, /LOCAL_TIME_BUDGET/));
    assert.equal(batches.callCount(), 1);
    assert.equal(batches.calls[0]?.result?.length, 64);
    assert.equal(reads.callCount(), 0);
    assert.equal(usage(db, 'w').active_ms, activeTimeLimitMs + 5);
    assert.equal(usage(db, 'w').searches, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM local_search_pages').get()?.n, 0);
    assert.throws(perform, /LOCAL_TIME_BUDGET/);
    assert.equal(batches.callCount(), 1);
});
