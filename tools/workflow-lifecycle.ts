import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { stringify } from 'yaml';
import { isDeepStrictEqual } from 'node:util';
import { transaction, withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import { isRecord } from '../src/shared/validation.ts';
import { tasks, validHandoff, receiptIdPattern, digestPattern, pendingAnswers } from './agent-communication.ts';
import {
    discoveryInputs,
    discoveryScope,
    workflow,
    routingView,
    publicationBinding,
    publicationKeys,
} from './workflow-rules.ts';
import { workflowContractHash, WorkflowContractChanged } from './workflow-contract-version.ts';
import { applyUpgrade, upgradeOffer } from './workflow-upgrades.ts';
import {
    context,
    HistoryError,
    historyAction,
    review,
    snapshot,
    storeReceipt,
    type Check,
    type Fields,
} from './workflow-history.ts';
import { parseJournalResult, retryable } from './consultation-journal.ts';
import { workflowPreparationProjection, type PreparedReference } from './consultation-preparation.ts';
import { preparationInScope } from './workflow-binding.ts';
import { CONSULTATION_MAX_RESULT_BYTES } from './consultation-output.ts';

const uuid = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/;
const limit = 128 * 1024;
const identifier = { type: 'string', pattern: uuid.source };
const handoffId = { type: 'string', pattern: receiptIdPattern.source };
const refProperties = { workflow_id: identifier, handoff_id: handoffId };
const active = "status IN ('RESERVED','RESULT_READY','UNCERTAIN')";

function schema(required: string[], properties: Fields) {
    return { type: 'object', required, additionalProperties: false, properties };
}

export const lifecycleTools = [
    {
        name: 'prepare_workflow',
        description:
            'Antes de delegar ao router, use start com start_key UUID e payload.request original sanitizado. Só despache com can_dispatch=true e dispatch.context_ref. next usa a sequência persistida. Reconcile conserva efeitos incertos. Em WORKFLOW_CONTRACT_CHANGED use resume_workflow e somente o upgrade indicado.',
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        inputSchema: schema(['operation'], {
            operation: { type: 'string', enum: ['start', 'next', 'reconcile', 'upgrade'] },
            from_sha256: { type: 'string', pattern: digestPattern.source },
            to_sha256: { type: 'string', pattern: digestPattern.source },
            start_key: identifier,
            ...refProperties,
            revision: { type: 'integer', minimum: 0 },
            payload: {
                type: 'object',
                description:
                    'Em start, request é obrigatório. Em next sem novos dados, omita payload. O serviço usa a triagem salva. Não inclua histórico bruto, segredos ou anexos brutos.',
                properties: { request: { type: 'string', minLength: 1, description: 'Pedido original sanitizado.' } },
            },
            task: { type: 'string' },
            input_refs: { type: 'array', maxItems: 8, items: handoffId },
            resolution: { type: 'string', maxLength: 1600 },
            disposition: { type: 'string', enum: ['unknown', 'not_run'] },
            evidence: { type: 'string', maxLength: 1600 },
        }),
    },
    {
        name: 'read_workflow_context',
        description:
            'Lê somente o pacote da tentativa identificada. agent é correlação, não autenticação do host. Esta leitura nunca autoriza despacho.',
        annotations: { readOnlyHint: true, openWorldHint: false },
        inputSchema: schema(['workflow_id', 'handoff_id', 'agent'], {
            ...refProperties,
            agent: { type: 'string', enum: ['agent-root', ...Object.keys(tasks)] },
        }),
    },
    {
        name: 'submit_workflow_result',
        description:
            'Valida e conserva o receipt sanitizado da tentativa. Devolve result_ref compacto; somente a raiz conclui a etapa com record_workflow.',
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true },
        inputSchema: schema(['workflow_id', 'handoff_id', 'receipt'], {
            ...refProperties,
            receipt: schema(['id', 'agent', 'return_to', 'task', 'outcome', 'result'], {
                id: handoffId,
                agent: { type: 'string' },
                return_to: { type: 'string' },
                task: { type: 'string' },
                outcome: { type: 'string', enum: ['completed', 'partial', 'blocked', 'failed', 'pending'] },
                result: { type: ['object', 'null'] },
                diagnostic: { type: 'object' },
            }),
            summary: { type: 'string', maxLength: 1600, description: 'Resumo opcional fora de receipt.' },
        }),
    },
];

