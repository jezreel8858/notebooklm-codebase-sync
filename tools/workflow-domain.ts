import type { DatabaseSync } from 'node:sqlite';
import { isRecord } from '../src/shared/validation.ts';
import { contractForTask, taskContracts } from './task-contracts.ts';
import type { Stage } from './agent-registry.ts';
import {
    discoveryInputs,
    discoveryScope,
    workflow,
    includesContract,
    routingView,
    publicationBinding,
    publicationKeys,
} from './workflow-rules.ts';
import { parseJournalResult, retryable } from './consultation-journal.ts';
import { workflowPreparationProjection, type PreparedReference } from './consultation-preparation.ts';
import { preparationInScope } from './workflow-binding.ts';
import { effectiveSelectionGaps, readPreparation } from './local-report.ts';
import { CONSULTATION_MAX_RESULT_BYTES } from './consultation-output.ts';

import { isDeepStrictEqual } from 'node:util';
import { pendingAnswers } from './agent-communication.ts';
import type { Check, Fields, snapshot } from './workflow-history.ts';
import { ensure, text, keys, object, run, attempt, DiscoveryConflict } from './workflow-packet.ts';
type State = NonNullable<ReturnType<typeof snapshot>>;
export function attention(receipt: Fields, workflowId: string) {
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
function routeResult(db: DatabaseSync, workflowId: string) {
    const row = db
        .prepare(
            `SELECT a.handoff_id FROM workflow_attempts a
        JOIN workflow_steps s USING(workflow_id,handoff_id)
        WHERE a.workflow_id=? AND s.position=0 AND a.task='CLASSIFY_INTENT'`,
        )
        .get(workflowId);
    if (!row) return {};
    const { handoff, row: accepted } = attempt(db, workflowId, row.handoff_id);
    const result = object(accepted.receipt).result;
    ensure(isRecord(result), 'WORKFLOW_SCOPE');
    const projected = routingView(handoff.payload, result, handoff.to);
    ensure(isRecord(projected) && isRecord(projected.scope), 'WORKFLOW_SCOPE');
    if (includesContract(workflow(projected.route_id, projected.delivery_mode)!.stage_ids, 'DISCOVER')) {
        const { issue_key } = discoveryScope(projected.scope);
        if (issue_key) projected.scope = { ...projected.scope, issue_key };
    }
    return projected;
}

/** Reopening CONSULT requires the accepted recovery and the journal in this same transaction. */
function confirmConsultationResume(db: DatabaseSync, state: NonNullable<ReturnType<typeof snapshot>>, retry: boolean) {
    ensure(state.last?.task === 'RECOVER_CONSULTATION', 'WORKFLOW_RECOVERY_REQUIRED');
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
                       WHERE r.workflow_id=? AND r.task='AUTHOR_DELIVERABLE' ORDER BY s.position DESC LIMIT 1`,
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
            (['REFINE_PROMPT', 'REFINE_LOCAL_PROMPT', 'SELECT_LOCAL_CONTEXT'].includes(String(row.task)) ||
                (row.task === 'SELECT_CONTEXT' && result.status === 'NEEDS_SELECTION')) &&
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
    } else if (
        state.last &&
        ['REFINE_PROMPT', 'REFINE_LOCAL_PROMPT', 'SELECT_LOCAL_CONTEXT'].includes(String(state.last.task))
    ) {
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
         WHERE s.workflow_id=? AND r.task IN (?,?) ORDER BY s.position DESC LIMIT 1`,
        )
        .get(
            workflowId,
            implementing ? 'VALIDATE_CODE' : 'IMPLEMENT',
            implementing ? 'VALIDATE_CODE' : 'FIX_IMPLEMENTATION',
        );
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

function stagePayload(contract: string, base: Fields, routed: Fields, supplied: Fields): Fields {
    if (contract === 'DISCOVER') {
        const discovery = discoveryInputs(base, supplied);
        if (typeof discovery === 'string') throw new DiscoveryConflict(discovery);
        return discovery;
    }
    for (const field of ['route_id', 'delivery_mode', 'workflow'])
        ensure(!(field in supplied) || supplied[field] === base[field], 'WORKFLOW_SCOPE');
    for (const field of contract === 'CLASSIFY_INTENT' ? Object.keys(base) : ['objective', 'output_requirements'])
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

export function prepareInput(
    db: DatabaseSync,
    state: State,
    stage: Stage,
    args: Fields,
    localChoice: Fields | null | undefined,
) {
    const workflowId = state.workflow_id;
    const contract = taskContracts[stage.contract]!;

    const published = stage.contract === 'REFINE_PROMPT' && publishedPreparation(db, workflowId);
    const expected = published
        ? 'RECOVER_PREPARATION'
        : state.status === 'RECOVER_ONLY'
          ? contract.recover
          : state.status === 'RECONCILE_ONLY'
            ? contract.reconcile
            : state.status === 'WAIT_FOR_AUTHORIZATION'
              ? contract.authorized
              : stage.task;
    const task = args.task ?? expected;
    const resumedConsultation = stage.contract === 'CONSULT' && state.status === 'RECOVER_ONLY' && task === 'CONSULT';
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
        stage.contract === 'CLASSIFY_INTENT'
            ? object(run(db, workflowId).intake)
            : {
                  route_id: state.route_id,
                  delivery_mode: state.delivery_mode,
                  workflow: workflow(state.route_id, state.delivery_mode)?.workflow,
                  ...(typeof routed.objective === 'string' && { objective: routed.objective }),
                  ...(isRecord(routed.scope) && { scope: routed.scope }),
                  ...(isRecord(routed.output_requirements) && { output_requirements: routed.output_requirements }),
              };
    // An explicit payload must not reintroduce unrelated private sources omitted from intake.
    if (stage.contract === 'AUTHOR_DELIVERABLE' || stage.contract === 'REVIEW_IMPLEMENTATION')
        ensure(
            !['notebook_candidates', 'notebook_catalog', 'jira_state', 'attempts', 'journal'].some(
                (key) => key in supplied,
            ),
            'WORKFLOW_SCOPE',
        );
    let payload = stagePayload(stage.contract, base, routed, supplied);
    if (task === 'REFINE_PROMPT' || task === 'REFINE_LOCAL_PROMPT' || task === 'SELECT_LOCAL_CONTEXT')
        payload = refinementPayload(db, state, payload);
    if (task === 'IMPLEMENT' || (task === 'REVIEW_IMPLEMENTATION' && state.route_id !== 'IMPLEMENTATION_REVIEW'))
        bindCodeStage(db, workflowId, task, payload);
    if (task === 'RECOVER_PREPARATION') {
        ensure(published, 'WORKFLOW_PREPARATION_REQUIRED');
        keys(supplied, ['prepared_ref']);
        ensure(!('prepared_ref' in supplied) || isDeepStrictEqual(supplied.prepared_ref, published), 'WORKFLOW_SCOPE');
        payload = { prepared_ref: published };
    }
    if (
        (stage.contract === 'AUTHOR_DELIVERABLE' || stage.contract === 'PREPARE') &&
        (state.delivery_mode === 'JIRA_UPDATE' || state.delivery_mode === 'JIRA_CREATE')
    )
        payload = publicationPayload(db, state, routed, task, payload, args.resolution);
    if (task === 'RECONCILE_PR') {
        const original = db
            .prepare(
                `SELECT handoff FROM workflow_attempts WHERE workflow_id=?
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
    if (stage.contract === 'CONSULT_ARTIFACTS') {
        keys(supplied, []);
        ensure(isRecord(state.prepared_ref), 'WORKFLOW_PREPARATION_REQUIRED');
        const prepared = readPreparation(db, workflowId);
        ensure(isDeepStrictEqual(prepared.ref, state.prepared_ref), 'LOCAL_PREPARATION_INTEGRITY');
        const gaps = effectiveSelectionGaps(localChoice, prepared.body.selection_gaps);
        payload = {
            prepared_ref: state.prepared_ref,
            ...((prepared.body.selection_gaps !== undefined || gaps.length) && { selection_gaps: gaps }),
        };
    }
    if (state.provider === 'local' && task === 'VALIDATE_CODE' && state.checkpoint) {
        ensure(!('checkpoint' in supplied) || supplied.checkpoint === state.checkpoint, 'WORKFLOW_SCOPE');
        payload.checkpoint = state.checkpoint;
        payload.prepared_ref = state.prepared_ref;
    }
    if (stage.contract === 'CONSULT') {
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

    return { task, payload, resumedConsultation };
}
/** Publication survives a lost helper response. Never infer ownership from the newest request on disk. */
export function publishedPreparation(
    db: DatabaseSync,
    workflowId: string,
    handoffId?: string,
): PreparedReference | undefined {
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

export function verifyPreparation(
    db: DatabaseSync,
    workflowId: string,
    handoff: Fields,
    result: unknown,
    decision: string,
) {
    if (contractForTask(handoff.task) !== 'REFINE_PROMPT') return;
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

export function reconciliation(
    db: DatabaseSync,
    workflowId: string,
    row: Fields,
    handoff: Fields & { id: string; payload: Fields },
    args: Fields,
) {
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

    return { published, retry };
}
export function observedDecision(handoff: Fields, checked: ReturnType<Check>) {
    // A failed publisher response cannot establish that no external effect occurred.
    // Consume the observed return, but permit only a correlated read-back attempt.
    if (
        ['APPLY', 'PUBLISH_PR', 'RECONCILE_PR', 'RECONCILE_PUBLICATION'].includes(String(handoff.task)) &&
        ['STOP', 'CHECK_GAPS'].includes(checked.decision)
    )
        checked = { ...checked, decision: 'RECONCILE_ONLY' };
    if (contractForTask(handoff.task) === 'CONSULT' && checked.decision === 'STOP')
        checked = { ...checked, decision: 'RECOVER_ONLY' };

    return checked;
}
