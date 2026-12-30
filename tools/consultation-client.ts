import { isConsultationNotebookId } from '../src/domain/notebook.ts';
import { validId } from '../src/domain/publication.ts';
import { spawn } from 'node:child_process';
import { watchNlmCancellation } from '../src/infrastructure/runtime/nlm-process-cancellation.ts';
import { createHash } from 'node:crypto';
import { CONSULTATION_MAX_TRANSPORT_BYTES } from './consultation-output.ts';

// Historical provenance is accepted only when reading the journal.
type ConsultationProvenance = 'nlm' | 'browser' | 'mcp';

export interface SourcePlan {
    available: string[];
    selected: string[];
    temporary: string[];
}

function parseSourcePlan(value: unknown): SourcePlan {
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
    sourcePlan?: SourcePlan;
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
    if (typeof question !== 'string' || !question.trim() || question.includes('\0') || question.length > 3500) {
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
    plan?: SourcePlan,
): ConsultationResult {
    const normalization: ConsultationDiagnostic = { phase: 'normalization', submission: 'reply_received' };
    const payload = record(value);
    if (!payload || ('status' in payload && payload.status !== 'success') || payload.error) {
        return blocked('NLM_PROTOCOL', 'A CLI não retornou uma resposta válida. Preserve a reserva.', normalization);
    }
    if (typeof payload.answer !== 'string' || !payload.answer.trim()) {
        return blocked('EMPTY_ANSWER', 'O nlm não retornou uma resposta utilizável.', normalization);
    }
    const answer = sanitize(payload.answer);
    // Only the consultation answer and its native evidence are retained, not the raw provider envelope.
    // Do not shorten a valid response or discard citation metadata to fit model context.
    // This is a local record of the IDs passed to nlm, never an assertion from the service.
    const selected = plan?.selected.filter((id) => !plan.temporary.includes(id)).sort();
    const reported = [
        ...(Array.isArray(payload.sources_used) ? payload.sources_used : []),
        ...Object.values(record(payload.citations) ?? {}),
        ...(Array.isArray(payload.references) ? payload.references.map((ref) => record(ref)?.source_id) : []),
    ];
    const unexpected = !!plan && reported.some((id) => typeof id !== 'string' || !plan.selected.includes(id));
    let evidence: string;
    try {
        evidence = JSON.stringify(
            sanitizeEvidence(
                {
                    sources_used: payload.sources_used ?? [],
                    citations: payload.citations ?? {},
                    references: payload.references ?? [],
                    ...(plan && selected
                        ? {
                              nlm_selection: {
                                  verified: !unexpected,
                                  selected_sha256: createHash('sha256').update(JSON.stringify(selected)).digest('hex'),
                                  selected_source_count: plan.selected.length,
                                  temporary_count: plan.temporary.length,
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
        status: truncated || unexpected || invalidEvidence || payload.partial === true ? 'PARCIAL' : 'OK',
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
    prepared?: boolean;
}

export type NlmLauncher = Pick<ConsultationProcess, 'executable' | 'args'>;

// Match the quoting used by spawn without a shell. JS string lengths count UTF-16 units.
function windowsArgumentLength(value: string) {
    if (value && !/[ \t"]/.test(value)) return value.length;
    let length = value.length + 2;
    let slashes = 0;
    for (const c of value) {
        if (c === '\\') slashes++;
        else {
            if (c === '"') length += slashes + 1;
            slashes = 0;
        }
    }
    return length + slashes;
}

export function nlmQuery(
    request: ConsultationRequest,
    options: NlmLauncher & { prepared?: boolean },
    platform = process.platform,
) {
    const args = [...options.args, 'notebook', 'query', '--json', '--timeout', String(request.timeoutSeconds)];
    if (options.prepared) args.push('--new-conversation');
    if (request.sourcePlan) args.push('--source-ids', request.sourcePlan.selected.join(','));
    // End options before user text, even if the question itself starts with --.
    args.push('--', request.notebookId, request.question);
    if (platform === 'win32') {
        if (/\.(cmd|bat)$/i.test(options.executable)) return { problem: 'launcher' as const };
        // One separator before each argument and a final NUL for CreateProcessW.
        const length = args.reduce(
            (n, arg) => n + 1 + windowsArgumentLength(arg),
            windowsArgumentLength(options.executable) + 1,
        );
        if (length > 32767) return { problem: 'length' as const };
    }
    return { args };
}

function argumentFailure(problem: 'launcher' | 'length', phase: 'preparation' | 'initialize') {
    const message =
        problem === 'launcher'
            ? 'No Windows, configure o executável nlm.exe diretamente. Arquivos .cmd e .bat não são aceitos.'
            : 'O comando completo excede o limite do Windows. Revise as fontes. Para alterá-las, faça nova seleção e nova preparação.';
    return blocked('NLM_ARGUMENTS', message, { phase, submission: 'not_sent' });
}

/** Resolve only for a new authorized send. Reuse that exact launcher at dispatch. */
export function preparedNlm(resolve: () => Promise<NlmLauncher>, platform = process.platform) {
    return async (request: ConsultationRequest) => {
        let launcher: NlmLauncher;
        try {
            launcher = await resolve();
        } catch {
            return {
                failure: blocked('NLM_START', 'Confira a instalação e o executável do nlm.', {
                    phase: 'preparation',
                    submission: 'not_sent',
                }),
            };
        }
        const { problem } = nlmQuery(request, { ...launcher, prepared: true }, platform);
        if (problem) return { failure: argumentFailure(problem, 'preparation') };
        return { launcher };
    };
}

/** One invocation per reservation. Never split the selection or retry a dispatched question. */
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
    const { args, problem } = nlmQuery(request, options);
    if (problem) return argumentFailure(problem, 'initialize');
    const notSent = { phase: 'initialize', submission: 'not_sent' } as const;
    let child;
    try {
        child = spawn(options.executable, args, {
            cwd: options.cwd,
            env: options.env,
            shell: false,
            windowsHide: true,
            detached: process.platform !== 'win32',
            stdio: 'pipe',
        });
    } catch {
        return blocked('NLM_START', 'Não foi possível iniciar o nlm. Confira a instalação.', notSent);
    }
    const cancellation = new AbortController();
    const stopWatching = watchNlmCancellation(child, cancellation.signal);

    return new Promise<ConsultationResult>((resolve) => {
        let result: ConsultationResult | undefined;
        const observation = (): ConsultationDiagnostic =>
            child.pid === undefined ? notSent : { phase: 'query', submission: 'unknown' };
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
                complete(
                    transportFailure(
                        'TERMINATION_UNCONFIRMED',
                        'Encerramento do nlm não confirmado. Preserve a reserva.',
                    ),
                );
            }, 8000);
        };
        const abort = (): void =>
            finish(transportFailure('CANCELLED', 'Consulta cancelada. Não reenvie automaticamente.'));
        const deadline = setTimeout(
            () => finish(transportFailure('TIMEOUT', 'Prazo do processo nlm excedido. Não reenvie automaticamente.')),
            request.timeoutSeconds * 1000 + 30000,
        );
        child.stdout.on('data', (chunk: Buffer) => {
            if (result || finished) return;
            received += chunk.length;
            if (received > CONSULTATION_MAX_TRANSPORT_BYTES) {
                finish(transportFailure('OUTPUT_LIMIT', 'Resposta do nlm acima de 8 MiB; resultado recusado.'));
                return;
            }
            try {
                buffer += decoder.decode(chunk, { stream: true });
            } catch {
                finish(transportFailure('NLM_ENCODING', 'Resposta do nlm não é UTF-8 válido.'));
                return;
            }
        });
        child.stderr.resume(); // Never relay the question or remote diagnostics.
        const onIoError = (): void => finish(transportFailure('NLM_IO', 'Falha na comunicação com o nlm.'));
        child.stdin.on('error', onIoError);
        child.stdout.on('error', onIoError);
        child.stderr.on('error', onIoError);
        child.once('error', () => finish(transportFailure('NLM_START', 'Falha no processo nlm. Preserve a reserva.')));
        child.once('close', (code) => {
            if (result) return complete(result);
            if (code !== 0 || !buffer.trim())
                return complete(
                    transportFailure('NLM_EXIT', 'O nlm encerrou sem resposta utilizável. Preserve a reserva.'),
                );
            try {
                buffer += decoder.decode();
            } catch {
                return complete(transportFailure('NLM_ENCODING', 'A CLI retornou UTF-8 incompleto.'));
            }
            try {
                const payload = record(JSON.parse(buffer));
                if (!payload || payload.question !== request.question) throw new Error('Incompatible reply');
                complete(normalizeReply(payload, request.notebookId, options.sanitize, request.sourcePlan));
            } catch {
                complete(
                    blocked(
                        'NLM_PROTOCOL',
                        'Resposta inválida ou divergente da pergunta enviada. Preserve a reserva.',
                        { phase: 'normalization', submission: 'reply_received' },
                    ),
                );
            }
        });
        child.stdin.end();
        options.signal.addEventListener('abort', abort, { once: true });
        if (options.signal.aborted) abort();
    });
}
