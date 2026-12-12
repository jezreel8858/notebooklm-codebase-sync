import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { publishConsultationReport } from './consultation-report.ts';
import { isRecord } from '../src/shared/validation.ts';
import { isInvestigationMode } from './consultation-mode-validation.ts';
import { blocked, isConsultationNotebookId, parseRequest } from './consultation-client.ts';
import type { ConsultationDiagnostic, ConsultationRequest, ConsultationResult } from './consultation-client.ts';
import {
    publishLocalExclusive,
    readLocalBytes,
    readReservedConsultation,
    runConsultationOnce,
} from './consultation-journal.ts';

const maxPreparationBytes = 32 * 1024;
const defaultTargetProbe = '11111111-1111-4111-8111-111111111111';
const preparedIdPattern = /^prep-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digestPattern = /^[0-9a-f]{64}$/;
const receiptIdPattern = /^T\d{1,8}-\d{1,8}-\d{1,8}$/;

export class PreparationError extends Error {
    readonly code: string;
    readonly diagnostic: ConsultationDiagnostic;

    constructor(
        code: string,
        message: string,
        diagnostic: ConsultationDiagnostic = { phase: 'preparation', submission: 'not_sent' },
    ) {
        super(message);
        this.code = code;
        this.diagnostic = diagnostic;
    }
}

export interface PreparedReference {
    request_id: string;
    sha256: string;
    source_receipt_id: string;
}

interface PreparedRequest {
    notebookId: string | null;
    question: string;
    timeoutSeconds: number;
}

export interface ConsultationTargetPolicy {
    defaultNotebookId: string | null;
    allowedNotebookIds: readonly string[];
}

/** Local operator configuration is the ceiling for prepared consultation, not proof of user authorization. */
export function consultationTargetPolicy(env: NodeJS.ProcessEnv): ConsultationTargetPolicy {
    const defaultValue = env.NOTEBOOK_ID?.trim();
    const defaultNotebookId = isConsultationNotebookId(defaultValue) ? defaultValue.toLowerCase() : null;
    const raw = env.CONSULT_ALLOWED_NOTEBOOK_IDS?.trim();
    const additional = raw ? raw.split(',').map((item) => item.trim()) : [];
    if (additional.some((item) => !isConsultationNotebookId(item))) {
        throw new PreparationError(
            'NOTEBOOK_POLICY_INVALID',
            'CONSULT_ALLOWED_NOTEBOOK_IDS inválido; confira a configuração local.',
        );
    }
    const allowedNotebookIds = [
        ...new Set([...(defaultNotebookId ? [defaultNotebookId] : []), ...additional.map((id) => id.toLowerCase())]),
    ];
    return { defaultNotebookId, allowedNotebookIds };
}

function resolveTarget(requested: string | null, policy: ConsultationTargetPolicy): string {
    const target = requested ?? policy.defaultNotebookId;
    if (!isConsultationNotebookId(target)) {
        throw new PreparationError(
            'NOTEBOOK_TARGET_UNAVAILABLE',
            'Notebook padrão ausente ou inválido; confira a configuração local.',
        );
    }
    const id = target.toLowerCase();
    if (!policy.allowedNotebookIds.includes(id)) {
        throw new PreparationError('NOTEBOOK_TARGET_DENIED', 'Notebook fora da allowlist local de consulta.');
    }
    return id;
}

function invalid(message: string): never {
    throw new PreparationError('INVALID_PREPARATION', message);
}

export function isPreparedId(id: string): boolean {
    return preparedIdPattern.test(id);
}

/** The orchestrator ID is never a filesystem path. Check before reading any preparation or policy. */
export function validatePreparationIdentity(id: string, rootAgent: string, sourceReceiptId: string): void {
    if (!isPreparedId(id)) {
        throw new PreparationError('INVALID_REQUEST_ID', 'request_id deve ser um prep-UUID v4 válido.');
    }
    if (!['agent-root', 'lt-root'].includes(rootAgent)) {
        throw new PreparationError(
            'INVALID_ROOT_AGENT',
            'root-agent deve ser agent-root ou lt-root, exatamente como handoff.from; não é o caminho do workspace.',
        );
    }
    if (!receiptIdPattern.test(sourceReceiptId)) {
        throw new PreparationError('INVALID_SOURCE_RECEIPT_ID', 'source-receipt-id deve identificar REFINE_PROMPT.');
    }
}

