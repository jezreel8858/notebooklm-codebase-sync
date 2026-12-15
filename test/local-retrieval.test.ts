import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createWorkflowDb, openWorkflowDb, transaction } from '../src/infrastructure/persistence/workflow-db.ts';
import { historySchema } from '../tools/workflow-schema.ts';
import { loadPipelineConfig } from '../src/infrastructure/config/config.ts';
import { generateArtifacts, generationMetadata, selectCode } from '../src/application/generation/artifacts.ts';
import { localCatalog, pinLocalCatalog, registerLocalCatalog } from '../src/application/local/catalog.ts';
import { limits, readEvidence, search, usage } from '../src/application/local/retrieval.ts';
import type { Snapshot } from '../src/domain/snapshot.ts';
import { hashIdentity, sha256 } from '../src/shared/identity.ts';

async function fixture(t: TestContext, extraFiles: number, repository = 'shop') {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ranking-')));
    createWorkflowDb(root, (db) => db.exec(historySchema));
    const db = openWorkflowDb(root)!;
    t.after(() => {
        db.close();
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
    const attempt = { workflow_id: 'w', handoff_id: 'h', request_id: 'r', lineage: 'w' };
    db.exec(
        "INSERT INTO investigations (id,route_id,delivery_mode,revision,status,updated_at,provider) VALUES('w','SUPPORT_NOTEBOOK','CHAT',1,'ACTIVE',1,'local')",
    );
    db.prepare(
        `INSERT INTO workflow_attempts(workflow_id,handoff_id,revision,agent,task,handoff,handoff_sha256,status,created_at,updated_at)
        VALUES('w','h',1,'artifact-consultant','CONSULT_ARTIFACTS','{}',?,'RESERVED',1,1)`,
    ).run(sha256('{}'));
    db.prepare("INSERT INTO local_preparations VALUES('w','h','r','{}',?,'w')").run(sha256('{}'));
    pinLocalCatalog(db, 'w', catalog.id, [catalog.projects[0]!.id]);
    const ctx = { catalog, attempt, projects: catalog.projects };
    const run = (terms: string[], page = 0) =>
        transaction(db, () => search(db, root, ctx, terms, page, undefined, undefined));
    return { root, db, task, run, ctx, url };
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
