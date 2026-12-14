import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { transaction } from '../src/infrastructure/persistence/workflow-db.ts';
import { writeJsonAtomic } from '../src/infrastructure/runtime/runtime.ts';
import { validId } from '../src/domain/publication.ts';
import { activeRoot, historicalRoot } from './agent-communication.ts';
import { isConsultationNotebookId } from './consultation-client.ts';
import { publishLocalExclusive, readLocalBytes, readLocalJson } from './consultation-journal.ts';
import { isPreparedId, runtimeDirectory } from './consultation-paths.ts';
import { consultationDb } from './consultation-storage.ts';
import { check, sha } from './evidence-content.ts';

export const evidenceSchema = `
CREATE TABLE evidence_metadata (
    request_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('manifest', 'image-recovery')),
    sha256 TEXT NOT NULL CHECK(length(sha256) = 64),
    payload BLOB NOT NULL CHECK(length(payload) <= 524288),
    PRIMARY KEY (request_id, kind)
) STRICT;
CREATE TABLE source_owners (
    notebook TEXT PRIMARY KEY COLLATE NOCASE,
    binding TEXT NOT NULL CHECK(length(binding) = 64)
) STRICT;
CREATE TABLE source_sessions (
    request_id TEXT PRIMARY KEY,
    payload TEXT NOT NULL CHECK(json_valid(payload) AND length(CAST(payload AS BLOB)) <= 262144),
    phase TEXT GENERATED ALWAYS AS (json_extract(payload, '$.phase')) NOT NULL
        CHECK(phase IN ('publishing', 'ready', 'cleaning', 'closed'))
) STRICT;
CREATE INDEX source_sessions_pending ON source_sessions(phase) WHERE phase <> 'closed';
CREATE TABLE source_proofs (
    request_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('intent', 'receipt')),
    key_sha256 TEXT NOT NULL CHECK(length(key_sha256) = 64),
    sha256 TEXT NOT NULL CHECK(length(sha256) = 64),
    PRIMARY KEY (request_id, kind, key_sha256)
) STRICT;
`;

export function saveOnce(file: string, bytes: Buffer) {
    check(
        publishLocalExclusive(file, bytes) || readLocalBytes(file, bytes.length).equals(bytes),
        'Arquivo existente divergente. Preserve a investigação.',
    );
}

type Kind = 'manifest' | 'image-recovery';
const digest = /^[a-f0-9]{64}$/;
function insertMetadata(db: DatabaseSync, id: string, kind: Kind, bytes: Buffer) {
    return (
        db
            .prepare('INSERT INTO evidence_metadata VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING')
            .run(id, kind, sha(bytes), bytes).changes === 1
    );
}

// Only the generated, immutable metadata lives in SQLite. The operator-owned inventory,
// inbox and the exact Markdown/images checked by loadPack remain ordinary files.
export function evidenceMetadata(directory: string, kind: Kind) {
    const id = path.basename(directory);
    check(isPreparedId(id));
    const base = path.resolve(directory, '..', '..');
    const file = path.join(directory, kind + '.json');
    const read = () =>
        consultationDb(base, (db) => {
            const row = db
                .prepare('SELECT payload, sha256 FROM evidence_metadata WHERE request_id=? AND kind=?')
                .get(id, kind);
            check(row?.payload instanceof Uint8Array, 'Registro de evidência ausente.');
            const bytes = Buffer.from(row.payload);
            check(sha(bytes) === row.sha256, 'Registro de evidência divergente.');
            return bytes;
        }) ?? readLocalBytes(file, 512 * 1024);
    return {
        read,
        exists: () =>
            consultationDb(
                base,
                (db) => !!db.prepare('SELECT 1 FROM evidence_metadata WHERE request_id=? AND kind=?').get(id, kind),
            ) ?? fs.existsSync(file),
        create: (bytes: Buffer) =>
            consultationDb(base, (db) => insertMetadata(db, id, kind, bytes)) ?? publishLocalExclusive(file, bytes),
    };
}

export interface SourceJournal {
    notebook: string;
    binding: string;
    baseline: string[];
    pending: string | null;
    created: { id: string; name: string }[];
    phase: 'publishing' | 'ready' | 'cleaning' | 'closed';
}

type Proof = { kind: 'intent' | 'receipt'; key: string; value: string };
function storeProof(db: DatabaseSync, id: string, p: Proof) {
    check(digest.test(p.key) && digest.test(p.value));
    const changes = db
        .prepare(
            `INSERT INTO source_proofs VALUES (?, ?, ?, ?)
        ON CONFLICT DO UPDATE SET sha256=excluded.sha256 WHERE source_proofs.sha256=excluded.sha256`,
        )
        .run(id, p.kind, p.key, p.value).changes;
    check(changes === 1, 'Comprovação de fonte divergente.');
}

