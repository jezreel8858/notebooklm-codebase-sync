import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isRecord } from '../src/shared/validation.ts';
import { blocked, parseRequest } from './consultation-client.ts';
import type { ConsultationResult } from './consultation-client.ts';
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
const modes = new Set([
    'INCIDENT_DIAGNOSIS',
    'FLOW_TRACING',
    'IMPACT_ANALYSIS',
    'BUSINESS_RULES',
    'DATA_LINEAGE',
    'INTEGRATION_ANALYSIS',
    'ARCHITECTURE_ANALYSIS',
    'CODE_LOCATION',
    'SOLUTION_ADVISORY',
    'GENERAL_SUPPORT',
]);

export class PreparationError extends Error {
    readonly code: string;

    constructor(code: string, message: string) {
        super(message);
        this.code = code;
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

function invalid(message: string): never {
    throw new PreparationError('INVALID_PREPARATION', message);
}

export function isPreparedId(id: string): boolean {
    return preparedIdPattern.test(id);
}

function validateIdentity(id: string, root: string, receiptId: string): void {
    if (!isPreparedId(id) || !receiptIdPattern.test(receiptId) || !['agent-root', 'lt-root'].includes(root)) {
        invalid('Identificador da preparação, raiz ou recibo de origem inválido.');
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
export function consultationsDirectory(root: string, create = true): string {
    let current = fs.realpathSync(root);
    for (const component of ['.pipeline-runtime', 'consultations']) {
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

function parseArtifact(bytes: Buffer, id: string, root: string, receiptId: string) {
    let value: unknown;
    try {
        value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
    } catch {
        return invalid('Preparação deve ser JSON UTF-8 válido.');
    }
    if (
        !isRecord(value) ||
        value.schemaVersion !== 1 ||
        value.requestId !== id ||
        Object.keys(value).some((key) => !['schemaVersion', 'requestId', 'receipt', 'timeoutSeconds'].includes(key))
    ) {
        return invalid('Schema ou identidade do artefato incompatível.');
    }
    const receipt = value.receipt;
    if (
        !isRecord(receipt) ||
        receipt.id !== receiptId ||
        receipt.agent !== 'prompt-engineer' ||
        receipt.return_to !== root ||
        receipt.task !== 'REFINE_PROMPT' ||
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
        typeof mode !== 'string' ||
        !modes.has(mode) ||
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
        route_id: route,
        workflow,
        mode,
        refinement_round: round,
        notebook_id: notebookId,
        objective: result.objective,
        scope,
        output_requirements: requirements,
        assumptions: result.assumptions,
        limitations: result.limitations,
        ...(lt ? { normalization } : {}),
    };
    return { request, summary };
}

/** Publish the exact validated draft bytes, exclusively; identical preparation retries return the same reference. */
export function prepareConsultation(directory: string, id: string, root: string, receiptId: string) {
    validateIdentity(id, root, receiptId);
    const target = path.join(directory, id + '.prepared.json');
    const draft = path.join(directory, id + '.draft.json');
    const bytes = readArtifact(draft);
    const { summary } = parseArtifact(bytes, id, root, receiptId);
    if (!publishLocalExclusive(target, bytes) && !readArtifact(target).equals(bytes)) {
        throw new PreparationError('PREPARATION_CONFLICT', 'Preparação já publicada com conteúdo diferente.');
    }
    const prepared_ref: PreparedReference = { request_id: id, sha256: digest(bytes), source_receipt_id: receiptId };
    return { ...summary, prepared_ref };
}

/** Validate the original artifact by reference; no prompt or target supplied by the consumer can replace it. */
export function loadPreparedConsultation(directory: string, ref: PreparedReference, root: string) {
    validateIdentity(ref.request_id, root, ref.source_receipt_id);
    if (!digestPattern.test(ref.sha256)) return invalid('SHA-256 da preparação inválido.');
    const bytes = readArtifact(path.join(directory, ref.request_id + '.prepared.json'));
    if (digest(bytes) !== ref.sha256) {
        throw new PreparationError('PREPARATION_INTEGRITY', 'SHA-256 não confere com a preparação original.');
    }
    return parseArtifact(bytes, ref.request_id, root, ref.source_receipt_id);
}

/** Verify before reservation or external work, and bind every replay to the published artifact hash. */
export async function runPreparedConsultation(
    directory: string,
    ref: PreparedReference,
    root: string,
    run: (request: PreparedRequest) => Promise<ConsultationResult>,
    recoverOnly = false,
): Promise<ConsultationResult> {
    const { request } = loadPreparedConsultation(directory, ref, root);
    if (recoverOnly) {
        return (
            readReservedConsultation(directory, ref.request_id, ref.sha256) ??
            blocked('PREPARATION_NOT_SUBMITTED', 'Preparação sem reserva; recuperação não submete consultas.')
        );
    }
    return runConsultationOnce(directory, ref.request_id, () => run(request), ref.sha256);
}