class LifecycleError extends Error {}
class DiscoveryConflict extends LifecycleError {
    field: string;
    constructor(field: string) {
        super('WORKFLOW_SCOPE');
        this.field = 'payload.' + field;
    }
}
function ensure(value: unknown, code: string): asserts value {
    if (!value) throw new LifecycleError(code);
}
function keys(input: Fields, allowed: string[]) {
    ensure(
        Object.keys(input).every((key) => allowed.includes(key)),
        'WORKFLOW_INPUT',
    );
}
function text(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0 && value.length <= 1600;
}
function revision(value: unknown): asserts value is number {
    ensure(Number.isSafeInteger(value) && Number(value) >= 0, 'WORKFLOW_REVISION');
}
function id(value: unknown): asserts value is string {
    ensure(typeof value === 'string' && uuid.test(value), 'WORKFLOW_ID');
}
function canonical(value: unknown): string {
    const normalized = JSON.stringify(value, (_, item: unknown) =>
        isRecord(item)
            ? Object.fromEntries(
                  Object.keys(item)
                      .sort()
                      .map((key) => [key, item[key]]),
              )
            : item,
    );
    ensure(typeof normalized === 'string' && Buffer.byteLength(normalized) <= limit, 'WORKFLOW_CONTEXT_LIMIT');
    return normalized;
}
function hash(value: unknown) {
    return createHash('sha256').update(canonical(value)).digest('hex');
}
function object(value: unknown): Fields {
    ensure(typeof value === 'string' && Buffer.byteLength(value) <= limit, 'WORKFLOW_CONTEXT_INVALID');
    const result: unknown = JSON.parse(value);
    ensure(isRecord(result), 'WORKFLOW_CONTEXT_INVALID');
    return result;
}
function run(db: DatabaseSync, workflowId: string) {
    const row = db.prepare('SELECT contract_sha256,intake,start_key FROM investigations WHERE id=?').get(workflowId);
    ensure(row && typeof row.contract_sha256 === 'string', 'WORKFLOW_NOT_DURABLE');
    return { intake: row.intake, contract_sha256: row.contract_sha256 };
}
function sameContract(db: DatabaseSync, workflowId: string) {
    ensure(run(db, workflowId).contract_sha256 === workflowContractHash(), 'WORKFLOW_CONTRACT_CHANGED');
}
function attempt(db: DatabaseSync, workflowId: string, handoff: unknown) {
    ensure(typeof handoff === 'string' && receiptIdPattern.test(handoff), 'WORKFLOW_ATTEMPT');
    const row = db
        .prepare('SELECT * FROM workflow_attempts WHERE workflow_id=? AND handoff_id=?')
        .get(workflowId, handoff);
    ensure(row, 'WORKFLOW_ATTEMPT');
    const envelope = object(row.handoff);
    ensure(
        validHandoff(envelope) &&
            envelope.id === handoff &&
            envelope.to === row.agent &&
            envelope.task === row.task &&
            hash(envelope) === row.handoff_sha256,
        'WORKFLOW_CONTEXT_INVALID',
    );
    if (row.receipt !== null) ensure(hash(object(row.receipt)) === row.receipt_sha256, 'WORKFLOW_RESULT_INVALID');
    return { row, handoff: envelope };
}
function reference(workflowId: string, row: Fields) {
    return row.receipt_sha256
        ? { workflow_id: workflowId, handoff_id: row.handoff_id, sha256: row.receipt_sha256 }
        : undefined;
}
function attention(receipt: Fields, workflowId: string) {
    const result = isRecord(receipt.result) ? receipt.result : {};
    const fields = Object.fromEntries(
        ['question', 'missing', 'clarification', 'review', 'status', 'readiness']
            .filter((key) => result[key] !== undefined)
            .map((key) => [key, result[key]]),
    );
    // Point to the producer's observation without copying untrusted text into the index.
    if (receipt.diagnostic)
        fields.diagnostic_ref = { workflow_id: workflowId, handoff_id: receipt.id, agent: 'agent-root' };
    if (
        receipt.task === 'RECOVER_CONSULTATION' &&
        result.status === 'BLOQUEADO' &&
        result.provider === 'browser' &&
        String(result.code).startsWith('BROWSER_TURN_')
    )
        fields.next_step =
            'Se o operador já confirmou o histórico via recover-turn, use next para RECOVER_CONSULTATION. Caso contrário, oriente a conferência interativa em PFduravel. Não reenvie.';
    return fields;
}
function compact(db: DatabaseSync, workflowId: string) {
    const state = snapshot(db, workflowId);
    ensure(state, 'WORKFLOW_NOT_FOUND');
    const { accepted_stages: stages, ...rest } = state;
    const pending = db
        .prepare(
            'SELECT handoff_id,agent,task,status,revision,receipt_sha256,summary FROM workflow_attempts WHERE workflow_id=? AND ' +
                active,
        )
        .get(workflowId);
    const latest = db
        .prepare(
            'SELECT handoff_id,agent,task,status,receipt_sha256,receipt,summary FROM workflow_attempts WHERE workflow_id=? AND receipt IS NOT NULL ORDER BY revision DESC,rowid DESC LIMIT 1',
        )
        .get(workflowId);
    const last = pending?.receipt_sha256 ? pending : latest;
    const preparation = state.prepared_ref ?? publishedPreparation(db, workflowId);
    return {
        ...rest,
        ...(preparation && { prepared_ref: preparation }),
        route_id: state.route_id || null,
        delivery_mode: state.delivery_mode || null,
        completed_stages: stages.length,
        contract_sha256: run(db, workflowId).contract_sha256,
        ...(pending && { pending_attempt: pending }),
        ...(last && { result_ref: reference(workflowId, last), summary: last.summary }),
        ...(latest?.receipt && { attention: attention(object(latest.receipt), workflowId) }),
    };
}
function currentRevision(db: DatabaseSync, workflowId: string, expected: unknown) {
    revision(expected);
    const state = snapshot(db, workflowId);
    ensure(state && state.revision === expected, 'WORKFLOW_REVISION');
    return state;
}

function compatibleRelease(history: ReturnType<typeof compact>) {
    if (history.status === 'END') return;
    return upgradeOffer(history.workflow_id, Number(history.revision), history.contract_sha256);
}

