import type { DatabaseSync } from 'node:sqlite';
import { isRecord } from '../src/shared/validation.ts';
import { contractForTask, taskContracts } from './task-contracts.ts';
import type { Stage } from './agent-registry.ts';
import { createHash } from 'node:crypto';
import { inspectableHandoff, validHandoff, receiptIdPattern } from './agent-communication.ts';
import type { Fields } from './workflow-history.ts';
import type { Guidance } from './workflow-diagnostics.ts';
import { workflowContractHash } from './workflow-contract-version.ts';
export const uuid = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/;
const limit = 128 * 1024;
export class LifecycleError extends Error {
    readonly guide: Guidance | undefined;
    constructor(code: string, guide?: Guidance) {
        super(code);
        this.guide = guide;
    }
}
export class DiscoveryConflict extends LifecycleError {
    field: string;
    constructor(field: string) {
        super('WORKFLOW_SCOPE');
        this.field = 'payload.' + field;
    }
}
export function ensure(value: unknown, code: string, guide?: Guidance): asserts value {
    if (!value) throw new LifecycleError(code, guide);
}
export function keys(input: Fields, allowed: string[]) {
    ensure(
        Object.keys(input).every((key) => allowed.includes(key)),
        'WORKFLOW_INPUT',
    );
}
export function text(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0 && value.length <= 1600;
}
export function revision(value: unknown): asserts value is number {
    ensure(Number.isSafeInteger(value) && Number(value) >= 0, 'WORKFLOW_REVISION');
}
export function id(value: unknown): asserts value is string {
    ensure(typeof value === 'string' && uuid.test(value), 'WORKFLOW_ID');
}
export function canonical(value: unknown): string {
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
export function hash(value: unknown) {
    return createHash('sha256').update(canonical(value)).digest('hex');
}
export function object(value: unknown): Fields {
    ensure(typeof value === 'string' && Buffer.byteLength(value) <= limit, 'WORKFLOW_CONTEXT_INVALID');
    const result: unknown = JSON.parse(value);
    ensure(isRecord(result), 'WORKFLOW_CONTEXT_INVALID');
    return result;
}
export function run(db: DatabaseSync, workflowId: string) {
    const row = db.prepare('SELECT contract_sha256,intake,start_key FROM investigations WHERE id=?').get(workflowId);
    ensure(row && typeof row.contract_sha256 === 'string', 'WORKFLOW_NOT_DURABLE');
    return { intake: row.intake, contract_sha256: row.contract_sha256 };
}
export function sameContract(db: DatabaseSync, workflowId: string) {
    ensure(run(db, workflowId).contract_sha256 === workflowContractHash(), 'WORKFLOW_CONTRACT_CHANGED');
}
export function attempt(db: DatabaseSync, workflowId: string, handoff: unknown, inspect = false) {
    ensure(typeof handoff === 'string' && receiptIdPattern.test(handoff), 'WORKFLOW_ATTEMPT');
    const row = db
        .prepare('SELECT * FROM workflow_attempts WHERE workflow_id=? AND handoff_id=?')
        .get(workflowId, handoff);
    ensure(row, 'WORKFLOW_ATTEMPT');
    const envelope = object(row.handoff);
    const validate = inspect ? inspectableHandoff : validHandoff;
    ensure(
        validate(envelope) &&
            envelope.id === handoff &&
            envelope.to === row.agent &&
            envelope.task === row.task &&
            hash(envelope) === row.handoff_sha256,
        'WORKFLOW_CONTEXT_INVALID',
    );
    if (row.receipt !== null) ensure(hash(object(row.receipt)) === row.receipt_sha256, 'WORKFLOW_RESULT_INVALID');
    return { row, handoff: envelope };
}
function inputs(db: DatabaseSync, workflowId: string, ids: unknown, inspect: boolean) {
    ensure(Array.isArray(ids) && ids.length <= 8 && new Set(ids).size === ids.length, 'WORKFLOW_INPUT_REFS');
    return ids.map((item) => {
        const { row } = attempt(db, workflowId, item, inspect);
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
/** Project only evidence bound before this reservation. Caller-supplied refs can
 * confirm the contract selection but cannot widen it. */
export function selectInputs(db: DatabaseSync, workflowId: string, stage: Stage, requested: unknown) {
    const rows = db
        .prepare(
            `SELECT r.handoff_id,r.task,s.position,a.stage_id
        FROM agent_receipts r JOIN workflow_attempts a USING(workflow_id,handoff_id)
        LEFT JOIN workflow_steps s USING(workflow_id,handoff_id)
        WHERE r.workflow_id=? AND (s.position IS NOT NULL OR r.revision=(SELECT max(revision) FROM agent_receipts WHERE workflow_id=?))
        ORDER BY r.revision`,
        )
        .all(workflowId, workflowId);
    const ids = rows
        .filter((r) =>
            r.position !== null
                ? taskContracts[stage.contract]!.inputs?.includes(contractForTask(r.task)!)
                : r.stage_id === stage.id,
        )
        .map((r) => String(r.handoff_id));
    ensure(
        requested === undefined ||
            (Array.isArray(requested) && requested.length <= 8 && requested.every((ref) => ids.includes(ref))),
        'WORKFLOW_INPUT_REFS',
    );
    return ids;
}

function pick(source: Fields, fields: string[]) {
    return Object.fromEntries(
        fields.filter((field) => Object.hasOwn(source, field)).map((field) => [field, source[field]]),
    );
}
// ae0dfc0 and b632685 sealed the same consultation view. Only ae0dfc0
// also used the smaller technical opinion.
const firstContract = 'c430b4879362b40504fdea666d2db750560dc90b60318013dec7764bfcfd4852';
const previousContract = '3bbad617c611ac46723bdfb3976373834175d474309385b69fce359316117169';
const earlierConsultation = ['status', 'review', 'limitations', 'evidence', 'answer', 'report_ref', 'prepared_ref'];
const consultation = [
    'status',
    'review',
    'report_ref',
    'prepared_ref',
    'mode',
    'request_id',
    'scope',
    'conclusion',
    'findings',
    'evidence',
    'limitations',
    'relationships',
    'flow',
    'diagram',
    'hypotheses',
    'impacts',
    'business_rules',
    'data_lineage',
    'alternatives',
    'validation',
    'recommended_actions',
];
const earlierOpinion = [
    'status',
    'validation_status',
    'local_evidence',
    'test_strategy',
    'baseline',
    'finding_ids',
    'findings',
    'plan',
    'plan_sha256',
    'evidence',
    'limitations',
    'readiness',
    'recommendations',
    'acceptance',
    'revision',
    'scope',
];
const technicalOpinion = [
    ...earlierOpinion,
    'work_item',
    'consultation_status',
    'request_id',
    'request_ids',
    'summary',
    'conclusion',
    'conclusions',
    'claims',
    'as_is',
    'decisions',
    'to_be',
    'contracts',
    'impacts',
    'diagram',
    'diagrams',
    'requirements',
    'acceptance_criteria',
    'delivery',
    'acceptance_trace',
    'validation_plan',
    'not_executed',
    'risks',
    'open_questions',
    'recommended_next_step',
    'references',
];

// Upgrades preserve the business revision. The first upgrade at or after
// reservation identifies the original contract, even across consecutive upgrades.
function reservationContract(db: DatabaseSync, workflowId: string, revision: number, current: string) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workflow_upgrades'").get())
        return current;
    return String(
        db
            .prepare(
                'SELECT from_sha256 FROM workflow_upgrades WHERE workflow_id=? AND revision>=? ORDER BY revision, rowid LIMIT 1',
            )
            .get(workflowId, revision)?.from_sha256 ?? current,
    );
}

export function projectReceipt(contract: string, receipt: Fields, origin?: string): Fields {
    if (!isRecord(receipt.result)) return receipt;
    const source = contractForTask(receipt.task);
    if (source === 'CLASSIFY_INTENT' && contract !== 'REFINE_PROMPT')
        return {
            ...receipt,
            result: pick(receipt.result, [
                'route_id',
                'delivery_mode',
                'scope',
                'objective',
                'output_requirements',
                'authorization',
                'limitations',
            ]),
        };
    if (source === 'CONSULT_ARTIFACTS')
        return {
            ...receipt,
            result: pick(receipt.result, [
                ...consultation,
                'provider',
                'configured_model',
                'observed_model',
                'abstention',
                'diagram_unavailable',
                'verification',
                'coverage',
            ]),
        };
    if (source === 'CONSULT' && contract !== 'CONSULT')
        return {
            ...receipt,
            result: pick(
                receipt.result,
                origin === firstContract || origin === previousContract ? earlierConsultation : consultation,
            ),
        };
    if (contract === 'AUTHOR_DELIVERABLE' && source === 'VALIDATE_CODE')
        return {
            ...receipt,
            result: pick(receipt.result, origin === firstContract ? earlierOpinion : technicalOpinion),
        };
    return receipt;
}

export function packet(
    db: DatabaseSync,
    workflowId: string,
    row: Fields,
    handoff: Fields,
    ids: unknown,
    inspect = false,
) {
    const contract = contractForTask(row.task)!;
    const workflow = run(db, workflowId);
    const intake = object(workflow.intake);
    const selected = inputs(db, workflowId, ids, inspect);
    const origin =
        row.reserved_revision !== undefined &&
        (contract === 'AUTHOR_DELIVERABLE' || contract === 'VALIDATE_CODE') &&
        selected.some(({ receipt }) => receipt.task === 'VALIDATE_CODE' || contractForTask(receipt.task) === 'CONSULT')
            ? reservationContract(db, workflowId, Number(row.reserved_revision), workflow.contract_sha256)
            : undefined;
    const decision = db
        .prepare(
            'SELECT decision,checkpoint FROM user_decisions WHERE workflow_id=? AND revision<? ORDER BY revision DESC LIMIT 1',
        )
        .get(workflowId, Number(row.revision));
    return {
        handoff,
        stage_id: row.stage_id,
        contract,
        workflow_id: workflowId,
        revision: row.revision,
        ...(decision && { review_decision: decision }),
        intake:
            contract === 'CLASSIFY_INTENT'
                ? intake
                : pick(
                      intake,
                      taskContracts[contract]!.requiresPreparation
                          ? ['constraints', 'limitations']
                          : [
                                'request',
                                'objective',
                                'scope',
                                'origin',
                                'revision',
                                'authorization',
                                'limitations',
                                'constraints',
                                'acceptance',
                                'audience',
                                'format',
                                'territory',
                                'facts',
                                'evidence_refs',
                            ],
                  ),
        inputs: selected.map((input) => ({
            ...input,
            receipt: projectReceipt(contract, input.receipt, origin),
        })),
    };
}

/** A reconciliation can increment revision, but it may not change the original
 * request, evidence, stage, actor or human decision shown to the executor. */
export function storedPacket(db: DatabaseSync, workflowId: string, row: Fields, handoff: Fields, inspect = false) {
    const ids: unknown = JSON.parse(String(row.inputs));
    if (row.reserved_revision === null) {
        // Schema v2 did not persist the original projection or its revision.
        // Show the historical handoff only for inspection. Never invent a snapshot.
        return { workflow_id: workflowId, handoff, legacy: true };
    }
    const projected = packet(db, workflowId, { ...row, revision: row.reserved_revision }, handoff, ids, inspect);
    ensure(hash(projected) === row.projection_sha256, 'WORKFLOW_CONTEXT_INVALID');
    return projected;
}
