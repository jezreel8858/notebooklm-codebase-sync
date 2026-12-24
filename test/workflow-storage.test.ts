import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { transaction, withWorkflowDb, workflowSession } from '../src/infrastructure/persistence/workflow-db.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import { backupWorkflowDb, collectStorage, initializeWorkflowDb, storageStatus } from '../tools/workflow-storage.ts';
import { consultationsDirectory } from '../tools/consultation-preparation.ts';
import { readReservedConsultation, runConsultationOnce } from '../tools/consultation-journal.ts';
import { catalogCommand } from '../tools/consultation-catalog.ts';
import { loadCatalog, saveCatalog } from '../tools/consultation-selection.ts';

function workspace(t: TestContext) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nlm-db-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const dir = consultationsDirectory(root);
    const runtime = path.dirname(dir);
    return { root, dir, runtime, file: path.join(runtime, 'workflow.db') };
}

const reply = {
    status: 'OK',
    provider: 'mcp',
    notebookId: '11111111-2222-3333-4444-555555555555',
    answer: 'restricted fixture',
    conversationId: null,
    evidence: '{}',
    truncated: false,
} as const;
const never = async () => assert.fail('an existing attempt must not run again');

test('storage CLI reports activation, snapshot and GC only for the explicit workspace', (t) => {
    const { root, dir, file } = workspace(t);
    const invoke = (...args: string[]) =>
        spawnSync(process.execPath, [path.join(projectRoot, 'tools/workflow-storage.ts'), ...args], {
            cwd: root,
            encoding: 'utf8',
            timeout: 30000,
        });
    function run(...args: string[]) {
        const result = invoke('--root', root, ...args);
        assert.equal(result.status, 0, result.stderr);
        return JSON.parse(result.stdout) as Record<string, unknown>;
    }
    for (const invalid of [['gc'], ['--root', root, 'gc', '30', '--force']]) {
        const result = invoke(...invalid);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /Uso:/);
    }
    const marker = path.join(dir, 'broken.started');
    const reply = path.join(dir, 'broken.result.json');
    fs.writeFileSync(marker, 'RESERVED\n');
    fs.writeFileSync(reply, 'private broken body');
    const failed = invoke('--root', root, 'migrate');
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /importação de consultations/);
    assert.doesNotMatch(failed.stderr, /private broken body/);
    assert.equal(fs.existsSync(file), false);
    fs.unlinkSync(reply);
    fs.unlinkSync(marker);
    assert.equal(run('migrate').schema, 5);
    const status = run('status');
    assert.equal(status.storage, 'sqlite');
    assert.equal(status.schema, 5);
    assert.deepEqual(status.metrics, []);
    const snapshot = run('backup');
    assert.equal(snapshot.verified, true);
    assert.equal(typeof snapshot.backup, 'string');
    assert(fs.existsSync(path.join(root, String(snapshot.backup))));
    const preview = run('gc', '90');
    assert.equal(preview.applied, false);
    assert.deepEqual(run('gc', '90', '--apply'), { ...preview, applied: true });
});

test('a missing root cannot be created implicitly by a status, backup or collection request', (t) => {
    const missing = path.join(workspace(t).root, 'missing');
    assert.deepEqual(storageStatus(missing), { storage: 'files' });
    assert.throws(() => backupWorkflowDb(missing), /SQLite inativo/);
    assert.throws(() => collectStorage(missing, 30, true), /SQLite inativo/);
    assert.equal(fs.existsSync(missing), false);
});

