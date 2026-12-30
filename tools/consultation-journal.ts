import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { transaction } from '../src/infrastructure/persistence/workflow-db.ts';
import { writeJsonAtomic } from '../src/infrastructure/runtime/runtime.ts';
import { blocked, isConsultationDiagnostic, type ConsultationResult } from './consultation-client.ts';
import { CONSULTATION_MAX_RESULT_BYTES } from './consultation-output.ts';
import { consultationDb, recordDuration } from './consultation-storage.ts';
import { workflowContractHash } from './workflow-contract-version.ts';

/** Read a bounded regular file and reject symbolic links or a changed file identity. */
export function readLocalBytes(file: string, limit: number): Buffer {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > limit) throw new Error('Arquivo local inválido ou acima do limite.');
    const flags = fs.constants.O_RDONLY | (process.platform === 'win32' ? 0 : fs.constants.O_NOFOLLOW);
    const fd = fs.openSync(file, flags);
    try {
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || opened.size > limit || opened.dev !== stat.dev || opened.ino !== stat.ino) {
            throw new Error('Arquivo local inválido, alterado ou acima do limite.');
        }
        const buffer = Buffer.alloc(opened.size + 1);
        let offset = 0;
        while (offset < buffer.length) {
            const count = fs.readSync(fd, buffer, offset, buffer.length - offset, null);
            if (!count) break;
            offset += count;
        }
        if (offset !== opened.size) throw new Error('Arquivo local alterado durante a leitura.');
        return buffer.subarray(0, offset);
    } finally {
        fs.closeSync(fd);
    }
}

export function readLocalJson(file: string, limit: number): unknown {
    const bytes = readLocalBytes(file, limit);
    try {
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
        throw new Error('JSON local inválido.');
    }
}

