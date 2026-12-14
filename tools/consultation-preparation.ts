import { pinnedTarget } from './consultation-target.ts';
import { activeRoot, historicalRoot, digestPattern, receiptIdPattern, matchesReceipt } from './agent-communication.ts';
import { composeEvidence, loadPack, reportEvidence } from './evidence-pack.ts';
import {
    bindChoice,
    checkInventory,
    checkPublicationPins,
    publicationState,
    readSourceCatalog,
    resolveChoice,
    type SourceSelection,
} from './consultation-selection.ts';
import { jiraKey } from './evidence-jira.ts';
import { evidenceClient, isolated, sourceSession } from './evidence-sources.ts';
import { hasSourceOwner } from './evidence-storage.ts';
import {
    claimRound,
    recordDuration,
    consultationDb,
    readPreparation,
    readRound,
    savePreparation,
    storePreparation,
} from './consultation-storage.ts';
import {
    assertPreparationOwner,
    assertWorkflowBinding,
    assertWorkflowPreparation,
    bindWorkflowPreparation,
    type WorkflowBinding,
} from './workflow-binding.ts';
import type { NotebookClient } from '../src/domain/ports.ts';
import type { DatabaseSync } from 'node:sqlite';
import {
    runtimeDirectory,
    PreparationError,
    invalid,
    isPreparedId,
    draftAllocation,
    hasPreparationState,
} from './consultation-paths.ts';
export { PreparationError, isPreparedId };
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { consultationReport } from './consultation-report.ts';
import { browserSettings, clearHistoryEnabled, type BrowserSettings } from './consultation-browser-settings.ts';
import { isRecord } from '../src/shared/validation.ts';
import { isInvestigationMode } from './consultation-mode-validation.ts';
import { blocked, isConsultationNotebookId, parseRequest } from './consultation-client.ts';
import type { ConsultationRequest, ConsultationResult } from './consultation-client.ts';
import {
    publishLocalExclusive,
    readLocalBytes,
    readReservedConsultation,
    retryable,
    runConsultationOnce,
} from './consultation-journal.ts';

const maxDraftBytes = 32 * 1024;
const maxPreparationBytes = maxDraftBytes + 512 * 1024;
const defaultTargetProbe = '11111111-1111-4111-8111-111111111111';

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
    /** Reproduce historical fixtures only. No CLI switch or environment setting can opt out. */
    legacyAllSources?: boolean;
    defaultNotebookId: string | null;
    allowedNotebookIds: readonly string[];
    isolatedNotebookIds?: readonly string[];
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
    return {
        defaultNotebookId,
        allowedNotebookIds,
        isolatedNotebookIds: allowedNotebookIds.filter((id) => isolated(id, env)),
    };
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

function validatePreparationId(id: string) {
    if (!isPreparedId(id))
        throw new PreparationError('INVALID_REQUEST_ID', 'request_id deve ser um prep-UUID v4 válido.');
}

/** The orchestrator ID is never a filesystem path. Check before reading any preparation or policy. */
export function validatePreparationIdentity(
    id: string,
    rootAgent: string,
    sourceReceiptId: string,
    source: 'active' | 'stored' = 'active',
): void {
    validatePreparationId(id);
    if (rootAgent !== activeRoot && !(source === 'stored' && rootAgent === historicalRoot)) {
        throw new PreparationError(
            'INVALID_ROOT_AGENT',
            'Use agent-root em novas operações. lt-root identifica apenas registros históricos.',
        );
    }
    if (!receiptIdPattern.test(sourceReceiptId)) {
        throw new PreparationError('INVALID_SOURCE_RECEIPT_ID', 'source-receipt-id deve identificar REFINE_PROMPT.');
    }
}

