import { pinnedStages, stageMatches } from './workflow-composition.ts';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { DatabaseSync } from 'node:sqlite';
import { transaction, withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import { isRecord } from '../src/shared/validation.ts';
import { digestPattern, inspectableHandoff, receiptIdPattern, validHandoff } from './agent-communication.ts';
import { isPreparedId, PreparationError } from './consultation-paths.ts';
import { readPreparation } from './consultation-storage.ts';
import type { PreparedReference } from './consultation-preparation.ts';
import { workflowContractHash } from './workflow-contract-version.ts';

export interface WorkflowBinding {
    workflow_id: string;
    handoff_id: string;
}

const uuid = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/;

function ensure(value: unknown, code: string): asserts value {
    if (!value)
        throw new PreparationError(
            code,
            'Vínculo do workflow ausente, divergente ou desatualizado. Preserve a referência.',
        );
}

/** Correlation, not authentication of the caller or proof of human authorization. */
export function validateWorkflowBinding(value: unknown): asserts value is WorkflowBinding {
    ensure(
        isRecord(value) &&
            Object.keys(value).length === 2 &&
            typeof value.workflow_id === 'string' &&
            uuid.test(value.workflow_id) &&
            typeof value.handoff_id === 'string' &&
            receiptIdPattern.test(value.handoff_id),
        'INVALID_WORKFLOW_BINDING',
    );
}

function reference(ref: PreparedReference) {
    ensure(
        isRecord(ref) &&
            Object.keys(ref).length === 3 &&
            typeof ref.request_id === 'string' &&
            isPreparedId(ref.request_id) &&
            typeof ref.sha256 === 'string' &&
            digestPattern.test(ref.sha256) &&
            typeof ref.source_receipt_id === 'string' &&
            receiptIdPattern.test(ref.source_receipt_id),
        'WORKFLOW_PREPARATION_MISMATCH',
    );
}

function active<T>(root: string, action: (db: DatabaseSync) => T): T {
    const result = withWorkflowDb(root, (db) => ({ value: action(db) }));
    ensure(result, 'WORKFLOW_STORAGE_REQUIRED');
    return result.value;
}

function attempt(
    db: DatabaseSync,
    binding: WorkflowBinding,
    agent?: string,
    task?: string | readonly string[],
    mode: 'execute' | 'recover' | 'read' | 'inspect' = 'execute',
) {
    const row = db
        .prepare(
            `SELECT a.stage_id,a.agent,a.task,a.handoff,a.handoff_sha256,a.status,a.revision,
            i.revision AS current_revision,i.status AS workflow_status,i.contract_sha256
            FROM workflow_attempts a JOIN investigations i ON i.id=a.workflow_id
            WHERE a.workflow_id=? AND a.handoff_id=?`,
        )
        .get(binding.workflow_id, binding.handoff_id);
    ensure(row, 'WORKFLOW_ATTEMPT_NOT_FOUND');
    if (mode !== 'read' && mode !== 'inspect') {
        let currentContract: string;
        try {
            currentContract = workflowContractHash();
        } catch {
            throw new PreparationError(
                'WORKFLOW_CONTRACT_CHANGED',
                'O contrato mudou. Reinicie o servidor e confira o fluxo antes de executar.',
            );
        }
        ensure(row.contract_sha256 === currentContract, 'WORKFLOW_CONTRACT_CHANGED');
        const stage = pinnedStages(db, binding.workflow_id).find((s) => s.id === row.stage_id);
        ensure(stage && stageMatches(stage, row.agent, row.task), 'WORKFLOW_ATTEMPT_MISMATCH');
        ensure(
            row.revision === row.current_revision &&
                row.workflow_status !== 'END' &&
                row.workflow_status !== 'AWAITING_USER_DECISION' &&
                (row.status === 'RESERVED' ||
                    (mode === 'recover' && (row.status === 'UNCERTAIN' || row.status === 'RESULT_READY'))),
            'WORKFLOW_ATTEMPT_STALE',
        );
    }
    ensure(
        (agent === undefined || row.agent === agent) &&
            (task === undefined || (Array.isArray(task) ? task.includes(row.task as string) : row.task === task)),
        'WORKFLOW_ATTEMPT_MISMATCH',
    );
    ensure(typeof row.handoff === 'string', 'WORKFLOW_ATTEMPT_MISMATCH');
    const handoff: unknown = JSON.parse(row.handoff);
    const validate = mode === 'inspect' ? inspectableHandoff : validHandoff;
    ensure(
        validate(handoff) &&
            handoff.id === binding.handoff_id &&
            handoff.to === row.agent &&
            handoff.task === row.task &&
            createHash('sha256').update(row.handoff).digest('hex') === row.handoff_sha256,
        'WORKFLOW_ATTEMPT_MISMATCH',
    );
    return handoff;
}

export function assertWorkflowBinding(
    root: string,
    binding: WorkflowBinding,
    agent: string | undefined,
    task: string | readonly string[],
    recoverOnly = false,
) {
    validateWorkflowBinding(binding);
    return active(root, (db) => attempt(db, binding, agent, task, recoverOnly ? 'recover' : 'execute'));
}

/** Check ownership before reading a draft or preparation, including legacy CLI entry points. */
export function assertPreparationOwner(root: string, requestId: string, binding?: WorkflowBinding) {
    ensure(isPreparedId(requestId), 'WORKFLOW_PREPARATION_MISMATCH');
    if (binding) validateWorkflowBinding(binding);
    return withWorkflowDb(root, (db) => {
        const row = db.prepare('SELECT workflow_id FROM workflow_preparations WHERE request_id=?').get(requestId);
        ensure(!row || binding, 'WORKFLOW_BINDING_REQUIRED');
        ensure(!row || row.workflow_id === binding?.workflow_id, 'WORKFLOW_PREPARATION_MISMATCH');
        return !!row;
    });
}

/** A machine's allowlist cannot override an explicit destination or narrow the original scope. */
export function preparationInScope(payload: Record<string, unknown>, result: Record<string, unknown>) {
    const history = payload.clarification_history;
    if (
        Array.isArray(history) &&
        history.length &&
        (!Array.isArray(result.clarification_history) ||
            !isDeepStrictEqual(history, result.clarification_history.slice(0, history.length)))
    )
        return false;
    for (const key of ['route_id', 'workflow', 'notebook_id', 'evidence_sha256']) {
        if (payload[key] != null && payload[key] !== result[key]) return false;
    }
    for (const key of ['scope', 'output_requirements', 'source_selection']) {
        const expected = payload[key];
        if (expected == null) continue;
        const actual = result[key];
        if (!isRecord(expected) || !isRecord(actual)) return false;
        for (const [field, value] of Object.entries(expected)) {
            if (value != null && !isDeepStrictEqual(value, actual[field])) return false;
        }
    }
    return true;
}

/** Publish and link in one transaction so a bound artifact is never briefly available as a manual request. */
export function bindWorkflowPreparation(
    root: string,
    binding: WorkflowBinding,
    ref: PreparedReference,
    projection: Record<string, unknown>,
    publish?: (db: DatabaseSync) => void,
) {
    validateWorkflowBinding(binding);
    reference(ref);
    return active(root, (db) =>
        transaction(db, () => {
            const handoff = attempt(db, binding, undefined, ['REFINE_PROMPT', 'RECOVER_PREPARATION']);
            ensure(
                handoff.task === 'REFINE_PROMPT'
                    ? ref.source_receipt_id === handoff.id
                    : isDeepStrictEqual(handoff.payload.prepared_ref, ref),
                'WORKFLOW_PREPARATION_MISMATCH',
            );
            const prior = db.prepare('SELECT * FROM workflow_preparations WHERE request_id=?').get(ref.request_id);
            ensure(
                prior
                    ? prior.workflow_id === binding.workflow_id &&
                          prior.preparation_sha256 === ref.sha256 &&
                          prior.source_receipt_id === ref.source_receipt_id
                    : handoff.task === 'REFINE_PROMPT' &&
                          !db
                              .prepare(
                                  'SELECT 1 FROM workflow_preparations WHERE workflow_id=? AND source_receipt_id=?',
                              )
                              .get(binding.workflow_id, handoff.id),
                'WORKFLOW_PREPARATION_MISMATCH',
            );
            const source =
                handoff.task === 'REFINE_PROMPT'
                    ? handoff
                    : attempt(
                          db,
                          { workflow_id: binding.workflow_id, handoff_id: ref.source_receipt_id },
                          undefined,
                          'REFINE_PROMPT',
                          'read',
                      );
            ensure(preparationInScope(source.payload, projection), 'WORKFLOW_SCOPE');
            publish?.(db);
            const bytes = readPreparation(db, ref.request_id);
            ensure(
                bytes && createHash('sha256').update(bytes).digest('hex') === ref.sha256,
                'WORKFLOW_PREPARATION_MISMATCH',
            );
            const artifact: unknown = JSON.parse(bytes.toString());
            ensure(
                isRecord(artifact) &&
                    isRecord(artifact.receipt) &&
                    artifact.receipt.id === ref.source_receipt_id &&
                    artifact.receipt.agent === source.to &&
                    artifact.receipt.return_to === handoff.from,
                'WORKFLOW_PREPARATION_MISMATCH',
            );
            db.prepare(
                'INSERT INTO workflow_preparations(workflow_id,request_id,preparation_sha256,source_receipt_id) VALUES(?,?,?,?) ON CONFLICT(request_id) DO NOTHING',
            ).run(binding.workflow_id, ref.request_id, ref.sha256, ref.source_receipt_id);
        }),
    );
}

/** A prepared effect must match both its stored owner and the exact active handoff reference. */
export function assertWorkflowPreparation(
    root: string,
    ref: PreparedReference,
    binding?: WorkflowBinding,
    recoverOnly = false,
    retryNotSent = false,
) {
    reference(ref);
    if (!binding) {
        assertPreparationOwner(root, ref.request_id);
        return;
    }
    validateWorkflowBinding(binding);
    active(root, (db) => {
        const handoff = attempt(
            db,
            binding,
            undefined,
            recoverOnly ? ['CONSULT', 'RECOVER_CONSULTATION'] : 'CONSULT',
            recoverOnly ? 'recover' : 'execute',
        );
        ensure(recoverOnly || retryNotSent === (handoff.payload.retry_not_sent === true), 'WORKFLOW_RETRY_MISMATCH');
        const row = db.prepare('SELECT * FROM workflow_preparations WHERE request_id=?').get(ref.request_id);
        ensure(
            row?.workflow_id === binding.workflow_id &&
                row.preparation_sha256 === ref.sha256 &&
                row.source_receipt_id === ref.source_receipt_id &&
                isDeepStrictEqual(handoff.payload.prepared_ref, ref),
            'WORKFLOW_PREPARATION_MISMATCH',
        );
    });
}

/** Optional durable correlation for local result readers; it never grants permission to execute. */
export function assertWorkflowRead(root: string, binding: WorkflowBinding, ref: PreparedReference) {
    validateWorkflowBinding(binding);
    reference(ref);
    active(root, (db) => {
        attempt(db, binding, undefined, undefined, 'inspect');
        const row = db.prepare('SELECT * FROM workflow_preparations WHERE request_id=?').get(ref.request_id);
        ensure(
            row?.workflow_id === binding.workflow_id &&
                row.preparation_sha256 === ref.sha256 &&
                row.source_receipt_id === ref.source_receipt_id,
            'WORKFLOW_PREPARATION_MISMATCH',
        );
    });
}