/** Publish a complete file without replacing an existing target, including under concurrent processes. */
export function publishLocalExclusive(file: string, contents: Buffer | string): boolean {
    const temporary = file + '.' + randomUUID() + '.tmp';
    let created = false;
    try {
        const fd = fs.openSync(temporary, 'wx', 0o600);
        created = true;
        try {
            fs.writeFileSync(fd, contents);
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        try {
            fs.linkSync(temporary, file);
            return true;
        } catch (error) {
            if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST') return false;
            throw error;
        }
    } finally {
        if (created) fs.rmSync(temporary, { force: true });
    }
}

function pending(): ConsultationResult {
    return {
        status: 'PENDENTE',
        code: 'PENDING_OR_UNKNOWN',
        message: 'Pedido reservado sem resultado. Não reenvie.',
        diagnostic: { phase: 'journal', submission: 'unknown' },
    };
}

export function parseJournalResult(value: unknown): ConsultationResult {
    if (typeof value !== 'object' || value === null || !('status' in value)) {
        throw new Error('Resultado local inválido; preserve a reserva.');
    }
    const provider = 'provider' in value ? value.provider : undefined;
    if ('provider' in value && provider !== 'browser' && provider !== 'mcp' && provider !== 'nlm') {
        throw new Error('Provedor local inválido; preserve a reserva.');
    }
    const provenance =
        provider === 'browser' || provider === 'mcp' || provider === 'nlm' ? ({ provider } as const) : {};
    if (
        (value.status === 'OK' || value.status === 'PARCIAL') &&
        'answer' in value &&
        typeof value.answer === 'string' &&
        'notebookId' in value &&
        typeof value.notebookId === 'string' &&
        'conversationId' in value &&
        (value.conversationId === null || typeof value.conversationId === 'string') &&
        'evidence' in value &&
        typeof value.evidence === 'string' &&
        'truncated' in value &&
        typeof value.truncated === 'boolean' &&
        (!('terminationUnconfirmed' in value) || value.terminationUnconfirmed === true)
    ) {
        return {
            status: value.status,
            ...provenance,
            notebookId: value.notebookId,
            answer: value.answer,
            conversationId: value.conversationId,
            evidence: value.evidence,
            truncated: value.truncated,
            ...('terminationUnconfirmed' in value ? { terminationUnconfirmed: true as const } : {}),
        };
    }
    if (
        (value.status === 'BLOQUEADO' || value.status === 'PENDENTE') &&
        'code' in value &&
        typeof value.code === 'string' &&
        'message' in value &&
        typeof value.message === 'string'
    ) {
        if ('diagnostic' in value && !isConsultationDiagnostic(value.diagnostic)) {
            throw new Error('Diagnóstico local inválido; preserve a reserva.');
        }
        return {
            status: value.status,
            ...provenance,
            code: value.code,
            message: value.message,
            ...('diagnostic' in value && isConsultationDiagnostic(value.diagnostic)
                ? { diagnostic: value.diagnostic }
                : {}),
        };
    }
    throw new Error('Resultado local inválido; preserve a reserva.');
}

function reservationMarker(binding?: string): string {
    if (binding !== undefined && !/^[0-9a-f]{64}$/.test(binding)) throw new Error('Vínculo da preparação inválido.');
    return binding === undefined ? 'RESERVED\n' : 'RESERVED\n' + binding + '\n';
}

export function recoverableTurn(result: ConsultationResult) {
    return (
        result.status === 'BLOQUEADO' &&
        result.provider === 'browser' &&
        result.diagnostic?.phase === 'query' &&
        result.diagnostic.submission === 'reply_received' &&
        ['BROWSER_TURN_CORRELATION', 'BROWSER_TURN_QUESTION', 'BROWSER_TURN_ORDER', 'BROWSER_TURN_NEWNESS'].includes(
            result.code,
        )
    );
}

function recoveryDigest(name: string, marker: string, original: string, result: string) {
    return createHash('sha256')
        .update(JSON.stringify([name, marker, original, result]))
        .digest('hex');
}

// Only the current durable recovery may add an observation. Check before
// checking historical records and again in the write transaction after confirmation.
export function canRecoverTurn(directory: string, name: string, binding: string) {
    return consultationDb(directory, (db) => recoveryOwner(db, name, binding));
}
function recoveryOwner(db: DatabaseSync, name: string, binding: string) {
    return !!db
        .prepare(
            `
        SELECT 1 FROM workflow_preparations p JOIN investigations i ON p.workflow_id=i.id
        WHERE p.request_id=? AND p.preparation_sha256=? AND i.status='RECOVER_ONLY' AND i.contract_sha256=?
    `,
        )
        .get(name, binding, workflowContractHash());
}

/** Operator-confirmed history is a separate, limited observation. Never replace a send or its failure. */
export function saveRecoveredTurn(
    directory: string,
    name: string,
    binding: string,
    original: ConsultationResult,
    result: ConsultationResult,
) {
    const marker = reservationMarker(binding);
    const bytes = JSON.stringify(result);
    if (
        !recoverableTurn(original) ||
        result.status !== 'PARCIAL' ||
        result.provider !== 'browser' ||
        !result.answer.trim() ||
        Buffer.byteLength(bytes) > CONSULTATION_MAX_RESULT_BYTES
    )
        throw new Error('Recuperação inválida.');
    const saved = consultationDb(directory, (db) =>
        transaction(db, () => {
            if (!recoveryOwner(db, name, binding)) throw new Error('Retomada incompatível com o fluxo.');
            const row = db
                .prepare(
                    'SELECT marker,retry,status,result FROM consultations WHERE request_id=? ORDER BY retry DESC LIMIT 1',
                )
                .get(name);
            if (
                row?.marker !== marker ||
                row.status !== 'BLOQUEADO' ||
                typeof row.result !== 'string' ||
                !isDeepStrictEqual(parseJournalResult(JSON.parse(row.result)), original)
            )
                throw new Error('Reserva alterada. Preserve o resultado original.');
            db.exec(`CREATE TABLE IF NOT EXISTS consultation_recoveries (
            request_id TEXT PRIMARY KEY, retry INTEGER NOT NULL, result TEXT NOT NULL, digest TEXT NOT NULL,
            recorded_at INTEGER NOT NULL, FOREIGN KEY(request_id,retry) REFERENCES consultations(request_id,retry)
        ) STRICT`);
            db.prepare('INSERT INTO consultation_recoveries VALUES (?,?,?,?,?)').run(
                name,
                row.retry!,
                bytes,
                recoveryDigest(name, marker, row.result, bytes),
                Date.now(),
            );
            return true;
        }),
    );
    if (!saved) throw new Error('Recuperação de histórico exige a reserva SQLite.');
}

/** Read only existing reservation/result; a prepared result is never returned with a different binding. */
function readAttempt(directory: string, name: string, binding?: string, retry = false): ConsultationResult | null {
    if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(name)) throw new Error('Identificador de consulta inválido.');
    const marker = reservationMarker(binding);
    const stored = consultationDb(directory, (db) => {
        const row = db
            .prepare('SELECT marker,result,status FROM consultations WHERE request_id=? AND retry=?')
            .get(name, Number(retry));
        if (!row) return null;
        if (row.marker !== marker)
            return blocked(
                'PREPARATION_BINDING_MISMATCH',
                'Reserva ou resultado não pertence à preparação informada.',
                { phase: 'journal', submission: 'unknown' },
            );
        if (row.result === null) return pending();
        if (typeof row.result !== 'string' || Buffer.byteLength(row.result) > CONSULTATION_MAX_RESULT_BYTES)
            throw new Error('Resultado local inválido.');
        const result = parseJournalResult(JSON.parse(row.result));
        if (result.status !== row.status) throw new Error('Estado da consulta divergente.');
        if (
            binding &&
            recoverableTurn(result) &&
            db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='consultation_recoveries'").get()
        ) {
            const recovered = db
                .prepare('SELECT result,digest FROM consultation_recoveries WHERE request_id=? AND retry=?')
                .get(name, Number(retry));
            if (recovered) {
                if (
                    typeof recovered.result !== 'string' ||
                    Buffer.byteLength(recovered.result) > CONSULTATION_MAX_RESULT_BYTES ||
                    recovered.digest !== recoveryDigest(name, marker, row.result, recovered.result)
                )
                    throw new Error('Recuperação divergente. Preserve a reserva.');
                const observation = parseJournalResult(JSON.parse(recovered.result));
                if (observation.status !== 'PARCIAL' || observation.provider !== 'browser')
                    throw new Error('Recuperação inválida.');
                return observation;
            }
        }
        return result;
    });
    if (stored !== undefined) return stored;
    if (retry) name += '.retry';
    const resultFile = path.join(directory, name + '.result.json');
    const startedFile = path.join(directory, name + '.started');
    const resultExists = fs.existsSync(resultFile);
    const started = fs.existsSync(startedFile);
    if (
        (started && readLocalBytes(startedFile, 128).toString('utf8') !== marker) ||
        (!started && resultExists && binding !== undefined)
    ) {
        return blocked('PREPARATION_BINDING_MISMATCH', 'Reserva ou resultado não pertence à preparação informada.', {
            phase: 'journal',
            submission: 'unknown',
        });
    }
    if (resultExists) return parseJournalResult(readLocalJson(resultFile, CONSULTATION_MAX_RESULT_BYTES));
    return started ? pending() : null;
}

