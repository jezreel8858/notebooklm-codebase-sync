import { LOCAL_CATALOG_SCHEMA } from '../src/application/local/schema.ts';
// Existing history stays intact when the controller acquires durable attempts.
const historyV1 = `
CREATE TABLE investigations (
    id TEXT PRIMARY KEY, route_id TEXT NOT NULL, delivery_mode TEXT NOT NULL,
    revision INTEGER NOT NULL, status TEXT NOT NULL, updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX investigations_pending ON investigations (status, updated_at);
CREATE TABLE agent_receipts (
    workflow_id TEXT NOT NULL REFERENCES investigations(id), handoff_id TEXT NOT NULL,
    revision INTEGER NOT NULL, agent TEXT NOT NULL, task TEXT NOT NULL, decision TEXT NOT NULL,
    handoff_sha256 TEXT NOT NULL, receipt_sha256 TEXT NOT NULL,
    prepared_ref TEXT, checkpoint TEXT, created_at INTEGER NOT NULL, pending_preparation TEXT,
    PRIMARY KEY (workflow_id, handoff_id), UNIQUE (workflow_id, revision)
) STRICT;
CREATE TABLE workflow_steps (
    workflow_id TEXT NOT NULL, position INTEGER NOT NULL, handoff_id TEXT NOT NULL,
    PRIMARY KEY (workflow_id, position),
    FOREIGN KEY (workflow_id, handoff_id) REFERENCES agent_receipts(workflow_id, handoff_id)
) STRICT;
CREATE TABLE user_decisions (
    workflow_id TEXT NOT NULL REFERENCES investigations(id), revision INTEGER NOT NULL,
    checkpoint TEXT NOT NULL, decision TEXT NOT NULL CHECK(decision IN ('VALIDATE', 'DELIVER', 'CLOSE')),
    created_at INTEGER NOT NULL, PRIMARY KEY (workflow_id, revision)
) STRICT;`;

export const historyMigration = `
ALTER TABLE investigations ADD COLUMN contract_sha256 TEXT;
ALTER TABLE investigations ADD COLUMN start_key TEXT;
ALTER TABLE investigations ADD COLUMN intake TEXT;
CREATE UNIQUE INDEX investigations_start_key ON investigations(start_key) WHERE start_key IS NOT NULL;
CREATE TABLE workflow_attempts (
    workflow_id TEXT NOT NULL REFERENCES investigations(id), handoff_id TEXT NOT NULL,
    revision INTEGER NOT NULL, agent TEXT NOT NULL, task TEXT NOT NULL,
    handoff TEXT NOT NULL, handoff_sha256 TEXT NOT NULL, inputs TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL CHECK(status IN ('RESERVED','RESULT_READY','COMPLETED','UNCERTAIN','NOT_RUN')),
    receipt TEXT, receipt_sha256 TEXT, summary TEXT NOT NULL DEFAULT '', resolution TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY (workflow_id, handoff_id)
) STRICT;
CREATE UNIQUE INDEX workflow_attempts_active ON workflow_attempts(workflow_id)
    WHERE status IN ('RESERVED','RESULT_READY','UNCERTAIN');
CREATE TABLE workflow_preparations (
    workflow_id TEXT NOT NULL REFERENCES investigations(id), request_id TEXT NOT NULL UNIQUE,
    preparation_sha256 TEXT NOT NULL, source_receipt_id TEXT NOT NULL,
    PRIMARY KEY (workflow_id, request_id)
) STRICT;`;

// Null is an explicit legacy boundary. A schema upgrade is not a contract upgrade.
export const compositionMigration = `
ALTER TABLE investigations ADD COLUMN composition TEXT;
ALTER TABLE workflow_attempts ADD COLUMN stage_id TEXT;
ALTER TABLE workflow_attempts ADD COLUMN projection_sha256 TEXT;
ALTER TABLE workflow_attempts ADD COLUMN reserved_revision INTEGER;`;

