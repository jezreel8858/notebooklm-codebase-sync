import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { withWorkflowDb, workflowSession } from '../src/infrastructure/persistence/workflow-db.ts';
import { consultationsDirectory, allocatePreparation } from '../tools/consultation-preparation.ts';
import { initializeWorkflowDb } from '../tools/workflow-storage.ts';
import { buildPack, evidenceInbox, loadPack } from '../tools/evidence-pack.ts';
import { collectJira } from '../tools/evidence-jira.ts';
import { hasSourceOwner } from '../tools/evidence-storage.ts';
import { sourceSession } from '../tools/evidence-sources.ts';

const notebook = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const env = { EVIDENCE_ISOLATED_NOTEBOOK_IDS: notebook };
const agent = 'agent-root';

function workspace(t: TestContext) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-evidence-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const base = consultationsDirectory(root);
    const id = allocatePreparation(base).request_id;
    const inbox = evidenceInbox(base, id, true);
    const folder = path.dirname(inbox);
    const manifest = path.join(folder, 'manifest.json');
    function prepare() {
        fs.writeFileSync(path.join(inbox, 'sample.txt'), 'simulação');
        fs.writeFileSync(
            path.join(folder, 'inventory.json'),
            JSON.stringify({
                request: 'Analisar',
                items: [{ id: 'ATT01', origin: 'chat', file: 'sample.txt' }],
            }),
        );
        const digest = buildPack(base, id, agent, (s) => s).sha256;
        const ref = { request_id: id, sha256: 'a'.repeat(64), source_receipt_id: 'T01-02-01' };
        return { binding: { base, ref, notebook, digest }, pack: loadPack(base, id, agent, digest) };
    }
    return { root, base, inbox, folder, id, manifest, prepare };
}

function remote(loseReply = false) {
    let content = '';
    const added: string[] = [];
    const deleted: string[] = [];
    const sources = [{ id: 'permanent', title: 'code.md', status: 2 }];
    const api = {
        list: async () => structuredClone(sources),
        add: async (_book: string, file: string) => {
            added.push(file);
            content = fs.readFileSync(file, 'utf8');
            sources.push({ id: 'copy', title: path.basename(file), status: 2 });
            if (loseReply) throw new Error('ack perdido');
            return 'copy';
        },
        get: async () => content,
        delete: async (id: string) => {
            assert.equal(id, 'copy');
            deleted.push(id);
            sources.pop();
        },
    };
    return { api, added, deleted };
}

test('SQLite stores immutable evidence metadata while checking every asset on disk', (t) => {
    const w = workspace(t);
    initializeWorkflowDb(w.root);
    const { pack } = w.prepare();
    assert(!fs.existsSync(w.manifest));
    assert(fs.existsSync(path.join(w.folder, 'inventory.json')));
    assert.equal(w.prepare().pack.digest, pack.digest);
    assert.throws(() => loadPack(w.base, w.id, agent, 'b'.repeat(64)), /divergente/);
    fs.writeFileSync(path.join(w.folder, pack.manifest.assets[0]!.name), 'modificado');
    assert.throws(() => loadPack(w.base, w.id, agent, pack.digest), /divergente/);
});

test('SQLite holds the notebook and proofs, refuses a competing claim and never cleans an unreceipted copy', async (t) => {
    const w = workspace(t);
    initializeWorkflowDb(w.root);
    const { binding, pack } = w.prepare();
    const { api, deleted } = remote();
    const session = sourceSession(binding, env, api);
    await workflowSession(w.root, () => session.publish(pack));
    assert.deepEqual(fs.readdirSync(path.join(w.base, 'source-sessions')), []);
    assert(hasSourceOwner(w.base, notebook.toUpperCase()));
    const competitor = workspace(t).prepare();
    await assert.rejects(
        sourceSession({ ...competitor.binding, base: w.base }, env, remote().api).publish(competitor.pack),
        /reservado/,
    );
    withWorkflowDb(w.root, (db) => {
        assert.equal(db.prepare('SELECT count(*) AS n FROM source_sessions').get()?.n, 1);
        db.exec("DELETE FROM source_proofs WHERE kind='receipt'");
    });
    await assert.rejects(session.cleanup(), /Recibo/);
    assert.deepEqual(deleted, []);
    assert(hasSourceOwner(w.base, notebook));
});

