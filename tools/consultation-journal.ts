import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../src/infrastructure/runtime/runtime.ts';
import { blocked, type ConsultationResult } from './consultation-client.ts';

export function readLocalJson(file: string, limit: number): unknown {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > limit) throw new Error('Arquivo local inválido ou acima do limite.');
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        throw new Error('JSON local inválido.');
    }
}

function pending(): ConsultationResult {
    return { status: 'PENDENTE', code: 'PENDING_OR_UNKNOWN', message: 'Pedido reservado sem resultado. Não reenvie.' };
}

function readResult(file: string): ConsultationResult {
    const value = readLocalJson(file, 256 * 1024);
    if (typeof value !== 'object' || value === null || !('status' in value)) {
        throw new Error('Resultado local inválido; preserve a reserva.');
    }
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
        typeof value.truncated === 'boolean'
    ) {
        return {
            status: value.status,
            notebookId: value.notebookId,
            answer: value.answer,
            conversationId: value.conversationId,
            evidence: value.evidence,
            truncated: value.truncated,
        };
    }
    if (
        (value.status === 'BLOQUEADO' || value.status === 'PENDENTE') &&
        'code' in value &&
        typeof value.code === 'string' &&
        'message' in value &&
        typeof value.message === 'string'
    ) {
        return { status: value.status, code: value.code, message: value.message };
    }
    throw new Error('Resultado local inválido; preserve a reserva.');
}

/** Reserve before contacting the provider; a lost result never authorizes another call. */
export async function runConsultationOnce(
    directory: string,
    name: string,
    run: () => Promise<ConsultationResult>,
): Promise<ConsultationResult> {
    if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(name)) throw new Error('Identificador de consulta inválido.');
    const resultFile = path.join(directory, name + '.result.json');
    const startedFile = path.join(directory, name + '.started');
    if (fs.existsSync(resultFile)) return readResult(resultFile);
    if (fs.existsSync(startedFile)) return pending();
    try {
        fs.writeFileSync(startedFile, 'RESERVED\n', { flag: 'wx', mode: 0o600, flush: true });
    } catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST') {
            return fs.existsSync(resultFile) ? readResult(resultFile) : pending();
        }
        throw error;
    }
    let result: ConsultationResult;
    try {
        result = await run();
    } catch {
        result = blocked('LOCAL_FAILURE', 'Falha na consulta. Preserve a reserva e verifique o ambiente.');
    }
    writeJsonAtomic(resultFile, result);
    return result;
}
