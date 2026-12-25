import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { transaction, withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import { localCatalog, pinLocalCatalog } from '../src/application/local/catalog.ts';
import { verifiedFile } from '../src/application/local/verified-file.ts';
import { isRecord } from '../src/shared/validation.ts';
import { localRequest, policy, sanitized } from './local-contract.ts';
import { readPreparation, recoverReport } from './local-report.ts';
import {
    attempt,
    ensure,
    hash,
    keys,
    LifecycleError,
    object,
    sameContract,
    storedPacket,
    text,
} from './workflow-packet.ts';
import type { Request } from './implementation-resolution.ts';
import type { Fields } from './workflow-history.ts';

// A checkpoint seals the request, preparation receipt, preparation hash and report bytes.
// A later authorization can narrow the project set, never substitute a current generation.
function original(root: string, db: DatabaseSync, checkpoint: string, origin?: string, implementing = false) {
    const request = checkpoint.split(':')[0]!;
    ensure(localRequest.test(request), 'LOCAL_REQUEST');
    const row = db
        .prepare(
            `SELECT r.workflow_id,r.handoff_id FROM local_reports r
     JOIN investigations i ON i.id=r.workflow_id AND i.provider='local'
     JOIN agent_receipts a ON a.workflow_id=r.workflow_id AND a.handoff_id=r.handoff_id AND a.checkpoint=r.checkpoint
     JOIN user_decisions d ON d.workflow_id=r.workflow_id AND d.checkpoint=r.checkpoint
     WHERE r.checkpoint=? AND r.request_id=? AND
     ((? IS NULL AND d.decision='VALIDATE') OR (i.id=? AND i.status='END'
        AND (i.route_id IN ('SUPPORT_NOTEBOOK','SUPPORT_EXTERNAL_NOTEBOOK') OR
        (?=1 AND i.route_id IN ('LT_NOTEBOOK','LT_EXTERNAL_NOTEBOOK') AND d.decision='VALIDATE'))))`,
        )
        .get(checkpoint, request, origin ?? null, origin ?? null, Number(implementing));
    ensure(row, 'LOCAL_REVIEW_REQUIRED');
    const workflow = String(row.workflow_id);
    const { body, ref } = readPreparation(db, workflow);
    ensure(policy(root).scopes.includes(body.scope), 'LOCAL_SCOPE_DENIED');
    const { result } = recoverReport(root, db, {
        workflow_id: workflow,
        handoff_id: String(row.handoff_id),
        request_id: request,
        lineage: body.lineage,
    });
    const accepted = attempt(db, workflow, row.handoff_id, true).row;
    ensure(
        accepted.status === 'COMPLETED' &&
            isDeepStrictEqual(object(accepted.receipt).result, result) &&
            isDeepStrictEqual(result.prepared_ref, ref) &&
            isRecord(result.report_ref) &&
            [request, ref.source_receipt_id, ref.sha256, result.report_ref.sha256].join(':') === checkpoint,
        'LOCAL_REVIEW_INTEGRITY',
    );
    const catalog = localCatalog(db, body.catalog_id);
    const selected = db.prepare('SELECT * FROM local_selection WHERE workflow_id=?').get(workflow);
    ensure(
        catalog.scope === body.scope &&
            catalog.environment === body.environment &&
            selected?.scope === body.scope &&
            selected.catalog_id === body.catalog_id &&
            selected.projects === JSON.stringify(body.projects.map((p) => p.id)) &&
            body.projects.every((p) => catalog.projects.some((v) => isDeepStrictEqual(p, v))),
        'LOCAL_SELECTION',
    );
    return {
        ref,
        review: result.review,
        environment: catalog.environment,
        selection: { provider: 'local' as const, scope: body.scope, catalog_id: catalog.id, projects: body.projects },
    };
}

function authorized(
    root: string,
    db: DatabaseSync,
    origin: string,
    command: unknown,
    scope: unknown,
    implementing: boolean,
) {
    ensure(isRecord(command), 'LOCAL_REVIEW_REQUIRED');
    keys(command, ['decision', 'checkpoint', 'focus', 'projects', ...(implementing ? ['finding_ids'] : [])]);
    const findings = command.finding_ids;
    if (implementing)
        ensure(
            Array.isArray(findings) &&
                findings.length &&
                findings.length <= 24 &&
                findings.every((id) => typeof id === 'string' && /^A[0-9]{1,6}$/.test(id)) &&
                new Set(findings).size === findings.length,
            'LOCAL_REVIEW_SCOPE',
        );
    const { decision, checkpoint, focus, projects } = command;
    ensure(
        decision === (implementing ? 'IMPLEMENT' : 'VALIDATE') &&
            text(checkpoint) &&
            text(focus) &&
            sanitized(focus, policy(root).sanitize) &&
            Array.isArray(projects) &&
            projects.length &&
            new Set(projects).size === projects.length,
        'LOCAL_REVIEW_REQUIRED',
    );
    const { selection, ref, review, environment } = original(root, db, checkpoint, origin, implementing);
    const subset = selection.projects.filter((p) => projects.includes(p.id));
    ensure(subset.length === projects.length && isRecord(scope), 'LOCAL_REVIEW_SCOPE');
    const { environment: requested, revision, repositories = [] } = scope;
    ensure(requested == null || requested === environment, 'LOCAL_REVIEW_SCOPE');
    ensure(
        revision == null ||
            (text(revision) &&
                subset.every(
                    (p) => p.commit?.startsWith(revision) || p.snapshot === revision || p.branch === revision,
                )),
        'LOCAL_REVIEW_SCOPE',
    );
    const matches = (p: (typeof subset)[number], value: unknown) =>
        p.repo === value || p.name === value || p.id === value;
    ensure(
        Array.isArray(repositories) &&
            repositories.every((v: unknown) => subset.some((p) => matches(p, v))) &&
            (!repositories.length || subset.every((p) => repositories.some((v: unknown) => matches(p, v)))),
        'LOCAL_REVIEW_SCOPE',
    );
    for (const project of subset) {
        const territory = project.task.slice(0, 16);
        const generation = db
            .prepare(
                "SELECT manifest_identity FROM local_generations WHERE id=? AND territory=? AND generation=? AND status='ready'",
            )
            .get(project.id, territory, project.generation);
        ensure(generation, 'LOCAL_GENERATION_UNAVAILABLE');
        try {
            verifiedFile(root, territory, project.generation, 'manifest.json', String(generation.manifest_identity));
        } catch {
            throw new LifecycleError('LOCAL_GENERATION_UNAVAILABLE');
        }
    }
    return {
        selection: { ...selection, projects: subset },
        focus,
        checkpoint,
        prepared_ref: ref,
        review,
        origin,
        ...(implementing && { intent: 'IMPLEMENT', finding_ids: [...(findings as string[])].sort() }),
    };
}

// Only prepare_workflow.next can create this binding, in the reservation's write transaction.
export function prepareLocalValidation(
    root: string,
    db: DatabaseSync,
    workflow: string,
    parent: unknown,
    command: unknown,
    payload: Fields,
    implementing: boolean,
) {
    ensure(typeof parent === 'string', 'LOCAL_REVIEW_REQUIRED');
    const grant = authorized(root, db, parent, command, payload.scope, implementing);
    const { selection, focus, checkpoint, prepared_ref, review } = grant;
    const ids = selection.projects.map((p) => p.id);
    pinLocalCatalog(db, workflow, selection.catalog_id, ids);
    Object.assign(payload, {
        checkpoint,
        prepared_ref,
        review,
        focus,
        projects: ids,
        origin: parent,
        ...(implementing && { intent: grant.intent, finding_ids: grant.finding_ids }),
    });
    return (handoff: string) => {
        const binding = hash({ workflow, handoff, grant, payload });
        db.prepare('INSERT INTO local_validations VALUES(?,?,?,?,?,?)').run(
            workflow,
            handoff,
            parent,
            checkpoint,
            focus,
            binding,
        );
    };
}

// Historical reads use the exact handoff, regardless of its execution status.
// The accepted step (or the only live reservation) selects a capability for the CLI.
function verifyBinding(root: string, db: DatabaseSync, workflow: string, handoff: string, execution = false) {
    const link = db
        .prepare(
            `SELECT v.*, i.route_id, i.status AS flow_status
        FROM local_validations v JOIN investigations i ON i.id=v.workflow_id
        WHERE i.provider='local' AND i.parent_id=v.origin AND v.workflow_id=? AND v.handoff_id=?`,
        )
        .get(workflow, handoff);
    ensure(link, 'LOCAL_REVIEW_REQUIRED');
    const { row, handoff: envelope } = attempt(db, workflow, handoff, true);
    const { payload } = envelope;
    const implementing = link.route_id === 'IMPLEMENTATION';
    ensure(
        row.task === 'VALIDATE_CODE' &&
            row.stage_id === 'validation' &&
            (implementing || link.route_id === 'LT_REVIEW') &&
            payload.route_id === link.route_id,
        'LOCAL_REVIEW_INTEGRITY',
    );
    const proof = authorized(
        root,
        db,
        String(link.origin),
        {
            decision: implementing ? 'IMPLEMENT' : 'VALIDATE',
            focus: link.focus,
            checkpoint: link.checkpoint,
            projects: payload.projects,
            ...(implementing && { finding_ids: payload.finding_ids }),
        },
        payload.scope,
        implementing,
    );
    ensure(hash({ workflow, handoff, grant: proof, payload }) === link.binding, 'LOCAL_REVIEW_INTEGRITY');
    storedPacket(db, workflow, row, envelope, true);
    const { selection } = proof;
    if (execution) {
        sameContract(db, workflow);
        ensure(
            link.flow_status !== 'END' &&
                selection.projects.every((p) =>
                    db
                        .prepare('SELECT 1 FROM local_pins WHERE workflow=? AND catalog=? AND project=?')
                        .get(workflow, selection.catalog_id, p.id),
                ),
            'LOCAL_GENERATION_UNAVAILABLE',
        );
    }
    return { selection, payload, implementing };
}

export function checkLocalValidation(root: string, db: DatabaseSync, workflow: string, requested: unknown) {
    // Start from attempts, not grants. Deleting a mandatory link must never remove the guard.
    const rows = db
        .prepare(
            `SELECT a.handoff_id FROM workflow_attempts a
        JOIN investigations i ON i.id=a.workflow_id
        LEFT JOIN local_validations v USING(workflow_id,handoff_id)
        WHERE a.workflow_id=? AND (v.workflow_id IS NOT NULL OR
          (i.provider='local' AND i.route_id IN ('LT_REVIEW','IMPLEMENTATION') AND a.task='VALIDATE_CODE'))`,
        )
        .all(workflow);
    const direct = rows.find((r) => r.handoff_id === requested);
    // Later packets can project earlier receipts. Check every dependency instead of
    // picking an arbitrary attempt when there have been reconciliations or retries.
    for (const row of direct ? [direct] : rows) verifyBinding(root, db, workflow, String(row.handoff_id));
}

function approvedOpinion(db: DatabaseSync, workflow: string) {
    const accepted = db
        .prepare(
            `SELECT s.handoff_id FROM workflow_steps s
        JOIN agent_receipts r USING(workflow_id,handoff_id)
        WHERE s.workflow_id=? AND r.task='VALIDATE_CODE' AND r.decision='COMPLETE'`,
        )
        .all(workflow);
    ensure(accepted.length === 1, 'LOCAL_REVIEW_REQUIRED');
    const id = String(accepted[0]!.handoff_id);
    const { row, handoff } = attempt(db, workflow, id);
    const opinion = object(row.receipt).result;
    ensure(
        row.status === 'COMPLETED' &&
            handoff.payload.intent === 'IMPLEMENT' &&
            isRecord(opinion) &&
            opinion.validation_status === 'COMPLETE' &&
            opinion.readiness === 'READY_FOR_LT_REVIEW' &&
            opinion.unchanged === true &&
            opinion.checkpoint === handoff.payload.checkpoint &&
            isDeepStrictEqual(opinion.finding_ids, handoff.payload.finding_ids),
        'LOCAL_REVIEW_INTEGRITY',
    );
    return { id, opinion };
}

export function bindLocalImplementation(root: string, db: DatabaseSync, workflow: string, payload: Fields) {
    const { id, opinion } = approvedOpinion(db, workflow);
    const { selection } = verifyBinding(root, db, workflow, id, true);
    ensure(
        Array.isArray(opinion.targets) &&
            opinion.targets.every(
                (t) =>
                    isRecord(t) &&
                    selection.projects.some(
                        (p) =>
                            p.id === t.source_id &&
                            p.repo === t.repository &&
                            p.branch === t.branch &&
                            p.commit === t.head,
                    ),
            ),
        'LOCAL_REVIEW_SCOPE',
    );
    const fields: Fields = { validation_handoff: id };
    for (const key of ['request', 'checkpoint', 'finding_ids', 'plan_sha256', 'targets']) fields[key] = opinion[key];
    for (const [key, value] of Object.entries(fields)) {
        ensure(!(key in payload) || isDeepStrictEqual(value, payload[key]), 'LOCAL_REVIEW_SCOPE');
        payload[key] = value;
    }
}

type ImplementationUse = {
    workflow: string;
    operation: string;
    name: string;
    request?: Request | undefined;
    digest?: string | undefined;
};

function forImplementation(root: string, db: DatabaseSync, checkpoint: string, use: ImplementationUse) {
    const { workflow, operation, request, digest, name } = use;
    const writing = operation === 'isolate';
    const checkout = writing || operation === 'resume' || operation === 'inspect';
    const live = db
        .prepare(
            `SELECT a.handoff_id FROM workflow_attempts a JOIN investigations i ON i.id=a.workflow_id
        WHERE i.id=? AND i.status=a.agent AND i.revision=a.revision AND a.status='RESERVED' AND a.task='VALIDATE_CODE'`,
        )
        .get(workflow);
    const approval = checkout ? approvedOpinion(db, workflow) : undefined;
    const id = approval?.id ?? live?.handoff_id;
    ensure(id, 'LOCAL_REVIEW_REQUIRED');
    const { selection, payload, implementing } = verifyBinding(root, db, workflow, String(id), !checkout || writing);
    ensure(implementing && payload.checkpoint === checkpoint, 'LOCAL_REVIEW_REQUIRED');
    if (request)
        ensure(
            isDeepStrictEqual(request.finding_ids, payload.finding_ids) &&
                request.targets.every((t) =>
                    selection.projects.some((p) => p.id === t.source_id && p.commit === t.head),
                ),
            'LOCAL_REVIEW_SCOPE',
        );
    if (approval) {
        const { opinion } = approval;
        ensure(
            request &&
                name === opinion.request &&
                digest === opinion.plan_sha256 &&
                Array.isArray(opinion.targets) &&
                opinion.targets.length === request.targets.length &&
                request.targets.every((target, i) => {
                    const t = (opinion.targets as Fields[])[i]!;
                    const project = selection.projects.find((p) => p.id === target.source_id)!;
                    return (
                        t.repository === project.repo &&
                        t.branch === project.branch &&
                        t.source_id === target.source_id &&
                        t.head === target.head &&
                        isDeepStrictEqual(t.files, target.files) &&
                        isDeepStrictEqual(t.new_files ?? [], target.new_files)
                    );
                }),
            'LOCAL_REVIEW_SCOPE',
        );
        const stages = db
            .prepare(
                `SELECT a.handoff_id FROM workflow_attempts a JOIN investigations i ON i.id=a.workflow_id
            WHERE i.id=? AND a.task='IMPLEMENT' AND a.status<>'NOT_RUN'
            AND (?=0 OR (i.status=a.agent AND i.revision=a.revision AND a.status='RESERVED'))`,
            )
            .all(workflow, Number(writing));
        ensure(stages.length === 1, 'LOCAL_REVIEW_REQUIRED');
        const { row, handoff } = attempt(db, workflow, stages[0]!.handoff_id);
        storedPacket(db, workflow, row, handoff);
        const bound = handoff.payload;
        ensure(
            bound.implementation_authorized === true &&
                bound.unchanged === true &&
                bound.validation_handoff === id &&
                bound.request === name &&
                bound.plan_sha256 === digest &&
                bound.checkpoint === checkpoint &&
                isDeepStrictEqual(bound.finding_ids, request.finding_ids) &&
                isDeepStrictEqual(bound.targets, opinion.targets),
            'LOCAL_REVIEW_INTEGRITY',
        );
    }
    return selection;
}

export function verifyLocalReview(
    root: string,
    checkpoint: string,
    workflow?: string,
    implementation?: ImplementationUse,
) {
    const selection = withWorkflowDb(root, (db) =>
        transaction(
            db,
            () => {
                if (implementation) return forImplementation(root, db, checkpoint, implementation);
                if (workflow === undefined) return original(root, db, checkpoint).selection;
                const live = db
                    .prepare(
                        `SELECT v.handoff_id FROM local_validations v JOIN investigations i ON i.id=v.workflow_id
          JOIN workflow_attempts a USING(workflow_id,handoff_id)
          WHERE i.id=? AND i.route_id='LT_REVIEW' AND i.status=a.agent AND i.revision=a.revision
          AND a.status='RESERVED' AND v.checkpoint=?`,
                    )
                    .get(workflow, checkpoint);
                ensure(live, 'LOCAL_REVIEW_REQUIRED');
                return verifyBinding(root, db, workflow, String(live.handoff_id), true).selection;
            },
            'DEFERRED',
        ),
    );
    ensure(selection, 'WORKFLOW_STORAGE_REQUIRED');
    return selection;
}