export function retryable(result: ConsultationResult | null) {
    return (
        result?.status === 'BLOQUEADO' &&
        result.diagnostic?.submission === 'not_sent' &&
        ((result.diagnostic.phase === 'initialize' &&
            ['CANCELLED', 'NLM_START', 'NLM_ARGUMENTS', 'BROWSER_START'].includes(result.code)) ||
            (result.diagnostic.phase === 'query' &&
                [
                    'BROWSER_AUTH_REQUIRED',
                    'BROWSER_START',
                    'BROWSER_BUSY',
                    'BROWSER_SOURCES',
                    'BROWSER_FRESH_CHAT',
                    'BROWSER_HISTORY_PROTECTED',
                    'BROWSER_HISTORY_UNSTABLE',
                    'BROWSER_DRAFT_PRESENT',
                ].includes(result.code)))
    );
}

export function readReservedConsultation(directory: string, name: string, binding?: string): ConsultationResult | null {
    const original = readAttempt(directory, name, binding);
    // A surviving retry is evidence of a prior reservation even if the original files were lost.
    if (
        binding &&
        !original &&
        (consultationDb(
            directory,
            (db) => !!db.prepare('SELECT 1 FROM consultations WHERE request_id=? AND retry=1').get(name),
        ) ??
            ['.retry.started', '.retry.result.json'].some((suffix) =>
                fs.existsSync(path.join(directory, name + suffix)),
            ))
    )
        return blocked(
            'PREPARATION_BINDING_MISMATCH',
            'Retomada sem reserva original. Preserve os registros e confira o vínculo.',
            {
                phase: 'journal',
                submission: 'unknown',
            },
        );
    if (!binding || !retryable(original)) return original;
    return readAttempt(directory, name, binding, true) ?? original;
}

