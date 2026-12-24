import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { upgradeWorkflowDb, withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import { stateSchema } from '../src/infrastructure/persistence/state-repository.ts';
import { acquireLock } from '../src/infrastructure/runtime/runtime.ts';
import { isProcessAlive } from '../src/shared/time.ts';
import { consultationSchema } from '../tools/consultation-storage.ts';
import { runConsultationOnce } from '../tools/consultation-journal.ts';
import { evidenceSchema } from '../tools/evidence-storage.ts';
import {
    historyMigration,
    compositionMigration,
    localMigration,
    stabilizationMigration,
} from '../tools/workflow-schema.ts';
import { initializeWorkflowDb, migrateWorkflowDb, storageStatus } from '../tools/workflow-storage.ts';

// Frozen v1 history fixture: do not derive it from the migration under test.
const legacyHistory = `
CREATE TABLE investigations (
    id TEXT PRIMARY KEY, route_id TEXT NOT NULL, delivery_mode TEXT NOT NULL,
    revision INTEGER NOT NULL, status TEXT NOT NULL, updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX investigations_pending ON investigations (status, updated_at);
CREATE TABLE agent_receipts (
    workflow_id TEXT NOT NULL REFERENCES investigations(id), handoff_id TEXT NOT NULL,
    revision INTEGER NOT NULL, agent TEXT NOT NULL, task TEXT NOT NULL, decision TEXT NOT NULL,
    handoff_sha256 TEXT NOT NULL, receipt_sha256 TEXT NOT NULL,
    prepared_ref TEXT, checkpoint TEXT, created_at INTEGER NOT NULL, pending_preparation TEXT,
    PRIMARY KEY (workflow_id, handoff_id), UNIQUE (workflow_id, revision)
) STRICT;
CREATE TABLE workflow_steps (
    workflow_id TEXT NOT NULL, position INTEGER NOT NULL, handoff_id TEXT NOT NULL,
    PRIMARY KEY (workflow_id, position),
    FOREIGN KEY (workflow_id, handoff_id) REFERENCES agent_receipts(workflow_id, handoff_id)
) STRICT;
CREATE TABLE user_decisions (
    workflow_id TEXT NOT NULL REFERENCES investigations(id), revision INTEGER NOT NULL,
    checkpoint TEXT NOT NULL, decision TEXT NOT NULL CHECK(decision IN ('VALIDATE', 'DELIVER', 'CLOSE')),
    created_at INTEGER NOT NULL, PRIMARY KEY (workflow_id, revision)
) STRICT;`;

function rootFolder(t: TestContext) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nlm-migration-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
}

