import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import type { NlmReadPolicy } from '../../domain/nlm.ts';
import type { CommandResult, NlmCommandRunner, Wait } from '../../domain/ports.ts';
import { isRecord } from '../../shared/validation.ts';

interface NlmRunnerOptions {
    run: (args: string[], timeoutMs: number) => Promise<CommandResult>;
    policy: NlmReadPolicy;
    signal?: AbortSignal | undefined;
    log?: ((message: string) => void) | undefined;
    /** Monotonic milliseconds; injected together with wait in deterministic tests. */
    now?: (() => number) | undefined;
    wait?: Wait | undefined;
    random?: (() => number) | undefined;
}

const transient = {
    TIMEOUT: 'tempo limite',
    RATE_LIMIT: 'limite de requisições',
    SERVICE: 'serviço indisponível',
    NETWORK: 'conexão transitória',
} as const;
type TransientFailure = (typeof transient)[keyof typeof transient] | 'conteúdo remoto vazio';

/** NLM fulltext can report success with an empty indexed body while the source is becoming readable. */
function emptyFulltext(result: CommandResult): boolean {
    // The real empty fulltext response is small. Never scan large source bodies for errors.
    if (result.code !== 0 || result.stdout.length > 65_536) return false;
    try {
        const parsed: unknown = JSON.parse(result.stdout);
        return isRecord(parsed) && parsed.status !== 'error' && parsed.content === '' && parsed.char_count === 0;
    } catch {
        return false;
    }
}

/** The CLI emits structured errors to stdout with --json; successful source bodies are never inspected. */
function diagnostics(result: CommandResult): string {
    let cliError = '';
    if (result.stdout.length <= 65_536) {
        const output = stripVTControlCharacters(result.stdout).trim();
        try {
            const parsed: unknown = JSON.parse(output);
            if (isRecord(parsed) && parsed.status === 'error' && typeof parsed.error === 'string') {
                cliError = parsed.error + (typeof parsed.hint === 'string' ? `\n${parsed.hint}` : '');
            }
        } catch {
            // Startup errors can precede JSON mode. Only explicit error lines are considered.
            cliError = output
                .split(/\r?\n/)
                .filter((line) =>
                    /^\s*(?:Error:|\w+(?:Error|Timeout):|Authentication (?:Error|expired|required)|Profile .*not found\b|Usage:|No such (?:command|option)\b)/i.test(
                        line,
                    ),
                )
                .join('\n');
        }
    }
    return stripVTControlCharacters([result.failure, result.stderr, cliError].filter(Boolean).join('\n'));
}

function hasHttpStatus(text: string, status: number): boolean {
    return new RegExp(
        `\\b(?:HTTP(?:\\/\\d(?:\\.\\d)?)?(?:\\s+(?:error|status))?\\s*[:=]?\\s*${status}\\b|` +
            `(?:status(?:_code|\\s+code)?|response status)\\s*[:=]\\s*['"]?${status}\\b|` +
            `${status}\\s+(?:Client Error|Server Error|Unauthorized|Forbidden|Too Many Requests|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)\\b)`,
        'i',
    ).test(text);
}

/** Only the category may leave the runner. Neither CLI stream is safe for chat. */
export function classifyNlmFailure(result: CommandResult) {
    if (result.aborted || result.code === 130) return 'CANCELLED';
    if (result.notStarted) return 'STARTUP';
    if (result.code === 0) return null;
    const text = diagnostics(result);
    // Access, authentication and local configuration failures are not repaired by repeating a read.
    if (hasHttpStatus(text, 403) || /\bForbidden\b/i.test(text)) return 'FORBIDDEN';
    if (/\bProfile\b[^\r\n]*\bnot found\b/i.test(text)) return 'PROFILE';
    if (/\b(?:CERTIFICATE_VERIFY_FAILED|SSLError)\b/i.test(text)) return 'TLS';
    if (/\b(?:No such command|No such option|unrecognized arguments|UsageError)\b/i.test(text)) return 'CLI';
    if (
        /\b(?:PermissionError|Permission denied|Access(?: is)? denied|EACCES|EPERM|EROFS|ConfigurationError|InvalidConfig|FileNotFoundError|ModuleNotFoundError|ImportError|ENOENT)\b/i.test(
            text,
        ) ||
        /\bWinError\s*(?:5|123)\b/i.test(text)
    )
        return 'LOCAL';
    if (
        hasHttpStatus(text, 401) ||
        /\b(?:Authentication(?:Error| Error| expired| required| failed)|Unauthorized|not authenticated|not logged in|login required|invalid credentials|session expired|token expired)\b/i.test(
            text,
        )
    )
        return 'AUTH';
    if (result.timedOut) return 'TIMEOUT';
    if (
        hasHttpStatus(text, 429) ||
        /\b(?:RateLimitError|ResourceExhaustedError|Too Many Requests)\b/i.test(text) ||
        /(?:^|\n)\s*(?:Error:\s*)?API error \(code 8\)(?::|$)/i.test(text) ||
        /(?:^|\n)\s*(?:Error:\s*)?Rate limit exceeded(?:[.!:\r\n]|$)/i.test(text)
    ) {
        return 'RATE_LIMIT';
    }
    if ([500, 502, 503, 504].some((status) => hasHttpStatus(text, status))) return 'SERVICE';
    if (/\b(?:ConnectTimeout|ReadTimeout|WriteTimeout|PoolTimeout|ETIMEDOUT)\b/.test(text)) return 'TIMEOUT';
    if (
        /\b(?:ConnectError|NetworkError|RemoteProtocolError|ConnectionResetError|ECONNRESET|EAI_AGAIN|ECONNABORTED|TransientBackendError)\b/.test(
            text,
        ) ||
        /Could not reach NotebookLM while verifying the session\./i.test(text)
    )
        return 'NETWORK';
    return 'UNKNOWN';
}

