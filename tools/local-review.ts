import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { transaction, withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import { localCatalog, pinLocalCatalog } from '../src/application/local/catalog.ts';
import { verifiedFile } from '../src/application/local/verified-file.ts';
import { isRecord } from '../src/shared/validation.ts';
import { localRequest, policy, sanitized } from './local-contract.ts';
import { readPreparation, recoverReport } from './local-report.ts';
import { attempt, ensure, hash, keys, LifecycleError, object, sameContract, text } from './workflow-packet.ts';
import type { Fields } from './workflow-history.ts';

// A checkpoint seals the request, preparation receipt, preparation hash and report bytes.
// A later authorization can narrow the project set, never substitute a current generation.
function original(root: string, db: DatabaseSync, checkpoint: string, origin?: string) {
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
        AND i.route_id IN ('SUPPORT_NOTEBOOK','SUPPORT_EXTERNAL_NOTEBOOK')))`,
        )
        .get(checkpoint, request, origin ?? null, origin ?? null);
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

function authorized(root: string, db: DatabaseSync, origin: string, command: unknown, scope: unknown) {
    ensure(isRecord(command), 'LOCAL_REVIEW_REQUIRED');
    keys(command, ['decision', 'checkpoint', 'focus', 'projects']);
    const { decision, checkpoint, focus, projects } = command;
    ensure(
        decision === 'VALIDATE' &&
            text(checkpoint) &&
            text(focus) &&
            sanitized(focus, policy(root).sanitize) &&
            Array.isArray(projects) &&
            projects.length &&
            new Set(projects).size === projects.length,
        'LOCAL_REVIEW_REQUIRED',
    );
    const { selection, ref, review, environment } = original(root, db, checkpoint, origin);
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
    return { selection: { ...selection, projects: subset }, focus, checkpoint, prepared_ref: ref, review, origin };
}

// Only prepare_workflow.next can create this binding, in the reservation's write transaction.
export function prepareLocalValidation(
    root: string,
    db: DatabaseSync,
    workflow: string,
    parent: unknown,
    command: unknown,
    payload: Fields,
) {
    ensure(typeof parent === 'string', 'LOCAL_REVIEW_REQUIRED');
    const grant = authorized(root, db, parent, command, payload.scope);
    const { selection, focus, checkpoint, prepared_ref, review } = grant;
    const ids = selection.projects.map((p) => p.id);
    pinLocalCatalog(db, workflow, selection.catalog_id, ids);
    Object.assign(payload, { checkpoint, prepared_ref, review, focus, projects: ids, origin: parent });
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

export function checkLocalValidation(root: string, db: DatabaseSync, workflow: string, checkpoint?: string) {
    const grant = db
        .prepare(
            `SELECT v.* FROM local_validations v JOIN investigations i ON i.id=v.workflow_id
        JOIN workflow_attempts a USING(workflow_id,handoff_id)
        WHERE i.id=? AND i.parent_id=v.origin AND i.provider='local' AND i.route_id='LT_REVIEW'
        AND a.task='VALIDATE_CODE' AND a.status IN ('RESERVED','RESULT_READY')`,
        )
        .get(workflow);
    if (!grant) {
        ensure(checkpoint === undefined, 'LOCAL_REVIEW_REQUIRED');
        return;
    }
    sameContract(db, workflow);
    const handoff = String(grant.handoff_id);
    const { payload } = attempt(db, workflow, handoff).handoff;
    ensure(checkpoint === undefined || checkpoint === grant.checkpoint, 'LOCAL_REVIEW_REQUIRED');
    const proof = authorized(
        root,
        db,
        String(grant.origin),
        { decision: 'VALIDATE', focus: grant.focus, checkpoint: grant.checkpoint, projects: payload.projects },
        payload.scope,
    );
    ensure(hash({ workflow, handoff, grant: proof, payload }) === grant.binding, 'LOCAL_REVIEW_INTEGRITY');
    const { selection } = proof;
    ensure(
        selection.projects.every((p) =>
            db
                .prepare(`SELECT 1 FROM local_pins WHERE workflow=? AND catalog=? AND project=?`)
                .get(workflow, selection.catalog_id, p.id),
        ),
        'LOCAL_GENERATION_UNAVAILABLE',
    );
    return selection;
}

// The optional workflow identifies one live LT_REVIEW, never an implementation capability.
export function verifyLocalReview(root: string, checkpoint: string, workflow?: string) {
    const selection = withWorkflowDb(root, (db) =>
        transaction(
            db,
            () =>
                workflow === undefined
                    ? original(root, db, checkpoint).selection
                    : checkLocalValidation(root, db, workflow, checkpoint),
            'DEFERRED',
        ),
    );
    ensure(selection, 'WORKFLOW_STORAGE_REQUIRED');
    return selection;
}