test('a failed SQLite setup closes the connection and releases both migration locks', (t) => {
    const { root, file, runtime } = workspace(t);
    const failure = new Error('failed to configure connection');
    const injection = t.mock.method(DatabaseSync.prototype, 'exec', () => {
        throw failure;
    });
    assert.throws(() => initializeWorkflowDb(root), failure);
    const opened = injection.mock.calls[0]?.this;
    injection.mock.restore();
    assert.ok(opened instanceof DatabaseSync);
    assert.throws(() => opened.prepare('SELECT 1'), { code: 'ERR_INVALID_STATE' });
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.existsSync(path.join(root, 'pipeline.lock')), false);
    assert.equal(fs.existsSync(path.join(runtime, 'workflow.migrating')), false);
    assert.equal(initializeWorkflowDb(root).schema, 5);
});

test('an automatic SQLite rollback preserves the cause and the session stays usable', async (t) => {
    const { root } = workspace(t);
    initializeWorkflowDb(root);
    await workflowSession(root, async () => {
        assert.throws(() => initializeWorkflowDb(root), /inconsistente/);
        withWorkflowDb(root, (db) => {
            db.exec('CREATE TEMP TABLE pending (id INTEGER PRIMARY KEY)');
            assert.throws(
                () => transaction(db, () => db.exec('INSERT OR ROLLBACK INTO pending VALUES (1),(1)')),
                /UNIQUE constraint failed/,
            );
            assert.equal(db.prepare('SELECT count(*) n FROM pending').get()?.n, 0);
            assert.equal(
                transaction(db, () => db.prepare('INSERT INTO pending VALUES (2)').run().changes),
                1,
            );
        });
    });
});

test('activation is exclusive, atomic and preserves existing files including incomplete and historical attempts', async (t) => {
    const { root, dir, file } = workspace(t);
    const marker = path.join(dir, 'previous.started');
    const result = path.join(dir, 'previous.result.json');
    fs.writeFileSync(marker, 'RESERVED\n');
    fs.writeFileSync(result, 'broken');
    fs.writeFileSync(path.join(dir, 'pending.started'), 'RESERVED\n');
    assert.throws(() => initializeWorkflowDb(root), /importação de consultations/);
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(storageStatus(root), { storage: 'files' });
    assert.equal(fs.readFileSync(result, 'utf8'), 'broken');
    fs.writeFileSync(result, JSON.stringify(reply));
    await workflowSession(root, async () => assert.throws(() => initializeWorkflowDb(root), /em curso/));
    const migrated = initializeWorkflowDb(root);
    assert.equal(migrated.imported?.pending_attempts, 1);
    assert.equal(migrated.imported?.attempts, 2);
    assert.equal(fs.readFileSync(result, 'utf8'), JSON.stringify(reply));
    assert.throws(() => initializeWorkflowDb(root));
    fs.unlinkSync(marker);
    fs.unlinkSync(result);
    assert.equal((await runConsultationOnce(dir, 'pending', never)).status, 'PENDENTE');
    assert.deepEqual(await runConsultationOnce(dir, 'previous', never), reply);
    await runConsultationOnce(dir, 'unknown', async () => {
        throw new Error('unconfirmed');
    });
    await runConsultationOnce(dir, 'unsent', async () => ({
        status: 'BLOQUEADO',
        code: 'BROWSER_SOURCES',
        message: 'test',
        diagnostic: { phase: 'query', submission: 'not_sent' },
    }));
    const status = storageStatus(root);
    assert.ok('counts' in status);
    assert.equal(status.counts?.pending_attempts, 2);
    assert.ok(!JSON.stringify(status).includes(reply.answer));
});

test('separate SQLite connections see the committed reservation during the provider call and cannot replay it', async (t) => {
    const { root, dir } = workspace(t);
    initializeWorkflowDb(root);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    let called = 0;
    const first = workflowSession(root, async () =>
        runConsultationOnce(dir, 'once', async () => {
            called++;
            await gate;
            return reply;
        }),
    );
    try {
        const second = await workflowSession(root, async () => runConsultationOnce(dir, 'once', never));
        assert.equal(second.status, 'PENDENTE');
        const independent = await runConsultationOnce(dir, 'other', async () => reply);
        assert.deepEqual(independent, reply);
    } finally {
        release();
    }
    assert.deepEqual(await first, reply);
    assert.equal(called, 1);
    assert.deepEqual(readReservedConsultation(dir, 'once'), reply);
    assert.deepEqual(fs.readdirSync(dir), []);
    const state = storageStatus(root);
    assert.ok('metrics' in state);
    assert.equal(state.metrics[0]?.samples, 2);
});

