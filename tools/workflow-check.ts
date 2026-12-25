import { isRecord } from '../src/shared/validation.ts';
import { describe, diagnostic, problem, type Problem } from './workflow-diagnostics.ts';
import { consultationProblem, handoffProblem, validHandoff, digestPattern } from './agent-communication.ts';
import { assessReturnMessage } from './compare-agent-evals.ts';
import { registry } from './agent-registry.ts';
import { contractForTask } from './task-contracts.ts';
import { jiraKey } from './evidence-jira.ts';
import { workflow, routeProblem, previewProblem, validRepositories, verifiedTests } from './workflow-rules.ts';

const operations = ['validate_route', 'validate_handoff', 'validate_receipt', 'evaluate_transition'];
const reviewDecisions = ['VALIDATE', 'DELIVER'];
export const tool = {
    name: 'check_workflow',
    description:
        'Confere rota, despacho, transição ou recibo sanitizado. Em rejeição, leia o diagnóstico v1 (code, field, expected, owner, action, next_step). Não concede autorização.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
        type: 'object',
        required: ['operation'],
        additionalProperties: false,
        properties: {
            operation: { type: 'string', enum: operations },
            route_id: { type: 'string' },
            delivery_mode: { type: 'string' },
            handoff: {
                type: 'object',
                description:
                    'Obrigatório em validate_handoff e validate_receipt. Objeto original com id, from, to, task e payload, sem outro nível handoff.',
            },
            message: { type: 'string' },
            selected_agent: { type: 'string' },
            summary_redundant: { type: 'boolean' },
            stage_id: {
                type: 'string',
                description:
                    'Somente validate_handoff. Omita em evaluate_transition. No fluxo durável siga next_action de resume_workflow.',
            },
            accepted_stage_ids: {
                type: 'array',
                items: { type: 'string' },
                description: 'Prefixo de IDs de etapas aceitas. Exclusivo com accepted_stages (legado).',
            },
            accepted_stages: { type: 'array', items: { type: 'string' } },
            review_decision: { type: 'string', enum: reviewDecisions },
        },
    },
};

// The accepted prefix is supplied by the host, never by a receipt. No state is persisted here.
export function checkWorkflow(input: unknown) {
    return workflowResult(input).decision;
}

export function workflowResult(input: unknown, onChecked?: (receipt: Record<string, unknown>) => void) {
    const result = evaluate(input, onChecked);
    if (typeof result === 'string') return { decision: result };
    if ('code' in result && result.code) return { ...diagnostic(result.code), ...result };
    return result;
}

import { localContext } from './local-contract.ts';
const invalidHandoff = (code: Problem) => problem('INVALID_HANDOFF', code);
const invalidStage = {
    decision: 'INVALID_HANDOFF',
    ...describe('HANDOFF_STAGE', {
        field: 'stage_id',
        expected: 'stage_id é o ID textual da etapa esperada, exclusivo de validate_handoff.',
        next_step:
            'Remova stage_id nas demais operações. No fluxo durável siga resume_workflow sem reconstruir etapas.',
    }),
};
const transition = (code: Problem) => problem('INVALID_TRANSITION', code);

