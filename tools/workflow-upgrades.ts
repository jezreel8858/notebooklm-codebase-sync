import { bindLegacyStages } from './workflow-composition.ts';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { projectRoot } from '../src/shared/project-root.ts';
import { workflowContractHash } from './workflow-contract-version.ts';

// The release manifest names both exact fingerprints. It is data outside the
// fingerprint it names. Never accept a wildcard, caller-supplied path or policy.
export function reviewedUpgrade(from: string, to: string) {
    try {
        const release = JSON.parse(fs.readFileSync(path.join(projectRoot, 'tools/workflow-upgrades.json'), 'utf8'));
        return release.to === to && Array.isArray(release.from) && release.from.includes(from);
    } catch {
        return false;
    }
}

/** Called under the same transaction as the caller's revision and durable identity checks. */
export function upgradeOffer(workflowId: string, revision: number, from: string) {
    const to = workflowContractHash();
    if (from === to || !reviewedUpgrade(from, to)) return;
    return { operation: 'upgrade', workflow_id: workflowId, revision, from_sha256: from, to_sha256: to };
}

// A contract change is not a business step. Preserve the revision used by
// CHECK_GAPS, pending results and human decisions.
export function applyUpgrade(db: DatabaseSync, offer: NonNullable<ReturnType<typeof upgradeOffer>>) {
    bindLegacyStages(db, offer.workflow_id);
    const now = Date.now();
    db.exec(`CREATE TABLE IF NOT EXISTS workflow_upgrades (
        workflow_id TEXT NOT NULL REFERENCES investigations(id), revision INTEGER NOT NULL,
        from_sha256 TEXT NOT NULL, to_sha256 TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY(workflow_id,from_sha256)) STRICT`);
    db.prepare('INSERT INTO workflow_upgrades VALUES (?,?,?,?,?)').run(
        offer.workflow_id,
        offer.revision,
        offer.from_sha256,
        offer.to_sha256,
        now,
    );
    // Never revive an old execution capability. Preserve the original return or
    // require reconciliation, including proof of non-execution before replacement.
    db.prepare(
        "UPDATE workflow_attempts SET status='UNCERTAIN',updated_at=? WHERE workflow_id=? AND status='RESERVED'",
    ).run(now, offer.workflow_id);
    db.prepare('UPDATE investigations SET contract_sha256=?,updated_at=? WHERE id=?').run(
        offer.to_sha256,
        now,
        offer.workflow_id,
    );
}
