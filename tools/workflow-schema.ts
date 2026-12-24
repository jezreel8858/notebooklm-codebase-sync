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

export const historySchema = historyV1 + historyMigration + compositionMigration;