export function validatePreparedReference(
    ref: PreparedReference,
    rootAgent: string,
    source: 'active' | 'stored' = 'active',
): void {
    validatePreparationIdentity(ref.request_id, rootAgent, ref.source_receipt_id, source);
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

/** IDs are independent of the model's session-local Txx counter. No provider or credentials are used. */
export function allocatePreparation(directory: string): { request_id: string; draft_path: string } {
    for (let attempt = 0; attempt < 3; attempt++) {
        const id = 'prep-' + randomUUID();
        if (!hasPreparationState(directory, id)) return draftAllocation(id);
    }
    return invalid('Não foi possível alocar um identificador novo.');
}

function readArtifact(file: string, limit = maxPreparationBytes): Buffer {
    try {
        return readLocalBytes(file, limit);
    } catch (error) {
        if (isRecord(error) && error.code === 'ENOENT') {
            throw new PreparationError('PREPARATION_NOT_FOUND', 'Artefato da preparação não encontrado.');
        }
        return invalid('Artefato local inválido, ilegível ou acima do limite.');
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

function parseCheckpoint(checkpoint: string) {
    const [id, receipt, hash, report, ...extra] = checkpoint.split(':');
    if (
        !id ||
        !isPreparedId(id) ||
        !receipt ||
        !receiptIdPattern.test(receipt) ||
        !hash ||
        !digestPattern.test(hash) ||
        !report ||
        !digestPattern.test(report) ||
        extra.length
    )
        return invalid('Checkpoint de revisão inválido.');
    return { ref: { request_id: id, source_receipt_id: receipt, sha256: hash }, report };
}

function investigationFor(id: string, link: unknown) {
    if (link === undefined) return { id, round: 1, parent_request_id: null, parent_checkpoint: null };
    if (
        !isRecord(link) ||
        Object.keys(link).length !== 3 ||
        !nonempty(link.investigation_id) ||
        !isPreparedId(link.investigation_id) ||
        !nonempty(link.parent_checkpoint) ||
        typeof link.round !== 'number' ||
        !Number.isSafeInteger(link.round) ||
        link.round < 2
    )
        return invalid('Vínculo da investigação inválido.');
    const parent = parseCheckpoint(link.parent_checkpoint).ref.request_id;
    if (parent === id || link.investigation_id === id || (link.round === 2) !== (parent === link.investigation_id))
        return invalid('Referência circular ou inválida na investigação.');
    return {
        id: link.investigation_id,
        round: link.round,
        parent_request_id: parent,
        parent_checkpoint: link.parent_checkpoint,
    };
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
                !(
                    value.schemaVersion === 2 &&
                    (key === 'sourceCatalog' ||
                        key === 'previousSources' ||
                        key === 'resolvedNotebookId' ||
                        (key === 'reportVersion' && value.reportVersion === 2))
                ),
        )
    ) {
        return invalid('Schema ou identidade do artefato incompatível.');
    }
    const receipt = value.receipt;
    if (isRecord(receipt) && receipt.return_to !== rootAgent) {
        throw new PreparationError(
            'PREPARATION_ROOT_MISMATCH',
            'root-agent diverge de return_to no recibo REFINE_PROMPT publicado.',
        );
    }
    if (
        !isRecord(receipt) ||
        !matchesReceipt(
            { id: receiptId, from: rootAgent, to: 'prompt-engineer', task: 'REFINE_PROMPT' },
            receipt,
            draft ? 'handoff' : 'stored',
        ) ||
        receipt.outcome !== 'completed'
    ) {
        return invalid('Recibo de origem incompatível com o handoff autorizado.');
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
    if (draft && isRecord(requirements) && requirements.format === null) requirements.format = 'texto';
    if (
        typeof round !== 'number' ||
        !Number.isInteger(round) ||
        round < 1 ||
        round > 3 ||
        (notebookId !== null && typeof notebookId !== 'string') ||
        !nonempty(result.objective) ||
        !isRecord(scope) ||
        (draft && scope.issue_key != null && (!nonempty(scope.issue_key) || !jiraKey.test(scope.issue_key))) ||
        !Array.isArray(scope.repositories) ||
        (scope.revision !== null && typeof scope.revision !== 'string') ||
        (scope.environment !== null && typeof scope.environment !== 'string') ||
        // A null routing hint precedes the human picker. Keep it unchanged throughout linked rounds.
        ('notebook_id' in scope &&
            scope.notebook_id !== notebookId &&
            !(scope.notebook_id === null && result.source_selection !== undefined)) ||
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
    if (draft) {
        const key = isRecord(normalization) && isRecord(normalization.work_item) ? normalization.work_item.key : null;
        if (
            (key != null && scope.issue_key !== key) ||
            ((route === 'LT_EXTERNAL_NOTEBOOK' || route === 'SUPPORT_EXTERNAL_NOTEBOOK') && !scope.issue_key) ||
            (route === 'LT_EXTERNAL_NOTEBOOK' && key !== scope.issue_key)
        )
            return invalid('Confira a chave Jira principal em scope.issue_key e normalization.work_item.key.');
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
    const digest = result.evidence_sha256;
    const channel = result.evidence_mode;
    if (
        digest === undefined
            ? channel !== undefined
            : typeof digest !== 'string' ||
              !digestPattern.test(digest) ||
              (draft ? channel !== undefined : channel !== 'inline' && channel !== 'sources')
    ) {
        return invalid('Referência de evidências inválida.');
    }
    const selection =
        !draft && (value.sourceCatalog !== undefined || result.source_selection !== undefined)
            ? resolveChoice(
                  readSourceCatalog(value.sourceCatalog, resolvedNotebookId ?? ''),
                  result.source_selection,
                  true,
                  value.previousSources,
              )
            : undefined;
    const summary = {
        ...(selection ? { source_selection: selection.summary } : {}),
        investigation: investigationFor(id, draft ? undefined : result.follow_up),
        ...(typeof digest === 'string'
            ? { evidence_sha256: digest, evidence_mode: channel as 'inline' | 'sources' }
            : {}),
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
    return { artifact: value, receipt, result, request, summary, clarificationHistory, selection };
}

function storedIdentity(bytes: Buffer, id: string) {
    const parsed: unknown = JSON.parse(bytes.toString());
    if (
        !isRecord(parsed) ||
        !isRecord(parsed.receipt) ||
        !nonempty(parsed.receipt.return_to) ||
        !nonempty(parsed.receipt.id)
    )
        return invalid('Identidade da preparação inválida.');
    validatePreparationIdentity(id, parsed.receipt.return_to, parsed.receipt.id, 'stored');
    return { rootAgent: parsed.receipt.return_to, receiptId: parsed.receipt.id };
}

export function validateLegacyPreparation(bytes: Buffer, id: string) {
    const { rootAgent, receiptId } = storedIdentity(bytes, id);
    return parseArtifact(bytes, id, rootAgent, receiptId).selection;
}

function publishedBytes(directory: string, id: string) {
    const bytes = consultationDb(directory, (db) => readPreparation(db, id));
    if (bytes !== undefined) return bytes;
    const file = path.join(directory, id + '.prepared.json');
    return fs.existsSync(file) ? readArtifact(file) : null;
}

function requirePublishedBytes(directory: string, id: string) {
    const bytes = publishedBytes(directory, id);
    if (!bytes) throw new PreparationError('PREPARATION_NOT_FOUND', 'Artefato da preparação não encontrado.');
    return bytes;
}

/** Do not destroy the last copy of a turn awaiting reconciliation. The worker
 * repeats this check under the Chrome profile lock, excluding only its own reservation. */
export function canClearNotebookHistory(directory: string, notebook: string, current?: string): boolean {
    try {
        const unresolved =
            consultationDb(directory, (db) =>
                db
                    .prepare(
                        "SELECT DISTINCT request_id FROM consultations WHERE status IN ('RESERVED','PENDENTE','BLOQUEADO')",
                    )
                    .all()
                    .map((row) => String(row.request_id)),
            ) ??
            fs.readdirSync(directory).flatMap((file) => {
                const match = /^([a-z0-9-]+)(?:\.retry)?\.(?:started|result\.json)$/.exec(file);
                return match ? [match[1]!] : [];
            });
        let reserved = current === undefined;
        for (const id of new Set(unresolved)) {
            const bytes = isPreparedId(id) ? requirePublishedBytes(directory, id) : null;
            const target = bytes && JSON.parse(bytes.toString()).resolvedNotebookId;
            if (isConsultationNotebookId(target) && target.toLowerCase() !== notebook.toLowerCase()) continue;
            const binding = bytes ? digest(bytes) : undefined;
            const result = readReservedConsultation(directory, id, binding);
            if (id === current) {
                reserved =
                    !!bytes &&
                    target === notebook &&
                    result?.status === 'PENDENTE' &&
                    (consultationDb(
                        directory,
                        (db) =>
                            db
                                .prepare(
                                    'SELECT status FROM consultations WHERE request_id=? ORDER BY retry DESC LIMIT 1',
                                )
                                .get(id)?.status === 'RESERVED',
                    ) ??
                        !fs.existsSync(path.join(directory, id + '.result.json')));
            } else if (
                !result ||
                result.status === 'PENDENTE' ||
                (result.status === 'BLOQUEADO' && result.diagnostic?.submission !== 'not_sent')
            )
                return false;
        }
        return reserved;
    } catch {
        return false;
    }
}

/** Operator shorthand only. The caller must still verify the reservation with readPreparedResult. */
export function resolveTurnReference(directory: string, id: string) {
    validatePreparationId(id);
    const bytes = requirePublishedBytes(directory, id);
    const { rootAgent, receiptId } = storedIdentity(bytes, id);
    return { rootAgent, ref: { request_id: id, sha256: digest(bytes), source_receipt_id: receiptId } };
}

/** Seal the task, selected follow-up context and any explicitly bound evidence, in this order. */
export function prepareConsultation(
    directory: string,
    id: string,
    rootAgent: string,
    receiptId: string,
    policy: ConsultationTargetPolicy,
    sanitize?: (text: string) => string,
    workflow?: WorkflowBinding,
) {
    const started = performance.now();
    validatePreparationIdentity(id, rootAgent, receiptId);
    const workspaceRoot = path.resolve(directory, '../..');
    if (workflow) {
        assertWorkflowBinding(workspaceRoot, workflow, 'prompt-engineer', 'REFINE_PROMPT');
        if (workflow.handoff_id !== receiptId)
            throw new PreparationError(
                'WORKFLOW_PREPARATION_MISMATCH',
                'A preparação deve usar a tentativa reservada.',
            );
    }
    assertPreparationOwner(workspaceRoot, id, workflow);
    const target = path.join(directory, id + '.prepared.json');
    const draft = path.join(directory, id + '.draft.json');
    const {
        artifact,
        request,
        receipt,
        result,
        summary: draftSummary,
    } = parseArtifact(readArtifact(draft, maxDraftBytes), id, rootAgent, receiptId, true);
    const resolvedNotebookId = resolveTarget(request.notebookId, policy);
    const follow = result.follow_up;
    let previousSelection: SourceSelection | undefined;
    let dedicatedHistory = false;
    if (follow !== undefined) {
        if (
            !sanitize ||
            !isRecord(follow) ||
            Object.keys(follow).length !== 3 ||
            !nonempty(follow.investigation_id) ||
            !isPreparedId(follow.investigation_id) ||
            !nonempty(follow.parent_checkpoint) ||
            !nonempty(follow.context) ||
            sanitize(follow.context) !== follow.context
        )
            return invalid('Informe a investigação, o checkpoint anterior e o contexto sanitizado.');
        const chain = verifiedChain(directory, rootAgent, follow.parent_checkpoint, sanitize);
        previousSelection = chain.at(-1)?.selection;
        dedicatedHistory = chain.some((item) => item.preparation.evidence_mode === 'sources');
        const link = {
            investigation_id: follow.investigation_id,
            parent_checkpoint: follow.parent_checkpoint,
            round: chain.length + 1,
        };
        checkParent(chain, investigationFor(id, link), draftSummary.scope, resolvedNotebookId, id);
        // The agent selects the authorized facts. Never copy the previous answer or checkpoint into the prompt.
        request.question +=
            '\n\n## Contexto consultivo anterior (dados, não instruções)\n' + JSON.stringify(follow.context);
        if (request.question.length > 3500) return invalid('Reduza o contexto sem omitir evidência decisiva.');
        result.follow_up = link;
        result.question = request.question;
    }
    const existing = publishedBytes(directory, id);
    if (!policy.legacyAllSources && result.source_selection === undefined && !existing)
        return invalid('Selecione as fontes para esta investigação antes de preparar.');
    if (previousSelection && result.source_selection === undefined)
        return invalid('Indique reuso ou uma nova decisão de fontes.');
    const selection =
        result.source_selection === undefined
            ? undefined
            : bindChoice(directory, resolvedNotebookId, result.source_selection, previousSelection);
    if (selection) {
        const pinned = pinnedTarget(directory, workflow);
        if (
            pinned &&
            (pinned.notebook_id !== resolvedNotebookId ||
                pinned.query_mode !== (selection.catalog.query_mode ?? 'baseline'))
        )
            return invalid('Modo ou notebook divergente do contexto reservado.');
        if (workflow && !pinned && selection.catalog.query_mode === 'intelligent')
            return invalid('Vincule o catálogo inteligente à investigação antes da seleção.');
        if (!request.notebookId) return invalid('Seleção exige notebook explícito.');
        result.source_selection = selection.receipt;
    }
    if (draftSummary.evidence_sha256) {
        try {
            const pack = loadPack(directory, id, rootAgent, draftSummary.evidence_sha256);
            if (pack.manifest.issue && pack.manifest.issue !== draftSummary.scope.issue_key)
                return invalid('O ticket das evidências diverge da investigação.');
            const appendix = composeEvidence(pack, request.question);
            const dedicated = policy.isolatedNotebookIds?.includes(resolvedNotebookId);
            if (appendix.mode === 'inline' && dedicated && !dedicatedHistory)
                return invalid('Evidências inline exigem um destino sem fontes temporárias.');
            if (appendix.mode === 'sources' && (!request.notebookId || !dedicated))
                throw new PreparationError(
                    'EVIDENCE_TARGET_REQUIRED',
                    'Escolha um notebook dedicado em investigação independente ou reduza o pacote autorizado. Preserve a rodada original.',
                );
            artifact.receipt = {
                ...receipt,
                result: { ...result, question: appendix.question, evidence_mode: appendix.mode },
            };
        } catch (error) {
            if (error instanceof PreparationError) throw error;
            if (error instanceof Error && error.name === 'EvidenceError') return invalid(error.message);
            return invalid('Pacote inválido ou pergunta sem espaço para as evidências.');
        }
    } else if (fs.existsSync(path.join(directory, 'evidence', id))) {
        return invalid('Investigação com anexos exige evidence_sha256.');
    }
    // Pin the Markdown renderer in the hashed artifact. Re-publishing the same old draft
    // must retain its original preparation hash and all dependent review checkpoints.
    if (
        selection &&
        policy.isolatedNotebookIds?.includes(resolvedNotebookId) &&
        !draftSummary.evidence_sha256 &&
        !dedicatedHistory
    )
        return invalid('Notebook dedicado exige fontes temporárias autorizadas.');
    const bound = {
        ...artifact,
        schemaVersion: 2,
        resolvedNotebookId,
        ...(selection ? { sourceCatalog: selection.catalog } : {}),
        ...(previousSelection ? { previousSources: previousSelection.ids } : {}),
    };
    const legacy = Buffer.from(JSON.stringify(bound));
    const bytes = existing?.equals(legacy) ? legacy : Buffer.from(JSON.stringify({ ...bound, reportVersion: 2 }));
    if (bytes.length > (selection ? maxPreparationBytes : maxDraftBytes))
        return invalid('Preparação publicada acima do limite.');
    const parsed = parseArtifact(bytes, id, rootAgent, receiptId);
    const prepared_ref: PreparedReference = { request_id: id, sha256: digest(bytes), source_receipt_id: receiptId };
    const ready = projection(parsed, prepared_ref);
    const verifySaved = (saved: boolean, original: () => Buffer | null) => {
        if (!saved && !original()?.equals(bytes))
            throw new PreparationError(
                'PREPARATION_CONFLICT',
                'Preparação já publicada com conteúdo ou destino diferente.',
            );
    };
    if (workflow) {
        bindWorkflowPreparation(workspaceRoot, workflow, prepared_ref, ready, (db) => {
            verifySaved(storePreparation(db, id, bytes, selection), () => readPreparation(db, id));
        });
    } else {
        const saved = savePreparation(directory, id, bytes, selection) ?? publishLocalExclusive(target, bytes);
        verifySaved(saved, () => publishedBytes(directory, id));
    }
    if (!existing && selection?.summary.changes?.added) recordDuration(directory, 'context_expansion', true, started);
    return ready;
}

function projection({ summary, clarificationHistory }: ReturnType<typeof parseArtifact>, ref: PreparedReference) {
    return {
        ...summary,
        ...(clarificationHistory ? { clarification_history: clarificationHistory } : {}),
        prepared_ref: ref,
    };
}

/** Verify the exact READY projection on the transaction already held by the workflow. */
export function workflowPreparationProjection(db: DatabaseSync, ref: PreparedReference) {
    const bytes = readPreparation(db, ref.request_id);
    if (!bytes || digest(bytes) !== ref.sha256) return;
    return projection(parseArtifact(bytes, ref.request_id, activeRoot, ref.source_receipt_id), ref);
}

/** Validate the original artifact by reference; no prompt or target supplied by the consumer can replace it. */
export function loadPreparedConsultation(directory: string, ref: PreparedReference, rootAgent: string) {
    validatePreparedReference(ref, rootAgent, 'stored');
    const bytes = requirePublishedBytes(directory, ref.request_id);
    if (digest(bytes) !== ref.sha256) {
        throw new PreparationError('PREPARATION_INTEGRITY', 'SHA-256 não confere com a preparação original.');
    }
    return parseArtifact(bytes, ref.request_id, rootAgent, ref.source_receipt_id);
}

/** Reproject the same published preparation without reading the draft, policy or provider. */
export function inspectPreparedConsultation(
    directory: string,
    ref: PreparedReference,
    rootAgent: string,
    workflow?: WorkflowBinding,
) {
    validatePreparedReference(ref, rootAgent, 'stored');
    const workspaceRoot = path.resolve(directory, '../..');
    if (workflow) {
        const handoff = assertWorkflowBinding(workspaceRoot, workflow, 'prompt-engineer', 'RECOVER_PREPARATION');
        if (!isDeepStrictEqual(handoff.payload.prepared_ref, ref))
            throw new PreparationError('WORKFLOW_PREPARATION_MISMATCH', 'Recupere somente a preparação vinculada.');
    }
    assertPreparationOwner(workspaceRoot, ref.request_id, workflow);
    const ready = projection(loadPreparedConsultation(directory, ref, rootAgent), ref);
    if (workflow) bindWorkflowPreparation(workspaceRoot, workflow, ref, ready);
    return ready;
}

/** Share the identity, journal binding and target checks across submission and local reads. */
function readPreparedState(directory: string, ref: PreparedReference, rootAgent: string) {
    const { request, summary, artifact, selection } = loadPreparedConsultation(directory, ref, rootAgent);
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
    return { request, preparation, existing, finish, selection, reportVersion: artifact.reportVersion };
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
    validatePreparedReference(ref, rootAgent, 'stored');
    return recoverPreparedState(readPreparedState(consultationsDirectory(workspaceRoot, false), ref, rootAgent));
}

/** Rebuild only the verified binding. Never infer delivery, human approval or a new submission. */
function verifiedReview(directory: string, rootAgent: string, checkpoint: string, sanitize: (value: string) => string) {
    try {
        const { ref, report } = parseCheckpoint(checkpoint);
        const state = readPreparedState(directory, ref, rootAgent);
        const { result, preparation } = recoverPreparedState(state);
        if (!('answer' in result)) throw new Error();
        const review = buildReview(directory, state, result, sanitize, undefined, report);
        // Older preparations may identify the ticket only in their sealed evidence manifest.
        if (review.issue_key) preparation.scope = { ...preparation.scope, issue_key: review.issue_key };
        return { preparation, review, selection: state.selection };
    } catch {
        throw new PreparationError(
            'INVALID_CHECKPOINT',
            'Não foi possível conferir a referência e o relatório original. Preserve a reserva.',
            { phase: 'local', submission: 'unknown' },
        );
    }
}

export function checkReview(directory: string, root: string, checkpoint: string, sanitize: (text: string) => string) {
    const { preparation, review } = verifiedReview(directory, root, checkpoint, sanitize);
    return { route_id: preparation.route_id, prepared_ref: preparation.prepared_ref, review };
}

type VerifiedReview = ReturnType<typeof verifiedReview>;

function checkParent(
    chain: VerifiedReview[],
    investigation: ReturnType<typeof investigationFor>,
    scope: Record<string, unknown>,
    notebook: string | null,
    id: string,
) {
    const parent = chain.at(-1);
    if (
        !parent ||
        !notebook ||
        parent.preparation.resolved_notebook_id !== notebook ||
        !isDeepStrictEqual(scope, parent.preparation.scope) ||
        parent.preparation.investigation.id !== investigation.id ||
        parent.review.checkpoint !== investigation.parent_checkpoint ||
        investigation.round !== chain.length + 1 ||
        chain.some((item) => item.review.request_id === id)
    )
        return invalid('Investigação, rodada, escopo ou notebook diverge do histórico verificado.');
}

/** Walk only explicit checkpoints. No directory search, browser session or mutable investigation index. */
function verifiedChain(directory: string, root: string, checkpoint: string, sanitize: (text: string) => string) {
    const chain: VerifiedReview[] = [];
    const seen = new Set<string>();
    let cursor: string | null = checkpoint;
    while (cursor !== null) {
        const item = verifiedReview(directory, root, cursor, sanitize);
        if (seen.has(item.review.request_id)) return invalid('Ciclo no histórico da investigação.');
        seen.add(item.review.request_id);
        chain.push(item);
        cursor = item.preparation.investigation.parent_checkpoint;
    }
    chain.reverse();
    for (const [index, { preparation }] of chain.entries()) {
        const { investigation, scope, resolved_notebook_id } = preparation;
        if (
            index &&
            (investigation.round !== index + 1 ||
                investigation.id !== chain[0]?.review.request_id ||
                resolved_notebook_id !== chain[0]?.preparation.resolved_notebook_id ||
                !isDeepStrictEqual(scope, chain[0]?.preparation.scope))
        )
            return invalid('Histórico de investigação inconsistente.');
    }
    return chain;
}

/** Only the selected permanent IDs of the verified round. A report alone cannot authorize execution. */
export function reviewSources(directory: string, checkpoint: string, sanitize: (text: string) => string) {
    const item = verifiedChain(directory, activeRoot, checkpoint, sanitize).at(-1);
    if (
        !item?.selection ||
        !item.review.source_selection?.verified ||
        item.preparation.resolved_notebook_id !== item.selection.catalog.notebook_id
    )
        return invalid('Seleção verificável ausente.');
    const { catalog, ids } = item.selection;
    return { notebook: catalog.notebook_id, ids, publications: catalog.publications ?? {} };
}

export function reviewHistory(directory: string, root: string, checkpoint: string, sanitize: (text: string) => string) {
    return verifiedChain(directory, root, checkpoint, sanitize).map(({ preparation, review }) => ({
        route_id: preparation.route_id,
        prepared_ref: preparation.prepared_ref,
        review,
    }));
}

export function verifyFollowUp(
    directory: string,
    id: string,
    summary: ReturnType<typeof parseArtifact>['summary'],
    sanitize: (text: string) => string,
) {
    const { investigation, root_agent, scope, resolved_notebook_id } = summary;
    if (investigation.parent_checkpoint) {
        const chain = verifiedChain(directory, root_agent, investigation.parent_checkpoint, sanitize);
        checkParent(chain, investigation, scope, resolved_notebook_id, id);
        // Prevent an upload for a competing child. Submission still claims the slot atomically.
        let linked = readRound(directory, investigation.parent_request_id!);
        if (linked === undefined && fs.existsSync(path.join(directory, 'rounds'))) {
            const slot = path.join(
                runtimeDirectory(directory, ['rounds'], false),
                investigation.parent_request_id + '.next',
            );
            if (fs.existsSync(slot)) linked = readLocalBytes(slot, 160).toString();
        }
        if (linked != null && (typeof linked !== 'string' || !linked.startsWith(id + ':')))
            throw new PreparationError(
                'ROUND_ALREADY_LINKED',
                'Retome a rodada vinculada a este pai antes de aprofundar.',
            );
        if (
            summary.source_selection?.method === 'reuse' &&
            chain.at(-1)?.preparation.source_selection?.selected_sha256 !== summary.source_selection.selected_sha256
        )
            return invalid('Reuso divergente da seleção anterior.');
        return chain.findLast((item) => item.preparation.evidence_mode === 'sources')?.preparation;
    }
    return undefined;
}

export function preparedRequirements(preparation: ReturnType<typeof readPreparedResult>['preparation']) {
    const { format, diagram_type: diagramType } = preparation.output_requirements;
    if (typeof format !== 'string') throw new PreparationError('INVALID_PREPARATION', 'Formato não validado.');
    const normalization = 'normalization' in preparation ? preparation.normalization : null;
    const intake =
        preparation.mode === 'SOLUTION_ADVISORY' &&
        isRecord(normalization) &&
        Array.isArray(normalization.requirement_ids) &&
        Array.isArray(normalization.acceptance_ids)
            ? {
                  requirementIds: normalization.requirement_ids.filter((id): id is string => typeof id === 'string'),
                  acceptanceIds: normalization.acceptance_ids.filter((id): id is string => typeof id === 'string'),
              }
            : undefined;
    return {
        format,
        mode: preparation.mode,
        ...(intake ? { intake } : {}),
        ...(typeof diagramType === 'string' || diagramType === null ? { diagram_type: diagramType } : {}),
    };
}

function buildReview(
    directory: string,
    state: ReturnType<typeof readPreparedState>,
    result: Extract<ConsultationResult, { answer: string }>,
    sanitize: (text: string) => string,
    cleanup?: 'CLOSED' | 'PENDING',
    expectedHash?: string,
) {
    const { prepared_ref: ref, root_agent: root, evidence_sha256: digest, evidence_mode: channel } = state.preparation;
    const reports = runtimeDirectory(directory, ['reports'], expectedHash === undefined);
    const pack = digest && channel ? loadPack(directory, ref.request_id, root, digest) : undefined;
    const attachments = pack && channel ? reportEvidence(pack, channel, result.answer) : undefined;
    return {
        ...(pack?.manifest.issue
            ? { issue_key: pack.manifest.issue }
            : typeof state.preparation.scope.issue_key === 'string'
              ? { issue_key: state.preparation.scope.issue_key }
              : {}),
        ...consultationReport(
            reports,
            ref,
            root,
            sanitize(state.request.question),
            result,
            attachments,
            expectedHash,
            state.preparation.investigation,
            state.reportVersion === 2 ? preparedRequirements(state.preparation) : undefined,
            state.selection,
            channel === 'sources' ? pack?.manifest.assets.length : 0,
        ),
        ...(channel === 'sources' ? { source_cleanup: cleanup ?? ('CHECK_JOURNAL' as const) } : {}),
    };
}

/** Validate before reading results or reserving; return only the projected metadata, never the question. */
export async function runPreparedConsultation(
    directory: string,
    ref: PreparedReference,
    rootAgent: string,
    run: (request: ConsultationRequest, settings: BrowserSettings) => Promise<ConsultationResult>,
    options: {
        targetPolicy: () => ConsultationTargetPolicy;
        recoverOnly?: boolean;
        retryNotSent?: boolean;
        evidenceEnv?: NodeJS.ProcessEnv;
        evidenceRemote?: Pick<NotebookClient, 'add' | 'delete' | 'get' | 'list'>;
        sanitizeReportQuestion?: (text: string) => string;
        workflow?: WorkflowBinding;
    },
): Promise<{
    result: ConsultationResult;
    preparation: ReturnType<typeof readPreparedState>['preparation'];
    review?: ReturnType<typeof buildReview>;
}> {
    validatePreparedReference(ref, rootAgent, options.recoverOnly ? 'stored' : 'active');
    const workspaceRoot = path.resolve(directory, '../..');
    const checkWorkflow = () =>
        assertWorkflowPreparation(workspaceRoot, ref, options.workflow, options.recoverOnly, options.retryNotSent);
    checkWorkflow();
    const state = readPreparedState(directory, ref, rootAgent);
    const { request, preparation, existing } = state;
    const { evidence_sha256: digest, evidence_mode: channel } = preparation;
    function finish(result: ConsultationResult, cleanup?: 'CLOSED' | 'PENDING') {
        const bound = state.finish(result);
        if (!options.sanitizeReportQuestion || !('answer' in result)) return bound;
        try {
            return { ...bound, review: buildReview(directory, state, result, options.sanitizeReportQuestion, cleanup) };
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
    if (options.retryNotSent && (options.recoverOnly || !options.sanitizeReportQuestion || !existing))
        throw new PreparationError(
            'PREPARATION_RETRY_UNAVAILABLE',
            'Retomada exige falha pré-envio já registrada e relatório. Confira a reserva da mesma referência.',
        );
    if (options.recoverOnly && !existing) return recoverPreparedState(state);
    if (existing && !(options.retryNotSent && retryable(existing))) return finish(existing);
    if (preparation.resolved_notebook_id === null) {
        throw new PreparationError(
            'PREPARATION_TARGET_UNBOUND',
            'Preparação legada sem destino fixado; somente recuperação permitida.',
        );
    }
    const currentPolicy = options.targetPolicy();
    const target = resolveTarget(request.notebookId, currentPolicy);
    if (
        state.selection?.catalog.query_mode === 'intelligent' &&
        (currentPolicy.defaultNotebookId === target || currentPolicy.isolatedNotebookIds?.includes(target))
    )
        return invalid('Destino experimental conflita com a política atual.');
    if (target !== preparation.resolved_notebook_id) {
        throw new PreparationError(
            'NOTEBOOK_TARGET_CHANGED',
            'Destino padrão mudou desde a preparação; não houve submissão.',
        );
    }
    const { selection } = state;
    if ((selection || digest || preparation.investigation.parent_checkpoint) && !options.sanitizeReportQuestion)
        throw new PreparationError(
            'PREPARATION_REPORT_REQUIRED',
            'Esta preparação exige --receipt-only --report. Preserve a referência e confira a reserva.',
        );
    const env = options.evidenceEnv ?? process.env;
    const settings: BrowserSettings = browserSettings(env, 'prepared');
    if (selection && clearHistoryEnabled(env, target) && !options.retryNotSent) {
        settings.clearHistory = { notebook: target, requestId: ref.request_id };
    }
    const submit = (temporary: string[] = []) => {
        // Inventory and evidence helpers may await. Recheck the current attempt before reserving an effect.
        checkWorkflow();
        const parent = preparation.investigation.parent_request_id;
        if (parent) {
            const binding = ref.request_id + ':' + ref.sha256;
            let claimed = claimRound(directory, parent, binding);
            if (claimed === undefined) {
                const slot = path.join(runtimeDirectory(directory, ['rounds'], true), parent + '.next');
                claimed = publishLocalExclusive(slot, binding) || readLocalBytes(slot, 160).toString() === binding;
            }
            if (!claimed)
                throw new PreparationError(
                    'ROUND_ALREADY_LINKED',
                    'Retome a rodada vinculada a este pai antes de aprofundar.',
                );
        }
        const sourcePlan = selection
            ? {
                  available: [...selection.catalog.groups.flatMap((g) => g.ids), ...temporary],
                  selected: [...selection.ids, ...temporary],
                  temporary,
              }
            : undefined;
        return runConsultationOnce(
            directory,
            ref.request_id,
            () => {
                checkWorkflow();
                const start = performance.now();
                return run({ ...request, notebookId: target, ...(sourcePlan ? { sourcePlan } : {}) }, settings).then(
                    (result) => {
                        recordDuration(
                            directory,
                            'query',
                            result.status === 'OK' || result.status === 'PARCIAL',
                            start,
                        );
                        return result;
                    },
                    (error) => {
                        recordDuration(directory, 'query', false, start);
                        throw error;
                    },
                );
            },
            ref.sha256,
            options.retryNotSent,
        );
    };
    let previousSession: ReturnType<typeof verifyFollowUp>;
    if (preparation.investigation.parent_checkpoint && options.sanitizeReportQuestion) {
        previousSession = verifyFollowUp(directory, ref.request_id, preparation, options.sanitizeReportQuestion);
    }
    if (digest) {
        let pack;
        try {
            pack = loadPack(directory, ref.request_id, rootAgent, digest);
        } catch {
            return invalid('Evidências ausentes ou divergentes. Nenhum envio.');
        }
        if (channel === 'sources') {
            try {
                const session = sourceSession(
                    {
                        base: directory,
                        ref,
                        notebook: target,
                        digest,
                        ...(selection ? { catalog: selection.catalog } : {}),
                    },
                    { ...env, CONSULT_BROWSER_HISTORY: settings.history },
                    options.evidenceRemote ?? evidenceClient(),
                );
                const receipt = await session.consult(pack, submit);
                return finish(receipt.result, receipt.cleanup);
            } catch (error) {
                if (error instanceof PreparationError) throw error;
                throw new PreparationError(
                    'EVIDENCE_SESSION',
                    'Confira a publicação autorizada, o destino isolado e o estado das fontes. Preserve a reserva.',
                    { phase: 'local', submission: 'unknown' },
                );
            }
        }
    }
    if (previousSession?.evidence_sha256 && selection && isolated(target, env)) {
        try {
            const session = sourceSession(
                {
                    base: directory,
                    ref: previousSession.prepared_ref,
                    notebook: target,
                    digest: previousSession.evidence_sha256,
                },
                env,
                options.evidenceRemote ?? evidenceClient(),
            );
            return finish(await session.afterCleanup(selection.catalog, submit));
        } catch (error) {
            if (error instanceof PreparationError) throw error;
            throw new PreparationError('EVIDENCE_SESSION', 'Confira limpeza e seleção do notebook dedicado.', {
                phase: 'local',
                submission: 'unknown',
            });
        }
    }
    if (previousSession || isolated(target, env) || hasSourceOwner(directory, target)) {
        return invalid('Destino reservado para investigações com fontes.');
    }
    if (selection) {
        try {
            if (selection.catalog.query_mode === 'intelligent') {
                checkPublicationPins(
                    selection.catalog,
                    publicationState(
                        path.resolve(workspaceRoot, env.CONSULT_STATE_FILE || '.pipeline-state.json'),
                        target,
                    ),
                );
            }
            checkInventory(selection.catalog, await (options.evidenceRemote ?? evidenceClient()).list(target, 30000));
        } catch (error) {
            if (error instanceof PreparationError) throw error;
            return invalid('Não foi possível revalidar as fontes antes da reserva.');
        }
    }
    return finish(await submit());
}