function claim(db: DatabaseSync, notebook: string, binding: string) {
    check(isConsultationNotebookId(notebook) && digest.test(binding));
    const changes = db
        .prepare(
            `INSERT INTO source_owners VALUES (?, ?)
        ON CONFLICT DO UPDATE SET binding=excluded.binding WHERE source_owners.binding=excluded.binding`,
        )
        .run(notebook, binding).changes;
    check(changes === 1, 'Notebook reservado por outra investigação.');
}

function validateJournal(id: string, j: SourceJournal, receipt: (key: string) => unknown) {
    check(
        isConsultationNotebookId(j.notebook) &&
            digest.test(j.binding) &&
            j.baseline.every(validId) &&
            (j.pending === null || j.pending.startsWith(id + '-')) &&
            ['publishing', 'ready', 'cleaning', 'closed'].includes(j.phase),
    );
    for (const v of j.created) {
        check(
            validId(v.id) &&
                !j.baseline.includes(v.id) &&
                v.name.startsWith(id + '-') &&
                receipt(sha(v.id)) === sha(j.binding + ':' + v.id + ':' + v.name),
            'Recibo de criação inválido.',
        );
    }
}

export function hasSourceOwner(base: string, notebook: string) {
    check(isConsultationNotebookId(notebook));
    return (
        consultationDb(base, (db) => !!db.prepare('SELECT 1 FROM source_owners WHERE notebook=?').get(notebook)) ??
        fs.existsSync(path.join(base, 'source-sessions', notebook + '.owner'))
    );
}

/** The notebook lock still spans remote work. Each SQLite transaction ends before the next network operation. */
export function sourceStorage(base: string, id: string, notebook: string, binding: string) {
    check(isPreparedId(id) && isConsultationNotebookId(notebook) && digest.test(binding));
    const sessions = runtimeDirectory(base, ['source-sessions'], true);
    const file = path.join(sessions, id + '.json');
    const owner = path.join(sessions, notebook + '.owner');
    const receipt = (key: string) => path.join(sessions, id + '-' + key + '.receipt');
    const intent = (key: string) => file + '.intent-' + key;
    const owns = () =>
        consultationDb(
            base,
            (db) => db.prepare('SELECT binding FROM source_owners WHERE notebook=?').get(notebook)?.binding === binding,
        ) ??
        (fs.existsSync(owner) && readLocalBytes(owner, 64).toString() === binding);
    function release(db: DatabaseSync) {
        db.prepare('DELETE FROM source_owners WHERE notebook=? AND binding=?').run(notebook, binding);
        return true;
    }
    function load() {
        const stored = consultationDb(base, (db) => {
            const row = db.prepare('SELECT payload FROM source_sessions WHERE request_id=?').get(id);
            check(typeof row?.payload === 'string');
            const j = JSON.parse(row.payload) as SourceJournal;
            const query = db.prepare(
                "SELECT sha256 FROM source_proofs WHERE request_id=? AND kind='receipt' AND key_sha256=?",
            );
            validateJournal(id, j, (key) => query.get(id, key)?.sha256);
            return j;
        });
        const j = stored ?? (readLocalJson(file, 256 * 1024) as SourceJournal);
        if (!stored) validateJournal(id, j, (key) => readLocalBytes(receipt(key), 64).toString());
        check(j.binding === binding && j.notebook === notebook);
        return j;
    }
    function save(j: SourceJournal, proof?: Proof | 'claim') {
        if (
            consultationDb(base, (db) =>
                transaction(db, () => {
                    if (proof === 'claim') claim(db, notebook, binding);
                    else if (proof) storeProof(db, id, proof);
                    const changes = db
                        .prepare(
                            `INSERT INTO source_sessions (request_id,payload) VALUES (?,?)
                ON CONFLICT DO UPDATE SET payload=excluded.payload
                WHERE json_extract(source_sessions.payload,'$.binding')=? AND source_sessions.phase <> 'closed'`,
                        )
                        .run(id, JSON.stringify(j), binding).changes;
                    check(changes === 1, 'Sessão encerrada ou divergente.');
                    if (j.phase === 'closed') release(db);
                    return true;
                }),
            )
        )
            return;
        if (proof === 'claim') saveOnce(owner, Buffer.from(binding));
        else if (proof) saveOnce((proof.kind === 'receipt' ? receipt : intent)(proof.key), Buffer.from(proof.value));
        writeJsonAtomic(file, j);
        if (j.phase === 'closed' && owns()) fs.unlinkSync(owner);
    }
    return {
        sessions,
        load,
        save,
        owns,
        releaseClosed: () => {
            if (!consultationDb(base, release) && owns()) fs.unlinkSync(owner);
        },
        exists: () =>
            consultationDb(base, (db) => !!db.prepare('SELECT 1 FROM source_sessions WHERE request_id=?').get(id)) ??
            fs.existsSync(file),
        hasReceipt: (key: string) =>
            consultationDb(
                base,
                (db) =>
                    !!db
                        .prepare("SELECT 1 FROM source_proofs WHERE request_id=? AND kind='receipt' AND key_sha256=?")
                        .get(id, key),
            ) ?? fs.existsSync(receipt(key)),
        intent: (key: string) =>
            consultationDb(base, (db) => {
                const hash = db
                    .prepare("SELECT sha256 FROM source_proofs WHERE request_id=? AND kind='intent' AND key_sha256=?")
                    .get(id, key)?.sha256;
                check(typeof hash === 'string');
                return hash;
            }) ?? readLocalBytes(intent(key), 64).toString(),
    };
}

