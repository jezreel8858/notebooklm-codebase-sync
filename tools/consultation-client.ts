import { isConsultationNotebookId } from '../src/domain/notebook.ts';
import { validId } from '../src/domain/publication.ts';
import { spawn } from 'node:child_process';
import { watchNlmCancellation } from '../src/infrastructure/runtime/nlm-process-cancellation.ts';
import { commandInvocation } from '../src/infrastructure/runtime/runtime.ts';
import { CONSULTATION_MAX_TRANSPORT_BYTES } from './consultation-output.ts';

type ConsultationProvenance = 'browser' | 'mcp';

export interface BrowserSourcePlan {
    available: string[];
    selected: string[];
    temporary: string[];
}

function parseSourcePlan(value: unknown): BrowserSourcePlan {
    const plan = record(value);
    const valid = (ids: unknown): ids is string[] =>
        Array.isArray(ids) && ids.length <= 1200 && ids.every(validId) && new Set(ids).size === ids.length;
    if (
        !plan ||
        !valid(plan.available) ||
        !valid(plan.selected) ||
        !valid(plan.temporary) ||
        !plan.selected.length ||
        plan.selected.some((id) => !(plan.available as string[]).includes(id)) ||
        plan.temporary.some((id) => !(plan.selected as string[]).includes(id))
    )
        throw new Error('Seleção de fontes inválida.');
    return { available: plan.available, selected: plan.selected, temporary: plan.temporary };
}

export interface ConsultationRequest {
    notebookId: string;
    question: string;
    timeoutSeconds: number;
    sourcePlan?: BrowserSourcePlan;
}

export interface ConsultationDiagnostic {
    phase: 'preparation' | 'initialize' | 'query' | 'normalization' | 'journal' | 'local';
    // Observation at this boundary, not proof of a provider-side effect or permission to replay.
    submission: 'not_sent' | 'unknown' | 'reply_received';
}

export type ConsultationResult =
    | {
          status: 'OK' | 'PARCIAL';
          provider?: ConsultationProvenance;
          notebookId: string;
          answer: string;
          conversationId: string | null;
          evidence: string;
          truncated: boolean;
          terminationUnconfirmed?: true;
      }
    | {
          status: 'BLOQUEADO' | 'PENDENTE';
          provider?: ConsultationProvenance;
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

export { isConsultationNotebookId } from '../src/domain/notebook.ts';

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
    return {
        notebookId,
        question: question.trim(),
        timeoutSeconds,
        ...(input?.sourcePlan === undefined ? {} : { sourcePlan: parseSourcePlan(input.sourcePlan) }),
    };
}

