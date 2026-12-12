import { spawn } from 'node:child_process';
import { watchNlmCancellation } from '../src/infrastructure/runtime/nlm-process-cancellation.ts';
import { commandInvocation } from '../src/infrastructure/runtime/runtime.ts';
import { CONSULTATION_MAX_TRANSPORT_BYTES } from './consultation-output.ts';

export type ConsultationProvider = 'mcp' | 'browser';

export function isConsultationProvider(value: unknown): value is ConsultationProvider {
    return value === 'mcp' || value === 'browser';
}

export interface ConsultationRequest {
    notebookId: string;
    question: string;
    timeoutSeconds: number;
}

export interface ConsultationDiagnostic {
    phase: 'preparation' | 'initialize' | 'query' | 'normalization' | 'journal' | 'local';
    // Observation at this boundary, not proof of a provider-side effect or permission to replay.
    submission: 'not_sent' | 'unknown' | 'reply_received';
}

export type ConsultationResult =
    | {
          status: 'OK' | 'PARCIAL';
          provider?: ConsultationProvider;
          notebookId: string;
          answer: string;
          conversationId: string | null;
          evidence: string;
          truncated: boolean;
          terminationUnconfirmed?: true;
      }
    | {
          status: 'BLOQUEADO' | 'PENDENTE';
          provider?: ConsultationProvider;
          code: string;
          message: string;
          diagnostic?: ConsultationDiagnostic;
      };

/** Keep the full result durable while avoiding a second copy of its large fields in agent context. */
export function consultationOutput(result: ConsultationResult, receiptOnly: boolean): object {
    if (!receiptOnly || !('answer' in result)) return result;
    return {
        status: result.status,
        ...(result.provider ? { provider: result.provider } : {}),
        truncated: result.truncated,
        ...(result.terminationUnconfirmed ? { terminationUnconfirmed: true } : {}),
        answerChars: result.answer.length,
        evidenceChars: result.evidence.length,
    };
}

function record(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

export function isConsultationDiagnostic(value: unknown): value is ConsultationDiagnostic {
    const item = record(value);
    return (
        typeof item?.phase === 'string' &&
        Object.keys(item).every((key) => key === 'phase' || key === 'submission') &&
        ['preparation', 'initialize', 'query', 'normalization', 'journal', 'local'].includes(item.phase) &&
        typeof item.submission === 'string' &&
        ['not_sent', 'unknown', 'reply_received'].includes(item.submission)
    );
}

export function blocked(code: string, message: string, diagnostic?: ConsultationDiagnostic): ConsultationResult {
    return { status: 'BLOQUEADO', code, message, ...(diagnostic ? { diagnostic } : {}) };
}

export function isConsultationNotebookId(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value) &&
        !/^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(value)
    );
}

export function parseRequest(value: unknown, defaultNotebookId?: string): ConsultationRequest {
    const input = record(value);
    const notebookId = input?.notebookId ?? defaultNotebookId;
    const question = input?.question;
    const timeoutSeconds = input?.timeoutSeconds ?? 300;
    if (!isConsultationNotebookId(notebookId)) {
        throw new Error('Informe notebookId autorizado no pedido ou NOTEBOOK_ID no ambiente local.');
    }
    if (typeof question !== 'string' || !question.trim() || question.length > 3500) {
        throw new Error('question deve conter de 1 a 3500 caracteres.');
    }
    if (
        typeof timeoutSeconds !== 'number' ||
        !Number.isInteger(timeoutSeconds) ||
        timeoutSeconds < 30 ||
        timeoutSeconds > 600
    ) {
        throw new Error('timeoutSeconds deve ser um inteiro entre 30 e 600.');
    }
    return { notebookId, question: question.trim(), timeoutSeconds };
}

