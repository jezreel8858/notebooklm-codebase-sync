import fs from 'node:fs';
import path from 'node:path';
import { projectRoot } from '../src/shared/project-root.ts';
import { registry, prefetchFile } from '../tools/agent-registry.ts';

/** Minimal shared dependencies for CLI and MCP subprocesses in disposable workspaces. */
export function copyAgentRuntime(root: string) {
    const files = new Set([
        'tools',
        // The worker contract includes this pin even when the test never opens a browser.
        'tools/consultation-browser-package.json',
        'node_modules/yaml',
        '.github/agents/catalog.yaml',
        prefetchFile,
        ...Object.keys(registry.prefetch.sources),
    ]);
    for (const agent of Object.values(registry.agents)) {
        files.add(agent.profile);
        if (agent.contract) files.add(agent.contract);
        if (agent.portable) {
            files.add(agent.portable.skill);
            files.add(agent.portable.standalone);
        }
    }
    for (const file of files) {
        const source = path.join(projectRoot, file);
        fs.cpSync(source, path.join(root, file), {
            recursive: true,
            // Keep the JS copy path for Unicode destinations on Node 22.18/Windows.
            filter: (name) => file !== 'tools' || name === source || name.endsWith('.ts') || name.endsWith('.agent.md'),
        });
    }
}