function upgrade(db: DatabaseSync, workflowId: string, args: Fields) {
    keys(args, ['operation', 'workflow_id', 'revision', 'from_sha256', 'to_sha256']);
    currentRevision(db, workflowId, args.revision);
    const offer = compatibleRelease(compact(db, workflowId));
    ensure(
        offer && args.from_sha256 === offer.from_sha256 && args.to_sha256 === offer.to_sha256,
        'WORKFLOW_UPGRADE_UNAVAILABLE',
    );
    applyUpgrade(db, offer);
    return { decision: 'UPGRADED', history: compact(db, workflowId), can_dispatch: false };
}
function ready(db: DatabaseSync, workflowId: string, row: Fields) {
    return {
        decision: 'PREPARED',
        history: compact(db, workflowId),
        can_dispatch: true,
        dispatch: {
            agent: row.agent,
            task: row.task,
            context_ref: { workflow_id: workflowId, handoff_id: row.handoff_id, agent: row.agent },
        },
    };
}
function inputs(db: DatabaseSync, workflowId: string, ids: unknown) {
    ensure(Array.isArray(ids) && ids.length <= 8 && new Set(ids).size === ids.length, 'WORKFLOW_INPUT_REFS');
    return ids.map((item) => {
        const { row } = attempt(db, workflowId, item);
        ensure(
            row.status === 'COMPLETED' &&
                row.receipt &&
                db
                    .prepare('SELECT 1 FROM agent_receipts WHERE workflow_id=? AND handoff_id=?')
                    .get(workflowId, String(item)),
            'WORKFLOW_INPUT_REFS',
        );
        return { handoff_id: item, receipt: object(row.receipt) };
    });
}
function reserve(
    db: DatabaseSync,
    workflowId: string,
    agent: string,
    task: string,
    payload: Fields,
    inputRefs: string[],
    check: Check,
) {
    const state = snapshot(db, workflowId)!;
    ensure(
        !db.prepare('SELECT 1 FROM workflow_attempts WHERE workflow_id=? AND ' + active).get(workflowId),
        'WORKFLOW_ATTEMPT_ACTIVE',
    );
    const count = Number(db.prepare('SELECT count(*) n FROM workflow_attempts WHERE workflow_id=?').get(workflowId)?.n);
    const handoff_id = `T1-${state.accepted_stages.length + 1}-${count + 1}`;
    const handoff = { id: handoff_id, from: 'agent-root', to: agent, task, payload };
    ensure(validHandoff(handoff), 'WORKFLOW_HANDOFF');
    ensure(
        check({ operation: 'validate_handoff', handoff, ...context(state) }).decision === 'HANDOFF',
        'WORKFLOW_HANDOFF',
    );
    // Bound the complete recoverable packet before publishing a reservation.
    canonical({ intake: object(run(db, workflowId).intake), handoff, inputs: inputs(db, workflowId, inputRefs) });
    const next = Number(state.revision) + 1;
    const now = Date.now();
    db.prepare(
        `INSERT INTO workflow_attempts
        (workflow_id,handoff_id,revision,agent,task,handoff,handoff_sha256,inputs,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,'RESERVED',?,?)`,
    ).run(
        workflowId,
        handoff_id,
        next,
        agent,
        task,
        canonical(handoff),
        hash(handoff),
        JSON.stringify(inputRefs),
        now,
        now,
    );
    db.prepare('UPDATE investigations SET revision=?,updated_at=? WHERE id=? AND revision=?').run(
        next,
        now,
        workflowId,
        state.revision!,
    );
    return ready(db, workflowId, { handoff_id, agent, task });
}
function start(db: DatabaseSync, args: Fields, check: Check) {
    keys(args, ['operation', 'start_key', 'payload']);
    id(args.start_key);
    if (!isRecord(args.payload) || typeof args.payload.request !== 'string' || !args.payload.request.trim())
        return {
            decision: 'INVALID_WORKFLOW',
            workflow_error: 'WORKFLOW_INTAKE',
            field: 'payload.request',
            next_step:
                'Envie start com o mesmo start_key e payload.request contendo o pedido original sanitizado. Objetivo, fontes e modalidade não substituem o pedido. Aguarde a reserva antes de delegar.',
            can_dispatch: false,
        };
    const intake = canonical(args.payload);
    const previous = db.prepare('SELECT id,intake FROM investigations WHERE start_key=?').get(args.start_key);
    if (previous) {
        ensure(previous.intake === intake, 'WORKFLOW_START_CONFLICT');
        return { decision: 'REPLAYED', history: compact(db, String(previous.id)), can_dispatch: false, replayed: true };
    }
    const workflowId = randomUUID();
    db.prepare(
        `INSERT INTO investigations(id,route_id,delivery_mode,revision,status,updated_at,contract_sha256,start_key,intake)
        VALUES(?,'','',0,'agent-router',?,?,?,?)`,
    ).run(workflowId, Date.now(), workflowContractHash(), args.start_key, intake);
    return reserve(db, workflowId, 'agent-router', 'CLASSIFY_INTENT', args.payload, [], check);
}
function defaultTask(agent: string, state: NonNullable<ReturnType<typeof snapshot>>) {
    if (agent === 'prompt-engineer')
        return state.route_id === 'NOTEBOOK_CATALOG'
            ? 'SELECT_CONTEXT'
            : state.status === 'RECOVER_ONLY'
              ? 'RECOVER_PREPARATION'
              : 'REFINE_PROMPT';
    if (agent === 'notebooklm-consultant') return state.status === 'RECOVER_ONLY' ? 'RECOVER_CONSULTATION' : 'CONSULT';
    if (agent === 'jira-publisher')
        return state.status === 'RECONCILE_ONLY'
            ? 'RECONCILE_PUBLICATION'
            : state.status === 'WAIT_FOR_AUTHORIZATION'
              ? 'APPLY'
              : 'PREPARE';
    if (agent === 'code-implementer')
        return state.status === 'RECONCILE_ONLY'
            ? 'RECONCILE_PR'
            : state.route_id === 'PULL_REQUEST'
              ? 'PUBLISH_PR'
              : state.route_id === 'IMPLEMENTATION_FIX'
                ? 'FIX_IMPLEMENTATION'
                : 'IMPLEMENT';
    return tasks[agent as keyof typeof tasks]?.[0];
}
function routeResult(db: DatabaseSync, workflowId: string) {
    const row = db
        .prepare(
            `SELECT a.handoff_id FROM workflow_attempts a
        JOIN workflow_steps s USING(workflow_id,handoff_id)
        WHERE a.workflow_id=? AND s.position=0 AND a.agent='agent-router'`,
        )
        .get(workflowId);
    if (!row) return {};
    const { handoff, row: accepted } = attempt(db, workflowId, row.handoff_id);
    const result = object(accepted.receipt).result;
    ensure(isRecord(result), 'WORKFLOW_SCOPE');
    const projected = routingView(handoff.payload, result, 'agent-router');
    ensure(isRecord(projected) && isRecord(projected.scope), 'WORKFLOW_SCOPE');
    if (workflow(projected.route_id, projected.delivery_mode)?.stages.includes('source-discovery')) {
        const { issue_key } = discoveryScope(projected.scope);
        if (issue_key) projected.scope = { ...projected.scope, issue_key };
    }
    return projected;
}

/** Reopening CONSULT requires the accepted recovery and the journal in this same transaction. */
function confirmConsultationResume(db: DatabaseSync, state: NonNullable<ReturnType<typeof snapshot>>, retry: boolean) {
    ensure(
        state.last?.agent === 'notebooklm-consultant' && state.last.task === 'RECOVER_CONSULTATION',
        'WORKFLOW_RECOVERY_REQUIRED',
    );
    ensure(isRecord(state.prepared_ref), 'WORKFLOW_PREPARATION_REQUIRED');
    const ref = state.prepared_ref;
    const { row, handoff } = attempt(db, state.workflow_id, state.last.handoff_id);
    ensure(
        row.status === 'COMPLETED' && row.receipt && isDeepStrictEqual(handoff.payload.prepared_ref, ref),
        'WORKFLOW_RECOVERY_REQUIRED',
    );
    const receipt = object(row.receipt);
    const result = receipt.result;
    ensure(
        isRecord(result) &&
            result.status === 'BLOQUEADO' &&
            result.request_id === ref.request_id &&
            result.sha256 === ref.sha256 &&
            result.source_receipt_id === ref.source_receipt_id,
        'WORKFLOW_RECOVERY_REQUIRED',
    );
    const journal = db
        .prepare('SELECT retry,marker,status,result FROM consultations WHERE request_id=?')
        .all(String(ref.request_id));
    if (!journal.length) {
        ensure(
            !retry &&
                result.code === 'PREPARATION_NOT_SUBMITTED' &&
                isRecord(receipt.diagnostic) &&
                typeof receipt.diagnostic.observed === 'string' &&
                receipt.diagnostic.observed.startsWith('phase=journal submission=not_sent\n'),
            'WORKFLOW_RECOVERY_REQUIRED',
        );
        return;
    }
    const original = journal[0];
    ensure(
        retry &&
            journal.length === 1 &&
            original?.retry === 0 &&
            original.marker === `RESERVED\n${String(ref.sha256)}\n` &&
            original.status === 'BLOQUEADO' &&
            typeof original.result === 'string' &&
            Buffer.byteLength(original.result) <= CONSULTATION_MAX_RESULT_BYTES,
        'WORKFLOW_RETRY_UNAVAILABLE',
    );
    const observed = parseJournalResult(JSON.parse(original.result));
    ensure(retryable(observed) && 'code' in observed && result.code === observed.code, 'WORKFLOW_RETRY_UNAVAILABLE');
}

