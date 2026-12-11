import { stripVTControlCharacters } from 'node:util';
import { isPublicNlmConfigurationKey, maskSecrets } from '../config/environment.ts';
import { errorMessage, hasErrorCode } from '../../shared/validation.ts';

export interface ProcessFailureResult {
    status?: number | null;
    signal?: string | null;
    error?: unknown;
    stdout?: string | null;
    stderr?: string | null;
}

export interface ProcessFailureOptions {
    timeoutMs?: number;
    sanitize?: (text: string) => string;
    includeStdout?: boolean;
}

/** Use the environment that the command received, plus secrets loaded from project configuration. */
export function createDiagnosticSanitizer(
    extraSecrets: readonly string[] = [],
    env: NodeJS.ProcessEnv = process.env,
): (text: string) => string {
    const secrets = new Set(extraSecrets.filter(Boolean));
    for (const [key, value] of Object.entries(env)) {
        if (!value || value.length < 4 || isPublicNlmConfigurationKey(key)) continue;
        if (/(TOKEN|SECRET|PASSWORD|PASS|KEY|AUTH|COOKIE)/i.test(key)) secrets.add(value);
        else if (/^(NLM_|NOTEBOOKLM_)/i.test(key)) secrets.add(value);
    }
    const ordered = [...secrets].sort((left, right) => right.length - left.length);
    return (text) => {
        let output = maskSecrets(stripVTControlCharacters(text)).replace(/(Authorization:\s*Bearer\s+)\S+/gi, '$1***');
        for (const secret of ordered) output = output.split(secret).join('***');
        return output;
    };
}

function boundedDetail(text: string): string {
    const lines = text.trim().split(/\r?\n/);
    const tail = lines.slice(-12).join('\n');
    if (lines.length > 12 || tail.length > 2048) return `[saída truncada]\n${tail.slice(-2048)}`;
    return tail;
}

export function boundedDiagnostic(
    text: string,
    sanitize: (text: string) => string = createDiagnosticSanitizer(),
): string {
    return boundedDetail(sanitize(stripVTControlCharacters(text)));
}

/** Format captured failures without exposing credentials or unbounded subprocess output. */
export function formatProcessFailure(
    command: string,
    result: ProcessFailureResult,
    options: ProcessFailureOptions = {},
): string {
    const sanitize = options.sanitize ?? createDiagnosticSanitizer();
    let reason: string;
    if (hasErrorCode(result.error, 'ETIMEDOUT')) {
        reason = `tempo limite excedido${options.timeoutMs === undefined ? '' : ` (${options.timeoutMs} ms)`}`;
    } else if (hasErrorCode(result.error, 'ENOENT')) {
        reason = `executável não encontrado ou indisponível (${errorMessage(result.error)})`;
    } else if (result.signal) {
        reason = `encerrado pelo sinal ${result.signal}`;
    } else if (result.error) {
        reason = `não foi possível iniciar o processo (${errorMessage(result.error)})`;
    } else {
        reason = `terminou com código ${result.status ?? 'desconhecido'}`;
    }
    const stderr = result.stderr?.trim() ?? '';
    const detail = stderr || (options.includeStdout ? (result.stdout?.trim() ?? '') : '');
    const message = sanitize(stripVTControlCharacters(`comando "${command}": ${reason}`));
    // A capture limit can cut a credential in the middle, before it can be recognized and redacted.
    if (hasErrorCode(result.error, 'ENOBUFS')) return `${message}\n[saída omitida: limite de captura excedido]`;
    return detail ? `${message}\n${boundedDiagnostic(detail, sanitize)}` : message;
}
