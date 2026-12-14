import path from 'node:path';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { withWorkflowDb, transaction } from '../src/infrastructure/persistence/workflow-db.ts';
import { isRecord } from '../src/shared/validation.ts';
import type { SourceSelection } from './consultation-selection.ts';

export const consultationSchema = `
    CREATE TABLE catalogs (
        sha256 TEXT PRIMARY KEY, payload BLOB NOT NULL CHECK(length(payload)<=524288)
    ) STRICT;
    CREATE TABLE notebook_summaries (
        notebook TEXT PRIMARY KEY, summary TEXT NOT NULL, updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE preparations (
        request_id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, payload BLOB NOT NULL,
        catalog_ref TEXT REFERENCES catalogs(sha256)
    ) STRICT;
    CREATE TABLE source_selections (
        request_id TEXT PRIMARY KEY REFERENCES preparations(request_id),
        catalog_sha256 TEXT NOT NULL REFERENCES catalogs(sha256),
        method TEXT NOT NULL, groups_json TEXT NOT NULL, selected_sha256 TEXT NOT NULL, selected INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE consultation_rounds (parent_id TEXT PRIMARY KEY, binding TEXT NOT NULL) STRICT;
    CREATE TABLE consultations (
        request_id TEXT NOT NULL, retry INTEGER NOT NULL CHECK (retry IN (0,1)), marker TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'RESERVED', result TEXT, duration_ms INTEGER,
        PRIMARY KEY(request_id,retry),
        CHECK ((status='RESERVED' AND result IS NULL) OR
            (status IN ('OK','PARCIAL','PENDENTE','BLOQUEADO') AND result IS NOT NULL AND json_valid(result)))
    ) STRICT;
    CREATE INDEX consultations_status ON consultations(status, request_id);
    CREATE TABLE execution_metrics (
        operation TEXT NOT NULL, outcome TEXT NOT NULL, duration_ms INTEGER NOT NULL, recorded_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX metrics_time ON execution_metrics(recorded_at);
`;

export function consultationDb<T>(directory: string, action: (db: DatabaseSync) => T) {
    const base = path.resolve(directory);
    if (path.basename(base) !== 'consultations' || path.basename(path.dirname(base)) !== '.pipeline-runtime') return;
    return withWorkflowDb(path.dirname(path.dirname(base)), action);
}

export function recordDuration(directory: string, operation: string, ok: boolean, start: number) {
    // Diagnostics cannot turn a completed operation into a failed one.
    try {
        consultationDb(directory, (db) =>
            db
                .prepare('INSERT INTO execution_metrics VALUES(?,?,?,?)')
                .run(operation, ok ? 'ok' : 'error', Math.round(performance.now() - start), Date.now()),
        );
    } catch {
        /* Preserve the authoritative receipt even on a telemetry failure. */
    }
}

function digest(bytes: Buffer) {
    return createHash('sha256').update(bytes).digest('hex');
}

export function catalogBytes(db: DatabaseSync, hash: string): Buffer {
    const payload = db.prepare('SELECT payload FROM catalogs WHERE sha256=?').get(hash)?.payload;
    if (!(payload instanceof Uint8Array)) throw new Error('Catálogo local ausente.');
    const bytes = Buffer.from(payload);
    if (digest(bytes) !== hash) throw new Error('Catálogo local alterado.');
    return bytes;
}

export function insertCatalog(db: DatabaseSync, hash: string, bytes: Buffer) {
    if (digest(bytes) !== hash) throw new Error('Hash do catálogo divergente.');
    const info = db.prepare('INSERT INTO catalogs VALUES(?,?) ON CONFLICT(sha256) DO NOTHING').run(hash, bytes);
    if (!info.changes) catalogBytes(db, hash);
    return true;
}

export function storePreparation(db: DatabaseSync, id: string, bytes: Buffer, selection?: SourceSelection) {
    let payload = bytes;
    let catalogRef: string | null = null;
    if (selection) {
        const s = selection.summary;
        insertCatalog(db, s.catalog_sha256, Buffer.from(JSON.stringify(selection.catalog)));
        // Rehydrate in the original property order. Keep noncanonical legacy bytes verbatim.
        const parsed: unknown = JSON.parse(bytes.toString());
        if (isRecord(parsed) && bytes.equals(Buffer.from(JSON.stringify(parsed))) && parsed.sourceCatalog) {
            parsed.sourceCatalog = null;
            payload = Buffer.from(JSON.stringify(parsed));
            catalogRef = s.catalog_sha256;
        }
    }
    const saved = db
        .prepare('INSERT INTO preparations VALUES(?,?,?,?) ON CONFLICT(request_id) DO NOTHING')
        .run(id, digest(bytes), payload, catalogRef);
    if (!saved.changes) return false;
    if (selection) {
        const s = selection.summary;
        db.prepare('INSERT INTO source_selections VALUES (?,?,?,?,?,?)').run(
            id,
            s.catalog_sha256,
            s.method,
            JSON.stringify(s.groups),
            s.selected_sha256,
            s.selected,
        );
    }
    return true;
}

export function readPreparation(db: DatabaseSync, id: string): Buffer | null {
    const row = db.prepare('SELECT * FROM preparations WHERE request_id=?').get(id);
    if (!row) return null;
    if (!(row.payload instanceof Uint8Array)) throw new Error('Preparação ilegível.');
    let bytes = Buffer.from(row.payload);
    if (typeof row.catalog_ref === 'string') {
        const parsed: unknown = JSON.parse(bytes.toString());
        if (!isRecord(parsed)) throw new Error('Preparação inválida.');
        parsed.sourceCatalog = JSON.parse(catalogBytes(db, row.catalog_ref).toString());
        bytes = Buffer.from(JSON.stringify(parsed));
    }
    if (digest(bytes) !== row.sha256) throw new Error('Preparação alterada.');
    return bytes;
}

export function savePreparation(directory: string, id: string, bytes: Buffer, selection?: SourceSelection) {
    return consultationDb(directory, (db) => transaction(db, () => storePreparation(db, id, bytes, selection)));
}

export function readRound(directory: string, parent: string) {
    return consultationDb(
        directory,
        (db) => db.prepare('SELECT binding FROM consultation_rounds WHERE parent_id=?').get(parent)?.binding ?? null,
    );
}

export function claimRound(directory: string, parent: string, binding: string) {
    return consultationDb(directory, (db) => {
        const inserted = db
            .prepare('INSERT INTO consultation_rounds VALUES(?,?) ON CONFLICT(parent_id) DO NOTHING')
            .run(parent, binding);
        return (
            !!inserted.changes ||
            db.prepare('SELECT binding FROM consultation_rounds WHERE parent_id=?').get(parent)?.binding === binding
        );
    });
}