function publicationPayload(
    db: DatabaseSync,
    state: NonNullable<ReturnType<typeof snapshot>>,
    routed: Fields,
    task: string,
    payload: Fields,
    resolution: unknown,
): Fields {
    const workflowId = state.workflow_id;
    const intake = object(run(db, workflowId).intake);
    const binding = publicationBinding(intake, routed, payload);
    ensure(binding, 'WORKFLOW_PREVIEW_CHANGED');
    if (task === 'AUTHOR_DELIVERABLE') return { ...payload, ...binding };

    const previous =
        task === 'PREPARE'
            ? db
                  .prepare(
                      `SELECT r.handoff_id FROM agent_receipts r JOIN workflow_steps s USING(workflow_id,handoff_id)
                       WHERE r.workflow_id=? AND r.agent='docs-engineer' ORDER BY s.position DESC LIMIT 1`,
                  )
                  .get(workflowId)
            : state.last;
    ensure(previous, 'WORKFLOW_PREVIEW_REQUIRED');
    const { row, handoff } = attempt(db, workflowId, previous.handoff_id);
    const result = object(row.receipt).result;
    const original = handoff.payload;
    if (task === 'PREPARE') {
        ensure(isRecord(result), 'WORKFLOW_PREVIEW_REQUIRED');
        const create = state.delivery_mode === 'JIRA_CREATE';
        const fields = create ? result.items : result.fields;
        const target = create && Array.isArray(fields) && isRecord(fields[0]) ? fields[0].project : result.target;
        const proposal = publicationBinding(binding, original, result, { target });
        ensure(proposal && text(target), 'WORKFLOW_PREVIEW_CHANGED');
        ensure(!('fields' in payload) || isDeepStrictEqual(payload.fields, fields), 'WORKFLOW_PREVIEW_CHANGED');
        return { ...payload, ...proposal, fields };
    }

    // Keep the complete preview as evidence. Only declared publication fields enter the handoff.
    let preview: Fields;
    if (task === 'APPLY') {
        ensure(handoff.task === 'PREPARE' && isRecord(result), 'WORKFLOW_PREVIEW_REQUIRED');
        const { status: _, ...details } = result;
        const prepared = publicationBinding(original, result);
        ensure(prepared, 'WORKFLOW_PREVIEW_CHANGED');
        preview = { ...details, ...prepared };
    } else {
        ensure(task === 'RECONCILE_PUBLICATION' && isRecord(original.preview), 'WORKFLOW_PREVIEW_REQUIRED');
        preview = original.preview;
    }
    const pinned = publicationBinding(preview);
    ensure(pinned && isDeepStrictEqual(publicationBinding(preview, binding), pinned), 'WORKFLOW_PREVIEW_CHANGED');
    ensure(!('preview' in payload) || isDeepStrictEqual(payload.preview, preview), 'WORKFLOW_PREVIEW_CHANGED');
    for (const field of ['operation', 'fields', 'baseline', 'proposed_fields']) {
        ensure(!(field in payload) || isDeepStrictEqual(payload[field], preview[field]), 'WORKFLOW_PREVIEW_CHANGED');
        if (field in preview) pinned[field] = preview[field];
    }
    if (task === 'APPLY') {
        ensure(!('read_back' in payload || 'keys' in payload), 'WORKFLOW_PREVIEW_CHANGED');
        ensure(
            !('key' in payload) || (preview.operation === 'UPDATE' && payload.key === preview.target),
            'WORKFLOW_PREVIEW_CHANGED',
        );
    }
    const next: Fields = { ...payload, ...pinned, preview };
    if (task === 'RECONCILE_PUBLICATION') {
        const known = publicationKeys(original, isRecord(result) ? result : {});
        ensure(known, 'WORKFLOW_RECONCILE');
        const keys = publicationKeys({ ...pinned, keys: known }, payload);
        ensure(keys && !('read_back' in payload), 'WORKFLOW_PREVIEW_CHANGED');
        if (!isDeepStrictEqual(known, keys)) ensure(text(resolution), 'WORKFLOW_RESOLUTION_REQUIRED');
        next.keys = keys;
        if (keys.length === 1 && keys[0]) next.key = keys[0];
    }
    return next;
}

function resumeAnswer(db: DatabaseSync, workflowId: string, last: unknown, supplied: Fields): Fields {
    const { row, handoff } = attempt(db, workflowId, last);
    const result = object(row.receipt).result;
    ensure(
        isRecord(result) &&
            row.agent === 'prompt-engineer' &&
            (!('handoff_id' in supplied) || supplied.handoff_id === handoff.id),
        'WORKFLOW_ANSWER_REQUIRED',
    );
    const prior = pendingAnswers(handoff, result);
    ensure(prior, 'WORKFLOW_ANSWER_REQUIRED');
    if (result.status === 'NEEDS_SELECTION') {
        ensure(
            text(supplied.user_answer) &&
                supplied.catalog_sha256 === result.catalog_sha256 &&
                (!('selection_type' in supplied) || supplied.selection_type === result.selection_type),
            'WORKFLOW_ANSWER_REQUIRED',
        );
        ensure(
            !('clarification_history' in supplied) || isDeepStrictEqual(supplied.clarification_history, prior),
            'WORKFLOW_ANSWER_REQUIRED',
        );
        ensure(
            !('refinement_round' in supplied) || supplied.refinement_round === prior.length + 1,
            'WORKFLOW_ANSWER_REQUIRED',
        );
        return prior.length
            ? { ...supplied, clarification_history: prior, refinement_round: prior.length + 1 }
            : supplied;
    }
    ensure(result.status === 'NEEDS_CLARIFICATION' && isRecord(result.clarification), 'WORKFLOW_ANSWER_REQUIRED');
    const history = supplied.clarification_history;
    const entry: unknown = Array.isArray(history) ? history.at(-1) : undefined;
    const answer = 'user_answer' in supplied ? supplied.user_answer : isRecord(entry) && entry.answer;
    ensure(text(answer), 'WORKFLOW_ANSWER_REQUIRED');
    const clarification_history = [
        ...prior,
        { handoff_id: handoff.id, channel: 'root_chat', question: result.clarification.question, answer },
    ];
    const refinement_round = clarification_history.length + 1;
    ensure(
        (history === undefined || isDeepStrictEqual(history, clarification_history)) &&
            (supplied.refinement_round === undefined || supplied.refinement_round === refinement_round),
        'WORKFLOW_ANSWER_REQUIRED',
    );
    return { ...supplied, clarification_history, refinement_round };
}

/** The prompt contract starts at round one. A retry after STOP must not reset prior answers. */
function refinementPayload(db: DatabaseSync, state: NonNullable<ReturnType<typeof snapshot>>, payload: Fields) {
    const request = object(run(db, state.workflow_id).intake).request;
    ensure(!('request' in payload) || payload.request === request, 'WORKFLOW_SCOPE');
    let history: unknown[] = [];
    if (state.status === 'WAIT_FOR_ANSWER') {
        // resumeAnswer has already checked the prefix, catalog and originating question.
        history = (payload.clarification_history ?? []) as unknown[];
    } else if (state.last?.task === 'REFINE_PROMPT') {
        const { row, handoff } = attempt(db, state.workflow_id, state.last.handoff_id);
        const result = object(row.receipt).result;
        const prior = pendingAnswers(handoff, isRecord(result) ? result : {});
        ensure(prior, 'WORKFLOW_ANSWER_REQUIRED');
        history = prior;
    }
    ensure(
        (!('clarification_history' in payload) || isDeepStrictEqual(payload.clarification_history, history)) &&
            (!('refinement_round' in payload) || payload.refinement_round === history.length + 1),
        'WORKFLOW_ANSWER_REQUIRED',
    );
    // An abbreviated triage may omit unknowns. READY needs explicit nulls and empty lists.
    const scope = { repositories: [], revision: null, environment: null, ...(payload.scope as Fields) };
    const output_requirements = {
        format: null,
        diagram_type: null,
        requirements: [],
        ...(payload.output_requirements as Fields),
    };
    return {
        ...payload,
        request,
        scope,
        output_requirements,
        clarification_history: history,
        refinement_round: history.length + 1,
    };
}

