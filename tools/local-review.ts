import { isDeepStrictEqual } from 'node:util';
import { transaction, withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import { localCatalog } from '../src/application/local/catalog.ts';
import { localRequest, policy } from './local-contract.ts';
import { readPreparation, recoverReport } from './local-report.ts';
import { attempt, ensure, object } from './workflow-packet.ts';

// A structural citation is never an independent source check. This boundary only
// authorizes LT to compare the confirmed identities against the current clones.
export function verifyLocalReview(root: string, checkpoint: string) {
    const request = checkpoint.split(':')[0]!;
    ensure(localRequest.test(request), 'LOCAL_REQUEST');
    const selection = withWorkflowDb(root, (db) =>
        transaction(
            db,
            () => {
                const row = db
                    .prepare(
                        `SELECT r.workflow_id,r.handoff_id FROM local_reports r
     JOIN investigations i ON i.id=r.workflow_id AND i.provider='local'
     JOIN agent_receipts a ON a.workflow_id=r.workflow_id AND a.handoff_id=r.handoff_id AND a.checkpoint=r.checkpoint
     JOIN user_decisions d ON d.workflow_id=r.workflow_id AND d.checkpoint=r.checkpoint
     WHERE r.checkpoint=? AND r.request_id=? AND d.decision='VALIDATE'`,
                    )
                    .get(checkpoint, request);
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
                        isDeepStrictEqual(result.prepared_ref, ref),
                    'LOCAL_REVIEW_INTEGRITY',
                );
                const catalog = localCatalog(db, body.catalog_id);
                ensure(
                    catalog.scope === body.scope &&
                        catalog.environment === body.environment &&
                        body.projects.every((p) => catalog.projects.some((v) => isDeepStrictEqual(p, v))),
                    'LOCAL_SELECTION',
                );
                return {
                    provider: 'local' as const,
                    scope: body.scope,
                    catalog_id: catalog.id,
                    projects: body.projects,
                };
            },
            'DEFERRED',
        ),
    );
    ensure(selection, 'WORKFLOW_STORAGE_REQUIRED');
    return selection;
}