export function validatePreparedReference(ref: PreparedReference, rootAgent: string): void {
    validatePreparationIdentity(ref.request_id, rootAgent, ref.source_receipt_id);
    if (!digestPattern.test(ref.sha256)) {
        throw new PreparationError(
            'INVALID_PREPARATION_HASH',
            'SHA-256 deve conter 64 dígitos hexadecimais minúsculos.',
        );
    }
}

function nonempty(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

function stringList(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((item: unknown) => nonempty(item));
}

function digest(bytes: Buffer): string {
    return createHash('sha256').update(bytes).digest('hex');
}

/** Resolve workspace runtime directories, rejecting redirected parents before creating children. */
export function consultationsDirectory(workspaceRoot: string, create = true): string {
    return runtimeDirectory(workspaceRoot, ['.pipeline-runtime', 'consultations'], create);
}

function runtimeDirectory(workspaceRoot: string, components: string[], create: boolean): string {
    let current = fs.realpathSync(workspaceRoot);
    for (const component of components) {
        current = path.join(current, component);
        if (create) {
            try {
                fs.mkdirSync(current, { mode: 0o700 });
            } catch (error) {
                if (!isRecord(error) || error.code !== 'EEXIST') throw error;
            }
        } else if (!fs.existsSync(current)) {
            throw new PreparationError('PREPARATION_NOT_FOUND', 'Diretório da preparação não encontrado.');
        }
        if (!fs.lstatSync(current).isDirectory() || fs.realpathSync(current) !== current) {
            invalid('Diretório de consultas redirecionado; operação recusada.');
        }
    }
    return current;
}

/** IDs are independent of the model's session-local Txx counter. No provider or credentials are used. */
export function allocatePreparation(directory: string): { request_id: string; draft_path: string } {
    for (let attempt = 0; attempt < 3; attempt++) {
        const id = 'prep-' + randomUUID();
        const suffixes = ['.draft.json', '.prepared.json', '.started', '.result.json', '.json'];
        if (suffixes.every((suffix) => !fs.existsSync(path.join(directory, id + suffix)))) {
            return { request_id: id, draft_path: '.pipeline-runtime/consultations/' + id + '.draft.json' };
        }
    }
    return invalid('Não foi possível alocar um identificador novo.');
}

function readArtifact(file: string): Buffer {
    try {
        return readLocalBytes(file, maxPreparationBytes);
    } catch (error) {
        if (isRecord(error) && error.code === 'ENOENT') {
            throw new PreparationError('PREPARATION_NOT_FOUND', 'Artefato da preparação não encontrado.');
        }
        return invalid('Artefato local inválido, ilegível ou acima de 32 KiB.');
    }
}

interface Clarification {
    handoff_id: string;
    channel: 'ask_questions' | 'root_chat';
    question: string;
    answer: string;
}

/** Bound the reported interaction history to this turn. This does not authenticate a human reply. */
function parseClarificationHistory(
    value: unknown,
    round: number,
    receiptId: string,
    draft: boolean,
): Clarification[] | undefined {
    // Previously published artifacts and single-pass legacy drafts did not carry a history.
    if (value === undefined && (!draft || round === 1)) return undefined;
    if (!Array.isArray(value) || value.length !== round - 1) {
        return invalid('Histórico de esclarecimento incompatível com a rodada de refinamento.');
    }
    const questions = new Set<string>();
    return value.map((item: unknown) => {
        if (
            !isRecord(item) ||
            Object.keys(item).some((key) => !['handoff_id', 'channel', 'question', 'answer'].includes(key)) ||
            typeof item.handoff_id !== 'string' ||
            !receiptIdPattern.test(item.handoff_id) ||
            item.handoff_id.split('-')[0] !== receiptId.split('-')[0] ||
            (item.channel !== 'ask_questions' && item.channel !== 'root_chat') ||
            !nonempty(item.question) ||
            !nonempty(item.answer)
        ) {
            return invalid('Esclarecimento sem resposta, canal ou correlação válidos.');
        }
        const question = item.question.trim();
        if (questions.has(question)) return invalid('Pergunta de esclarecimento repetida.');
        questions.add(question);
        return {
            handoff_id: item.handoff_id,
            channel: item.channel,
            question: item.question,
            answer: item.answer,
        };
    });
}

function parseArtifact(bytes: Buffer, id: string, rootAgent: string, receiptId: string, draft = false) {
    let value: unknown;
    try {
        value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
    } catch {
        return invalid('Preparação deve ser JSON UTF-8 válido.');
    }
    if (
        !isRecord(value) ||
        (value.schemaVersion !== 1 && (draft || value.schemaVersion !== 2)) ||
        value.requestId !== id ||
        Object.keys(value).some(
            (key) =>
                !['schemaVersion', 'requestId', 'receipt', 'timeoutSeconds'].includes(key) &&
                !(value.schemaVersion === 2 && key === 'resolvedNotebookId'),
        )
    ) {
        return invalid('Schema ou identidade do artefato incompatível.');
    }
    const receipt = value.receipt;
    if (
        !isRecord(receipt) ||
        receipt.id !== receiptId ||
        receipt.agent !== 'prompt-engineer' ||
        receipt.task !== 'REFINE_PROMPT' ||
        receipt.outcome !== 'completed'
    ) {
        return invalid('Recibo de origem incompatível com o handoff autorizado.');
    }
    if (receipt.return_to !== rootAgent) {
        throw new PreparationError(
            'PREPARATION_ROOT_MISMATCH',
            'root-agent diverge de return_to no recibo REFINE_PROMPT publicado.',
        );
    }
    const result = receipt.result;
    if (!isRecord(result) || result.status !== 'READY') {
        return invalid('A preparação exige resultado READY do prompt-engineer.');
    }
    const route = result.route_id;
    const workflow = result.workflow;
    const mode = result.mode;
    const support = route === 'SUPPORT_NOTEBOOK' || route === 'SUPPORT_EXTERNAL_NOTEBOOK';
    const lt = route === 'LT_NOTEBOOK' || route === 'LT_EXTERNAL_NOTEBOOK';
    if (
        (!support && !lt) ||
        workflow !== (lt ? 'TECHNICAL_LEAD' : 'SUPPORT') ||
        !isInvestigationMode(mode) ||
        (lt && mode !== 'SOLUTION_ADVISORY')
    ) {
        return invalid('Rota, workflow ou modo de preparação incompatível.');
    }
    const round = result.refinement_round;
    const notebookId = result.notebook_id;
    const scope = result.scope;
    const requirements = result.output_requirements;
    if (
        typeof round !== 'number' ||
        !Number.isInteger(round) ||
        round < 1 ||
        round > 3 ||
        (notebookId !== null && typeof notebookId !== 'string') ||
        !nonempty(result.objective) ||
        !isRecord(scope) ||
        !Array.isArray(scope.repositories) ||
        (scope.revision !== null && typeof scope.revision !== 'string') ||
        (scope.environment !== null && typeof scope.environment !== 'string') ||
        ('notebook_id' in scope && scope.notebook_id !== notebookId) ||
        !isRecord(requirements) ||
        !nonempty(requirements.format) ||
        !stringList(requirements.requirements) ||
        ('diagram_type' in requirements &&
            requirements.diagram_type !== null &&
            !nonempty(requirements.diagram_type)) ||
        !Array.isArray(result.refinements) ||
        !Array.isArray(result.assumptions) ||
        !Array.isArray(result.limitations) ||
        result.clarification !== null ||
        !nonempty(result.question) ||
        result.question !== result.question.trim()
    ) {
        return invalid('Recibo READY incompleto, escopo divergente ou question não normalizada.');
    }
    // Only reject the unmistakable double-serialized canonical heading pattern in new drafts.
    // Do not replace literal backslashes in code examples, or change existing prepared bytes.
    if (
        draft &&
        /^(?:## )?Tarefa\\n/.test(result.question) &&
        /\\n(?:\\n)?## (?:Contexto|Restrições e Não escopo|Formato de saída esperado)\\n/.test(result.question)
    ) {
        return invalid('Question contém cabeçalhos com quebras de linha duplamente escapadas; corrija o draft.');
    }
    const clarificationHistory = parseClarificationHistory(result.clarification_history, round, receiptId, draft);
    // Version 1 is the draft format and legacy published format. Only version 2 binds a resolved target.
    let resolvedNotebookId: string | null = null;
    if (value.schemaVersion === 2) {
        if (!isConsultationNotebookId(value.resolvedNotebookId)) {
            return invalid('Preparação publicada sem destino NotebookLM válido.');
        }
        resolvedNotebookId = value.resolvedNotebookId.toLowerCase();
        if (notebookId !== null && notebookId.toLowerCase() !== resolvedNotebookId) {
            return invalid('Notebook solicitado diverge do destino fixado.');
        }
    }
    const normalization = result.normalization;
    if (lt) {
        if (
            !isRecord(normalization) ||
            !isRecord(normalization.work_item) ||
            !stringList(normalization.requirement_ids) ||
            !stringList(normalization.acceptance_ids) ||
            normalization.requirement_ids.some((item) => !/^R\d+$/.test(item)) ||
            normalization.acceptance_ids.some((item) => !/^AC\d+$/.test(item))
        ) {
            return invalid('Metadados de normalização LT ausentes ou inválidos.');
        }
    }
    // Reuse the existing request validation, without resolving the user's default notebook during preparation.
    let request: PreparedRequest;
    try {
        const parsed = parseRequest(
            { notebookId, question: result.question, timeoutSeconds: value.timeoutSeconds },
            defaultTargetProbe,
        );
        request = { ...parsed, notebookId };
    } catch {
        return invalid('Notebook, tamanho da pergunta ou timeout inválido.');
    }
    const summary = {
        status: 'READY' as const,
        root_agent: rootAgent,
        route_id: route,
        workflow,
        mode,
        refinement_round: round,
        notebook_id: notebookId,
        resolved_notebook_id: resolvedNotebookId,
        objective: result.objective,
        scope,
        output_requirements: requirements,
        assumptions: result.assumptions,
        limitations: result.limitations,
        ...(lt ? { normalization } : {}),
    };
    return { artifact: value, request, summary, clarificationHistory };
}

/** Publish the validated receipt and its fixed target exclusively; the decoded question is unchanged. */
export function prepareConsultation(
    directory: string,
    id: string,
    rootAgent: string,
    receiptId: string,
    policy: ConsultationTargetPolicy,
) {
    validatePreparationIdentity(id, rootAgent, receiptId);
    const target = path.join(directory, id + '.prepared.json');
    const draft = path.join(directory, id + '.draft.json');
    const { artifact, request } = parseArtifact(readArtifact(draft), id, rootAgent, receiptId, true);
    const resolvedNotebookId = resolveTarget(request.notebookId, policy);
    const bytes = Buffer.from(JSON.stringify({ ...artifact, schemaVersion: 2, resolvedNotebookId }), 'utf8');
    if (bytes.length > maxPreparationBytes) return invalid('Preparação publicada acima de 32 KiB.');
    const { summary, clarificationHistory } = parseArtifact(bytes, id, rootAgent, receiptId);
    if (!publishLocalExclusive(target, bytes) && !readArtifact(target).equals(bytes)) {
        throw new PreparationError(
            'PREPARATION_CONFLICT',
            'Preparação já publicada com conteúdo ou destino diferente.',
        );
    }
    const prepared_ref: PreparedReference = { request_id: id, sha256: digest(bytes), source_receipt_id: receiptId };
    return {
        ...summary,
        ...(clarificationHistory ? { clarification_history: clarificationHistory } : {}),
        prepared_ref,
    };
}

/** Validate the original artifact by reference; no prompt or target supplied by the consumer can replace it. */
export function loadPreparedConsultation(directory: string, ref: PreparedReference, rootAgent: string) {
    validatePreparedReference(ref, rootAgent);
    const bytes = readArtifact(path.join(directory, ref.request_id + '.prepared.json'));
    if (digest(bytes) !== ref.sha256) {
        throw new PreparationError('PREPARATION_INTEGRITY', 'SHA-256 não confere com a preparação original.');
    }
    return parseArtifact(bytes, ref.request_id, rootAgent, ref.source_receipt_id);
}

/** Reproject the same published preparation without reading the draft, policy or provider. */
export function inspectPreparedConsultation(directory: string, ref: PreparedReference, rootAgent: string) {
    const { summary, clarificationHistory } = loadPreparedConsultation(directory, ref, rootAgent);
    return {
        ...summary,
        ...(clarificationHistory ? { clarification_history: clarificationHistory } : {}),
        prepared_ref: ref,
    };
}

/** Share the identity, journal binding and target checks across submission and local reads. */
function readPreparedState(directory: string, ref: PreparedReference, rootAgent: string) {
    const { request, summary } = loadPreparedConsultation(directory, ref, rootAgent);
    const preparation = { ...summary, prepared_ref: ref };
    const finish = (result: ConsultationResult) => {
        if (
            'notebookId' in result &&
            summary.resolved_notebook_id !== null &&
            result.notebookId.toLowerCase() !== summary.resolved_notebook_id
        ) {
            throw new PreparationError('NOTEBOOK_RESULT_MISMATCH', 'Resultado não pertence ao destino fixado.', {
                phase: 'normalization',
                submission: 'unknown',
            });
        }
        return { result, preparation };
    };
    const existing = readReservedConsultation(directory, ref.request_id, ref.sha256);
    return { request, preparation, existing, finish };
}

function recoverPreparedState(state: ReturnType<typeof readPreparedState>) {
    return state.finish(
        state.existing ??
            blocked('PREPARATION_NOT_SUBMITTED', 'Preparação sem reserva; recuperação não submete consultas.', {
                phase: 'journal',
                submission: 'not_sent',
            }),
    );
}

/** Local projection consumers get the bound result in memory; no policy, writes or provider callback. */
export function readPreparedResult(workspaceRoot: string, ref: PreparedReference, rootAgent: string) {
    validatePreparedReference(ref, rootAgent);
    return recoverPreparedState(readPreparedState(consultationsDirectory(workspaceRoot, false), ref, rootAgent));
}

/** Validate before reading results or reserving; return only the projected metadata, never the question. */
export async function runPreparedConsultation(
    directory: string,
    ref: PreparedReference,
    rootAgent: string,
    run: (request: ConsultationRequest) => Promise<ConsultationResult>,
    options: {
        targetPolicy: () => ConsultationTargetPolicy;
        recoverOnly?: boolean;
        sanitizeReportQuestion?: (text: string) => string;
    },
): Promise<{
    result: ConsultationResult;
    preparation: ReturnType<typeof readPreparedState>['preparation'];
    review?: ReturnType<typeof publishConsultationReport>;
}> {
    const state = readPreparedState(directory, ref, rootAgent);
    const { request, preparation, existing } = state;
    function finish(result: ConsultationResult) {
        const bound = state.finish(result);
        if (!options.sanitizeReportQuestion || !('answer' in result)) return bound;
        try {
            const reports = runtimeDirectory(directory, ['reports'], true);
            const review = publishConsultationReport(
                reports,
                ref,
                rootAgent,
                options.sanitizeReportQuestion(request.question),
                result,
            );
            return { ...bound, review };
        } catch {
            throw new PreparationError(
                'REPORT_UNAVAILABLE',
                'Não foi possível verificar ou gerar o Markdown. Preserve o resultado e recupere somente a mesma referência.',
                {
                    phase: 'local',
                    submission: 'reply_received',
                },
            );
        }
    }
    if (options.recoverOnly && !existing) return recoverPreparedState(state);
    if (existing) return finish(existing);
    if (preparation.resolved_notebook_id === null) {
        throw new PreparationError(
            'PREPARATION_TARGET_UNBOUND',
            'Preparação legada sem destino fixado; somente recuperação permitida.',
        );
    }
    const target = resolveTarget(request.notebookId, options.targetPolicy());
    if (target !== preparation.resolved_notebook_id) {
        throw new PreparationError(
            'NOTEBOOK_TARGET_CHANGED',
            'Destino padrão mudou desde a preparação; não houve submissão.',
        );
    }
    const result = await runConsultationOnce(
        directory,
        ref.request_id,
        () => run({ ...request, notebookId: target }),
        ref.sha256,
    );
    return finish(result);
}
