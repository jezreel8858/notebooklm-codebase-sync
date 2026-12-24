import type { SelectedFile } from '../../src/domain/artifact.ts';
import type { IntegrationInput, IntegrationSettings } from '../../src/domain/integration.ts';
import { sha256 } from '../../src/shared/identity.ts';

export function integrationFixture(
    files: Record<string, string>,
    settings: Partial<IntegrationSettings> = {},
): IntegrationInput {
    const selected = new Map<string, SelectedFile>();
    for (const [filePath, text] of Object.entries(files)) {
        const lines = text.replace(/\r\n/g, '\n').split('\n');
        if (text.endsWith('\n')) lines.pop();
        if (!text) lines.length = 0;
        selected.set(filePath, {
            path: filePath,
            reason: null,
            raw_sha256: sha256(text),
            inclusion: 'included',
            lines,
            encoding: 'utf-8',
            bom: false,
            newline: text.includes('\r\n') ? 'CRLF' : 'LF',
            terminal_newline: text.endsWith('\n'),
            line_count: lines.length,
        });
    }
    return {
        projectKey: 'fixture',
        sourceName: 'fixture',
        notebookId: 'notebook',
        settings: {
            enabled: true,
            environment: 'default',
            serviceId: 'fixture',
            httpBaseUrls: [],
            properties: {},
            rabbitmq: { broker: null, virtualHost: null },
            ...settings,
        },
        selected,
        snapshot: {
            root: '/not-read',
            meta: {
                repo_identity: 'repo-fixture',
                snapshot_id: 'a'.repeat(64),
                snapshot_type: 'git',
                branch: 'main',
                commit: 'a'.repeat(40),
            },
            inventory: new Map(selected),
        },
    };
}
