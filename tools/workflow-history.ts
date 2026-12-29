import { localContext } from './local-contract.ts';
import { releaseLocalCatalog } from '../src/application/local/catalog.ts';
import { composition } from './workflow-composition.ts';
import { contractForTask, taskContracts } from './task-contracts.ts';
import { createHash } from 'node:crypto';
import { stringify } from 'yaml';
import { canonical } from './workflow-packet.ts';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { transaction, withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import { isRecord } from '../src/shared/validation.ts';
import { digestPattern, validHandoff, validSourceGroups } from './agent-communication.ts';
import { isPreparedId } from './consultation-paths.ts';
import { isConsultationNotebookId } from './consultation-client.ts';

// Legacy exchanges remain an index. Durable attempts use the same accepted history.
export { historySchema } from './workflow-schema.ts';

const uuid = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/;
const identifier = { type: 'string', pattern: uuid.source };
const decisions = ['VALIDATE', 'DELIVER', 'CLOSE'];
export const recording = {
    workflow_id: identifier,
    revision: { type: 'integer', minimum: 0 },
    handoff: { type: 'object', description: 'Somente retorno inline com message e selected_agent, sem result_ref.' },
    selected_agent: { type: 'string', description: 'Executor efetivamente observado no host.' },
    message: { type: 'string', description: 'Recibo inline original com handoff. Omita com result_ref.' },
    summary_redundant: { type: 'boolean', description: 'Somente no retorno inline.' },
    gaps_resolved: {
        type: 'boolean',
        description:
            'Após CHECK_GAPS de DISCOVER já registrado, use true com workflow_id e revision somente se as lacunas forem comprovadamente não materiais.',
    },
    review_decision: { type: 'string', enum: decisions },
    checkpoint: { type: 'string', description: 'Somente G11 com review_decision. Use review.checkpoint integral.' },
    result_ref: {
        type: 'object',
        description: 'Referência salva por submit_workflow_result. Exclui handoff, message e summary_redundant.',
        required: ['workflow_id', 'handoff_id', 'sha256'],
        additionalProperties: false,
        properties: {
            workflow_id: identifier,
            handoff_id: { type: 'string' },
            sha256: { type: 'string', pattern: digestPattern.source },
        },
    },
};

export const historyTools = [
    {
        name: 'record_workflow',
        description:
            'Use workflow_id e revision com uma modalidade. Resultado salvo usa selected_agent observado e result_ref original. Inline usa selected_agent, handoff e message. Reavaliação usa gaps_resolved. G11 usa só review_decision e checkpoint. Sem autorização de efeitos.',
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true },
        inputSchema: {
            type: 'object',
            required: ['workflow_id', 'revision'],
            additionalProperties: false,
            properties: recording,
        },
    },
    {
        name: 'resume_workflow',
        description: 'Retorna o índice compacto do fluxo local pelo UUID exato. Não autoriza despachos ou reenvios.',
        annotations: { readOnlyHint: true, openWorldHint: false },
        inputSchema: {
            type: 'object',
            required: ['workflow_id'],
            additionalProperties: false,
            properties: { workflow_id: identifier },
        },
    },
];

export type Fields = Record<string, unknown>;
export type Check = (input: Fields, onChecked?: (receipt: Fields) => void) => { decision: string; route?: unknown };
function ensure(condition: unknown, message = 'HISTORY_CONFLICT'): asserts condition {
    if (!condition) throw new HistoryError(message);
}
export class HistoryError extends Error {}
export const historyDigest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function receiptMessage(receipt: Fields) {
    return stringify({ receipt: JSON.parse(canonical(receipt)) as unknown }, { lineWidth: 0 });
}

