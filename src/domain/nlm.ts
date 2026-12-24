export interface NlmReadPolicy {
    readTimeoutMs: number;
    readMaxAttempts: number;
    readRetryDelayMs: number;
    readRetryMaxDelayMs: number;
    readTotalTimeoutMs: number;
}

export const DEFAULT_NLM_READ_POLICY: Readonly<NlmReadPolicy> = Object.freeze({
    readTimeoutMs: 120_000,
    readMaxAttempts: 3,
    readRetryDelayMs: 1_000,
    readRetryMaxDelayMs: 10_000,
    readTotalTimeoutMs: 360_000,
});
