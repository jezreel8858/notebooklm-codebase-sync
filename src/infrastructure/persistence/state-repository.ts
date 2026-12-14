import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { StateRepository } from '../../domain/state-repository.ts';
import { createKeyedMutex } from '../../shared/concurrency.ts';
import { errorMessage, isRecord } from '../../shared/validation.ts';
import { writeJsonAtomic } from '../runtime/runtime.ts';
import { openWorkflowDb, withWorkflowDb } from './workflow-db.ts';

const defaultFile = '.pipeline-state.json';

export const stateSchema = `
    CREATE TABLE pipeline_state (
        task_key TEXT PRIMARY KEY,
        payload TEXT NOT NULL CHECK (json_valid(payload))
    ) STRICT;
    CREATE INDEX pipeline_state_notebook ON pipeline_state(json_extract(payload, '$.notebookId'));
`;

function stateRoot(file: string) {
    const basename = path.basename(file);
    return (process.platform === 'win32' ? basename.toLowerCase() : basename) === defaultFile
        ? path.dirname(path.resolve(file))
        : undefined;
}

function legacyState(file: string): Record<string, unknown> {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return {};
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Arquivo de estado inválido.');
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isRecord(parsed)) throw new Error('estado invalido');
    return parsed;
}

function checkKey(key: string): string {
    // Invalid Unicode and embedded nulls cannot round-trip as SQLite TEXT keys.
    if (key.includes('\0') || Buffer.from(key).toString() !== key) throw new Error('Chave de publicação inválida.');
    return key;
}

/** Called inside the activation transaction. Preserve untrusted records for the publication boundary. */
export function importPipelineState(db: DatabaseSync, root: string): number {
    const entries = Object.entries(legacyState(path.join(root, defaultFile)));
    const insert = db.prepare('INSERT INTO pipeline_state (task_key, payload) VALUES (?, ?)');
    for (const [key, value] of entries) insert.run(checkKey(key), JSON.stringify(value));
    return entries.length;
}

function snapshot(db: DatabaseSync, limit = Infinity, notebookId?: string) {
    const select = 'SELECT task_key, payload FROM pipeline_state';
    const rows =
        notebookId === undefined
            ? db.prepare(select).iterate()
            : db.prepare(select + " WHERE json_extract(payload, '$.notebookId') = ?").iterate(notebookId);
    const records: Record<string, unknown> = {};
    let bytes = 2;
    for (const { task_key, payload } of rows) {
        if (typeof task_key !== 'string' || typeof payload !== 'string')
            throw new Error('Registro de publicação inválido.');
        if (limit !== Infinity) {
            bytes += Buffer.byteLength(JSON.stringify(task_key)) + Buffer.byteLength(payload) + (bytes === 2 ? 1 : 2);
            if (bytes > limit) throw new Error('Estado de publicação acima do limite.');
        }
        Object.defineProperty(records, task_key, { value: JSON.parse(payload), writable: true, enumerable: true });
    }
    return records;
}

/** An empty database is authoritative. Only undefined delegates to the caller's legacy reader. */
export function readPipelineState(file: string, limit: number, notebookId?: string) {
    const root = stateRoot(file);
    return root === undefined ? undefined : withWorkflowDb(root, (db) => snapshot(db, limit, notebookId));
}

export function createStateRepository(file: string): StateRepository & { close(): void; location(): string } {
    let records: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    const mutex = createKeyedMutex();
    const root = stateRoot(file);
    let db: DatabaseSync | undefined;
    let upsert: StatementSync | undefined;
    let loaded = false;
    function close() {
        db?.close();
        db = undefined;
        upsert = undefined;
        loaded = false;
    }
    function load() {
        try {
            if (root !== undefined) db ??= openWorkflowDb(root);
            records = db ? snapshot(db) : legacyState(file);
            upsert = db?.prepare(`INSERT INTO pipeline_state (task_key, payload) VALUES (?, ?)
                ON CONFLICT(task_key) DO UPDATE SET payload = excluded.payload`);
            loaded = true;
        } catch (error) {
            close();
            throw new Error(
                `Falha ao ler o estado de publicação: ${error instanceof SyntaxError ? 'JSON inválido' : errorMessage(error)}`,
                { cause: error },
            );
        }
    }
    return {
        load,
        close,
        location: () => (db && root ? path.join(root, '.pipeline-runtime', 'workflow.db') : file),
        get: (key) => (Object.hasOwn(records, key) ? records[key] : undefined),
        entries: () => Object.entries(records),
        async save(key, state) {
            await mutex('state-file', async () => {
                if (!loaded) load();
                if (upsert) {
                    // Publish to memory only after the single-statement transaction commits.
                    const { changes } = upsert.run(checkKey(key), JSON.stringify(state));
                    if (changes !== 1) throw new Error('Falha ao persistir o estado de publicação.');
                    Object.defineProperty(records, key, { value: state, writable: true, enumerable: true });
                    return;
                }
                const updated = { ...records, [key]: state };
                fs.mkdirSync(path.dirname(file), { recursive: true });
                writeJsonAtomic(file, updated);
                records = updated;
            });
        },
    };
}