/** A retry may follow a failed review. Bind to the accepted implementation, not the last attempt. */
function bindCodeStage(db: DatabaseSync, workflowId: string, task: string, payload: Fields) {
    const implementing = task === 'IMPLEMENT';
    const prior = db
        .prepare(
            `SELECT s.handoff_id FROM workflow_steps s JOIN agent_receipts r USING(workflow_id,handoff_id)
         WHERE s.workflow_id=? AND r.agent=? ORDER BY s.position DESC LIMIT 1`,
        )
        .get(workflowId, implementing ? 'lt-code-validator' : 'code-implementer');
    ensure(prior, 'WORKFLOW_INPUT_REFS');
    const { row } = attempt(db, workflowId, prior.handoff_id);
    const proof = object(row.receipt).result;
    ensure(isRecord(proof), 'WORKFLOW_INPUT_REFS');
    const fields = implementing
        ? ['plan_sha256']
        : ['plan_sha256', 'revision_sha256', 'repositories', 'tests_passed', 'test_runs'];
    for (const field of fields) {
        ensure(!(field in payload) || isDeepStrictEqual(payload[field], proof[field]), 'WORKFLOW_SCOPE');
        payload[field] = proof[field];
    }
}

function stagePayload(agent: string, base: Fields, routed: Fields, supplied: Fields): Fields {
    if (agent === 'source-discovery') {
        const discovery = discoveryInputs(base, supplied);
        if (typeof discovery === 'string') throw new DiscoveryConflict(discovery);
        return discovery;
    }
    for (const field of ['route_id', 'delivery_mode', 'workflow'])
        ensure(!(field in supplied) || supplied[field] === base[field], 'WORKFLOW_SCOPE');
    for (const field of agent === 'agent-router' ? Object.keys(base) : ['objective', 'output_requirements'])
        ensure(
            !(field in supplied) || base[field] === undefined || isDeepStrictEqual(supplied[field], base[field]),
            'WORKFLOW_SCOPE',
        );
    ensure(!('scope' in supplied) || isRecord(supplied.scope), 'WORKFLOW_SCOPE');
    const payload: Fields = { ...base, ...supplied };
    if (isRecord(routed.scope) && isRecord(supplied.scope)) {
        for (const [key, value] of Object.entries(routed.scope))
            ensure(
                value == null || !(key in supplied.scope) || isDeepStrictEqual(value, supplied.scope[key]),
                'WORKFLOW_SCOPE',
            );
        payload.scope = { ...routed.scope, ...supplied.scope };
    }
    return payload;
}