/** Called inside the initialization transaction. Never open an attachment or a redirected directory. */
export function importEvidence(db: DatabaseSync, root: string): number {
    const parts = ['.pipeline-runtime', 'consultations'];
    if (!fs.lstatSync(path.join(root, ...parts), { throwIfNoEntry: false })) return 0;
    const base = runtimeDirectory(root, parts, false);
    let count = 0;
    if (fs.lstatSync(path.join(base, 'evidence'), { throwIfNoEntry: false })) {
        const evidence = runtimeDirectory(base, ['evidence'], false);
        for (const id of fs.readdirSync(evidence).filter(isPreparedId)) {
            const directory = runtimeDirectory(evidence, [id], false);
            for (const kind of ['manifest', 'image-recovery'] as const) {
                const file = path.join(directory, kind + '.json');
                if (!fs.lstatSync(file, { throwIfNoEntry: false })) continue;
                const bytes = readLocalBytes(file, kind === 'manifest' ? 512 * 1024 : 2048);
                const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
                if (kind === 'manifest')
                    check(
                        data.version === 1 &&
                            data.request === id &&
                            [activeRoot, historicalRoot].includes(data.root) &&
                            Array.isArray(data.items) &&
                            Array.isArray(data.assets) &&
                            data.assets.length > 0 &&
                            data.assets.length <= 100,
                    );
                else
                    check(
                        typeof data.issue === 'string' &&
                            Array.isArray(data.ids) &&
                            data.ids.length > 0 &&
                            data.ids.length <= 3,
                    );
                check(insertMetadata(db, id, kind, bytes));
                count++;
            }
        }
    }
    if (!fs.lstatSync(path.join(base, 'source-sessions'), { throwIfNoEntry: false })) return count;
    const sessions = runtimeDirectory(base, ['source-sessions'], false);
    for (const name of fs.readdirSync(sessions)) {
        const file = path.join(sessions, name);
        const hash = () => readLocalBytes(file, 64).toString();
        check(!name.endsWith('.lock'), 'Sessão de fontes em uso. Finalize a operação antes da migração.');
        if (name.endsWith('.owner')) {
            const notebook = name.slice(0, -'.owner'.length);
            check(isConsultationNotebookId(notebook));
            claim(db, notebook, hash());
        } else {
            const id = name.slice(0, 'prep-'.length + 36);
            check(isPreparedId(id), 'Identificador de sessão inválido.');
            const suffix = name.slice(id.length);
            if (suffix === '.json') {
                const j = readLocalJson(file, 256 * 1024) as SourceJournal;
                validateJournal(id, j, (key) =>
                    readLocalBytes(path.join(sessions, id + '-' + key + '.receipt'), 64).toString(),
                );
                db.prepare('INSERT INTO source_sessions (request_id,payload) VALUES (?,?)').run(id, JSON.stringify(j));
            } else if (/^\.json\.intent-[a-f0-9]{64}$/.test(suffix))
                storeProof(db, id, { kind: 'intent', key: suffix.slice('.json.intent-'.length), value: hash() });
            else if (/^-[a-f0-9]{64}\.receipt$/.test(suffix))
                storeProof(db, id, { kind: 'receipt', key: suffix.slice(1, -'.receipt'.length), value: hash() });
            else check(false, 'Registro de sessão desconhecido.');
        }
        count++;
    }
    const unmatched = db
        .prepare(
            `SELECT 1 FROM source_sessions s WHERE s.phase <> 'closed'
        AND NOT EXISTS (SELECT 1 FROM source_owners o WHERE o.notebook=json_extract(s.payload,'$.notebook')
        AND o.binding=json_extract(s.payload,'$.binding')) LIMIT 1`,
        )
        .get();
    check(!unmatched, 'Sessão de fontes sem reserva correspondente.');
    return count;
}
