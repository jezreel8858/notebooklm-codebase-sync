import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isRecord } from '../src/shared/validation.ts';
import { parseJournalResult, readLocalBytes, readLocalJson } from './consultation-journal.ts';
import { CONSULTATION_MAX_RESULT_BYTES } from './consultation-output.ts';
import { isPreparedId, runtimeDirectory } from './consultation-paths.ts';
import { isConsultationNotebookId } from './consultation-client.ts';
import { validateLegacyPreparation } from './consultation-preparation.ts';
import { insertCatalog, storePreparation } from './consultation-storage.ts';

function requireValid(valid: unknown): asserts valid {
    if (!valid) throw new Error('Registro de consulta divergente. Preserve o original e confira os vínculos.');
}

function files(parent: string, component: string) {
    if (!fs.lstatSync(path.join(parent, component), { throwIfNoEntry: false })) return [];
    return fs.readdirSync(runtimeDirectory(parent, [component], false));
}

/** Read only bounded regular files with a recognized identity. Never inspect a draft or an attachment. */
export function importConsultations(db: DatabaseSync, root: string) {
    const runtime = path.join(fs.realpathSync(root), '.pipeline-runtime');
    const directory = path.join(runtime, 'consultations');
    const names = files(runtime, 'consultations');
    if (!fs.lstatSync(directory, { throwIfNoEntry: false })) return;
    for (const name of files(directory, 'catalogs')) {
        const file = path.join(directory, 'catalogs', name);
        if (name.endsWith('.summary.json')) {
            const id = name.slice(0, -'.summary.json'.length);
            requireValid(isConsultationNotebookId(id));
            const row = readLocalJson(file, 16 * 1024);
            requireValid(
                isRecord(row) && row.id === id && typeof row.summary === 'string' && row.summary.length <= 280,
            );
            db.prepare('INSERT INTO notebook_summaries VALUES(?,?,?)').run(
                id,
                row.summary,
                Math.floor(fs.statSync(file).mtimeMs),
            );
        } else if (name.endsWith('.json')) {
            const hash = name.slice(0, -5);
            requireValid(/^[a-f0-9]{64}$/.test(hash));
            insertCatalog(db, hash, readLocalBytes(file, 512 * 1024));
        }
    }
    for (const name of files(directory, 'rounds')) {
        if (!name.endsWith('.next')) continue;
        const parent = name.slice(0, -5);
        requireValid(isPreparedId(parent));
        const binding = readLocalBytes(path.join(directory, 'rounds', name), 160).toString();
        const [id, hash, ...rest] = binding.split(':');
        requireValid(id && isPreparedId(id) && hash && /^[a-f0-9]{64}$/.test(hash) && !rest.length);
        db.prepare('INSERT INTO consultation_rounds VALUES(?,?)').run(parent, binding);
    }
    const attempts = new Set<string>();
    for (const name of names) {
        if (name.endsWith('.prepared.json')) {
            const id = name.slice(0, -'.prepared.json'.length);
            requireValid(isPreparedId(id));
            const bytes = readLocalBytes(path.join(directory, name), 544 * 1024);
            storePreparation(db, id, bytes, validateLegacyPreparation(bytes, id));
        } else if (/\.(started|result\.json)$/i.test(name)) {
            requireValid(/^[a-z0-9][a-z0-9-]{0,79}(\.retry)?\.(started|result\.json)$/.test(name));
            attempts.add(name.replace(/\.(started|result\.json)$/, ''));
        }
    }
    const entries = new Set(names);
    const insert = db.prepare('INSERT INTO consultations(request_id,retry,marker,status,result) VALUES(?,?,?,?,?)');
    for (const attempt of attempts) {
        const retry = attempt.endsWith('.retry');
        const id = retry ? attempt.slice(0, -6) : attempt;
        const started = attempt + '.started';
        const file = attempt + '.result.json';
        const prepared = isPreparedId(id);
        requireValid(!retry || (prepared && attempts.has(id)));
        requireValid(!prepared || entries.has(started));
        const marker = entries.has(started)
            ? readLocalBytes(path.join(directory, started), 128).toString()
            : 'RESERVED\n';
        if (prepared) {
            const hash = db.prepare('SELECT sha256 FROM preparations WHERE request_id=?').get(id)?.sha256;
            requireValid(typeof hash === 'string' && marker === 'RESERVED\n' + hash + '\n');
        } else requireValid(marker === 'RESERVED\n');
        if (entries.has(file)) {
            const raw = readLocalJson(path.join(directory, file), CONSULTATION_MAX_RESULT_BYTES);
            const result = parseJournalResult(raw);
            insert.run(id, Number(retry), marker, result.status, JSON.stringify(raw));
        } else insert.run(id, Number(retry), marker, 'RESERVED', null);
    }
}
