import path from 'node:path';
import { discoverProjects, publishedRelations, type PublishedPart } from '../src/application/context/publications.ts';
import { resolveContext, signals } from '../src/application/context/resolution.ts';
import { invalid } from './consultation-paths.ts';
import { loadCatalog, readSourceCatalog, publicationState, checkPublicationPins } from './consultation-selection.ts';
import { recordDuration } from './consultation-storage.ts';
import { assertWorkflowBinding, type WorkflowBinding } from './workflow-binding.ts';
import { pinnedTarget } from './consultation-target.ts';
import type { ConsultationTargetPolicy } from './consultation-preparation.ts';
import { isRecord } from '../src/shared/validation.ts';

export function recommendSources(
    directory: string,
    stateFile: string,
    policy: ConsultationTargetPolicy,
    hash: string,
    value: unknown,
    workflow?: WorkflowBinding,
) {
    const root = path.resolve(directory, '../..');
    if (workflow) assertWorkflowBinding(root, workflow, 'prompt-engineer', 'REFINE_PROMPT');
    const raw = loadCatalog(directory, hash);
    if (
        !isRecord(raw) ||
        typeof raw.notebook_id !== 'string' ||
        !policy.allowedNotebookIds.includes(raw.notebook_id) ||
        policy.isolatedNotebookIds?.includes(raw.notebook_id) ||
        raw.notebook_id === policy.defaultNotebookId ||
        raw.query_mode !== 'intelligent'
    )
        return invalid('A descoberta exige um catálogo experimental autorizado.');
    const notebook = raw.notebook_id;
    const target = pinnedTarget(directory, workflow);
    if (workflow && (target?.notebook_id !== notebook || target.query_mode !== 'intelligent'))
        return invalid('Contexto não vinculado à investigação.');
    const catalog = readSourceCatalog(raw, notebook);
    let start = performance.now(),
        stage = 'discovery';
    try {
        const input = signals(value);
        const state = publicationState(stateFile, notebook);
        const index = checkPublicationPins(catalog, state);
        const parts: PublishedPart[] = [];
        let available = 0;
        for (const [i, g] of catalog.groups.entries())
            for (const id of g.ids) {
                available++;
                const p = index.get(id);
                if (p && catalog.publications?.[id] === p.pin)
                    parts.push({ ...p, group: i + 1, ...(g.category && { category: g.category }) });
            }
        const discovery = discoverProjects(root, notebook, parts, state, input);
        if (available > parts.length) discovery.gaps.add('unconfirmed_sources');
        const discovery_ms = Math.round(performance.now() - start);
        recordDuration(directory, stage, true, start);
        stage = 'dependencies';
        start = performance.now();
        const relations = publishedRelations(root, notebook, discovery, input);
        const resolution = resolveContext(input, notebook, discovery.projects, relations, [...discovery.gaps]);
        recordDuration(directory, stage, true, start);
        return {
            query_mode: 'intelligent',
            notebook_id: notebook,
            catalog_sha256: hash,
            ...resolution,
            metrics: {
                discovery_ms,
                dependencies_ms: Math.round(performance.now() - start),
                available,
                remote_queries: 0,
            },
        };
    } catch {
        recordDuration(directory, stage, false, start);
        return invalid('Sinais inválidos ou publicação divergente. Confira o catálogo e a seleção.');
    }
}
