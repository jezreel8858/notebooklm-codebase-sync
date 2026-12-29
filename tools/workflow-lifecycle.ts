import {
    localTools,
    localAction,
    localStart,
    verifyLocalReceipt,
    checkLocalRead,
    preventLostWork,
} from './local-actions.ts';
import { bindLocalImplementation, checkLocalValidation, prepareLocalValidation } from './local-review.ts';
import { workflow } from './workflow-rules.ts';
import { registry, type Stage } from './agent-registry.ts';
import { pinnedStages, composition, stageMatches } from './workflow-composition.ts';
import {
    attention,
    prepareInput,
    publishedPreparation,
    verifyPreparation,
    reconciliation,
    observedDecision,
} from './workflow-domain.ts';
import {
    LifecycleError,
    DiscoveryConflict,
    ensure,
    id,
    uuid,
    revision,
    keys,
    canonical,
    hash,
    object,
    run,
    sameContract,
    attempt,
    selectInputs,
    storedPacket,
    packet,
} from './workflow-packet.ts';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { transaction, withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import { isRecord } from '../src/shared/validation.ts';
import { tasks, validHandoff, receiptIdPattern, digestPattern, activeRoot } from './agent-communication.ts';
import { workflowContractHash, WorkflowContractChanged } from './workflow-contract-version.ts';
import { describe } from './workflow-diagnostics.ts';
import { applyUpgrade, upgradeOffer } from './workflow-upgrades.ts';
import {
    context,
    HistoryError,
    historyAction,
    receiptMessage,
    review,
    snapshot,
    storeReceipt,
    type Check,
    type Fields,
} from './workflow-history.ts';
const identifier = { type: 'string', pattern: uuid.source };
const handoffId = { type: 'string', pattern: receiptIdPattern.source };
const refProperties = { workflow_id: identifier, handoff_id: handoffId };
const active = "status IN ('RESERVED','RESULT_READY','UNCERTAIN')";

function schema(required: string[], properties: Fields) {
    return { type: 'object', required, additionalProperties: false, properties };
}

export const lifecycleTools = [
    ...localTools,
    {
        name: 'prepare_workflow',
        description:
            'Antes de delegar ao router, use start com start_key UUID e payload.request original sanitizado. Só despache com can_dispatch=true e dispatch.context_ref. next usa a sequência persistida. Reconcile conserva efeitos incertos. Em WORKFLOW_CONTRACT_CHANGED use resume_workflow e somente o upgrade indicado.',
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        inputSchema: schema(['operation'], {
            operation: {
                type: 'string',
                enum: ['start', 'next', 'reconcile', 'upgrade'],
                description:
                    'start só com start_key e payload, mais parent_workflow_id quando autorizado. next exige workflow_id e revision sem tentativa ativa. reconcile acrescenta handoff_id e disposition. upgrade usa a oferta intacta de resume_workflow.',
            },
            from_sha256: { type: 'string', pattern: digestPattern.source },
            to_sha256: { type: 'string', pattern: digestPattern.source },
            start_key: identifier,
            parent_workflow_id: identifier,
            validation: schema(['decision', 'checkpoint', 'focus', 'projects'], {
                decision: { enum: ['VALIDATE', 'IMPLEMENT'] },
                finding_ids: {
                    type: 'array',
                    minItems: 1,
                    maxItems: 24,
                    uniqueItems: true,
                    items: { type: 'string', pattern: '^A[0-9]{1,6}$' },
                },
                checkpoint: { type: 'string' },
                focus: { type: 'string', minLength: 1, maxLength: 1600 },
                projects: {
                    type: 'array',
                    minItems: 1,
                    uniqueItems: true,
                    items: { type: 'string', pattern: digestPattern.source },
                },
            }),
            ...refProperties,
            revision: { type: 'integer', minimum: 0 },
            payload: {
                type: 'object',
                description:
                    'Em start, request é obrigatório. Em next sem novos dados, omita payload. O serviço usa a triagem salva. Não inclua histórico bruto, segredos ou anexos brutos.',
                properties: { request: { type: 'string', minLength: 1, description: 'Pedido original sanitizado.' } },
            },
            task: {
                type: 'string',
                description: 'Somente em next, para uma variante permitida da etapa. Omita em start.',
            },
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
            agent: { type: 'string', enum: [activeRoot, ...Object.keys(tasks)] },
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

function reference(workflowId: string, row: Fields) {
    return row.receipt_sha256
        ? { workflow_id: workflowId, handoff_id: row.handoff_id, sha256: row.receipt_sha256 }
        : undefined;
}
function compact(db: DatabaseSync, workflowId: string, state = snapshot(db, workflowId)) {
    ensure(state, 'WORKFLOW_NOT_FOUND');
    const { accepted_stages: stages, ...rest } = state;
    const pending = db
        .prepare(
            'SELECT handoff_id,stage_id,agent,task,status,revision,receipt_sha256,summary FROM workflow_attempts WHERE workflow_id=? AND ' +
                active,
        )
        .get(workflowId);
    const latest = db
        .prepare(
            'SELECT handoff_id,agent,task,status,receipt_sha256,receipt,summary FROM workflow_attempts WHERE workflow_id=? AND receipt IS NOT NULL ORDER BY revision DESC,rowid DESC LIMIT 1',
        )
        .get(workflowId);
    // Administrative projections also reach start replay, resume, upgrade and
    // reconciliation. Never include free text from local agents on these paths.
    const local = state.provider === 'local';
    if (local) {
        delete pending?.summary;
        delete rest.pending_preparation;
    }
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
        ...(last && { result_ref: reference(workflowId, last), ...(!local && { summary: last.summary }) }),
        ...(!local && latest?.receipt && { attention: attention(object(latest.receipt), workflowId) }),
    };
}
function currentRevision(db: DatabaseSync, workflowId: string, expected: unknown) {
    revision(expected);
    const state = snapshot(db, workflowId);
    ensure(state && state.revision === expected, 'WORKFLOW_REVISION');
    return state;
}

function compatibleRelease(history: ReturnType<typeof compact>, verifiedAtEntry?: string) {
    // Only the read-only MCP resume can skip an identical release. The upgrade
    // itself always rechecks the local files after acquiring the write lock.
    if (history.status === 'END' || history.contract_sha256 === verifiedAtEntry) return;
    return upgradeOffer(history.workflow_id, Number(history.revision), history.contract_sha256);
}

function upgrade(db: DatabaseSync, workflowId: string, args: Fields) {
    keys(args, ['operation', 'workflow_id', 'revision', 'from_sha256', 'to_sha256']);
    const state = currentRevision(db, workflowId, args.revision);
    const offer = compatibleRelease(compact(db, workflowId, state));
    ensure(
        offer && args.from_sha256 === offer.from_sha256 && args.to_sha256 === offer.to_sha256,
        'WORKFLOW_UPGRADE_UNAVAILABLE',
    );
    applyUpgrade(db, offer);
    return { decision: 'UPGRADED', history: compact(db, workflowId), can_dispatch: false };
}
function ready(db: DatabaseSync, workflowId: string, row: Fields, stage: Stage) {
    return {
        decision: 'PREPARED',
        history: compact(db, workflowId),
        can_dispatch: true,
        dispatch: {
            stage_id: stage.id,
            contract: stage.contract,
            agent: row.agent,
            task: row.task,
            context_ref: { workflow_id: workflowId, handoff_id: row.handoff_id, agent: row.agent },
        },
    };
}
function reserve(
    db: DatabaseSync,
    workflowId: string,
    stage: Stage,
    task: string,
    payload: Fields,
    inputRefs: string[],
    check: Check,
    state = snapshot(db, workflowId)!,
) {
    const pending = db
        .prepare('SELECT status FROM workflow_attempts WHERE workflow_id=? AND ' + active)
        .get(workflowId);
    if (pending)
        throw new LifecycleError('WORKFLOW_ATTEMPT_ACTIVE', {
            field: 'operation',
            action: pending.status === 'RESULT_READY' ? 'VERIFY_BINDING' : 'RECONCILE',
            expected: 'next exige a conclusão da tentativa ativa.',
            next_step:
                'Use resume_workflow com o mesmo UUID. ' +
                (pending.status === 'RESULT_READY'
                    ? 'Em RESULT_READY, registre o result_ref original com o selected_agent observado.'
                    : pending.status === 'UNCERTAIN'
                      ? 'Em UNCERTAIN, reconcilie o efeito sem repetir a execução.'
                      : 'Em RESERVED, confira a reserva e recupere o retorno sem novo despacho.'),
        });
    const agent = stage.executor;
    const count = Number(db.prepare('SELECT count(*) n FROM workflow_attempts WHERE workflow_id=?').get(workflowId)?.n);
    const handoff_id = `T1-${state.accepted_stages.length + 1}-${count + 1}`;
    const handoff = { id: handoff_id, from: activeRoot, to: agent, task, payload };
    ensure(validHandoff(handoff), 'WORKFLOW_HANDOFF');
    ensure(
        check({ operation: 'validate_handoff', handoff, stage_id: stage.id, ...context(state) }).decision === 'HANDOFF',
        'WORKFLOW_HANDOFF',
    );
    // Bound the complete recoverable packet before publishing a reservation.

    const next = Number(state.revision) + 1;
    const now = Date.now();
    const projectionHash = hash(
        packet(db, workflowId, { stage_id: stage.id, revision: next, task }, handoff, inputRefs),
    );
    db.prepare(
        `INSERT INTO workflow_attempts
        (workflow_id,handoff_id,revision,stage_id,agent,task,handoff,handoff_sha256,inputs,reserved_revision,projection_sha256,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,'RESERVED',?,?)`,
    ).run(
        workflowId,
        handoff_id,
        next,
        stage.id,
        agent,
        task,
        canonical(handoff),
        hash(handoff),
        JSON.stringify(inputRefs),
        next,
        projectionHash,
        now,
        now,
    );
    db.prepare('UPDATE investigations SET revision=?,updated_at=? WHERE id=? AND revision=?').run(
        next,
        now,
        workflowId,
        state.revision!,
    );
    return ready(db, workflowId, { handoff_id, agent, task }, stage);
}
function start(root: string, db: DatabaseSync, args: Fields, check: Check) {
    ensure(!('task' in args), 'WORKFLOW_INPUT', {
        field: 'task',
        expected: 'start aceita apenas operation, start_key, payload e parent_workflow_id quando autorizado.',
        next_step: 'Remova task. Preserve o mesmo start_key UUID e o pedido original sanitizado em payload.request.',
    });
    keys(args, ['operation', 'start_key', 'payload', 'parent_workflow_id']);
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
    const previous = db.prepare('SELECT id,intake,parent_id FROM investigations WHERE start_key=?').get(args.start_key);
    if (previous) {
        ensure(
            previous.intake === intake && previous.parent_id === (args.parent_workflow_id ?? null),
            'WORKFLOW_START_CONFLICT',
        );
        return { decision: 'REPLAYED', history: compact(db, String(previous.id)), can_dispatch: false, replayed: true };
    }
    const { provider, parent } = localStart(root, db, args.parent_workflow_id);
    const workflowId = randomUUID();
    const stages = composition('', '');
    const entry = stages[0]!;
    db.prepare(
        `INSERT INTO investigations(id,route_id,delivery_mode,revision,status,updated_at,contract_sha256,start_key,intake,composition,provider,parent_id)
        VALUES(?,'','',0,?,?,?,?,?,?,?,?)`,
    ).run(
        workflowId,
        entry.executor,
        Date.now(),
        workflowContractHash(),
        args.start_key,
        intake,
        JSON.stringify(stages),
        provider,
        parent,
    );
    return reserve(db, workflowId, entry, entry.task, args.payload, [], check);
}
function next(
    root: string,
    db: DatabaseSync,
    workflowId: string,
    args: Fields,
    check: Check,
    localChoice: ReturnType<typeof checkLocalRead>,
) {
    keys(args, ['operation', 'workflow_id', 'revision', 'payload', 'task', 'input_refs', 'resolution', 'validation']);
    sameContract(db, workflowId);
    const state = currentRevision(db, workflowId, args.revision);
    ensure(!['END', 'AWAITING_USER_DECISION'].includes(String(state.status)), 'WORKFLOW_WAITING');
    // Router First may create several candidate intents. Only the first post-router
    // reservation on a consultative route links the round. BEGIN IMMEDIATE covers
    // this lookup through reserve(), even across independent controller processes.
    if (state.parent_workflow_id && workflow(state.route_id, state.delivery_mode)?.requires_review) {
        const linked = db
            .prepare(
                `SELECT i.id FROM investigations i WHERE i.parent_id=?
            AND EXISTS (SELECT 1 FROM json_each(i.composition) s WHERE s.value->>'id'='consultation')
            AND EXISTS (SELECT 1 FROM workflow_attempts a WHERE a.workflow_id=i.id AND a.task<>'CLASSIFY_INTENT')
            LIMIT 2`,
            )
            .all(String(state.parent_workflow_id));
        ensure(linked.length < 2, 'ROUND_LINK_AMBIGUOUS');
        if (linked.length && linked[0]!.id !== workflowId)
            return {
                decision: 'ROUND_ALREADY_LINKED',
                workflow_error: 'ROUND_ALREADY_LINKED',
                history: compact(db, String(linked[0]!.id)),
                can_dispatch: false,
            };
    }
    const agent = state.route_id
        ? check({ operation: 'evaluate_transition', ...context(state) }).decision
        : registry.stages[registry.entry_stage]!.executor;
    ensure(Object.hasOwn(tasks, agent), 'WORKFLOW_WAITING');
    const stage = pinnedStages(db, workflowId)[state.accepted_stages.length]!;
    ensure(stage.executor === agent, 'WORKFLOW_HANDOFF');
    const { task, payload, resumedConsultation } = prepareInput(db, state, stage, args, localChoice);
    const implementing = state.provider === 'local' && state.route_id === 'IMPLEMENTATION';
    const continuation =
        state.provider === 'local' && (state.route_id === 'LT_REVIEW' || implementing) && task === 'VALIDATE_CODE';
    if (implementing && task === 'IMPLEMENT') bindLocalImplementation(root, db, workflowId, payload);
    ensure(continuation || args.validation === undefined, 'WORKFLOW_INPUT');
    if (continuation) {
        keys((args.payload ?? {}) as Fields, implementing ? ['intent'] : []);
        if (implementing) ensure(payload.intent === 'IMPLEMENT', 'LOCAL_REVIEW_REQUIRED');
    }
    const authorize = continuation
        ? prepareLocalValidation(root, db, workflowId, state.parent_workflow_id, args.validation, payload, implementing)
        : undefined;
    const refs = selectInputs(db, workflowId, stage, args.input_refs);
    // The new reservation records a proven continuation; the original recovery stays immutable.
    if (resumedConsultation) db.prepare('UPDATE investigations SET status=? WHERE id=?').run(agent, workflowId);
    const result = reserve(db, workflowId, stage, task, payload, refs, check, resumedConsultation ? undefined : state);
    authorize?.(String(result.dispatch.context_ref.handoff_id));
    if (args.resolution)
        db.prepare('UPDATE workflow_attempts SET resolution=? WHERE workflow_id=? AND handoff_id=?').run(
            String(args.resolution),
            workflowId,
            String(result.dispatch.context_ref.handoff_id),
        );
    return result;
}
function reconcile(db: DatabaseSync, workflowId: string, args: Fields) {
    keys(args, ['operation', 'workflow_id', 'revision', 'handoff_id', 'disposition', 'evidence']);
    sameContract(db, workflowId);
    const state = currentRevision(db, workflowId, args.revision);
    const { row, handoff } = attempt(db, workflowId, args.handoff_id);
    preventLostWork(db, workflowId, row, args);
    const { published, retry } = reconciliation(db, workflowId, row, handoff, args);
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

    const inspect = args.agent === activeRoot;
    const { row, handoff } = attempt(db, workflowId, args.handoff_id, inspect);
    ensure(args.agent === row.agent || inspect, 'WORKFLOW_AGENT');
    const published = row.task === 'REFINE_PROMPT' && !row.receipt && publishedPreparation(db, workflowId, handoff.id);
    const projected = {
        ...storedPacket(db, workflowId, row, handoff, inspect),
        ...(published && { prepared_ref: published }),
        ...(row.receipt && { result: object(row.receipt) }),
    };
    canonical(projected);
    return { decision: 'CONTEXT', context: projected, attempt_status: row.status, can_dispatch: false };
}
function validateStage(db: DatabaseSync, id: string, index: number, row: Fields) {
    const stage = pinnedStages(db, id)[index]!;
    ensure(row.stage_id === stage.id && stageMatches(stage, row.agent, row.task), 'WORKFLOW_HANDOFF');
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
    validateStage(db, workflowId, state.accepted_stages.length, row);
    const checked = check({
        operation: 'validate_receipt',
        handoff,
        selected_agent: row.agent,
        message: receiptMessage(receipt),
    });
    if (checked.decision.startsWith('INVALID_')) return checked;
    verifyLocalReceipt(db, workflowId, handoff, receipt, checked.decision);
    verifyPreparation(db, workflowId, handoff, receipt.result, checked.decision);
    canonical({ ...storedPacket(db, workflowId, row, handoff), result: receipt });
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
        const reviewed = review(db, workflowId, args, snapshot(db, workflowId), check);
        return { decision: 'RECORDED', history: compact(db, workflowId, reviewed), can_dispatch: false };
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
        ensure(Object.keys(args).length > 2, 'WORKFLOW_RESULT_REF', {
            field: 'result_ref',
            expected: 'Para resultado salvo, informe também selected_agent observado e result_ref original.',
            next_step:
                'Confira resume_workflow com o mesmo UUID e registre a referência salva apenas com o executor observado.',
        });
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
    } else
        ensure(!('handoff' in args || 'message' in args || 'summary_redundant' in args), 'WORKFLOW_INPUT', {
            field: 'result_ref',
            expected: 'Registro por referência exclui handoff, message e summary_redundant.',
            next_step:
                'Remova os campos inline. Use workflow_id, revision, selected_agent observado e result_ref original.',
        });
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
    validateStage(db, workflowId, state.accepted_stages.length, row);
    const receipt = object(row.receipt);
    const message = receiptMessage(receipt);
    let checked = check({ operation: 'validate_receipt', handoff, selected_agent: args.selected_agent, message });
    if (checked.decision.startsWith('INVALID_')) return checked;
    checked = observedDecision(handoff, checked);
    ensure(state.revision === args.revision, 'WORKFLOW_REVISION');
    ensure(
        row.status === 'RESULT_READY' || (row.status === 'COMPLETED' && args.gaps_resolved === true),
        'WORKFLOW_ATTEMPT_INACTIVE',
    );
    if (row.status === 'RESULT_READY') ensure(row.revision === args.revision, 'WORKFLOW_REVISION');
    const result = isRecord(receipt.result) ? receipt.result : {};
    verifyLocalReceipt(db, workflowId, handoff, receipt, checked.decision);
    verifyPreparation(db, workflowId, handoff, result, checked.decision);
    const recorded = storeReceipt(
        db,
        workflowId,
        {
            workflow_id: workflowId,
            revision: args.revision,
            stage_id: row.stage_id,
            handoff,
            message,
            ...(args.gaps_resolved !== undefined && { gaps_resolved: args.gaps_resolved }),
        },
        result,
        checked,
        check,
        state,
    );
    db.prepare("UPDATE workflow_attempts SET status='COMPLETED',updated_at=? WHERE workflow_id=? AND handoff_id=?").run(
        Date.now(),
        workflowId,
        String(ref.handoff_id),
    );
    return {
        ...checked,
        ...(args.gaps_resolved === true && { decision: 'COMPLETE' }),
        history: compact(db, workflowId, recorded),
        can_dispatch: false,
    };
}

/** All mutations use one short transaction; no tool, provider or asynchronous work runs under its lock. */
function perform(root: string, name: string, args: Fields, check: Check, verifiedAtEntry?: string): Fields {
    try {
        const legacy = name === 'record_workflow' || name === 'resume_workflow';
        if (legacy && (typeof args.workflow_id !== 'string' || !uuid.test(args.workflow_id)))
            return historyAction(root, name, args, check);
        const value = withWorkflowDb(root, (db) => {
            // Route legacy calls on the same verified connection. The durable path
            // still verifies the pinned run inside its own transaction.
            if (
                legacy &&
                !db.prepare('SELECT contract_sha256 FROM investigations WHERE id=?').get(String(args.workflow_id))
                    ?.contract_sha256
            )
                return historyAction(db, name, args, check);
            return transaction(
                db,
                () => {
                    if (name === 'prepare_workflow' && args.operation === 'start') return start(root, db, args, check);
                    id(args.workflow_id);
                    const workflowId = args.workflow_id;
                    run(db, workflowId);
                    if (localTools.some((t) => t.name === name)) return localAction(root, db, name, workflowId, args);
                    let localChoice: ReturnType<typeof checkLocalRead>;
                    if (name !== 'resume_workflow' && (name !== 'prepare_workflow' || args.operation === 'next')) {
                        localChoice = checkLocalRead(root, db, workflowId, args);
                        // A correlated late result is an observation, never a dispatch or acceptance.
                        // Preserve it for reconciliation even if policy now denies inspection.
                        if (
                            name === 'submit_workflow_result' &&
                            typeof args.handoff_id === 'string' &&
                            db
                                .prepare(
                                    `SELECT 1 FROM workflow_attempts a JOIN local_validations v USING(workflow_id,handoff_id)
                              WHERE a.workflow_id=? AND a.handoff_id=? AND a.task='VALIDATE_CODE' AND a.status='UNCERTAIN'`,
                                )
                                .get(workflowId, args.handoff_id)
                        ) {
                            const stored: Fields = submit(db, workflowId, args, check);
                            delete stored.summary;
                            return stored;
                        }
                        checkLocalValidation(root, db, workflowId, args.handoff_id);
                    }
                    switch (name) {
                        case 'prepare_workflow':
                            if (args.operation === 'upgrade') return upgrade(db, workflowId, args);
                            if (args.operation === 'next') return next(root, db, workflowId, args, check, localChoice);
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
                            const offer = compatibleRelease(history, verifiedAtEntry);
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
            );
        });
        if (!value && legacy) return historyAction(root, name, args, check);
        ensure(value, 'WORKFLOW_STORAGE_REQUIRED');
        return value;
    } catch (error) {
        return {
            decision: 'INVALID_WORKFLOW',
            ...(error instanceof LifecycleError && error.guide && describe(error.message, error.guide)),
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

/** A resume is an observation. Only a fresh committed reservation authorizes a dispatch. */
function action(result: Fields) {
    if (result.can_dispatch === true) return 'DISPATCH';
    if (result.decision === 'RESULT_STORED') return 'RECORD';
    if (!isRecord(result.history)) return 'BLOCKED';
    const { status, pending_attempt } = result.history;
    if (isRecord(pending_attempt)) return pending_attempt.status === 'RESULT_READY' ? 'RECORD' : 'RECOVER';
    if (status === 'AWAITING_USER_DECISION') return 'PRESENT_REPORT';
    if (status === 'END') return 'COMPLETE';
    if (['WAIT_FOR_ANSWER', 'WAIT_FOR_AUTHORIZATION'].includes(String(status))) return 'ASK_USER';
    if (['RECOVER_ONLY', 'RECONCILE_ONLY'].includes(String(status))) return 'RECOVER';
    if (['STOP', 'CHECK_GAPS'].includes(String(status))) return 'BLOCKED';
    return 'PREPARE';
}

export function lifecycleAction(
    root: string,
    name: string,
    args: Fields,
    check: Check,
    verifiedAtEntry?: string,
): Fields {
    const result = perform(root, name, args, check, verifiedAtEntry);
    // Recovery verified the specific report and current gate together under the transaction.
    if (name === 'recover_local_report' && result.decision === 'LOCAL_RESULT') return result;
    return 'can_dispatch' in result ? { ...result, next_action: action(result) } : result;
}
