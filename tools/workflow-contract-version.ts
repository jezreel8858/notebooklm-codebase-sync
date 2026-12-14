import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { projectRoot } from '../src/shared/project-root.ts';

// A resumed execution must use the same mechanical rules. Instructions and unrelated
// project files do not invalidate it. All modules that decide transitions or bound
// effects participate, so updating a guard cannot silently reinterpret a live run.
const version = 'workflow-lifecycle-2';
const files = [
    '.github/agents/catalog.yaml',
    'tools/workflow-rules.ts',
    'tools/agent-communication.ts',
    'tools/discovery-receipt.ts',
    'tools/compare-agent-evals.ts',
    'tools/workflow-mcp.ts',
    'tools/workflow-lifecycle.ts',
    'tools/workflow-history.ts',
    'tools/workflow-binding.ts',
    'tools/workflow-schema.ts',
    'tools/consultation-preparation.ts',
    'tools/consultation-journal.ts',
];

function fingerprint() {
    try {
        const hash = createHash('sha256').update(version);
        for (const file of files)
            hash.update(file)
                .update('\0')
                .update(fs.readFileSync(path.join(projectRoot, file)));
        return hash.digest('hex');
    } catch {
        // Keep the server available for diagnostics without leaking filesystem errors.
        // An unreadable startup contract never becomes a valid baseline later.
        return undefined;
    }
}

const loaded = fingerprint();

export class WorkflowContractChanged extends Error {}

export function workflowContractHash() {
    const current = fingerprint();
    if (!loaded || !current) throw new WorkflowContractChanged('WORKFLOW_CONTRACT_UNAVAILABLE');
    if (current !== loaded) throw new WorkflowContractChanged('WORKFLOW_CONTRACT_CHANGED');
    return loaded;
}
