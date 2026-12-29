import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { projectRoot } from '../src/shared/project-root.ts';

// A resumed execution must use the same mechanical rules. Instructions and unrelated
// project files do not invalidate it. All modules that decide transitions or bound
// effects participate, so updating a guard cannot silently reinterpret a live run.
const version = 'workflow-lifecycle-3';
const files = [
    '.github/agents/catalog.yaml',
    '.github/agents/prefetch.yaml',
    'tools/agent-registry.ts',
    'tools/agent-context.ts',
    'tools/task-contracts.ts',
    'src/infrastructure/config/environment.ts',
    'src/application/context/resolution.ts',
    'src/application/local/catalog.ts',
    'src/application/local/schema.ts',
    'src/application/local/retrieval.ts',
    'tools/local-contract.ts',
    'tools/local-actions.ts',
    'tools/local-report.ts',
    'tools/local-review.ts',
    'tools/implementation-resolution.ts',
    'tools/implementation-checkout.ts',
    'tools/lt-evidence.ts',
    'tools/lt-evidence-core.ts',
    'src/application/local/registration.ts',
    'src/application/local/blocks.ts',
    'src/application/local/verified-file.ts',
    'src/application/generation/artifacts.ts',
    'src/domain/artifact.ts',
    'src/application/generation/compact-graph.ts',
    'src/application/pipeline/pipeline.ts',
    'src/application/pipeline/project.ts',
    'src/infrastructure/persistence/state-repository.ts',
    'src/application/integration/validate.ts',
    'src/application/integration/reconcile.ts',
    'src/domain/paths.ts',
    'src/domain/integration.ts',
    'src/shared/identity.ts',
    'src/infrastructure/config/config.ts',
    'tools/workflow-composition.ts',
    'tools/workflow-check.ts',
    'tools/workflow-packet.ts',
    'tools/workflow-domain.ts',
    'tools/consultation-discovery.ts',
    'src/shared/project-root.ts',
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
    'tools/workflow-upgrades.ts',
    'tools/workflow-history.ts',
    'tools/workflow-binding.ts',
    'tools/workflow-schema.ts',
    // Prepared commands share the pin from flag parsing through effect and recovery.
    'tools/consult-notebook.ts',
    'tools/consultation-arguments.ts',
    'tools/consultation-client.ts',
    'tools/consultation-mcp.ts',
    'tools/mcp-citation-scope.ts',
    'tools/mcp-citations.ts',
    'tools/mcp-repository-evidence.ts',
    'tools/mcp-evidence-ids.ts',
    'tools/mcp-claim-ids.ts',
    'tools/mcp-claim-check.ts',
    'tools/mcp-evidence-scope.ts',
    'tools/mcp-question-coverage.ts',
    'tools/mcp-git-lookup.ts',
    'src/infrastructure/git/snapshot.ts',
    'tools/mcp-graph-lookup.ts',
    'tools/mcp-codegraph.ts',
    'tools/mcp-review.ts',
    'tools/mcp-semantic-review.ts',
    'tools/mcp-code-review.ts',
    'tools/mcp-code-review.agent.md',
    'tools/consultation-catalog.ts',
    'src/domain/notebook.ts',
    'tools/consultation-target.ts',
    'tools/consultation-paths.ts',
    'tools/consultation-output.ts',
    'tools/consultation-mode-validation.ts',
    'tools/consultation-selection.ts',
    'tools/consultation-preparation.ts',
    'tools/preparation-receipt.ts',
    'tools/consultation-journal.ts',
    'tools/consultation-storage.ts',
    'tools/consultation-report.ts',
    'tools/consultation-projection.ts',
    'tools/consultation-mermaid.ts',
    'tools/consultation-validation.ts',
    'tools/consultation-browser-settings.ts',
    'tools/consultation-browser-preflight.ts',
    'tools/consultation-browser-core.ts',
    'tools/consultation-browser-worker.ts',
    'tools/consultation-browser-ui.ts',
    'tools/consultation-browser-dom.ts',
    'tools/consultation-browser-groups.ts',
    'tools/consultation-browser-sources.ts',
    'tools/evidence-content.ts',
    'tools/evidence-pack.ts',
    'tools/evidence-sources.ts',
    'tools/evidence-storage.ts',
];

const utf8 = new TextDecoder('utf8', { fatal: true, ignoreBOM: true });
function fingerprint() {
    try {
        const hash = createHash('sha256').update(version);
        for (const file of files)
            hash.update(file)
                .update('\0')
                // Git may materialize the same text as CRLF on Windows.
                .update(utf8.decode(fs.readFileSync(path.join(projectRoot, file))).replaceAll('\r\n', '\n'));
        return hash.digest('hex');
    } catch {
        // Keep the server available for diagnostics without leaking filesystem errors.
        // An unreadable startup contract never becomes a valid baseline later.
        return undefined;
    }
}

const loaded = fingerprint();

export class WorkflowContractChanged extends Error {}

export function workflowContractRevision() {
    return { loaded, current: fingerprint() };
}

export function workflowContractHash() {
    const { current } = workflowContractRevision();
    if (!loaded || !current) throw new WorkflowContractChanged('WORKFLOW_CONTRACT_UNAVAILABLE');
    if (current !== loaded) throw new WorkflowContractChanged('WORKFLOW_CONTRACT_CHANGED');
    return loaded;
}