function next(db: DatabaseSync, workflowId: string, args: Fields, check: Check) {
    keys(args, ['operation', 'workflow_id', 'revision', 'payload', 'task', 'input_refs', 'resolution']);
    sameContract(db, workflowId);
    const state = currentRevision(db, workflowId, args.revision);
    ensure(!['END', 'AWAITING_USER_DECISION'].includes(String(state.status)), 'WORKFLOW_WAITING');
    const agent = state.route_id
        ? check({ operation: 'evaluate_transition', ...context(state) }).decision
        : 'agent-router';
    ensure(Object.hasOwn(tasks, agent), 'WORKFLOW_WAITING');
    const published = agent === 'prompt-engineer' && publishedPreparation(db, workflowId);
    const expected = published ? 'RECOVER_PREPARATION' : defaultTask(agent, state);
    const task = args.task ?? expected;
    const resumedConsultation =
        agent === 'notebooklm-consultant' && state.status === 'RECOVER_ONLY' && task === 'CONSULT';
    ensure(typeof task === 'string' && (task === expected || resumedConsultation), 'WORKFLOW_TASK');
    if (
        resumedConsultation ||
        ['STOP', 'CHECK_GAPS', 'WAIT_FOR_AUTHORIZATION', 'WAIT_FOR_ANSWER'].includes(String(state.status))
    )
        ensure(text(args.resolution), 'WORKFLOW_RESOLUTION_REQUIRED');
    else if (args.resolution !== undefined) ensure(text(args.resolution), 'WORKFLOW_RESOLUTION_REQUIRED');
    ensure(args.payload === undefined || isRecord(args.payload), 'WORKFLOW_PAYLOAD');
    let supplied = (args.payload ?? {}) as Fields;
    if (state.status === 'WAIT_FOR_ANSWER') supplied = resumeAnswer(db, workflowId, state.last?.handoff_id, supplied);
    const routed = routeResult(db, workflowId);
    const base: Fields =
        agent === 'agent-router'
            ? object(run(db, workflowId).intake)
            : {
                  route_id: state.route_id,
                  delivery_mode: state.delivery_mode,
                  workflow: workflow(state.route_id, state.delivery_mode)?.workflow,
                  ...(typeof routed.objective === 'string' && { objective: routed.objective }),
                  ...(isRecord(routed.scope) && { scope: routed.scope }),
                  ...(isRecord(routed.output_requirements) && { output_requirements: routed.output_requirements }),
              };
    let payload = stagePayload(agent, base, routed, supplied);
    if (task === 'REFINE_PROMPT') payload = refinementPayload(db, state, payload);
    if (task === 'IMPLEMENT' || (task === 'REVIEW_IMPLEMENTATION' && state.route_id !== 'IMPLEMENTATION_REVIEW'))
        bindCodeStage(db, workflowId, task, payload);
    if (task === 'RECOVER_PREPARATION') {
        ensure(published, 'WORKFLOW_PREPARATION_REQUIRED');
        keys(supplied, ['prepared_ref']);
        ensure(!('prepared_ref' in supplied) || isDeepStrictEqual(supplied.prepared_ref, published), 'WORKFLOW_SCOPE');
        payload = { prepared_ref: published };
    }
    if (
        (agent === 'docs-engineer' || agent === 'jira-publisher') &&
        (state.delivery_mode === 'JIRA_UPDATE' || state.delivery_mode === 'JIRA_CREATE')
    )
        payload = publicationPayload(db, state, routed, task, payload, args.resolution);
    if (task === 'RECONCILE_PR') {
        const original = db
            .prepare(
                `SELECT handoff FROM workflow_attempts WHERE workflow_id=? AND agent='code-implementer'
            AND task='PUBLISH_PR' AND status='COMPLETED' ORDER BY rowid DESC LIMIT 1`,
            )
            .get(workflowId);
        ensure(original, 'WORKFLOW_RECONCILE');
        const originalPayload = object(original.handoff).payload;
        ensure(isRecord(originalPayload), 'WORKFLOW_RECONCILE');
        for (const field of Object.keys(supplied))
            ensure(isDeepStrictEqual(supplied[field], originalPayload[field]), 'WORKFLOW_SCOPE');
        payload = originalPayload;
    }
    if (agent === 'notebooklm-consultant') {
        ensure(state.prepared_ref, 'WORKFLOW_PREPARATION_REQUIRED');
        ensure(
            Object.keys(supplied).every((key) => ['prepared_ref', 'retry_not_sent'].includes(key)),
            'WORKFLOW_PAYLOAD',
        );
        ensure(
            !supplied.prepared_ref || isDeepStrictEqual(supplied.prepared_ref, state.prepared_ref),
            'WORKFLOW_SCOPE',
        );
        payload = {
            prepared_ref: state.prepared_ref,
            ...(supplied.retry_not_sent === true && { retry_not_sent: true }),
        };
        if (supplied.retry_not_sent !== undefined) ensure(supplied.retry_not_sent === true, 'WORKFLOW_PAYLOAD');
        if (resumedConsultation) confirmConsultationResume(db, state, supplied.retry_not_sent === true);
        else ensure(supplied.retry_not_sent === undefined, 'WORKFLOW_RETRY_UNAVAILABLE');
    }
    const required = db
        .prepare(
            `SELECT r.handoff_id FROM agent_receipts r LEFT JOIN workflow_steps s USING(workflow_id,handoff_id)
        WHERE r.workflow_id=? AND (s.position=0 OR r.revision=(SELECT max(revision) FROM agent_receipts WHERE workflow_id=?)
            OR (?='REFINE_PROMPT' AND s.position IS NOT NULL AND r.task='DISCOVER'))
        ORDER BY r.revision`,
        )
        .all(workflowId, workflowId, task)
        .map((row) => String(row.handoff_id));
    ensure(args.input_refs === undefined || Array.isArray(args.input_refs), 'WORKFLOW_INPUT_REFS');
    const refs = [...new Set([...required, ...((args.input_refs ?? []) as string[])])];
    // The new reservation records a proven continuation; the original recovery stays immutable.
    if (resumedConsultation) db.prepare('UPDATE investigations SET status=? WHERE id=?').run(agent, workflowId);
    const result = reserve(db, workflowId, agent, task, payload, refs, check);
    if (args.resolution)
        db.prepare('UPDATE workflow_attempts SET resolution=? WHERE workflow_id=? AND handoff_id=?').run(
            String(args.resolution),
            workflowId,
            String(result.dispatch.context_ref.handoff_id),
        );
    return result;
}
/** Publication survives a lost helper response. Never infer ownership from the newest request on disk. */
function publishedPreparation(db: DatabaseSync, workflowId: string, handoffId?: string): PreparedReference | undefined {
    const rows = db
        .prepare(
            `SELECT request_id,preparation_sha256,source_receipt_id FROM workflow_preparations
             WHERE workflow_id=? AND source_receipt_id=coalesce(?,(
                SELECT handoff_id FROM workflow_attempts WHERE workflow_id=? AND task='REFINE_PROMPT'
                ORDER BY rowid DESC LIMIT 1
             )) LIMIT 2`,
        )
        .all(workflowId, handoffId ?? null, workflowId);
    const row = rows[0];
    if (!row) return;
    ensure(rows.length === 1, 'WORKFLOW_PREPARATION_CONFLICT');
    return {
        request_id: String(row.request_id),
        sha256: String(row.preparation_sha256),
        source_receipt_id: String(row.source_receipt_id),
    };
}

function verifyPreparation(db: DatabaseSync, workflowId: string, handoff: Fields, result: unknown, decision: string) {
    if (handoff.to !== 'prompt-engineer' || handoff.task === 'SELECT_CONTEXT') return;
    if (decision === 'WAIT_FOR_ANSWER')
        ensure(!publishedPreparation(db, workflowId, String(handoff.id)), 'WORKFLOW_PREPARATION_CONFLICT');
    if (decision !== 'COMPLETE') return;
    ensure(isRecord(result) && isRecord(result.prepared_ref), 'WORKFLOW_PREPARATION_REQUIRED');
    const ref = publishedPreparation(db, workflowId, String(result.prepared_ref.source_receipt_id));
    ensure(ref && isDeepStrictEqual(ref, result.prepared_ref), 'WORKFLOW_PREPARATION_REQUIRED');
    const source = attempt(db, workflowId, ref.source_receipt_id).handoff;
    const ready = workflowPreparationProjection(db, ref);
    ensure(ready && isDeepStrictEqual(ready, result), 'WORKFLOW_PREPARATION_MISMATCH');
    ensure(source.task === 'REFINE_PROMPT' && preparationInScope(source.payload, ready), 'WORKFLOW_SCOPE');
}

