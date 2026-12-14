import { experimentalId, isConsultationNotebookId, queryMode, type NotebookMode } from '../src/domain/notebook.ts';
import { isRecord } from '../src/shared/validation.ts';
import { invalid, PreparationError } from './consultation-paths.ts';
import { claimRound, readRound } from './consultation-storage.ts';
import { loadCatalog, saveCatalog } from './consultation-selection.ts';
import type { ConsultationTargetPolicy } from './consultation-preparation.ts';
import type { WorkflowBinding } from './workflow-binding.ts';

export interface ContextTarget {
    notebook_id: string;
    query_mode: NotebookMode;
}

export function pinnedTarget(directory: string, workflow?: WorkflowBinding): ContextTarget | undefined {
    if (!workflow) return;
    const hash = readRound(directory, 'context:' + workflow.workflow_id);
    if (hash === null) return;
    const value = loadCatalog(directory, hash);
    if (
        !isRecord(value) ||
        value.workflow_id !== workflow.workflow_id ||
        !isConsultationNotebookId(value.notebook_id) ||
        (value.query_mode !== 'intelligent' && value.query_mode !== 'baseline')
    )
        return invalid('Referência de contexto inválida.');
    return { notebook_id: value.notebook_id, query_mode: value.query_mode };
}

// Bind only after the caller has validated the active REFINE_PROMPT attempt.
// The key cannot collide with prep-UUIDs used for parent/child rounds.
export function contextTarget(
    directory: string,
    policy: ConsultationTargetPolicy,
    env: NodeJS.ProcessEnv,
    workflow?: WorkflowBinding,
    explicit?: string,
) {
    const existing = pinnedTarget(directory, workflow);
    let target = existing;
    if (!target) {
        try {
            const intelligent =
                queryMode(env) === 'intelligent' &&
                (!explicit || explicit === env.NOTEBOOK_INTELLIGENT_ID?.trim().toLowerCase());
            if (intelligent) target = { notebook_id: experimentalId(env), query_mode: 'intelligent' };
            else if (explicit) target = { notebook_id: explicit, query_mode: 'baseline' };
            else return; // baseline retains the multi-notebook picker
        } catch (error) {
            throw new PreparationError('NOTEBOOK_POLICY_INVALID', (error as Error).message);
        }
    }
    if (
        (explicit && explicit !== target.notebook_id) ||
        !policy.allowedNotebookIds.includes(target.notebook_id) ||
        (target.query_mode === 'intelligent' &&
            (policy.defaultNotebookId === target.notebook_id ||
                policy.isolatedNotebookIds?.includes(target.notebook_id)))
    )
        return invalid('Destino divergente ou não autorizado para esta investigação.');
    if (
        workflow &&
        !existing &&
        !claimRound(
            directory,
            'context:' + workflow.workflow_id,
            saveCatalog(directory, { workflow_id: workflow.workflow_id, ...target }),
        )
    )
        return invalid('Destino da investigação já vinculado. Retome a seleção original.');
    return target;
}