function retryReason(result: CommandResult): TransientFailure | null {
    const failure = classifyNlmFailure(result);
    return failure && failure in transient ? transient[failure as keyof typeof transient] : null;
}

function retryDelay(policy: NlmReadPolicy, attempt: number, random: () => number): number {
    const ceiling = Math.min(policy.readRetryMaxDelayMs, policy.readRetryDelayMs * 2 ** (attempt - 1));
    const sample = random();
    const bounded = Number.isFinite(sample) ? Math.max(0, Math.min(1, sample)) : 0.5;
    // Equal jitter preserves a pause and keeps the configured exponential ceiling bounded.
    return Math.floor(ceiling * (0.5 + bounded / 2));
}

function exhausted(
    operation: string,
    result: CommandResult | undefined,
    attempts: number,
    budget: boolean,
    reason?: TransientFailure,
): CommandResult {
    const detail = result?.failure || result?.stderr;
    const explanation = budget
        ? `NLM ${operation}: orçamento total de leitura insuficiente após ${attempts} tentativa(s).`
        : `NLM ${operation}: limite de ${attempts} tentativa(s) atingido (${reason}).`;
    return {
        ...result,
        code: result?.code && result.code !== 0 ? result.code : 1,
        stdout: result?.stdout ?? '',
        ...(budget ? { timedOut: true } : {}),
        failure: detail ? `${detail}\n${explanation}` : explanation,
    };
}

/** Retries idempotent reads only. Mutating commands keep their original one-shot semantics. */
export function createNlmCommandRunner({
    run,
    policy,
    signal,
    log = () => {},
    now = () => performance.now(),
    wait = delay,
    random = Math.random,
}: NlmRunnerOptions): NlmCommandRunner {
    return async (args, readBudgetMs, mode) => {
        const sourceRead = args[0] === 'source' && (args[1] === 'list' || args[1] === 'get');
        const notebookList = args[0] === 'notebook' && args[1] === 'list';
        if (!sourceRead && !notebookList) {
            // In particular, preserve notStarted on an already-aborted upload launcher.
            return run(args, args[0] === 'source' && args[1] === 'add' ? 600_000 : 30_000);
        }
        const operation = args[0] + ' ' + args[1];
        const deadline = now() + Math.min(policy.readTotalTimeoutMs, readBudgetMs ?? policy.readTotalTimeoutMs);
        let last: CommandResult | undefined;
        let attempts = 0;
        for (let attempt = 1; attempt <= policy.readMaxAttempts; attempt++) {
            signal?.throwIfAborted();
            const remaining = Math.floor(deadline - now());
            if (remaining <= 0) return exhausted(operation, last, attempts, true);
            const timeoutMs = Math.min(policy.readTimeoutMs, remaining);
            // run settles after the process closes, so timed-out attempts never overlap their replacement.
            last = await run(args, timeoutMs);
            attempts = attempt;
            signal?.throwIfAborted();
            if (last.aborted || last.code === 130) return last;
            if (now() >= deadline) return exhausted(operation, last, attempts, true);
            const reason =
                operation === 'source get' && mode !== 'probe' && emptyFulltext(last)
                    ? 'conteúdo remoto vazio'
                    : retryReason(last);
            if (!reason) return last;
            if (attempt === policy.readMaxAttempts) return exhausted(operation, last, attempts, false, reason);
            const pause = retryDelay(policy, attempt, random);
            const budget = Math.floor(deadline - now());
            if (pause >= budget) return exhausted(operation, last, attempts, true);
            log(
                `NLM ${operation}: tentativa ${attempt}/${policy.readMaxAttempts} falhou (${reason}); ` +
                    `nova tentativa em ${pause} ms; limite por tentativa=${Math.min(policy.readTimeoutMs, budget - pause)} ms; orçamento restante=${budget} ms.`,
            );
            await wait(pause, undefined, { signal });
        }
        return exhausted(operation, last, attempts, true);
    };
}