function reconcile(db: DatabaseSync, workflowId: string, args: Fields) {
    keys(args, ['operation', 'workflow_id', 'revision', 'handoff_id', 'disposition', 'evidence']);
    sameContract(db, workflowId);
    const state = currentRevision(db, workflowId, args.revision);
    const { row, handoff } = attempt(db, workflowId, args.handoff_id);
    const published = row.task === 'REFINE_PROMPT' && publishedPreparation(db, workflowId, handoff.id);
    const retry = row.task === 'CONSULT' && handoff.payload.retry_not_sent === true;
    ensure(!published || args.disposition !== 'not_run', 'WORKFLOW_EFFECT_UNCERTAIN');
    ensure(row.status === 'RESERVED' || row.status === 'UNCERTAIN', 'WORKFLOW_RECONCILE');
    ensure(row.revision === args.revision, 'WORKFLOW_REVISION');
    ensure(args.disposition === 'unknown' || args.disposition === 'not_run', 'WORKFLOW_RECONCILE');
    if (args.disposition === 'not_run') {
        ensure(row.status === 'UNCERTAIN' && text(args.evidence), 'WORKFLOW_EVIDENCE_REQUIRED');
        const ref = handoff.payload.prepared_ref;
        // A read-only recovery owns no send. A retry owns only retry=1, never the original reservation.
        if (row.task === 'CONSULT') {
            ensure(isRecord(ref) && typeof ref.request_id === 'string', 'WORKFLOW_PREPARATION_REQUIRED');
            const reserved = db
                .prepare('SELECT 1 FROM consultations WHERE request_id=? AND retry>=? LIMIT 1')
                .get(ref.request_id, Number(retry));
            ensure(!reserved, 'WORKFLOW_EFFECT_UNCERTAIN');
        }
    }
    if (!published && args.disposition === 'unknown' && row.status === 'UNCERTAIN')
        return { decision: 'RECONCILE_REQUIRED', history: compact(db, workflowId), can_dispatch: false };
    const updated = Number(state.revision) + 1;
    // Close only the proven local publication. No receipt or accepted stage is fabricated.
    const status = published ? 'COMPLETED' : args.disposition === 'not_run' ? 'NOT_RUN' : 'UNCERTAIN';
    db.prepare(
        'UPDATE workflow_attempts SET status=?,revision=?,resolution=?,updated_at=? WHERE workflow_id=? AND handoff_id=?',
    ).run(
        status,
        updated,
        args.evidence ? String(args.evidence) : null,
        Date.now(),
        workflowId,
        String(args.handoff_id),
    );
    db.prepare('UPDATE investigations SET revision=?,updated_at=?,status=? WHERE id=?').run(
        updated,
        Date.now(),
        published || (retry && status === 'NOT_RUN') ? 'RECOVER_ONLY' : String(state.status),
        workflowId,
    );
    return {
        decision: status === 'UNCERTAIN' ? 'RECONCILE_REQUIRED' : 'RECONCILED',
        history: compact(db, workflowId),
        can_dispatch: false,
    };
}
function readContext(db: DatabaseSync, workflowId: string, args: Fields) {
    keys(args, ['workflow_id', 'handoff_id', 'agent']);
    const flow = run(db, workflowId);
    const { row, handoff } = attempt(db, workflowId, args.handoff_id);
    ensure(args.agent === row.agent || args.agent === 'agent-root', 'WORKFLOW_AGENT');
    const published = row.task === 'REFINE_PROMPT' && !row.receipt && publishedPreparation(db, workflowId, handoff.id);
    const packet = {
        handoff,
        intake: object(flow.intake),
        inputs: inputs(db, workflowId, JSON.parse(String(row.inputs))),
        ...(published && { prepared_ref: published }),
        ...(row.receipt && { result: object(row.receipt) }),
    };
    canonical(packet);
    return { decision: 'CONTEXT', context: packet, attempt_status: row.status, can_dispatch: false };
}
function receiptMessage(receipt: Fields) {
    return stringify({ receipt: JSON.parse(canonical(receipt)) as unknown }, { lineWidth: 0 });
}
function submit(db: DatabaseSync, workflowId: string, args: Fields, check: Check) {
    keys(args, ['workflow_id', 'handoff_id', 'receipt', 'summary']);
    ensure(isRecord(args.receipt), 'WORKFLOW_RECEIPT');
    ensure(
        args.summary === undefined || (typeof args.summary === 'string' && args.summary.length <= 1600),
        'WORKFLOW_SUMMARY',
    );
    const { row, handoff } = attempt(db, workflowId, args.handoff_id);
    const receipt = { ...args.receipt };
    // Some clients echo the tool's summary inside the envelope. Only an exact duplicate is redundant.
    if ('summary' in receipt) {
        ensure(receipt.summary === args.summary, 'WORKFLOW_SUMMARY');
        delete receipt.summary;
    }
    const receiptHash = hash(receipt);
    if (row.receipt_sha256) {
        ensure(row.receipt_sha256 === receiptHash, 'WORKFLOW_RESULT_CONFLICT');
        return {
            decision: 'RESULT_STORED',
            result_ref: reference(workflowId, row),
            summary: row.summary,
            can_dispatch: false,
            replayed: true,
        };
    }
    sameContract(db, workflowId);
    const state = snapshot(db, workflowId)!;
    ensure(
        ['RESERVED', 'UNCERTAIN'].includes(String(row.status)) && row.revision === state.revision,
        'WORKFLOW_ATTEMPT_INACTIVE',
    );
    const checked = check({
        operation: 'validate_receipt',
        handoff,
        selected_agent: row.agent,
        message: receiptMessage(receipt),
    });
    if (checked.decision.startsWith('INVALID_')) return checked;
    verifyPreparation(db, workflowId, handoff, receipt.result, checked.decision);
    canonical({
        handoff,
        intake: object(run(db, workflowId).intake),
        inputs: inputs(db, workflowId, JSON.parse(String(row.inputs))),
        result: receipt,
    });
    db.prepare(
        "UPDATE workflow_attempts SET receipt=?,receipt_sha256=?,summary=?,status='RESULT_READY',updated_at=? WHERE workflow_id=? AND handoff_id=?",
    ).run(canonical(receipt), receiptHash, String(args.summary ?? ''), Date.now(), workflowId, String(args.handoff_id));
    return {
        decision: 'RESULT_STORED',
        result_ref: { workflow_id: workflowId, handoff_id: args.handoff_id, sha256: receiptHash },
        summary: args.summary ?? '',
        can_dispatch: false,
    };
}
function finish(db: DatabaseSync, workflowId: string, args: Fields, check: Check) {
    keys(args, [
        'workflow_id',
        'revision',
        'selected_agent',
        'result_ref',
        'gaps_resolved',
        'handoff',
        'message',
        'summary_redundant',
        'review_decision',
        'checkpoint',
    ]);
    revision(args.revision);
    if ('review_decision' in args) {
        sameContract(db, workflowId);
        ensure(
            !db.prepare('SELECT 1 FROM workflow_attempts WHERE workflow_id=? AND ' + active).get(workflowId),
            'WORKFLOW_ATTEMPT_ACTIVE',
        );
        review(db, workflowId, args, snapshot(db, workflowId), check);
        return { decision: 'RECORDED', history: compact(db, workflowId), can_dispatch: false };
    }
    // A second assessment is not a new observation of the host. Reuse only the exact
    // DISCOVER already recorded at this revision, never a pending or merely saved result.
    if (args.gaps_resolved === true && Object.keys(args).length === 3) {
        const prior = db
            .prepare(
                `SELECT a.handoff_id,a.agent,a.receipt_sha256 FROM agent_receipts r
             JOIN workflow_attempts a USING(workflow_id,handoff_id)
             WHERE r.workflow_id=? AND r.revision=? AND r.task='DISCOVER' AND r.decision='CHECK_GAPS'
             AND a.status='COMPLETED'`,
            )
            .get(workflowId, args.revision);
        ensure(prior, 'WORKFLOW_RESULT_REF');
        args = { ...args, result_ref: reference(workflowId, prior), selected_agent: prior.agent };
    }
    let ref = args.result_ref;
    if (ref === undefined) {
        sameContract(db, workflowId);
        ensure(validHandoff(args.handoff) && typeof args.message === 'string', 'WORKFLOW_RESULT_REF');
        const existing = attempt(db, workflowId, args.handoff.id);
        ensure(isDeepStrictEqual(existing.handoff, args.handoff), 'WORKFLOW_HANDOFF');
        let receipt: Fields | undefined;
        const verified = check(
            {
                operation: 'validate_receipt',
                handoff: args.handoff,
                selected_agent: args.selected_agent,
                message: args.message,
                ...(args.summary_redundant !== undefined && { summary_redundant: args.summary_redundant }),
            },
            (item) => {
                receipt = item;
            },
        );
        if (verified.decision.startsWith('INVALID_')) return verified;
        ensure(receipt, 'WORKFLOW_RECEIPT');
        const saved = submit(db, workflowId, { workflow_id: workflowId, handoff_id: args.handoff.id, receipt }, check);
        ensure('result_ref' in saved, 'WORKFLOW_RECEIPT');
        ref = saved.result_ref;
    } else ensure(!('handoff' in args || 'message' in args || 'summary_redundant' in args), 'WORKFLOW_INPUT');
    ensure(
        isRecord(ref) &&
            Object.keys(ref).length === 3 &&
            ref.workflow_id === workflowId &&
            typeof ref.sha256 === 'string' &&
            digestPattern.test(ref.sha256),
        'WORKFLOW_RESULT_REF',
    );
    const { row, handoff } = attempt(db, workflowId, ref.handoff_id);
    ensure(
        row.receipt_sha256 === ref.sha256 && args.selected_agent === row.agent && row.receipt,
        'WORKFLOW_RESULT_REF',
    );
    // A completed reference is read-only. Never reinterpret its receipt under a newer contract.
    const state = snapshot(db, workflowId)!;
    if (
        row.status === 'COMPLETED' &&
        !(args.gaps_resolved === true && state.status === 'CHECK_GAPS' && state.last?.handoff_id === row.handoff_id)
    ) {
        ensure(args.gaps_resolved === undefined || args.gaps_resolved === true, 'WORKFLOW_INPUT');
        return { decision: 'REPLAYED', history: compact(db, workflowId), can_dispatch: false, replayed: true };
    }
    sameContract(db, workflowId);
    const receipt = object(row.receipt);
    const message = receiptMessage(receipt);
    let checked = check({ operation: 'validate_receipt', handoff, selected_agent: args.selected_agent, message });
    if (checked.decision.startsWith('INVALID_')) return checked;
    // A failed publisher response cannot establish that no external effect occurred.
    // Consume the observed return, but permit only a correlated read-back attempt.
    if (
        ['APPLY', 'PUBLISH_PR', 'RECONCILE_PR', 'RECONCILE_PUBLICATION'].includes(String(handoff.task)) &&
        ['STOP', 'CHECK_GAPS'].includes(checked.decision)
    )
        checked = { ...checked, decision: 'RECONCILE_ONLY' };
    if (handoff.to === 'notebooklm-consultant' && checked.decision === 'STOP')
        checked = { ...checked, decision: 'RECOVER_ONLY' };
    currentRevision(db, workflowId, args.revision);
    ensure(
        row.status === 'RESULT_READY' || (row.status === 'COMPLETED' && args.gaps_resolved === true),
        'WORKFLOW_ATTEMPT_INACTIVE',
    );
    if (row.status === 'RESULT_READY') ensure(row.revision === args.revision, 'WORKFLOW_REVISION');
    const result = isRecord(receipt.result) ? receipt.result : {};
    verifyPreparation(db, workflowId, handoff, result, checked.decision);
    storeReceipt(
        db,
        workflowId,
        {
            workflow_id: workflowId,
            revision: args.revision,
            handoff,
            message,
            ...(args.gaps_resolved !== undefined && { gaps_resolved: args.gaps_resolved }),
        },
        result,
        checked,
        check,
    );
    db.prepare("UPDATE workflow_attempts SET status='COMPLETED',updated_at=? WHERE workflow_id=? AND handoff_id=?").run(
        Date.now(),
        workflowId,
        String(ref.handoff_id),
    );
    return {
        ...checked,
        ...(args.gaps_resolved === true && { decision: 'COMPLETE' }),
        history: compact(db, workflowId),
        can_dispatch: false,
    };
}