/** Reserve before contacting the provider; a lost result never authorizes another call. */
export async function runConsultationOnce(
    directory: string,
    name: string,
    run: () => Promise<ConsultationResult>,
    binding?: string,
    retry = false,
): Promise<ConsultationResult> {
    if (retry && (!binding || !retryable(readAttempt(directory, name, binding))))
        throw new Error('Retomada indisponível.');
    const existing = retry
        ? readAttempt(directory, name, binding, true)
        : readReservedConsultation(directory, name, binding);
    if (existing) return existing;
    const attempt = retry ? name + '.retry' : name;
    const startedFile = path.join(directory, attempt + '.started');
    const marker = reservationMarker(binding);
    const reserved = consultationDb(
        directory,
        (db) =>
            !!db
                .prepare(
                    'INSERT INTO consultations(request_id,retry,marker) VALUES (?,?,?) ON CONFLICT(request_id,retry) DO NOTHING',
                )
                .run(name, Number(retry), marker).changes,
    );
    if (!(reserved ?? publishLocalExclusive(startedFile, marker))) {
        return readReservedConsultation(directory, name, binding) ?? pending();
    }
    const start = performance.now();
    let result: ConsultationResult;
    try {
        result = await run();
    } catch {
        result = blocked('LOCAL_FAILURE', 'Falha na consulta. Preserve a reserva e verifique o ambiente.', {
            phase: 'local',
            submission: 'unknown',
        });
    }
    // The disk bound exceeds the wire bound to allow nested JSON escaping. Never persist a clipped success.
    if (Buffer.byteLength(JSON.stringify(result, null, 2)) > CONSULTATION_MAX_RESULT_BYTES) {
        throw new Error('Resultado acima do limite seguro de persistência; preserve a reserva.');
    }
    if (reserved === undefined) writeJsonAtomic(path.join(directory, attempt + '.result.json'), result);
    else {
        const completed = consultationDb(directory, (db) =>
            db
                .prepare(
                    "UPDATE consultations SET result=?,status=?,duration_ms=? WHERE request_id=? AND retry=? AND marker=? AND status='RESERVED'",
                )
                .run(
                    JSON.stringify(result),
                    result.status,
                    Math.round(performance.now() - start),
                    name,
                    Number(retry),
                    marker,
                ),
        );
        if (!completed?.changes) throw new Error('Reserva local ausente ou divergente. Não reenvie.');
        recordDuration(directory, 'consult', 'answer' in result, start);
    }
    return result;
}