export const localMigration =
    LOCAL_CATALOG_SCHEMA +
    `
ALTER TABLE investigations ADD COLUMN provider TEXT CHECK(provider IN ('local','notebooklm'));
ALTER TABLE investigations ADD COLUMN parent_id TEXT REFERENCES investigations(id);
CREATE TABLE local_selection (
 workflow_id TEXT PRIMARY KEY REFERENCES investigations(id), catalog_id TEXT NOT NULL, scope TEXT NOT NULL,
 projects TEXT NOT NULL, method TEXT NOT NULL, handoff_id TEXT NOT NULL,
 FOREIGN KEY(workflow_id,handoff_id) REFERENCES workflow_attempts(workflow_id,handoff_id)
) STRICT;
CREATE TABLE local_preparations (
 workflow_id TEXT PRIMARY KEY REFERENCES investigations(id), handoff_id TEXT NOT NULL,
 request_id TEXT UNIQUE NOT NULL, body TEXT NOT NULL, digest TEXT NOT NULL, lineage TEXT NOT NULL REFERENCES investigations(id),
 FOREIGN KEY(workflow_id,handoff_id) REFERENCES workflow_attempts(workflow_id,handoff_id)
) STRICT;
CREATE TABLE local_operations (
 workflow_id TEXT NOT NULL, handoff_id TEXT NOT NULL, request_id TEXT NOT NULL REFERENCES local_preparations(request_id),
 lineage TEXT NOT NULL REFERENCES investigations(id), operation TEXT NOT NULL, fingerprint TEXT NOT NULL,
 metadata TEXT NOT NULL, bytes INTEGER NOT NULL CHECK(bytes>=0), duration_ms REAL NOT NULL,
 PRIMARY KEY(workflow_id,handoff_id,fingerprint),
 FOREIGN KEY(workflow_id,handoff_id) REFERENCES workflow_attempts(workflow_id,handoff_id)
) STRICT;
CREATE INDEX local_budget ON local_operations(lineage,operation);
CREATE TABLE local_reports (
 workflow_id TEXT PRIMARY KEY, handoff_id TEXT NOT NULL, request_id TEXT UNIQUE NOT NULL REFERENCES local_preparations(request_id),
 result TEXT NOT NULL, digest TEXT NOT NULL, input_hash TEXT NOT NULL, checkpoint TEXT UNIQUE NOT NULL,
 FOREIGN KEY(workflow_id,handoff_id) REFERENCES workflow_attempts(workflow_id,handoff_id)
) STRICT;`;
// The original human choice and a new validation mandate cannot be inferred from v4.
export const stabilizationMigration = `
ALTER TABLE local_selection ADD COLUMN choice TEXT;
CREATE INDEX investigation_children ON investigations(parent_id, route_id);
CREATE TABLE local_validations (
 workflow_id TEXT NOT NULL, handoff_id TEXT NOT NULL,
 origin TEXT NOT NULL REFERENCES local_reports(workflow_id),
 checkpoint TEXT NOT NULL REFERENCES local_reports(checkpoint),
 focus TEXT NOT NULL, binding TEXT NOT NULL,
 PRIMARY KEY(workflow_id,handoff_id),
 FOREIGN KEY(workflow_id,handoff_id) REFERENCES workflow_attempts(workflow_id,handoff_id)
) STRICT;
CREATE TABLE local_time_budget (
 lineage TEXT PRIMARY KEY REFERENCES investigations(id), active_ms REAL NOT NULL CHECK(active_ms>=0)
) STRICT;
INSERT INTO local_time_budget SELECT lineage,sum(max(duration_ms,0)) FROM local_operations GROUP BY lineage;
CREATE TABLE local_search_pages (
 workflow_id TEXT NOT NULL, handoff_id TEXT NOT NULL, request_id TEXT NOT NULL REFERENCES local_preparations(request_id),
 fingerprint TEXT NOT NULL, projection TEXT NOT NULL,
 PRIMARY KEY(workflow_id,handoff_id,request_id,fingerprint),
 FOREIGN KEY(workflow_id,handoff_id) REFERENCES workflow_attempts(workflow_id,handoff_id)
) STRICT;`;
export const interruptionMigration = `
CREATE TABLE local_interruptions (
 workflow_id TEXT NOT NULL, handoff_id TEXT NOT NULL, request_id TEXT REFERENCES local_preparations(request_id),
 lineage TEXT NOT NULL REFERENCES investigations(id), operation TEXT NOT NULL, reason TEXT NOT NULL,
 PRIMARY KEY(workflow_id,handoff_id,operation,reason),
 FOREIGN KEY(workflow_id,handoff_id) REFERENCES workflow_attempts(workflow_id,handoff_id)
) STRICT;`;
export const historySchema =
    historyV1 +
    historyMigration +
    compositionMigration +
    localMigration +
    stabilizationMigration +
    interruptionMigration;
