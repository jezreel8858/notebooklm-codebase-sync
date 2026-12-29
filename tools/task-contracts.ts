/** Static capabilities. The catalog binds these contracts to profiles, never to code paths. */
export type TaskContract = {
    tasks: readonly string[];
    review?: boolean;
    requiresPreparation?: boolean;
    recover?: string;
    reconcile?: string;
    authorized?: string;
    inputs?: readonly string[];
    validateInput?: (payload: Record<string, unknown>) => boolean;
    validateResult?: (payload: Record<string, unknown>, result: Record<string, unknown>) => boolean;
};

const route = 'CLASSIFY_INTENT';
export const taskContracts: Record<string, TaskContract> = {
    CLASSIFY_INTENT: { tasks: [route] },
    DISCOVER: { tasks: ['DISCOVER'], inputs: [route] },
    SELECT_LOCAL_CONTEXT: { tasks: ['SELECT_LOCAL_CONTEXT'], inputs: [route] },
    REFINE_LOCAL_PROMPT: { tasks: ['REFINE_LOCAL_PROMPT'], inputs: [route, 'DISCOVER'] },
    CONSULT_ARTIFACTS: { tasks: ['CONSULT_ARTIFACTS'], review: true, requiresPreparation: true },
    SELECT_CONTEXT: { tasks: ['SELECT_CONTEXT'], inputs: [route] },
    REFINE_PROMPT: {
        tasks: ['REFINE_PROMPT', 'RECOVER_PREPARATION'],
        recover: 'RECOVER_PREPARATION',
        inputs: [route, 'DISCOVER'],
    },
    CONSULT: {
        tasks: ['CONSULT', 'RECOVER_CONSULTATION'],
        recover: 'RECOVER_CONSULTATION',
        review: true,
        requiresPreparation: true,
    },
    VALIDATE_CODE: { tasks: ['VALIDATE_CODE'], inputs: [route, 'DISCOVER', 'CONSULT', 'CONSULT_ARTIFACTS'] },
    IMPLEMENT: { tasks: ['IMPLEMENT'], inputs: [route, 'VALIDATE_CODE'] },
    FIX_IMPLEMENTATION: { tasks: ['FIX_IMPLEMENTATION'], inputs: [route] },
    PUBLISH_PR: { tasks: ['PUBLISH_PR', 'RECONCILE_PR'], reconcile: 'RECONCILE_PR', inputs: [route] },
    REVIEW_IMPLEMENTATION: {
        tasks: ['REVIEW_IMPLEMENTATION'],
        inputs: ['VALIDATE_CODE', 'IMPLEMENT', 'FIX_IMPLEMENTATION'],
    },
    AUTHOR_DELIVERABLE: {
        tasks: ['AUTHOR_DELIVERABLE'],
        inputs: [route, 'DISCOVER', 'VALIDATE_CODE', 'CONSULT', 'CONSULT_ARTIFACTS'],
    },
    PREPARE: {
        tasks: ['PREPARE', 'APPLY', 'RECONCILE_PUBLICATION'],
        authorized: 'APPLY',
        reconcile: 'RECONCILE_PUBLICATION',
        inputs: ['AUTHOR_DELIVERABLE'],
    },
};

export function contractForTask(task: unknown) {
    if (typeof task === 'string')
        return Object.keys(taskContracts).find((id) => taskContracts[id]!.tasks.includes(task));
    return undefined;
}