// Some stdio clients call the tool without checking its advertised schema.
function evaluate(input: unknown, onChecked?: (receipt: Record<string, unknown>) => void) {
    if (!isRecord(input) || Object.keys(input).some((k) => !Object.hasOwn(tool.inputSchema.properties, k)))
        return problem('INVALID_INPUT', 'INPUT_SHAPE');
    const { operation, route_id, delivery_mode, handoff: h, stage_id } = input;
    const byId = 'accepted_stage_ids' in input;
    const done = byId ? input.accepted_stage_ids : input.accepted_stages;
    if (typeof operation !== 'string' || !operations.includes(operation))
        return problem('INVALID_INPUT', 'OPERATION_UNKNOWN');
    if ('summary_redundant' in input && typeof input.summary_redundant !== 'boolean')
        return problem('INVALID_INPUT', 'SUMMARY_REDUNDANT');
    if ('stage_id' in input && (operation !== 'validate_handoff' || typeof stage_id !== 'string')) return invalidStage;
    if (
        (byId && 'accepted_stages' in input) ||
        ((byId || 'accepted_stages' in input) && (!Array.isArray(done) || !done.every((s) => typeof s === 'string')))
    )
        return transition('STAGES_ORDER');
    if (
        'review_decision' in input &&
        (typeof input.review_decision !== 'string' || !reviewDecisions.includes(input.review_decision))
    )
        return transition('REVIEW_DECISION');
    if ('route_id' in input && typeof route_id !== 'string') return problem('INVALID_ROUTE', 'ROUTE_UNKNOWN');
    if ('delivery_mode' in input && typeof delivery_mode !== 'string')
        return problem('INVALID_ROUTE', 'DELIVERY_UNKNOWN');
    if (operation === 'validate_receipt') return assessReturnMessage(input, onChecked);
    if ('handoff' in input && !isRecord(h)) return invalidHandoff('HANDOFF_SHAPE');
    if ('selected_agent' in input && typeof input.selected_agent !== 'string')
        return problem('INVALID_INPUT', 'SELECTED_AGENT');
    if ('message' in input && typeof input.message !== 'string') return problem('INVALID_INPUT', 'MESSAGE_REQUIRED');
    const entry = registry.stages[registry.entry_stage]!;
    if (operation === 'validate_handoff' && isRecord(h) && h.to === entry.executor) {
        const issue = handoffProblem(h);
        if (issue) return invalidHandoff(issue);
        if (stage_id !== undefined && stage_id !== entry.id) return invalidStage;
        return done === undefined || (Array.isArray(done) && !done.length)
            ? 'HANDOFF'
            : transition('STAGES_BEFORE_ROUTER');
    }
    const variants = localContext in input ? registry.localStages : registry.stages;
    const choice = workflow(route_id, delivery_mode, variants);
    if (!choice) return problem('INVALID_ROUTE', routeProblem(route_id, delivery_mode) ?? 'ROUTE_UNKNOWN');
    if (operation === 'validate_route') return 'ROUTE';
    if (!Array.isArray(done) || !done.length) return transition('STAGES_REQUIRED');
    if (!byId) {
        const names = [...choice.stages, ...choice.after_review];
        if (new Set(names).size !== names.length) return transition('STAGES_ORDER');
    }
    const stages = choice.stage_ids;
    const identity = (id: string) => (byId ? id : variants[id]!.executor);
    if (choice.requires_review && done.length >= stages.length) {
        if (!stages.every((id, i) => identity(id) === done[i])) return transition('STAGES_ORDER');
        if (!input.review_decision)
            return done.length === stages.length ? 'AWAITING_USER_DECISION' : transition('REVIEW_DECISION');
        const validation = choice.after_review_ids.filter((id) => registry.stages[id]!.contract === 'VALIDATE_CODE');
        if (input.review_decision === 'VALIDATE' && validation.length) stages.push(...validation);
        else if (input.review_decision === 'DELIVER') {
            if (!validation.every((id, i) => identity(id) === done[stages.length + i]))
                return transition('REVIEW_PREREQUISITE');
            stages.push(...choice.after_review_ids);
        } else return transition('REVIEW_DECISION');
    }
    if (done.length > stages.length || !done.every((value: unknown, i: number) => value === identity(stages[i]!)))
        return transition('STAGES_ORDER');
    const next = variants[stages[done.length]!];
    if (operation === 'evaluate_transition') return next?.executor ?? 'END';
    if (!validHandoff(h)) return invalidHandoff(handoffProblem(h) ?? 'HANDOFF_SHAPE');
    if (!next) return invalidHandoff('STAGES_FINISHED');
    if (h.to !== next.executor) return invalidHandoff('HANDOFF_STAGE');
    if (stage_id !== undefined && stage_id !== next.id) return invalidStage;
    if (contractForTask(h.task) !== next.contract) return invalidHandoff('HANDOFF_TASK');
    const p = h.payload;
    const codeTask = ['IMPLEMENT', 'FIX_IMPLEMENTATION', 'PUBLISH_PR', 'REVIEW_IMPLEMENTATION'].includes(next.contract);
    if (codeTask && h.task !== 'RECONCILE_PR' && p.baseline_status === 'REVALIDATION_REQUIRED')
        return problem('STOP', 'BASELINE_STALE');
    if (('workflow' in p || h.task === 'DISCOVER') && p.workflow !== choice.workflow)
        return invalidHandoff('HANDOFF_WORKFLOW');
    if ('route_id' in p && p.route_id !== route_id) return invalidHandoff('HANDOFF_ROUTE');
    if ('delivery_mode' in p && p.delivery_mode !== delivery_mode) return invalidHandoff('HANDOFF_DELIVERY');
    if (h.task === 'DISCOVER') {
        if (p.attachment_inventory !== true) return invalidHandoff('HANDOFF_INVENTORY');
        if (typeof p.issue_key !== 'string' || !jiraKey.test(p.issue_key)) return invalidHandoff('HANDOFF_KEY');
        if (
            !Array.isArray(p.sources) ||
            !p.sources.some((e: unknown) => isRecord(e) && e.type === 'JIRA' && e.reference === p.issue_key)
        )
            return invalidHandoff('HANDOFF_SOURCES');
    }
    if (next.contract === 'PREPARE' && (typeof p.operation !== 'string' || delivery_mode !== 'JIRA_' + p.operation))
        return invalidHandoff('HANDOFF_OPERATION');
    if (h.task === 'VALIDATE_CODE' && (route_id === 'IMPLEMENTATION') !== (p.intent === 'IMPLEMENT'))
        return invalidHandoff('HANDOFF_INTENT');
    if (codeTask) {
        if (typeof p.plan_sha256 !== 'string' || !digestPattern.test(p.plan_sha256))
            return invalidHandoff('HANDOFF_PLAN');
        if (h.task !== 'IMPLEMENT' && (typeof p.revision_sha256 !== 'string' || !digestPattern.test(p.revision_sha256)))
            return invalidHandoff('HANDOFF_REVISION');
    }
    if (
        (h.task === 'PUBLISH_PR' || h.task === 'RECONCILE_PR' || h.task === 'REVIEW_IMPLEMENTATION') &&
        !validRepositories(p.repositories)
    )
        return invalidHandoff('HANDOFF_REPOS');
    if (h.task === 'REVIEW_IMPLEMENTATION') {
        if (p.tests_passed !== true) return invalidHandoff('HANDOFF_PASSED');
        if (!verifiedTests(p, true)) return invalidHandoff('HANDOFF_TESTS');
    }
    const issue =
        next.contract === 'CONSULT' ? consultationProblem(h) : h.task === 'APPLY' ? previewProblem(p) : undefined;
    if (issue) return invalidHandoff(issue);
    if (h.task === 'PUBLISH_PR') {
        if (p.pr_authorized !== true) return invalidHandoff('PR_AUTHORIZATION');
        if (p.revision_sha256 !== p.reviewed_revision) return invalidHandoff('HANDOFF_REVIEWED');
    }
    if (h.task === 'IMPLEMENT' || h.task === 'FIX_IMPLEMENTATION') {
        if (p.implementation_authorized !== true) return invalidHandoff('IMPLEMENT_AUTHORIZATION');
        if (p.unchanged !== true) return invalidHandoff('HANDOFF_UNCHANGED');
    }
    return 'HANDOFF';
}