/** All mutations use one short transaction; no tool, provider or asynchronous work runs under its lock. */
export function lifecycleAction(root: string, name: string, args: Fields, check: Check): Fields {
    try {
        const legacy = name === 'record_workflow' || name === 'resume_workflow';
        if (legacy) {
            if (typeof args.workflow_id !== 'string' || !uuid.test(args.workflow_id))
                return historyAction(root, name, args, check);
            const durable = withWorkflowDb(
                root,
                (db) =>
                    db.prepare('SELECT contract_sha256 FROM investigations WHERE id=?').get(String(args.workflow_id))
                        ?.contract_sha256,
            );
            if (!durable) return historyAction(root, name, args, check);
        }
        const value = withWorkflowDb(root, (db) =>
            transaction(
                db,
                () => {
                    if (name === 'prepare_workflow' && args.operation === 'start') return start(db, args, check);
                    id(args.workflow_id);
                    const workflowId = args.workflow_id;
                    run(db, workflowId);
                    switch (name) {
                        case 'prepare_workflow':
                            if (args.operation === 'upgrade') return upgrade(db, workflowId, args);
                            if (args.operation === 'next') return next(db, workflowId, args, check);
                            if (args.operation === 'reconcile') return reconcile(db, workflowId, args);
                            throw new LifecycleError('WORKFLOW_OPERATION');
                        case 'read_workflow_context':
                            return readContext(db, workflowId, args);
                        case 'submit_workflow_result':
                            return submit(db, workflowId, args, check);
                        case 'record_workflow':
                            return finish(db, workflowId, args, check);
                        case 'resume_workflow': {
                            keys(args, ['workflow_id']);
                            const history = compact(db, workflowId);
                            const offer = compatibleRelease(history);
                            return {
                                decision: 'RESUMED',
                                history,
                                can_dispatch: false,
                                ...(offer && { contract_upgrade: offer }),
                            };
                        }
                        default:
                            throw new LifecycleError('WORKFLOW_OPERATION');
                    }
                },
                name === 'resume_workflow' || name === 'read_workflow_context' ? 'DEFERRED' : 'IMMEDIATE',
            ),
        );
        ensure(value, 'WORKFLOW_STORAGE_REQUIRED');
        return value;
    } catch (error) {
        return {
            decision: 'INVALID_WORKFLOW',
            ...(error instanceof LifecycleError &&
                error.message === 'WORKFLOW_CONTRACT_CHANGED' && {
                    next_step:
                        'Use resume_workflow com o mesmo workflow_id. Se houver contract_upgrade, passe esse objeto a prepare_workflow. Sem oferta, preserve a execução e confira a versão. Não reinicie a demanda.',
                }),
            ...(error instanceof DiscoveryConflict && {
                field: error.field,
                next_step:
                    'Confira o campo com a triagem aceita. Se o escopo for o mesmo e não houver novos dados, use next sem payload na mesma revisão. Suspenda se houver divergência.',
            }),
            workflow_error:
                error instanceof LifecycleError ||
                error instanceof HistoryError ||
                error instanceof WorkflowContractChanged
                    ? error.message
                    : 'WORKFLOW_UNAVAILABLE',
            can_dispatch: false,
        };
    }
}