function legacy(t: TestContext) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nlm-v1-'));
    const runtime = path.join(root, '.pipeline-runtime');
    const directory = path.join(runtime, 'consultations');
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(runtime, 'workflow.db');
    const marker = path.join(runtime, 'workflow.active');
    const identity = randomUUID();
    fs.writeFileSync(marker, identity);
    const db = new DatabaseSync(file);
    t.after(() => {
        db.close();
        fs.rmSync(root, { recursive: true, force: true });
    });
    db.exec(
        'PRAGMA user_version=1; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;' +
            'CREATE TABLE storage_identity(id TEXT PRIMARY KEY) STRICT;' +
            stateSchema +
            consultationSchema +
            evidenceSchema +
            legacyHistory,
    );
    db.prepare('INSERT INTO storage_identity VALUES(?)').run(identity);
    db.prepare('INSERT INTO pipeline_state VALUES(?,?)').run('repo/task', '{"sourceId":"published"}');
    const hash = 'a'.repeat(64);
    db.prepare('INSERT INTO catalogs VALUES(?,?)').run(hash, Buffer.from('{"sources":[1]}'));
    db.prepare('INSERT INTO notebook_summaries VALUES(?,?,?)').run('notebook', 'summary', 1);
    db.prepare('INSERT INTO preparations VALUES(?,?,?,?)').run('reserved', hash, Buffer.from('{"exact":true}'), hash);
    db.prepare('INSERT INTO source_selections VALUES(?,?,?,?,?,?)').run('reserved', hash, 'single', '[1]', hash, 1);
    db.prepare('INSERT INTO consultation_rounds VALUES(?,?)').run('parent', '{"successor":"reserved"}');
    db.prepare('INSERT INTO consultations(request_id,retry,marker) VALUES(?,0,?)').run('reserved', 'RESERVED\n');
    db.prepare('INSERT INTO execution_metrics VALUES(?,?,?,?)').run('consult', 'ok', 15, 1);
    db.prepare('INSERT INTO evidence_metadata VALUES(?,?,?,?)').run(
        'reserved',
        'manifest',
        hash,
        Buffer.from('{"fixture":true}'),
    );
    db.prepare('INSERT INTO source_owners VALUES(?,?)').run('notebook', hash);
    db.prepare('INSERT INTO source_sessions(request_id,payload) VALUES(?,?)').run(
        'reserved',
        '{"phase":"ready","pending":"source-id"}',
    );
    db.prepare('INSERT INTO source_proofs VALUES(?,?,?,?)').run('reserved', 'intent', hash, hash);
    db.prepare('INSERT INTO investigations VALUES(?,?,?,2,?,?)').run(
        identity,
        'SUPPORT_NOTEBOOK',
        'CHAT',
        'AWAITING_USER_DECISION',
        1,
    );
    db.prepare('INSERT INTO agent_receipts VALUES(?,?,1,?,?,?,?,?,?,?,?,?)').run(
        identity,
        'T01-02-01',
        'prompt-engineer',
        'REFINE_PROMPT',
        'READY',
        hash,
        hash,
        '{"request_id":"reserved"}',
        'checkpoint',
        1,
        '{"request_id":"reserved","evidence_sha256":"' + hash + '"}',
    );
    db.prepare('INSERT INTO workflow_steps VALUES(?,0,?)').run(identity, 'T01-02-01');
    db.prepare('INSERT INTO user_decisions VALUES(?,2,?,?,?)').run(identity, 'checkpoint', 'VALIDATE', 1);
    return { root, runtime, directory, file, marker, identity, db };
}

function frozenRows(db: DatabaseSync) {
    return db
        .prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
        .all()
        .map(({ name }) => {
            const table = String(name);
            const columns = db
                .prepare('PRAGMA table_xinfo("' + table + '")')
                .all()
                .map((row) => '"' + String(row.name) + '"')
                .join(',');
            const query = 'SELECT ' + columns + ' FROM "' + table + '" ORDER BY rowid';
            return { query, rows: db.prepare(query).all() };
        });
}

test('fresh activation creates v6 with one live attempt and one owner per preparation', (t) => {
    const root = rootFolder(t);
    assert.equal(initializeWorkflowDb(root).schema, 6);
    withWorkflowDb(root, (db) => {
        for (const id of ['a', 'b'])
            db.prepare(
                'INSERT INTO investigations(id,route_id,delivery_mode,revision,status,updated_at) VALUES(?,?,?,0,?,0)',
            ).run(id, 'SUPPORT_NOTEBOOK', 'CHAT', 'READY');
        db.prepare('UPDATE investigations SET start_key=? WHERE id=?').run('unique-start', 'a');
        assert.throws(
            () => db.prepare('UPDATE investigations SET start_key=? WHERE id=?').run('unique-start', 'b'),
            /UNIQUE/,
        );
        const attempt = db.prepare(`INSERT INTO workflow_attempts
            (workflow_id,handoff_id,revision,agent,task,handoff,handoff_sha256,status,created_at,updated_at)
            VALUES(?,?,1,'agent-router','CLASSIFY_INTENT','{}',?,'RESERVED',0,0)`);
        attempt.run('a', 'first', 'a'.repeat(64));
        assert.throws(() => attempt.run('a', 'second', 'b'.repeat(64)), /UNIQUE/);
        db.exec("UPDATE workflow_attempts SET status='UNCERTAIN'");
        assert.throws(() => attempt.run('a', 'second', 'b'.repeat(64)), /UNIQUE/);
        db.exec("UPDATE workflow_attempts SET status='COMPLETED'");
        attempt.run('a', 'second', 'b'.repeat(64));
        assert.throws(() => attempt.run('missing', 'third', 'b'.repeat(64)), /FOREIGN KEY/);
        db.prepare('INSERT INTO workflow_preparations VALUES(?,?,?,?)').run('a', 'request', 'a'.repeat(64), 'receipt');
        assert.throws(
            () =>
                db
                    .prepare('INSERT INTO workflow_preparations VALUES(?,?,?,?)')
                    .run('b', 'request', 'a'.repeat(64), 'receipt'),
            /UNIQUE/,
        );
    });
});

