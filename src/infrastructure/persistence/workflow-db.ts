import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { DatabaseSync } from 'node:sqlite';
import { acquireLock } from '../runtime/runtime.ts';
import { isProcessAlive } from '../../shared/time.ts';

const version = 6;
const session = new AsyncLocalStorage<{ root: string; db: DatabaseSync }>();

function check(ok: unknown): asserts ok {
    if (!ok) throw new Error('Armazenamento local inconsistente ou incompatível. Preserve a base e os registros.');
}

function regular(file: string) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return false;
    check(stat.isFile() && stat.nlink === 1);
    return true;
}

function locations(root: string, create = false) {
    const runtime = path.join(fs.realpathSync(root), '.pipeline-runtime');
    if (create) {
        try {
            fs.mkdirSync(runtime, { mode: 0o700 });
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        }
    }
    const stat = fs.lstatSync(runtime, { throwIfNoEntry: false });
    if (stat) check(stat.isDirectory() && fs.realpathSync(runtime) === runtime);
    return {
        runtime,
        file: path.join(runtime, 'workflow.db'),
        marker: path.join(runtime, 'workflow.active'),
        lock: path.join(runtime, 'workflow.migrating'),
    };
}

function connect(file: string) {
    // Avoid loading experimental SQLite in legacy CLI processes.
    const sqlite = process.getBuiltinModule('node:sqlite') as { DatabaseSync: typeof DatabaseSync };
    const db = new sqlite.DatabaseSync(file);
    try {
        db.exec(
            'PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;',
        );
        return db;
    } catch (error) {
        db.close();
        throw error;
    }
}

function identity(root: string) {
    const { file, marker } = locations(root);
    const active = regular(marker);
    const present = regular(file);
    if (!present && !active) return;
    check(active && present && fs.statSync(marker).size === 36);
    for (const suffix of ['-wal', '-shm', '-journal']) regular(file + suffix);
    return { file, id: fs.readFileSync(marker, 'utf8') };
}

function verify(db: DatabaseSync, id: string) {
    const rows = db.prepare('SELECT id FROM storage_identity LIMIT 2').all();
    check(rows.length === 1 && rows[0]!.id === id);
}

function integrity(db: DatabaseSync) {
    check(
        db.prepare('PRAGMA integrity_check').get()?.integrity_check === 'ok' &&
            !db.prepare('PRAGMA foreign_key_check').get(),
    );
}

function migrationLock<T>(root: string, action: () => T): T {
    const { runtime, lock } = locations(root, true);
    check(session.getStore()?.root !== path.resolve(root));
    const release = acquireLock(path.join(root, 'pipeline.lock'), isProcessAlive);
    try {
        const unlock = acquireLock(lock, isProcessAlive);
        try {
            for (const name of fs.readdirSync(runtime)) {
                const match = /^workflow-(\d+)-[a-f0-9-]{36}\.lock$/.exec(name);
                if (match && isProcessAlive(Number(match[1])))
                    throw new Error('Há uma operação de consulta ou evidência em curso.');
            }
            return action();
        } finally {
            unlock();
        }
    } finally {
        release();
    }
}

export function transaction<T>(db: DatabaseSync, action: () => T, mode: 'IMMEDIATE' | 'DEFERRED' = 'IMMEDIATE'): T {
    db.exec(mode === 'DEFERRED' ? 'BEGIN DEFERRED' : 'BEGIN IMMEDIATE');
    try {
        const result = action();
        check(!(result instanceof Promise));
        db.exec('COMMIT');
        return result;
    } catch (error) {
        try {
            db.exec('ROLLBACK');
        } catch {
            /* An I/O error may already have rolled back. */
        }
        throw error;
    }
}

/** A missing database must never turn an existing reservation into a new request. */
export function openWorkflowDb(root: string): DatabaseSync | undefined {
    if (!fs.lstatSync(root, { throwIfNoEntry: false })) return;
    check(!fs.lstatSync(locations(root).lock, { throwIfNoEntry: false }));
    const current = identity(root);
    if (!current) return;
    const { file, id } = current;
    const db = connect(file);
    try {
        verify(db, id);
        const schema = db.prepare('PRAGMA user_version').get()?.user_version;
        if (schema === 1 || schema === 2 || schema === 3 || schema === 4 || schema === 5)
            throw new Error(
                `Base SQLite v${schema}: pare os processos e execute node tools/workflow-storage.ts migrate.`,
            );
        check(schema === version);
        check(db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode === 'wal');
        return db;
    } catch (error) {
        db.close();
        throw error;
    }
}

export function withWorkflowDb<T>(root: string, action: (db: DatabaseSync) => T): T | undefined {
    const current = session.getStore();
    if (current && current.root === path.resolve(root)) return action(current.db);
    const db = openWorkflowDb(root);
    if (!db) return;
    try {
        return action(db);
    } finally {
        db.close();
    }
}