const authError =
    /authentication expired|authentication error|unauthenticated|run ['"\x60]?nlm login|run_nlm_login|auth(?:entication)? is no longer valid|not authenticated|no authentication/i;

// Categories and provider codes emitted by the NLM 0.18.x query service. Only fixed local messages leave this boundary.
const providerCategories: Readonly<Record<string, readonly [string, string]>> = {
    browser_start: ['BROWSER_START', 'Chrome ou Playwright local indisponível. Confira o guia do navegador.'],
    browser_busy: ['BROWSER_BUSY', 'Perfil web em uso por outra operação. Preserve o pedido; não reenvie.'],
    browser_auth: ['BROWSER_AUTH_REQUIRED', 'Faça login manual no perfil isolado do navegador.'],
    browser_target: ['BROWSER_TARGET', 'Destino web divergente; preserve a reserva.'],
    browser_fresh_chat: [
        'BROWSER_FRESH_CHAT',
        'Política fresh: não foi possível comprovar chat vazio/novo antes do envio.',
    ],
    browser_history_unstable: [
        'BROWSER_HISTORY_UNSTABLE',
        'Histórico não estabilizou antes do envio web. Preserve a reserva.',
    ],
    browser_draft_present: [
        'BROWSER_DRAFT_PRESENT',
        'Campo contém rascunho anterior; nenhuma pergunta foi enviada pelo adaptador.',
    ],
    browser_history_changed: [
        'BROWSER_HISTORY_CHANGED',
        'Histórico mudou antes do clique; preserve o pedido sem reenviar.',
    ],
    browser_prompt_changed: ['BROWSER_PROMPT_CHANGED', 'A pergunta exibida diverge da preparação antes do clique.'],
    browser_turn_correlation: [
        'BROWSER_TURN_CORRELATION',
        'Após tentativa de envio, o novo par de mensagens não pôde ser correlacionado.',
    ],
    browser_turn_question: ['BROWSER_TURN_QUESTION', 'Pergunta exibida não corresponde à preparação após envio web.'],
    browser_turn_order: ['BROWSER_TURN_ORDER', 'Não foi identificado um único par ordenado de pergunta e resposta.'],
    browser_turn_newness: [
        'BROWSER_TURN_NEWNESS',
        'Resposta encontrada sem evidência suficiente de que pertence ao novo envio.',
    ],
    browser_chat_layout: ['BROWSER_CHAT_LAYOUT', 'DOM do chat não reconhecido ou ambíguo. Operador: execute check.'],
    browser_sources: [
        'BROWSER_SOURCES',
        'Seleção de todas as fontes não comprovada antes do envio web. Operador: execute o diagnóstico check.',
    ],
    browser_ui: ['BROWSER_UI', 'Interface web incompatível ou efeito incerto; preserve a reserva.'],
    browser_timeout: ['BROWSER_TIMEOUT', 'Prazo da consulta web excedido sem conclusão comprovada.'],
    browser_limit: ['OUTPUT_LIMIT', 'Resposta web acima de 8 MiB; resultado recusado.'],
    cancelled: ['CANCELLED', 'O provedor informou cancelamento. Preserve o pedido; não reenvie automaticamente.'],
    invalid_argument: ['QUERY_INVALID_ARGUMENT', 'Argumento da consulta recusado. Confira notebook e parâmetros.'],
    deadline_exceeded: ['TIMEOUT', 'O provedor excedeu o prazo. Não reenvie automaticamente.'],
    not_found: ['NOTEBOOK_NOT_FOUND', 'O provedor não encontrou o notebook ou fonte. Confira a identidade.'],
    permission_denied: ['NOTEBOOK_ACCESS_DENIED', 'Acesso ao notebook ou fonte recusado. Confira a conta autorizada.'],
    resource_exhausted: ['QUERY_RATE_LIMIT', 'Limite de uso do provedor atingido. Não reenvie automaticamente.'],
    internal: ['QUERY_PROVIDER_INTERNAL', 'O provedor informou falha interna. Preserve o pedido.'],
    unavailable: ['QUERY_PROVIDER_UNAVAILABLE', 'O provedor informou indisponibilidade. Preserve o pedido.'],
    unauthenticated: ['AUTH_REQUIRED', 'Sessão NLM inválida. O usuário deve executar npm run nlm -- login.'],
};
const providerCodeCategory: Readonly<Record<string, string>> = {
    '1': 'cancelled',
    '3': 'invalid_argument',
    '4': 'deadline_exceeded',
    '5': 'not_found',
    '7': 'permission_denied',
    '8': 'resource_exhausted',
    '13': 'internal',
    '14': 'unavailable',
    '16': 'unauthenticated',
};

function providerFailure(
    value: unknown,
    diagnostic: ConsultationDiagnostic,
    fallback = 'QUERY_FAILED',
    legacyText = '',
): ConsultationResult {
    const payload = record(value);
    const details = record(payload?.error_details);
    const category = typeof details?.category === 'string' ? details.category : '';
    const debugCode = typeof details?.debug_code === 'string' ? details.debug_code : '';
    const providerCode = details?.provider_code;
    const codeCategory =
        (typeof providerCode === 'string' || typeof providerCode === 'number') &&
        Object.hasOwn(providerCodeCategory, String(providerCode))
            ? providerCodeCategory[String(providerCode)]
            : undefined;
    const candidates = [category, debugCode.startsWith('query_') ? debugCode.slice(6) : '', codeCategory ?? ''];
    for (const candidate of candidates) {
        if (!Object.hasOwn(providerCategories, candidate)) continue;
        const match = providerCategories[candidate];
        if (match) return blocked(match[0], match[1], diagnostic);
    }

    // JSON-RPC errors are distinct from provider categories; do not treat arbitrary numeric codes as HTTP status.
    if (payload?.code === -32601) {
        return blocked('MCP_METHOD_UNAVAILABLE', 'Método MCP indisponível. Confira versão e capacidade.', diagnostic);
    }
    if (payload?.code === -32602) {
        return blocked('MCP_INVALID_PARAMS', 'Parâmetros MCP recusados. Confira o contrato instalado.', diagnostic);
    }
    const detail =
        typeof value === 'string'
            ? value
            : [payload?.error, payload?.message, legacyText].filter((item) => typeof item === 'string').join(' ');
    if (authError.test(detail)) {
        return blocked(
            'AUTH_REQUIRED',
            'Sessão NLM inválida. O usuário deve executar npm run nlm -- login.',
            diagnostic,
        );
    }
    if (/no sources to query|empty notebook/i.test(detail)) {
        return blocked('EMPTY_NOTEBOOK', 'O notebook não possui fontes consultáveis.', diagnostic);
    }
    if (/deadline_exceeded|query timed out|query timeout/i.test(detail)) {
        return blocked('TIMEOUT', 'O provedor excedeu o prazo. Não reenvie automaticamente.', diagnostic);
    }
    if (/certificate_verify_failed|certificate verify failed|ssl certificate problem/i.test(detail)) {
        return blocked(
            'TLS_CERTIFICATE',
            'Falha de validação TLS. Confira o certificado autorizado do ambiente.',
            diagnostic,
        );
    }
    if (/resource_exhausted|rate limit|usage limit was reached/i.test(detail)) {
        return blocked(
            'QUERY_RATE_LIMIT',
            'Limite de uso do provedor atingido. Não reenvie automaticamente.',
            diagnostic,
        );
    }
    return blocked(
        fallback,
        fallback === 'MCP_EXIT'
            ? 'O processo MCP encerrou sem resposta utilizável. Confira a fase e preserve o pedido.'
            : 'Falha sem categoria reconhecida. Confira a fase, o contrato e a disponibilidade; preserve o pedido.',
        diagnostic,
    );
}

/** Sanitize the evidence values, not serialized JSON syntax. Keep every native evidence entry. */
function sanitizeEvidence(value: unknown, sanitize: (text: string) => string): unknown {
    if (typeof value === 'string') return sanitize(value);
    if (Array.isArray(value)) return value.map((item: unknown) => sanitizeEvidence(item, sanitize));
    const item = record(value);
    if (!item) return value;
    const entries = Object.entries(item).map(([key, child]) => {
        return [sanitize(key), sanitizeEvidence(child, sanitize)] as const;
    });
    if (new Set(entries.map(([key]) => key)).size !== entries.length) {
        throw new Error('Chaves de evidência ambíguas após sanitização.');
    }
    return Object.fromEntries(entries);
}

export function normalizeReply(
    value: unknown,
    notebookId: string,
    sanitize: (text: string) => string,
): ConsultationResult {
    const queryDiagnostic: ConsultationDiagnostic = { phase: 'query', submission: 'reply_received' };
    const normalization: ConsultationDiagnostic = { phase: 'normalization', submission: 'reply_received' };
    const result = record(value);
    if (!result) return blocked('MCP_PROTOCOL', 'Resposta MCP inválida.', normalization);
    let payload = record(result.structuredContent);
    const content = Array.isArray(result.content) ? result.content : [];
    const texts = content.map(record).filter((item) => item?.type === 'text' && typeof item.text === 'string');
    const legacyText = texts.map((item) => item?.text).join(' ');
    if (!payload && texts.length === 1 && typeof texts[0]?.text === 'string') {
        try {
            payload = record(JSON.parse(texts[0].text));
        } catch {
            return providerFailure(texts[0].text, queryDiagnostic);
        }
    }
    if (payload && !('status' in payload)) payload = record(payload.result) ?? payload;
    if (result.isError === true || !payload || payload.status !== 'success') {
        return providerFailure(payload ?? legacyText, queryDiagnostic, 'QUERY_FAILED', legacyText);
    }
    if (typeof payload.answer !== 'string' || !payload.answer.trim()) {
        return blocked('EMPTY_ANSWER', 'O MCP não retornou uma resposta utilizável.', normalization);
    }
    const answer = sanitize(payload.answer);
    // Only the consultation answer and its native evidence are retained, not the raw provider envelope.
    // Do not shorten a valid response or discard citation metadata to fit model context.
    const browserCapture = record(payload.browser_capture);
    let evidence: string;
    try {
        evidence = JSON.stringify(
            sanitizeEvidence(
                {
                    sources_used: payload.sources_used ?? [],
                    citations: payload.citations ?? {},
                    references: payload.references ?? [],
                    ...(browserCapture
                        ? {
                              browser_capture: {
                                  ...browserCapture,
                                  ...(browserCapture.capture_version === 1
                                      ? { answer_sanitized: answer !== payload.answer }
                                      : {}),
                              },
                          }
                        : {}),
                },
                sanitize,
            ),
        );
    } catch {
        return blocked('INVALID_EVIDENCE', 'Metadados de evidência inválidos; não reenvie.', normalization);
    }
    const truncated = payload.truncated === true;
    const invalidEvidence =
        (payload.sources_used !== undefined && !Array.isArray(payload.sources_used)) ||
        (payload.references !== undefined && !Array.isArray(payload.references)) ||
        (payload.citations !== undefined && !record(payload.citations));
    return {
        status: truncated || invalidEvidence || payload.partial === true ? 'PARCIAL' : 'OK',
        notebookId,
        answer,
        conversationId: typeof payload.conversation_id === 'string' ? sanitize(payload.conversation_id) : null,
        evidence,
        truncated,
    };
}

export interface ConsultationProcess {
    executable: string;
    args: readonly string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    signal: AbortSignal;
    sanitize: (text: string) => string;
    // Testable startup allowance; production uses 30 seconds.
    startupMs?: number;
}

const protocolVersions = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);