test('v1 upgrade preserves all existing rows, pending consultation and identity, with a verified v1 backup', async (t) => {
    const { root, runtime, directory, marker, identity, db } = legacy(t);
    const before = frozenRows(db);
    assert.throws(() => storageStatus(root), /v1.*migrate/);
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 1);
    assert.equal(fs.existsSync(path.join(runtime, 'backups')), false);
    const upgraded = migrateWorkflowDb(root);
    assert.ok('upgraded' in upgraded && upgraded.upgraded && 'backup' in upgraded);
    assert.equal(upgraded.schema, 6);
    assert.equal(upgraded.previous_schema, 1);
    assert.equal(upgraded.verified, true);
    assert.equal(fs.readFileSync(marker, 'utf8'), identity);
    for (const { query, rows } of before) assert.deepEqual(db.prepare(query).all(), rows);
    const extra = db.prepare('SELECT contract_sha256,start_key,intake FROM investigations').get();
    assert.deepEqual({ ...extra }, { contract_sha256: null, start_key: null, intake: null });
    const backup = new DatabaseSync(path.join(root, upgraded.backup), { readOnly: true });
    try {
        assert.equal(backup.prepare('PRAGMA user_version').get()?.user_version, 1);
        assert.equal(backup.prepare('SELECT id FROM storage_identity').get()?.id, identity);
        for (const { query, rows } of before) assert.deepEqual(backup.prepare(query).all(), rows);
        assert.equal(backup.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
        assert.equal(backup.prepare("SELECT name FROM sqlite_schema WHERE name='workflow_attempts'").get(), undefined);
    } finally {
        backup.close();
    }
    const result = await runConsultationOnce(directory, 'reserved', async () => assert.fail('must not resend'));
    assert.equal(result.status, 'PENDENTE');
    assert.deepEqual(migrateWorkflowDb(root), { storage: 'sqlite', upgraded: false, schema: 6 });
    assert.equal(fs.readdirSync(path.join(runtime, 'backups')).length, 1);
});

test('a failed upgrade rolls back DDL, data and version, retaining its backup and releasing locks', (t) => {
    const { root, runtime, marker, identity, db } = legacy(t);
    const before = frozenRows(db);
    assert.throws(
        () =>
            upgradeWorkflowDb(root, (current) => {
                current.exec(historyMigration + 'DELETE FROM consultations;');
                throw new Error('injected migration failure');
            }),
        /injected migration failure/,
    );
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 1);
    assert.equal(fs.readFileSync(marker, 'utf8'), identity);
    assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='workflow_attempts'").get(), undefined);
    assert.equal(db.prepare('PRAGMA table_info(investigations)').all().length, 6);
    for (const { query, rows } of before) assert.deepEqual(db.prepare(query).all(), rows);
    const backups = fs.readdirSync(path.join(runtime, 'backups'));
    assert.equal(backups.length, 1);
    const backup = new DatabaseSync(path.join(runtime, 'backups', backups[0]!), { readOnly: true });
    try {
        for (const { query, rows } of before) assert.deepEqual(backup.prepare(query).all(), rows);
    } finally {
        backup.close();
    }
    assert.equal(fs.existsSync(path.join(root, 'pipeline.lock')), false);
    assert.equal(fs.existsSync(path.join(runtime, 'workflow.migrating')), false);
    assert.equal(migrateWorkflowDb(root).schema, 6);
});

test('future versions and mismatched or missing markers block migration without a fallback or backup', async (t) => {
    for (const scenario of ['version', 'swapped-marker', 'missing-marker']) {
        await t.test(scenario, (t) => {
            const { root, runtime, marker, db } = legacy(t);
            const before = frozenRows(db);
            if (scenario === 'version') db.exec('PRAGMA user_version=99');
            else if (scenario === 'swapped-marker') fs.writeFileSync(marker, randomUUID());
            else fs.unlinkSync(marker);
            assert.throws(() => migrateWorkflowDb(root), /inconsistente ou incompatível/);
            assert.throws(() => storageStatus(root));
            assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, scenario === 'version' ? 99 : 1);
            for (const { query, rows } of before) assert.deepEqual(db.prepare(query).all(), rows);
            assert.equal(fs.existsSync(path.join(runtime, 'backups')), false);
        });
    }
});