/** Reuse the connection, never a transaction, across a CLI invocation. A legacy writer
 * announces itself before checking the migration lock, closing the check/start race. */
export async function workflowSession<T>(root: string, action: () => Promise<T>): Promise<T> {
    const { runtime, lock, marker } = locations(root, true);
    let lease: string | undefined;
    if (!regular(marker)) {
        lease = path.join(runtime, `workflow-` + process.pid + '-' + randomUUID() + '.lock');
        fs.writeFileSync(lease, '', { flag: 'wx', mode: 0o600 });
    }
    try {
        check(!fs.lstatSync(lock, { throwIfNoEntry: false }));
        const db = openWorkflowDb(root);
        if (!db) return await action();
        try {
            return await session.run({ root: path.resolve(root), db }, action);
        } finally {
            db.close();
        }
    } finally {
        if (lease) fs.unlinkSync(lease);
    }
}

/** Publish only a fully imported database. Legacy files stay untouched for audit/backup. */
export function createWorkflowDb<T>(root: string, setup: (db: DatabaseSync) => T): T {
    return migrationLock(root, () => {
        const { file, marker } = locations(root);
        check(!regular(marker) && !regular(file));
        for (const suffix of ['-wal', '-shm', '-journal']) check(!regular(file + suffix));
        const id = randomUUID();
        const staging = file + '.' + id + '.tmp';
        fs.writeFileSync(staging, '', { flag: 'wx', mode: 0o600 });
        try {
            const db = connect(staging);
            let result: T;
            try {
                result = transaction(db, () => {
                    db.exec(
                        `PRAGMA user_version=` +
                            version +
                            '; CREATE TABLE storage_identity(id TEXT PRIMARY KEY) STRICT',
                    );
                    db.prepare('INSERT INTO storage_identity VALUES(?)').run(id);
                    return setup(db);
                });
                integrity(db);
            } finally {
                db.close();
            }
            fs.linkSync(staging, file);
            fs.writeFileSync(marker, id, { flag: 'wx', mode: 0o600, flush: true });
            return result;
        } finally {
            fs.unlinkSync(staging);
        }
    });
}

/** VACUUM INTO includes committed WAL pages without copying a live database file. */
export function snapshotWorkflowDb(root: string, db: DatabaseSync) {
    const current = identity(root);
    check(current);
    verify(db, current.id);
    const schema = db.prepare('PRAGMA user_version').get()?.user_version;
    const folder = path.join(locations(root).runtime, 'backups');
    try {
        fs.mkdirSync(folder, { mode: 0o700 });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    check(fs.lstatSync(folder).isDirectory() && fs.realpathSync(folder) === folder);
    const name = 'workflow-' + randomUUID() + '.db';
    const dest = path.join(folder, name);
    fs.writeFileSync(dest, '', { flag: 'wx', mode: 0o600 });
    db.prepare('VACUUM INTO ?').run(dest);
    const sqlite = process.getBuiltinModule('node:sqlite') as { DatabaseSync: typeof DatabaseSync };
    const snapshot = new sqlite.DatabaseSync(dest, { readOnly: true });
    try {
        verify(snapshot, current.id);
        check(snapshot.prepare('PRAGMA user_version').get()?.user_version === schema);
        integrity(snapshot);
    } finally {
        snapshot.close();
    }
    const fd = fs.openSync(dest, 'r+');
    try {
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    return { backup: '.pipeline-runtime/backups/' + name, verified: true as const };
}

/** Explicit offline upgrade: reads never migrate and identity is never replaced. */
export function upgradeWorkflowDb<T>(root: string, upgrade: (db: DatabaseSync, previous: number) => T) {
    return migrationLock(root, () => {
        const current = identity(root);
        if (!current) return;
        const db = connect(current.file);
        try {
            verify(db, current.id);
            const schema = db.prepare('PRAGMA user_version').get()?.user_version;
            check(schema === 1 || schema === 2 || schema === 3 || schema === 4 || schema === 5 || schema === version);
            if (schema === version) return { upgraded: false as const, schema: version };
            integrity(db);
            const backup = snapshotWorkflowDb(root, db);
            const result = transaction(db, () => {
                verify(db, current.id);
                check(db.prepare('PRAGMA user_version').get()?.user_version === schema);
                const value = upgrade(db, schema);
                check(!(value instanceof Promise));
                verify(db, current.id);
                db.exec('PRAGMA user_version=' + version);
                integrity(db);
                return value;
            });
            return { upgraded: true as const, previous_schema: schema, schema: version, ...backup, result };
        } finally {
            db.close();
        }
    });
}