/** Narrow stdio client: one session, one tool call, no retry or model-driven polling. */
export async function consultNotebook(
    request: ConsultationRequest,
    options: ConsultationProcess,
): Promise<ConsultationResult> {
    if (options.signal.aborted) {
        return blocked('CANCELLED', 'Consulta cancelada antes do despacho.', {
            phase: 'initialize',
            submission: 'not_sent',
        });
    }
    const invocation = commandInvocation(options.executable, options.args);
    const child = spawn(invocation.executable, invocation.args, {
        ...invocation.options,
        cwd: options.cwd,
        env: options.env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: 'pipe',
    });
    const cancellation = new AbortController();
    const stopWatching = watchNlmCancellation(child, cancellation.signal);

    return new Promise<ConsultationResult>((resolve) => {
        let result: ConsultationResult | undefined;
        let stage: 'initialize' | 'query' = 'initialize';
        const observation = (reply = false): ConsultationDiagnostic => ({
            phase: stage,
            submission: stage === 'initialize' ? 'not_sent' : reply ? 'reply_received' : 'unknown',
        });
        const transportFailure = (code: string, message: string): ConsultationResult =>
            blocked(code, message, observation());
        let buffer = '';
        let received = 0;
        const decoder = new TextDecoder('utf-8', { fatal: true });
        let stderr = '';
        let finishing: ReturnType<typeof setTimeout> | undefined;
        let finished = false;

        const complete = (value: ConsultationResult): void => {
            if (finished) return;
            finished = true;
            clearTimeout(deadline);
            if (finishing) clearTimeout(finishing);
            options.signal.removeEventListener('abort', abort);
            void stopWatching().then(() => resolve(value));
        };
        const finish = (value: ConsultationResult): void => {
            if (result || finished) return;
            result = value;
            cancellation.abort();
            // Do not wait forever if the OS refuses termination. Never allow a replay.
            finishing = setTimeout(() => {
                child.stdin.destroy();
                child.stdout.destroy();
                child.stderr.destroy();
                child.unref();
                // A complete received answer is still usable even if process cleanup is uncertain.
                complete(
                    result && 'answer' in result
                        ? { ...result, status: 'PARCIAL', terminationUnconfirmed: true }
                        : transportFailure(
                              'TERMINATION_UNCONFIRMED',
                              'Encerramento do MCP não confirmado; não reenvie o pedido.',
                          ),
                );
            }, 8000);
        };
        const abort = (): void =>
            finish(transportFailure('CANCELLED', 'Consulta cancelada. Não reenvie automaticamente.'));
        const deadline = setTimeout(
            () => finish(transportFailure('TIMEOUT', 'Prazo do processo MCP excedido. Não reenvie automaticamente.')),
            request.timeoutSeconds * 1000 + (options.startupMs ?? 30000),
        );
        const send = (message: Record<string, unknown>): void => {
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
        };
        const onMessage = (line: string): void => {
            const message = record(JSON.parse(line));
            if (!message || message.jsonrpc !== '2.0') throw new Error('invalid MCP message');
            if ('method' in message) {
                if ('id' in message) throw new Error('unsupported MCP server request');
                return;
            }
            const expectedId = stage === 'initialize' ? 1 : 2;
            if (message.id !== expectedId) throw new Error('unexpected MCP response id');
            if ('error' in message) {
                finish(providerFailure(message.error, observation(true), 'MCP_REMOTE_ERROR'));
                return;
            }
            if (stage === 'initialize') {
                const initialized = record(message.result);
                if (
                    typeof initialized?.protocolVersion !== 'string' ||
                    !protocolVersions.has(initialized.protocolVersion) ||
                    !record(record(initialized.capabilities)?.tools)
                ) {
                    finish(transportFailure('MCP_PROTOCOL', 'Versão ou capacidade MCP incompatível.'));
                    return;
                }
                stage = 'query';
                send({ method: 'notifications/initialized' });
                send({
                    id: 2,
                    method: 'tools/call',
                    params: {
                        name: 'notebook_query',
                        arguments: {
                            notebook_id: request.notebookId,
                            query: request.question,
                            timeout: request.timeoutSeconds,
                            new_conversation: true,
                        },
                    },
                });
            } else {
                finish(normalizeReply(message.result, request.notebookId, options.sanitize));
            }
        };
        child.stdout.on('data', (chunk: Buffer) => {
            if (result || finished) return;
            received += chunk.length;
            if (received > CONSULTATION_MAX_TRANSPORT_BYTES) {
                finish(transportFailure('OUTPUT_LIMIT', 'Resposta MCP acima de 8 MiB; resultado recusado.'));
                return;
            }
            try {
                buffer += decoder.decode(chunk, { stream: true });
            } catch {
                finish(transportFailure('MCP_ENCODING', 'Resposta MCP não é UTF-8 válido.'));
                return;
            }
            try {
                let newline = buffer.indexOf('\n');
                while (newline >= 0 && !result) {
                    const line = buffer.slice(0, newline).trim();
                    buffer = buffer.slice(newline + 1);
                    if (line) onMessage(line);
                    newline = buffer.indexOf('\n');
                }
            } catch {
                finish(transportFailure('MCP_PROTOCOL', 'Mensagem MCP inválida ou incompatível.'));
            }
        });
        child.stdout.on('end', () => {
            if (result || finished) return;
            try {
                buffer += decoder.decode();
            } catch {
                finish(transportFailure('MCP_ENCODING', 'Resposta MCP terminou com UTF-8 incompleto.'));
                return;
            }
            if (buffer.trim()) finish(transportFailure('MCP_PROTOCOL', 'Resposta MCP terminou sem mensagem completa.'));
        });
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk: string) => {
            // Only classify known failures; never return raw server diagnostics to the agent.
            stderr = (stderr + chunk).slice(-4096);
        });
        const onIoError = (): void => finish(transportFailure('MCP_IO', 'Falha na comunicação com o MCP.'));
        child.stdin.on('error', onIoError);
        child.stdout.on('error', onIoError);
        child.stderr.on('error', onIoError);
        child.once('error', () => finish(transportFailure('MCP_START', 'Não foi possível iniciar o MCP gerenciado.')));
        child.once('close', () => {
            complete(result ?? providerFailure(stderr, observation(), 'MCP_EXIT'));
        });
        options.signal.addEventListener('abort', abort, { once: true });
        if (options.signal.aborted) abort();
        else {
            send({
                id: 1,
                method: 'initialize',
                params: {
                    protocolVersion: '2025-11-25',
                    capabilities: {},
                    clientInfo: { name: 'notebooklm-codebase-sync-consult', version: '1.0.0' },
                },
            });
        }
    });
}