export const browserErrors: Readonly<Record<string, readonly [string, string]>> = {
    browser_start: [
        'BROWSER_START',
        'Pacote notebooklm-browser-mcp-cli ausente ou incompatível, Chrome ou Playwright indisponível. Confira o guia do navegador.',
    ],
    browser_busy: ['BROWSER_BUSY', 'Perfil web em uso por outra operação. Preserve o pedido; não reenvie.'],
    browser_auth: ['BROWSER_AUTH_REQUIRED', 'Faça login manual no perfil isolado do navegador.'],
    browser_target: ['BROWSER_TARGET', 'Destino web divergente; preserve a reserva.'],
    notebook_not_allowed: ['NOTEBOOK_NOT_ALLOWED', 'O servidor MCP recusou o destino. Confira os IDs autorizados.'],
    browser_external_sources: ['BROWSER_EXTERNAL_SOURCES', 'Não foi possível verificar Web e Google Drive no chat.'],
    browser_response_length: ['BROWSER_RESPONSE_LENGTH', 'Não foi possível verificar o tamanho da resposta.'],
    browser_fresh_chat: [
        'BROWSER_FRESH_CHAT',
        'Conversa vazia não comprovada. Confira o perfil dedicado e a configuração CONSULT_BROWSER_CLEAR_HISTORY_IDS. Se necessário, abra uma conversa vazia manualmente, verifique com check <uuid> e retome o mesmo fluxo.',
    ],
    browser_history_protected: [
        'BROWSER_HISTORY_PROTECTED',
        'Preserve o histórico. Há uma reserva ou resposta sem reconciliação segura. Confira a investigação anterior antes de retomar a mesma etapa.',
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
    browser_turn_question: [
        'BROWSER_TURN_QUESTION',
        'O adaptador não conseguiu vincular a pergunta exibida à preparação após o clique. Preserve a reserva e use inspect-turn com o ID da preparação, sem reenviar.',
    ],
    browser_turn_order: ['BROWSER_TURN_ORDER', 'Não foi identificado um único par ordenado de pergunta e resposta.'],
    browser_turn_newness: [
        'BROWSER_TURN_NEWNESS',
        'Resposta encontrada sem evidência suficiente de que pertence ao novo envio.',
    ],
    browser_chat_layout: ['BROWSER_CHAT_LAYOUT', 'DOM do chat não reconhecido ou ambíguo. Operador: execute check.'],
    browser_sources: [
        'BROWSER_SOURCES',
        'Inventário ou controles das fontes não confirmados antes do envio web. Operador: execute o diagnóstico check.',
    ],
    browser_sources_ids: ['BROWSER_SOURCES', 'Os IDs marcados no painel divergem da seleção autorizada.'],
    browser_sources_master: [
        'BROWSER_SOURCES',
        'Controle “Selecionar tudo” ambíguo ou incompatível com as fontes marcadas.',
    ],
    browser_sources_composer: ['BROWSER_SOURCES', 'O contador da caixa de pergunta diverge das fontes marcadas.'],
    browser_sources_total: ['BROWSER_SOURCES', 'O total exibido no notebook diverge do inventário autorizado.'],
    browser_ui: ['BROWSER_UI', 'Interface web incompatível ou efeito incerto; preserve a reserva.'],
    browser_timeout: ['BROWSER_TIMEOUT', 'Prazo da consulta web excedido sem conclusão comprovada.'],
    browser_limit: ['OUTPUT_LIMIT', 'Resposta web acima de 8 MiB; resultado recusado.'],
};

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
    const payload = record(value);
    if (payload?.status === 'error') {
        const category = payload.category;
        const match =
            typeof category === 'string' && Object.hasOwn(browserErrors, category)
                ? browserErrors[category]
                : undefined;
        return match
            ? blocked(
                  match[0],
                  match[1] +
                      (payload.check_sources === true
                          ? ' Confira manualmente a seleção anterior no perfil dedicado.'
                          : ''),
                  payload.before_submit === true && payload.check_sources !== true
                      ? { phase: 'query', submission: 'not_sent' }
                      : queryDiagnostic,
              )
            : blocked('BROWSER_UI', 'Falha na consulta web. Preserve a reserva.', queryDiagnostic);
    }
    if (payload?.status !== 'success') {
        return blocked('BROWSER_WORKER_PROTOCOL', 'Resposta do worker do navegador inválida.', normalization);
    }
    if (typeof payload.answer !== 'string' || !payload.answer.trim()) {
        return blocked('EMPTY_ANSWER', 'O navegador não retornou uma resposta utilizável.', normalization);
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

/** Run one reserved request through the local browser worker. */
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
        const observation = (): ConsultationDiagnostic => ({
            phase: stage,
            submission: stage === 'initialize' ? 'not_sent' : 'unknown',
        });
        const transportFailure = (code: string, message: string): ConsultationResult =>
            blocked(code, message, observation());
        let buffer = '';
        let received = 0;
        const decoder = new TextDecoder('utf-8', { fatal: true });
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
                              'Encerramento do worker do navegador não confirmado; não reenvie o pedido.',
                          ),
                );
            }, 8000);
        };
        const abort = (): void =>
            finish(transportFailure('CANCELLED', 'Consulta cancelada. Não reenvie automaticamente.'));
        const deadline = setTimeout(
            () =>
                finish(
                    transportFailure(
                        'TIMEOUT',
                        'Prazo do processo do navegador excedido. Não reenvie automaticamente.',
                    ),
                ),
            request.timeoutSeconds * 1000 + (options.startupMs ?? 30000),
        );
        const onMessage = (line: string): void => {
            if (stage !== 'query') throw new Error('unexpected browser worker reply');
            finish(normalizeReply(JSON.parse(line), request.notebookId, options.sanitize));
        };
        child.stdout.on('data', (chunk: Buffer) => {
            if (result || finished) return;
            received += chunk.length;
            if (received > CONSULTATION_MAX_TRANSPORT_BYTES) {
                finish(
                    transportFailure(
                        'OUTPUT_LIMIT',
                        'Resposta do worker do navegador acima de 8 MiB; resultado recusado.',
                    ),
                );
                return;
            }
            try {
                buffer += decoder.decode(chunk, { stream: true });
            } catch {
                finish(
                    transportFailure('BROWSER_WORKER_ENCODING', 'Resposta do worker do navegador não é UTF-8 válido.'),
                );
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
                finish(
                    transportFailure(
                        'BROWSER_WORKER_PROTOCOL',
                        'Mensagem do worker do navegador inválida ou incompatível.',
                    ),
                );
            }
        });
        child.stdout.on('end', () => {
            if (result || finished) return;
            try {
                buffer += decoder.decode();
            } catch {
                finish(
                    transportFailure(
                        'BROWSER_WORKER_ENCODING',
                        'Resposta do worker do navegador terminou com UTF-8 incompleto.',
                    ),
                );
                return;
            }
            if (buffer.trim())
                finish(
                    transportFailure(
                        'BROWSER_WORKER_PROTOCOL',
                        'Resposta do worker do navegador terminou sem mensagem completa.',
                    ),
                );
        });
        child.stderr.resume(); // Drain diagnostics without exposing worker output.
        const onIoError = (): void =>
            finish(transportFailure('BROWSER_WORKER_IO', 'Falha na comunicação com o worker do navegador.'));
        child.stdin.on('error', onIoError);
        child.stdout.on('error', onIoError);
        child.stderr.on('error', onIoError);
        child.once('error', () =>
            finish(transportFailure('BROWSER_START', 'Não foi possível iniciar o worker do navegador.')),
        );
        child.once('close', () => {
            complete(
                result ??
                    transportFailure('BROWSER_WORKER_EXIT', 'O worker do navegador encerrou sem resposta utilizável.'),
            );
        });
        child.once('spawn', () => {
            if (result || finished) return;
            stage = 'query';
            child.stdin.end(JSON.stringify(request) + '\n');
        });
        options.signal.addEventListener('abort', abort, { once: true });
        if (options.signal.aborted) abort();
    });
}
