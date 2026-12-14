import fs from 'node:fs';
import path from 'node:path';
import { isRecord } from '../src/shared/validation.ts';
import { consultationDb } from './consultation-storage.ts';
import type { ConsultationDiagnostic } from './consultation-client.ts';
const preparedIdPattern = /^prep-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export class PreparationError extends Error {
    readonly code: string;
    readonly diagnostic: ConsultationDiagnostic;

    constructor(
        code: string,
        message: string,
        diagnostic: ConsultationDiagnostic = { phase: 'preparation', submission: 'not_sent' },
    ) {
        super(message);
        this.code = code;
        this.diagnostic = diagnostic;
    }
}

export function invalid(message: string): never {
    throw new PreparationError('INVALID_PREPARATION', message);
}

export function isPreparedId(id: string): boolean {
    return preparedIdPattern.test(id);
}

export function draftAllocation(id: string) {
    if (!isPreparedId(id)) return invalid('Identificador de preparação inválido.');
    return { request_id: id, draft_path: '.pipeline-runtime/consultations/' + id + '.draft.json' };
}

export function hasPreparationState(directory: string, id: string) {
    if (!isPreparedId(id)) return invalid('Identificador de preparação inválido.');
    const stored = consultationDb(
        directory,
        (db) =>
            !!db
                .prepare(
                    'SELECT 1 FROM preparations WHERE request_id=? UNION ALL SELECT 1 FROM consultations WHERE request_id=? LIMIT 1',
                )
                .get(id, id),
    );
    if (stored) return true;
    const suffixes = [
        '.draft.json',
        '.prepared.json',
        '.started',
        '.result.json',
        '.retry.started',
        '.retry.result.json',
        '.json',
    ];
    return suffixes.some((suffix) => fs.lstatSync(path.join(directory, id + suffix), { throwIfNoEntry: false }));
}

export function runtimeDirectory(workspaceRoot: string, components: string[], create: boolean): string {
    let current = fs.realpathSync(workspaceRoot);
    for (const component of components) {
        current = path.join(current, component);
        if (create) {
            try {
                fs.mkdirSync(current, { mode: 0o700 });
            } catch (error) {
                if (!isRecord(error) || error.code !== 'EEXIST') throw error;
            }
        } else if (!fs.existsSync(current)) {
            throw new PreparationError('PREPARATION_NOT_FOUND', 'Diretório da preparação não encontrado.');
        }
        if (!fs.lstatSync(current).isDirectory() || fs.realpathSync(current) !== current) {
            invalid('Diretório de consultas redirecionado; operação recusada.');
        }
    }
    return current;
}