test('migration refuses a running pipeline before touching its database', (t) => {
    const { root, runtime, db } = legacy(t);
    const release = acquireLock(path.join(root, 'pipeline.lock'), isProcessAlive);
    try {
        assert.throws(() => migrateWorkflowDb(root), /em execucao/);
        assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 1);
        assert.equal(fs.existsSync(path.join(runtime, 'backups')), false);
    } finally {
        release();
    }
});

test('an unavailable backup destination prevents the upgrade callback and preserves v1', (t) => {
    const { root, runtime, db } = legacy(t);
    const before = frozenRows(db);
    fs.writeFileSync(path.join(runtime, 'backups'), 'existing operator file');
    let invoked = false;
    assert.throws(() =>
        upgradeWorkflowDb(root, (current) => {
            invoked = true;
            current.exec(historyMigration);
        }),
    );
    assert.equal(invoked, false);
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 1);
    for (const { query, rows } of before) assert.deepEqual(db.prepare(query).all(), rows);
    assert.equal(fs.readFileSync(path.join(runtime, 'backups'), 'utf8'), 'existing operator file');
});

test('v2 upgrade keeps old attempts unbound, receipts, decisions and evidence intact', (t) => {
    const { root, db } = legacy(t);
    db.exec(historyMigration + 'PRAGMA user_version=2');
    const id = db.prepare('SELECT id FROM investigations LIMIT 1').get()!.id!;
    db.prepare(
        "INSERT INTO workflow_attempts(workflow_id,handoff_id,revision,agent,task,handoff,handoff_sha256,status,created_at,updated_at) VALUES(?,'T1-2-1',2,'unknown','unknown','{}','','UNCERTAIN',1,1)",
    ).run(id);
    const before = frozenRows(db);
    assert.throws(() => withWorkflowDb(root, () => true), /v2/);
    const upgrade = migrateWorkflowDb(root);
    assert('backup' in upgrade && upgrade.previous_schema === 2 && upgrade.schema === 6);
    const archived = new DatabaseSync(path.join(root, upgrade.backup), { readOnly: true });
    try {
        assert.equal(archived.prepare('PRAGMA user_version').get()?.user_version, 2);
    } finally {
        archived.close();
    }
    for (const { query, rows } of before) assert.deepEqual(db.prepare(query).all(), rows);
    assert.equal(db.prepare('SELECT stage_id FROM workflow_attempts WHERE status=?').get('UNCERTAIN')?.stage_id, null);
    assert.equal(db.prepare('SELECT composition FROM investigations WHERE id=?').get(id)?.composition, null);
});