test('migration reconciles a pending upload by its exact intent, preserves backups and closes once', async (t) => {
    const w = workspace(t);
    const { binding, pack } = w.prepare();
    const { api, added, deleted } = remote(true);
    await assert.rejects(sourceSession(binding, env, api).publish(pack), /ack perdido/);
    const legacy = path.join(w.base, 'source-sessions', w.id + '.json');
    const previous = fs.readFileSync(legacy);
    initializeWorkflowDb(w.root);
    assert(hasSourceOwner(w.base, notebook));
    const restored = loadPack(w.base, w.id, agent, pack.digest);
    assert.equal(restored.markdown, pack.markdown);
    const session = sourceSession(binding, env, api);
    await session.publish(restored);
    assert.equal(added.length, 1);
    await session.cleanup();
    await session.cleanup();
    assert.deepEqual(deleted, ['copy']);
    assert(!hasSourceOwner(w.base, notebook));
    assert.deepEqual(fs.readFileSync(legacy), previous);
    assert(fs.existsSync(w.manifest));
    await assert.rejects(session.publish(pack), /encerrada/);
});

test('an aborted source confirmation rolls back the receipt and keeps cleanup pending', async (t) => {
    const w = workspace(t);
    initializeWorkflowDb(w.root);
    const { binding, pack } = w.prepare();
    const { api, added, deleted } = remote();
    const session = sourceSession(binding, env, api);
    withWorkflowDb(w.root, (db) => {
        db.exec(`CREATE TRIGGER fail_confirmation BEFORE UPDATE ON source_sessions
            WHEN json_array_length(NEW.payload, '$.created') > 0
            BEGIN SELECT RAISE(ABORT, 'falha de gravação'); END;`);
    });
    await assert.rejects(session.publish(pack), /falha de gravação/);
    await assert.rejects(session.cleanup(), /Limpeza não confirmada/);
    withWorkflowDb(w.root, (db) => {
        assert.equal(db.prepare("SELECT count(*) AS n FROM source_proofs WHERE kind='receipt'").get()?.n, 0);
        assert.equal(db.prepare('SELECT phase FROM source_sessions').get()?.phase, 'cleaning');
        db.exec('DROP TRIGGER fail_confirmation');
    });
    assert(hasSourceOwner(w.base, notebook));
    assert.deepEqual(deleted, []);
    await session.cleanup();
    assert.deepEqual(deleted, ['copy']);
    assert.equal(added.length, 1);
});

test('migration refuses an unverified source receipt before activation', async (t) => {
    const w = workspace(t);
    const { binding, pack } = w.prepare();
    const { api } = remote();
    await sourceSession(binding, env, api).publish(pack);
    const dir = path.join(w.base, 'source-sessions');
    const receipt = path.join(dir, fs.readdirSync(dir).find((name) => name.endsWith('.receipt'))!);
    fs.writeFileSync(receipt, '0'.repeat(64));
    assert.throws(() => initializeWorkflowDb(w.root));
    assert.equal(
        withWorkflowDb(w.root, () => true),
        undefined,
    );
    assert(hasSourceOwner(w.base, notebook));
});

test('an uncertain OCR fetch is never replayed after migration or restart', async (t) => {
    for (const migrate of [true, false]) {
        const w = workspace(t);
        if (!migrate) initializeWorkflowDb(w.root);
        let calls = 0;
        const recover = () =>
            collectJira(
                w.inbox,
                'TEST-1',
                ['7'],
                {
                    EVIDENCE_JIRA_ORIGIN: 'https://example.invalid',
                    EVIDENCE_JIRA_PROJECTS: 'TEST',
                    EVIDENCE_JIRA_AUTHORIZATION: 'Bearer fixture',
                },
                async () => {
                    calls++;
                    throw new Error('timeout simulado');
                },
                'ocr',
            );
        await assert.rejects(recover(), /timeout/);
        if (migrate) initializeWorkflowDb(w.root);
        await assert.rejects(recover(), /já iniciada/);
        assert.equal(calls, 1);
        assert.equal(fs.existsSync(path.join(w.folder, 'image-recovery.json')), migrate);
    }
});