// Hints only. The helper must recheck the pack, allocation and catalog before use.
function pendingPreparation(result: Fields) {
    const { request_id, evidence_sha256, notebook_id, source_selection: choice } = result;
    if (
        typeof request_id !== 'string' ||
        !isPreparedId(request_id) ||
        typeof evidence_sha256 !== 'string' ||
        !digestPattern.test(evidence_sha256)
    )
        return null;
    const allocation = { request_id, evidence_sha256 };
    if (
        !isConsultationNotebookId(notebook_id) ||
        !isRecord(choice) ||
        typeof choice.catalog_sha256 !== 'string' ||
        !digestPattern.test(choice.catalog_sha256) ||
        !validSourceGroups(choice.groups, 1000) ||
        (choice.method !== 'ask_questions' && choice.method !== 'root_chat' && choice.method !== 'single')
    )
        return JSON.stringify(allocation);
    return JSON.stringify({
        ...allocation,
        notebook_id,
        source_selection: {
            catalog_sha256: choice.catalog_sha256,
            method: choice.method,
            groups: choice.groups,
        },
    });
}

export function snapshot(db: DatabaseSync, id: string) {
    const flow = db
        .prepare(
            'SELECT provider, parent_id, route_id, delivery_mode, revision, status, composition IS NOT NULL AS pinned FROM investigations WHERE id=?',
        )
        .get(id);
    if (!flow) return;
    const stages = db
        .prepare(
            `SELECT r.agent,a.stage_id FROM workflow_steps s JOIN agent_receipts r USING (workflow_id, handoff_id) LEFT JOIN workflow_attempts a USING(workflow_id,handoff_id)
        WHERE s.workflow_id=? ORDER BY s.position`,
        )
        .all(id);
    const last = db
        .prepare(
            `SELECT handoff_id, agent, task, decision, pending_preparation FROM agent_receipts
        WHERE workflow_id=? ORDER BY revision DESC LIMIT 1`,
        )
        .get(id);
    const pending =
        typeof last?.pending_preparation === 'string' ? (JSON.parse(last.pending_preparation) as Fields) : undefined;
    if (last) delete last.pending_preparation;
    const prepared = db
        .prepare(
            `SELECT prepared_ref FROM agent_receipts WHERE workflow_id=? AND prepared_ref IS NOT NULL
        ORDER BY revision DESC LIMIT 1`,
        )
        .get(id);
    const checkpoint = db
        .prepare(
            `SELECT checkpoint FROM agent_receipts WHERE workflow_id=? AND checkpoint IS NOT NULL
        ORDER BY revision DESC LIMIT 1`,
        )
        .get(id)?.checkpoint;
    const review = db
        .prepare('SELECT decision FROM user_decisions WHERE workflow_id=? ORDER BY revision DESC LIMIT 1')
        .get(id)?.decision;
    return {
        workflow_id: id,
        provider: flow.provider ?? 'notebooklm',
        ...(flow.parent_id && { parent_workflow_id: flow.parent_id }),
        revision: flow.revision,
        route_id: flow.route_id,
        delivery_mode: flow.delivery_mode,
        accepted_stages: stages.map((row) => row.agent),
        ...(flow.pinned && { accepted_stage_ids: stages.map((row) => row.stage_id) }),
        status: flow.status,
        last,
        ...(pending && { pending_preparation: pending }),
        ...(prepared && { prepared_ref: JSON.parse(String(prepared.prepared_ref)) as unknown }),
        ...(checkpoint && { checkpoint }),
        ...(review && { review_decision: review }),
    };
}

type Snapshot = NonNullable<ReturnType<typeof snapshot>>;
export function context(state: Snapshot) {
    const { route_id, delivery_mode, accepted_stages, review_decision } = state;
    return {
        ...(state.provider === 'local' && { [localContext]: true }),
        route_id,
        delivery_mode,
        ...(state.accepted_stage_ids ? { accepted_stage_ids: state.accepted_stage_ids } : { accepted_stages }),
        ...(review_decision && { review_decision }),
    };
}

export function progress(db: DatabaseSync, id: string, revision: number, check: Check, waiting?: string) {
    const state = snapshot(db, id)!;
    const status = waiting ?? check({ operation: 'evaluate_transition', ...context(state) }).decision;
    ensure(!status.startsWith('INVALID_'));
    db.prepare('UPDATE investigations SET revision=?,status=?,updated_at=? WHERE id=?').run(
        revision,
        status,
        Date.now(),
        id,
    );
    if (status === 'END' && state.provider === 'local') releaseLocalCatalog(db, id);
    return { ...state, revision, status };
}

