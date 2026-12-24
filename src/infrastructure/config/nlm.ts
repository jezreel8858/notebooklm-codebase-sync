import { DEFAULT_NLM_READ_POLICY, type NlmReadPolicy } from '../../domain/nlm.ts';
import { isRecord } from '../../shared/validation.ts';

/** Explicit runtime settings override environment values; omitted fields retain bounded defaults. */
export function nlmReadPolicy(value: unknown, environment: NodeJS.ProcessEnv = process.env): NlmReadPolicy {
    const input: unknown = value === undefined ? {} : value;
    if (!isRecord(input)) throw new Error('runtime.nlm deve ser um objeto.');
    for (const key of Object.keys(input)) {
        if (!Object.hasOwn(DEFAULT_NLM_READ_POLICY, key)) throw new Error(`Campo runtime.nlm.${key} desconhecido.`);
    }
    const integer = (field: keyof NlmReadPolicy, envName: string, minimum: number, maximum: number): number => {
        const configured = Object.hasOwn(input, field) ? input[field] : undefined;
        const raw = configured === undefined ? (environment[envName] ?? DEFAULT_NLM_READ_POLICY[field]) : configured;
        const parsed = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
        if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
            throw new Error(`runtime.nlm.${field} deve ser um inteiro entre ${minimum} e ${maximum}.`);
        }
        return parsed;
    };
    const result: NlmReadPolicy = {
        readTimeoutMs: integer('readTimeoutMs', 'NLM_READ_TIMEOUT_MS', 1, 600_000),
        readMaxAttempts: integer('readMaxAttempts', 'NLM_READ_MAX_ATTEMPTS', 1, 5),
        readRetryDelayMs: integer('readRetryDelayMs', 'NLM_READ_RETRY_DELAY_MS', 0, 60_000),
        readRetryMaxDelayMs: integer('readRetryMaxDelayMs', 'NLM_READ_RETRY_MAX_DELAY_MS', 0, 60_000),
        readTotalTimeoutMs: integer('readTotalTimeoutMs', 'NLM_READ_TOTAL_TIMEOUT_MS', 1, 1_800_000),
    };
    if (result.readTotalTimeoutMs < result.readTimeoutMs)
        throw new Error('runtime.nlm.readTotalTimeoutMs deve ser maior ou igual a readTimeoutMs.');
    if (result.readRetryMaxDelayMs < result.readRetryDelayMs)
        throw new Error('runtime.nlm.readRetryMaxDelayMs deve ser maior ou igual a readRetryDelayMs.');
    return result;
}
