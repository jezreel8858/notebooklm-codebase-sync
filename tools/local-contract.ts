import type { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { loadEnvFile, maskSecrets } from '../src/infrastructure/config/environment.ts';
import { isRecord } from '../src/shared/validation.ts';
import { invalidReceipt } from './workflow-diagnostics.ts';
import { isPreparedId } from './consultation-paths.ts';
import type { Fields } from './workflow-history.ts';

// Only the controller can supply the symbol. JSON callers cannot elect a variant.
export const localContext = Symbol('pinned local composition');
export const localRequest = /^local-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const isReviewId = (id: string) => isPreparedId(id) || localRequest.test(id);

export function sanitized(value: unknown, sanitize: (s: string) => string): boolean {
    if (typeof value === 'string')
        return (
            value === sanitize(value) &&
            !/(?:\b(?:password|passwd|client[_-]?secret|access[_-]?token|api[_-]?key)["']?\s*[:=]|bearer\s+[\w.-]{10,}|-----BEGIN [\w ]*PRIVATE KEY-----|(?:gh[pousr]_|github_pat_|sk-)[\w-]{20,})/i.test(
                value,
            )
        );
    return !value || typeof value !== 'object' || Object.values(value).every((v) => sanitized(v, sanitize));
}
export function policy(root: string) {
    // Each read has an isolated environment so deleting a grant also revokes it on a live server.
    const env: NodeJS.ProcessEnv = { ...process.env };
    const { secrets } = loadEnvFile(path.join(root, '.env'), { env });
    const scopes = (env.CONSULT_LOCAL_ALLOWED_SCOPES ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => /^[\da-f]{64}$/.test(s));
    return {
        provider: env.CONSULTATION_PROVIDER ?? 'notebooklm',
        scopes,
        sanitize: (value: string) => maskSecrets(value, secrets),
    };
}

export function providerOf(db: DatabaseSync, id: string) {
    return db.prepare('SELECT provider FROM investigations WHERE id=?').get(id)?.provider ?? 'notebooklm';
}
export function localExchange(
    h: Fields & { id: string; payload: Fields },
    r: Fields & { result: Fields },
    answers: (h: Fields & { id: string; payload: Fields }, r: Fields) => unknown,
) {
    const { result, outcome } = r;
    if (h.task !== 'CONSULT_ARTIFACTS' && result.status === 'NEEDS_CLARIFICATION') {
        const c = result.clarification;
        return outcome === 'pending' &&
            result.question === null &&
            isRecord(c) &&
            [c.question, c.reason, c.missing].every((x) => typeof x === 'string' && x.trim()) &&
            answers(h, result)
            ? 'WAIT_FOR_ANSWER'
            : invalidReceipt('CLARIFICATION');
    }
    if (result.provider !== 'local') return invalidReceipt('RECEIPT_RESULT');
    if (h.task === 'SELECT_LOCAL_CONTEXT')
        return result.status === 'CATALOG_READY' && outcome === 'completed'
            ? 'COMPLETE'
            : invalidReceipt('CATALOG_STATUS');
    const ref = result.prepared_ref;
    if (!isRecord(ref) || typeof ref.request_id !== 'string' || !localRequest.test(ref.request_id))
        return invalidReceipt('PREPARED_REF');
    if (h.task === 'REFINE_LOCAL_PROMPT')
        return outcome === 'completed' && result.status === 'READY' && ref.source_receipt_id === h.id
            ? 'COMPLETE'
            : invalidReceipt('PREPARED_REF');
    if (
        !isRecord(result.review) ||
        result.review.status !== 'AWAITING_USER_DECISION' ||
        !isRecord(h.payload.prepared_ref) ||
        h.payload.prepared_ref.request_id !== ref.request_id ||
        !((result.status === 'OK' && outcome === 'completed') || (result.status === 'PARCIAL' && outcome === 'partial'))
    )
        return invalidReceipt('CONSULT_REVIEW');
    // The durable transaction also verifies exact equality against the sealed helper result.
    return 'AWAITING_USER_DECISION';
}