test('schema 3 preserves exact prior rows, backup and nullable historical provider', (t) => {
    const { root, db } = legacy(t);
    db.exec(historyMigration + compositionMigration + 'PRAGMA user_version=3');
    const before = frozenRows(db);
    assert.throws(() => withWorkflowDb(root, () => true), /v3/);
    const upgrade = migrateWorkflowDb(root);
    assert('backup' in upgrade && upgrade.previous_schema === 3 && upgrade.schema === 6);
    const old = new DatabaseSync(path.join(root, upgrade.backup), { readOnly: true });
    try {
        assert.equal(old.prepare('PRAGMA user_version').get()?.user_version, 3);
        for (const { query, rows } of before) {
            assert.deepEqual(old.prepare(query).all(), rows);
            assert.deepEqual(db.prepare(query).all(), rows);
        }
    } finally {
        old.close();
    }
    assert.equal(db.prepare('SELECT provider FROM investigations LIMIT 1').get()?.provider, null);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('v4 is backed up before adding explicit grants, original choices and measured budgets', (t) => {
    const { root, db } = legacy(t);
    db.exec(historyMigration + compositionMigration + localMigration + 'PRAGMA user_version=4');
    const origin = String(db.prepare('SELECT id FROM investigations LIMIT 1').get()!.id);
    db.prepare("UPDATE investigations SET provider='local' WHERE id=?").run(origin);
    db.prepare(
        `INSERT INTO workflow_attempts
        (workflow_id,handoff_id,revision,agent,task,handoff,handoff_sha256,status,created_at,updated_at)
        VALUES(?,'T1-1-1',1,'artifact-consultant','CONSULT_ARTIFACTS','{}',?,'UNCERTAIN',0,0)`,
    ).run(origin, 'b'.repeat(64));
    db.prepare("INSERT INTO local_selection VALUES (?,'catalog','scope','[]','single','T1-1-1')").run(origin);
    db.prepare("INSERT INTO local_preparations VALUES (?,'T1-1-1','request','{}','hash',?)").run(origin, origin);
    for (const duration of [123.5, 40]) {
        db.prepare("INSERT INTO local_operations VALUES (?,'T1-1-1','request',?,'search',?,'{}',0,?)").run(
            origin,
            origin,
            String(duration),
            duration,
        );
    }
    for (const id of ['legacy-A', 'legacy-B']) {
        db.prepare(
            `INSERT INTO investigations(id,parent_id,provider,revision,route_id,delivery_mode,status,updated_at)
            VALUES(?,?,'local',1,'SUPPORT_NOTEBOOK','CHAT','END',0)`,
        ).run(id, origin);
    }
    assert.throws(() => withWorkflowDb(root, () => true), /v4/);
    const upgrade = migrateWorkflowDb(root);
    assert('backup' in upgrade && upgrade.previous_schema === 4 && upgrade.schema === 6);
    const old = new DatabaseSync(path.join(root, upgrade.backup), { readOnly: true });
    try {
        assert.equal(old.prepare('PRAGMA user_version').get()?.user_version, 4);
        assert.deepEqual(
            old.prepare('SELECT * FROM investigations').all(),
            db.prepare('SELECT * FROM investigations').all(),
        );
        assert.deepEqual(
            old.prepare('SELECT * FROM workflow_attempts').all(),
            db.prepare('SELECT * FROM workflow_attempts').all(),
        );
        assert.deepEqual(
            old.prepare('SELECT * FROM user_decisions').all(),
            db.prepare('SELECT * FROM user_decisions').all(),
        );
        assert.deepEqual(
            old.prepare('SELECT * FROM local_operations').all(),
            db.prepare('SELECT * FROM local_operations').all(),
        );
    } finally {
        old.close();
    }
    assert.equal(db.prepare('SELECT choice FROM local_selection').get()?.choice, null);
    assert.equal(db.prepare('SELECT count(*) n FROM local_validations').get()?.n, 0);
    assert.equal(db.prepare('SELECT active_ms FROM local_time_budget WHERE lineage=?').get(origin)?.active_ms, 163.5);
    assert.equal(db.prepare('SELECT count(*) n FROM local_search_pages').get()?.n, 0);
    assert.deepEqual(migrateWorkflowDb(root), { storage: 'sqlite', upgraded: false, schema: 6 });
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('v5 preserves debits without inventing interruptions, executions or grants', (t) => {
    const { root, db } = legacy(t);
    db.exec(
        historyMigration + compositionMigration + localMigration + stabilizationMigration + 'PRAGMA user_version=5',
    );
    const origin = String(db.prepare('SELECT id FROM investigations LIMIT 1').get()!.id);
    db.prepare('INSERT INTO local_time_budget VALUES(?,30033)').run(origin);
    const before = frozenRows(db);
    assert.throws(() => withWorkflowDb(root, () => true), /v5/);
    const upgraded = migrateWorkflowDb(root);
    assert('backup' in upgraded && upgraded.previous_schema === 5 && upgraded.schema === 6);
    const backup = new DatabaseSync(path.join(root, upgraded.backup), { readOnly: true });
    try {
        assert.equal(backup.prepare('PRAGMA user_version').get()?.user_version, 5);
        for (const { query, rows } of before) {
            assert.deepEqual(backup.prepare(query).all(), rows);
            assert.deepEqual(db.prepare(query).all(), rows);
        }
    } finally {
        backup.close();
    }
    assert.equal(db.prepare('SELECT active_ms FROM local_time_budget WHERE lineage=?').get(origin)?.active_ms, 30033);
    assert.deepEqual(db.prepare('SELECT * FROM local_interruptions').all(), []);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.deepEqual(migrateWorkflowDb(root), { storage: 'sqlite', upgraded: false, schema: 6 });
});