export function review(db: DatabaseSync, id: string, input: Fields, current: Snapshot | undefined, check: Check) {
    const { revision, checkpoint, review_decision: choice } = input;
    ensure(
        Object.keys(input).length === 4 &&
            typeof choice === 'string' &&
            decisions.includes(choice) &&
            typeof checkpoint === 'string' &&
            current?.checkpoint === checkpoint,
        'HISTORY_CHECKPOINT',
    );
    const previous = db
        .prepare('SELECT decision FROM user_decisions WHERE workflow_id=? AND revision=?')
        .get(id, Number(revision) + 1);
    if (previous?.decision === choice && current.revision === Number(revision) + 1) return current;
    ensure(
        current.revision === revision &&
            (current.status === 'AWAITING_USER_DECISION' ||
                (current.review_decision === 'VALIDATE' &&
                    current.status === 'END' &&
                    current.last?.task === 'VALIDATE_CODE' &&
                    choice === 'DELIVER')),
    );
    db.prepare('INSERT INTO user_decisions VALUES (?,?,?,?,?)').run(
        id,
        Number(revision) + 1,
        checkpoint,
        choice,
        Date.now(),
    );
    return progress(db, id, Number(revision) + 1, check, choice === 'CLOSE' ? 'END' : undefined);
}

export function storeReceipt(
    db: DatabaseSync,
    id: string,
    input: Fields,
    result: Fields,
    checked: ReturnType<Check>,
    check: Check,
    current = snapshot(db, id),
) {
    const { revision, handoff: h, message, gaps_resolved: gaps } = input;
    ensure(validHandoff(h) && typeof h.task === 'string');
    const { decision, route } = checked;
    ensure(gaps === undefined || (typeof gaps === 'boolean' && decision === 'CHECK_GAPS' && h.task === 'DISCOVER'));
    const handoffHash = historyDigest(h),
        receiptHash = historyDigest(message);
    const prior = db
        .prepare(
            `SELECT r.revision,r.handoff_sha256,r.receipt_sha256,s.position
        FROM agent_receipts r LEFT JOIN workflow_steps s USING(workflow_id,handoff_id)
        WHERE r.workflow_id=? AND r.handoff_id=?`,
        )
        .get(id, h.id);
    if (prior) {
        ensure(prior.handoff_sha256 === handoffHash && prior.receipt_sha256 === receiptHash && current);
        // A gap assessment may follow the initial receipt. Advance the prefix without
        // dispatching DISCOVER again or changing the original receipt.
        if (gaps && prior.revision === revision) {
            const next = Number(revision) + 1;
            if (prior.position !== null && current.revision === next && current.last?.handoff_id === h.id)
                return current;
            ensure(current.status === 'CHECK_GAPS' && current.revision === revision && prior.position === null);
            db.prepare('INSERT INTO workflow_steps VALUES (?,?,?)').run(id, current.accepted_stages.length, h.id);
            return progress(db, id, next, check);
        }
        ensure(
            prior.revision === Number(revision) + 1 &&
                current.revision === prior.revision &&
                (decision !== 'CHECK_GAPS' || Boolean(gaps) === (prior.position !== null)),
        );
        return current;
    }
    ensure((current?.revision ?? 0) === revision, 'HISTORY_REVISION');
    if (
        current &&
        !current.route_id &&
        h.task === 'CLASSIFY_INTENT' &&
        !current.accepted_stages.length &&
        decision === 'COMPLETE'
    ) {
        ensure(isRecord(route) && typeof route.route_id === 'string' && typeof route.delivery_mode === 'string');
        db.prepare('UPDATE investigations SET route_id=?,delivery_mode=?,composition=? WHERE id=?').run(
            route.route_id,
            route.delivery_mode,
            JSON.stringify(composition(route.route_id, route.delivery_mode, current.provider)),
            id,
        );
        current = snapshot(db, id)!;
    }
    if (!current) {
        ensure(isRecord(route) && typeof route.route_id === 'string' && typeof route.delivery_mode === 'string');
        db.prepare(
            'INSERT INTO investigations (id,route_id,delivery_mode,revision,status,updated_at) VALUES (?,?,?,0,?,?)',
        ).run(id, route.route_id, route.delivery_mode, h.to, Date.now());
    } else {
        ensure(current.status !== 'END' && current.status !== 'AWAITING_USER_DECISION');
        const contract = taskContracts[contractForTask(h.task)!]!;
        if (current.status === 'RECOVER_ONLY') ensure(h.task === contract.recover);
        if (current.status === 'RECONCILE_ONLY') ensure(h.task === contract.reconcile);
        if (contract.requiresPreparation)
            ensure(current.prepared_ref && isDeepStrictEqual(current.prepared_ref, h.payload.prepared_ref));
        if (['REFINE_PROMPT', 'REFINE_LOCAL_PROMPT'].includes(contractForTask(h.task)!) && decision === 'COMPLETE')
            ensure(result.route_id === current.route_id);
    }
    ensure(
        check({
            operation: 'validate_handoff',
            handoff: h,
            ...(current && context(current)),
            ...(typeof input.stage_id === 'string' && { stage_id: input.stage_id }),
        }).decision === 'HANDOFF',
        'HISTORY_ORDER',
    );
    const prepared =
        ['REFINE_PROMPT', 'REFINE_LOCAL_PROMPT'].includes(contractForTask(h.task)!) && decision === 'COMPLETE'
            ? JSON.stringify(result.prepared_ref)
            : null;
    const checkpoint =
        decision === 'AWAITING_USER_DECISION' && isRecord(result.review) && typeof result.review.checkpoint === 'string'
            ? result.review.checkpoint
            : null;
    const next = Number(revision) + 1;
    db.prepare('INSERT INTO agent_receipts VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(
        id,
        h.id,
        next,
        h.to,
        h.task,
        decision,
        handoffHash,
        receiptHash,
        prepared,
        checkpoint,
        Date.now(),
        h.task === 'REFINE_PROMPT' && decision === 'STOP' ? pendingPreparation(result) : null,
    );
    const accepted = gaps || ['COMPLETE', 'REVIEW_REQUIRED', 'REVIEWED', 'AWAITING_USER_DECISION'].includes(decision);
    if (accepted)
        db.prepare('INSERT INTO workflow_steps VALUES (?,?,?)').run(id, current?.accepted_stages.length ?? 0, h.id);
    return progress(db, id, next, check, accepted ? undefined : decision);
}

