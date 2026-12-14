import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { DatabaseSync } from 'node:sqlite';
import { acquireLock } from '../runtime/runtime.ts';
import { isProcessAlive } from '../../shared/time.ts';

const version = 1;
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
    const { file, marker } = locations(root);
    const active = regular(marker);
    if (!regular(file) && !active) return;
    check(active && regular(file) && fs.statSync(marker).size === 36);
    for (const suffix of ['-wal', '-shm', '-journal']) regular(file + suffix);
    const id = fs.readFileSync(marker, 'utf8');
    const db = connect(file);
    try {
        check(
            db.prepare('PRAGMA user_version').get()?.user_version === version &&
                db.prepare('SELECT id FROM storage_identity').get()?.id === id,
        );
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
    const { runtime, file, marker, lock } = locations(root, true);
    const release = acquireLock(path.join(root, 'pipeline.lock'), isProcessAlive);
    try {
        const unlock = acquireLock(lock, isProcessAlive);
        try {
            check(!regular(marker) && !regular(file));
            for (const suffix of ['-wal', '-shm', '-journal']) check(!regular(file + suffix));
            for (const name of fs.readdirSync(runtime)) {
                const match = /^workflow-(\d+)-[a-f0-9-]{36}\.lock$/.exec(name);
                if (match && isProcessAlive(Number(match[1])))
                    throw new Error('Há uma operação de consulta ou evidência em curso.');
            }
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
                    check(
                        db.prepare('PRAGMA integrity_check').get()?.integrity_check === 'ok' &&
                            !db.prepare('PRAGMA foreign_key_check').get(),
                    );
                } finally {
                    db.close();
                }
                fs.linkSync(staging, file);
                fs.writeFileSync(marker, id, { flag: 'wx', mode: 0o600, flush: true });
                return result;
            } finally {
                fs.unlinkSync(staging);
            }
        } finally {
            unlock();
        }
    } finally {
        release();
    }
}
