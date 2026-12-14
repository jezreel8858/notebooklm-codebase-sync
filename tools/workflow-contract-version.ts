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
    'src/shared/validation.ts',
    'src/domain/publication.ts',
    'src/infrastructure/persistence/workflow-db.ts',
    // Include the validators used indirectly by the controller and receipt parser.
    'tools/workflow-rules.ts',
    'tools/workflow-diagnostics.ts',
    'tools/agent-communication.ts',
    'tools/discovery-receipt.ts',
    'tools/compare-agent-evals.ts',
    'tools/evidence-jira.ts',
    'tools/workflow-contract-version.ts',
    'tools/workflow-mcp.ts',
    'tools/workflow-lifecycle.ts',
    'tools/workflow-history.ts',
    'tools/workflow-binding.ts',
    'tools/workflow-schema.ts',
    // Prepared commands share the pin from flag parsing through effect and recovery.
    'tools/consult-notebook.ts',
    'tools/consultation-arguments.ts',
    'tools/consultation-client.ts',
    'tools/consultation-paths.ts',
    'tools/consultation-output.ts',
    'tools/consultation-mode-validation.ts',
    'tools/consultation-selection.ts',
    'tools/consultation-preparation.ts',
    'tools/preparation-receipt.ts',
    'tools/consultation-journal.ts',
    'tools/consultation-storage.ts',
    'tools/consultation-report.ts',
    'tools/consultation-validation.ts',
    'tools/consultation-browser-settings.ts',
    'tools/consultation-browser-preflight.ts',
    'tools/consultation-browser-core.ts',
    'tools/evidence-content.ts',
    'tools/evidence-pack.ts',
    'tools/evidence-sources.ts',
    'tools/evidence-storage.ts',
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