/** Parse the sanitized message once, before the transaction. Never persist or echo it. */
export function historyAction(root: string | DatabaseSync, name: string, input: Fields, check: Check) {
    try {
        const { workflow_id: id, revision, gaps_resolved: _, ...observation } = input;
        ensure(typeof id === 'string' && uuid.test(id), 'HISTORY_ID');
        const resume = name === 'resume_workflow';
        ensure(
            resume
                ? Object.keys(input).length === 1
                : name === 'record_workflow' &&
                      !('result_ref' in input) &&
                      Number.isSafeInteger(revision) &&
                      Number(revision) >= 0 &&
                      Object.keys(input).every((k) => Object.hasOwn(recording, k)),
            'HISTORY_INPUT',
        );
        let result: Fields = {};
        const checked =
            resume || 'review_decision' in input
                ? undefined
                : check({ operation: 'validate_receipt', ...observation }, (receipt) => {
                      if (isRecord(receipt.result)) result = receipt.result;
                  });
        if (checked?.decision.startsWith('INVALID_')) return checked;
        const execute = (db: DatabaseSync) =>
            transaction(
                db,
                () => {
                    if (resume) return snapshot(db, id);
                    if (checked) return storeReceipt(db, id, input, result, checked, check);
                    return review(db, id, input, snapshot(db, id), check);
                },
                resume ? 'DEFERRED' : 'IMMEDIATE',
            );
        const history = typeof root === 'string' ? withWorkflowDb(root, execute) : execute(root);
        ensure(history, 'HISTORY_NOT_FOUND');
        return { ...(checked ?? { decision: resume ? 'RESUMED' : 'RECORDED' }), history };
    } catch (error) {
        return {
            decision: 'INVALID_HISTORY',
            history_error: error instanceof HistoryError ? error.message : 'HISTORY_UNAVAILABLE',
        };
    }
}