test('missing, swapped or incompatible DB and redirected runtime fail closed without a fallback to files', async (t) => {
    const { root, dir, runtime, file } = workspace(t);
    const other = workspace(t);
    initializeWorkflowDb(root);
    initializeWorkflowDb(other.root);
    const marker = path.join(runtime, 'workflow.active');
    const id = fs.readFileSync(marker);
    fs.unlinkSync(marker);
    assert.throws(() => storageStatus(root));
    fs.writeFileSync(marker, fs.readFileSync(path.join(other.runtime, 'workflow.active')));
    assert.throws(() => storageStatus(root));
    fs.writeFileSync(marker, id);
    withWorkflowDb(root, (db) => db.exec('PRAGMA user_version=99'));
    assert.throws(() => storageStatus(root));
    fs.unlinkSync(file);
    await assert.rejects(runConsultationOnce(dir, 'blocked', never));
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.equal(fs.existsSync(file), false);
    const redirected = workspace(t);
    fs.rmdirSync(redirected.dir);
    fs.rmdirSync(redirected.runtime);
    fs.symlinkSync(other.runtime, redirected.runtime, 'junction');
    assert.throws(() => initializeWorkflowDb(redirected.root));
    assert.throws(() => storageStatus(redirected.root));
});

test('backup includes committed WAL pages; GC previews and prunes only expired summaries and metrics', async (t) => {
    const { root, dir } = workspace(t);
    initializeWorkflowDb(root);
    const notebook = reply.notebookId;
    const options = {
        directory: dir,
        policy: { allowedNotebookIds: [notebook], defaultNotebookId: notebook },
        sanitize: (s: string) => s,
        stateFile: path.join(root, '.pipeline-state.json'),
        run: async (args: string[]) => ({
            code: 0,
            stdout: JSON.stringify(args[1] === 'describe' ? { summary: 'cached' } : [{ id: notebook, title: 'demo' }]),
            stderr: '',
        }),
    };
    await catalogCommand('describe-notebook', [notebook], options);
    const page = await catalogCommand('list-notebooks', [], options);
    assert.ok(JSON.stringify(page).includes('cached'));
    const value = { kind: 'notebooks', notebooks: [] };
    const hash = saveCatalog(dir, value);
    await runConsultationOnce(dir, 'retain', async () => reply);
    withWorkflowDb(root, (db) => {
        db.exec('UPDATE notebook_summaries SET updated_at=0; UPDATE execution_metrics SET recorded_at=0;');
        const { backup } = backupWorkflowDb(root);
        const snapshot = new DatabaseSync(path.join(root, backup), { readOnly: true });
        try {
            assert.equal(snapshot.prepare('SELECT COUNT(*) AS n FROM consultations').get()?.n, 1);
            assert.equal(snapshot.prepare('SELECT COUNT(*) AS n FROM notebook_summaries').get()?.n, 1);
        } finally {
            snapshot.close();
        }
    });
    const preview = collectStorage(root, 30);
    assert.equal(preview.applied, false);
    assert.equal(preview.summaries, 1);
    assert.equal(preview.metrics, 3);
    assert.throws(() => collectStorage(root, 0, true));
    assert.deepEqual(collectStorage(root, 30, true), { ...preview, applied: true });
    assert.equal(collectStorage(root, 30).metrics, 0);
    assert.deepEqual(loadCatalog(dir, hash), value);
    assert.deepEqual(await runConsultationOnce(dir, 'retain', never), reply);
    assert.deepEqual(fs.readdirSync(dir), []);
});
