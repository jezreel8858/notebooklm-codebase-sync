import { localExchange } from './local-contract.ts';
import { registry as agentCatalog, agentTasks } from './agent-registry.ts';
import { isDeepStrictEqual } from 'node:util';
import { isRecord } from '../src/shared/validation.ts';
import { diagnostic, invalidReceipt, problem, type Problem } from './workflow-diagnostics.ts';
import { contractForTask, taskContracts } from './task-contracts.ts';
import { discoveryView, missingRequiredAttachment, discoveryProblem } from './discovery-receipt.ts';
import { isConsultationNotebookId } from './consultation-client.ts';
import { jiraKey } from './evidence-jira.ts';
import { isPreparedId } from './consultation-paths.ts';

import {
    workflow,
    includesContract,
    routingView,
    matchesRoutingScope,
    routeProblem,
    requestsTechnicalSolution,
    publicationBinding,
    publicationKeys,
    publicationProblem,
    validProposal,
    validRepositories,
    verifiedPr,
    verifiedTests,
    validationProblem,
    sameFindings,
} from './workflow-rules.ts';

export const activeRoot = Object.keys(agentCatalog.agents).find(
    (id) => agentCatalog.agents[id]!.role === 'orchestrator',
)!;
export const historicalRoot = 'lt-root';
export const receiptIdPattern = /^T\d{1,8}-\d{1,8}-\d{1,8}$/;
export const digestPattern = /^[0-9a-f]{64}$/;
/** Shared by the producer (exact catalog size) and the host (upper bound on group numbers). */
export function validSourceGroups(groups: unknown, limit: number): groups is 'all' | number[] {
    return (
        groups === 'all' ||
        (Array.isArray(groups) &&
            groups.length > 0 &&
            new Set(groups).size === groups.length &&
            groups.every((n) => Number.isSafeInteger(n) && n > 0 && n <= limit))
    );
}
export const tasks = agentTasks;

function text(v: unknown): v is string {
    return typeof v === 'string' && !!v.trim();
}

function hasContent(value: unknown) {
    return text(value) || (Array.isArray(value) ? value.length > 0 : isRecord(value) && Object.keys(value).length > 0);
}

function validAddress(id: unknown, root: unknown, agent: unknown, task: unknown, stored = false) {
    return (
        text(id) &&
        receiptIdPattern.test(id) &&
        (root === activeRoot || (stored && root === historicalRoot && task === 'REFINE_PROMPT')) &&
        text(agent) &&
        Object.hasOwn(tasks, agent) &&
        text(task) &&
        tasks[agent]!.includes(task)
    );
}

/** Correlation only. A valid envelope cannot authenticate the host or authorize a dispatch. */
export function matchesReceipt(h: unknown, r: unknown, source: 'handoff' | 'stored' = 'handoff') {
    return (
        isRecord(h) &&
        validAddress(h.id, h.from, h.to, h.task, source === 'stored') &&
        isRecord(r) &&
        r.id === h.id &&
        r.agent === h.to &&
        r.return_to === h.from &&
        r.task === h.task
    );
}

function handoffIssue(h: unknown, inspect: boolean): Problem | undefined {
    if (!isRecord(h)) return 'HANDOFF_SHAPE';
    if (!text(h.id) || !receiptIdPattern.test(h.id)) return 'HANDOFF_ID';
    if (h.from !== activeRoot) return 'HANDOFF_ROOT';
    if (!text(h.to)) return 'HANDOFF_AGENT';
    const profile = inspect && Object.hasOwn(agentCatalog.agents, h.to) && agentCatalog.agents[h.to]!;
    const allowed =
        profile && !profile.enabled
            ? profile.contracts.flatMap((id) => taskContracts[id]!.tasks)
            : Object.hasOwn(tasks, h.to) && tasks[h.to]!;
    if (!allowed) return 'HANDOFF_AGENT';
    if (!text(h.task) || !allowed.includes(h.task)) return 'HANDOFF_TASK';
    if (!isRecord(h.payload) || !Object.keys(h.payload).length) return 'HANDOFF_PAYLOAD';
    if (Object.keys(h).length !== 5) return 'HANDOFF_SHAPE';
    const { validateInput } = taskContracts[contractForTask(h.task)!]!;
    if (validateInput && !validateInput(h.payload)) return 'HANDOFF_PAYLOAD';
    return undefined;
}

/** Structural checks for one live envelope. Only a pair can establish correlation. */
export function handoffProblem(h: unknown) {
    return handoffIssue(h, false);
}

type Handoff = Record<string, unknown> & { id: string; to: string; payload: Record<string, unknown> };

export function validHandoff(h: unknown): h is Handoff {
    return !handoffProblem(h);
}

/** Only inspect a correlated, stored envelope. Never issue a dispatch or validate a live receipt with this. */
export function inspectableHandoff(h: unknown): h is Handoff {
    return !handoffIssue(h, true);
}

function envelopeProblem(r: unknown): Problem | undefined {
    if (!isRecord(r)) return 'RECEIPT_SHAPE';
    if (!validAddress(r.id, r.return_to, r.agent, r.task)) return 'RECEIPT_ADDRESS';
    const { outcome, result, diagnostic } = r;
    if (
        outcome === 'blocked' ||
        outcome === 'failed' ||
        (outcome === 'pending' && isRecord(result) && result.status === 'PENDENTE' && diagnostic !== undefined)
    ) {
        if (result !== null && !isRecord(result)) return 'RECEIPT_RESULT';
        if (
            !isRecord(diagnostic) ||
            !text(diagnostic.code) ||
            !text(diagnostic.observed) ||
            !text(diagnostic.next_step)
        )
            return 'RECEIPT_DIAGNOSTIC';
        return Object.keys(r).length === 7 ? undefined : 'RECEIPT_SHAPE';
    }
    if (outcome !== 'completed' && outcome !== 'pending' && outcome !== 'partial') return 'RECEIPT_OUTCOME';
    if (!isRecord(result) || !Object.keys(result).length) return 'RECEIPT_RESULT';
    return Object.keys(r).length === 6 ? undefined : 'RECEIPT_SHAPE';
}

type CheckedReceipt = Record<string, unknown> &
    (
        | { outcome: 'blocked'; result: Record<string, unknown> | null }
        | { outcome: 'failed'; result: Record<string, unknown> | null }
        | { outcome: 'completed' | 'pending' | 'partial'; result: Record<string, unknown> }
    );

export function validReceipt(r: unknown): r is CheckedReceipt {
    return !envelopeProblem(r);
}

function referenceProblem(payload: Record<string, unknown>): Problem | undefined {
    const ref = payload.prepared_ref;
    if (!isRecord(ref)) return 'HANDOFF_REF';
    if (Object.keys(payload).length !== 1) return 'HANDOFF_REF_ONLY';
    if (!text(ref.request_id) || !isPreparedId(ref.request_id)) return 'HANDOFF_REQUEST';
    if (!digest(ref.sha256)) return 'HANDOFF_HASH';
    if (!text(ref.source_receipt_id) || !receiptIdPattern.test(ref.source_receipt_id)) return 'HANDOFF_SOURCE';
    if (Object.keys(ref).length !== 3) return 'HANDOFF_REF';
    return undefined;
}

function hasReference(payload: Record<string, unknown>) {
    return !referenceProblem(payload);
}

export function consultationProblem(h: Record<string, unknown>): Problem | undefined {
    if (!isRecord(h.payload)) return 'HANDOFF_PAYLOAD';
    const { retry_not_sent, ...reference } = h.payload;
    if ('retry_not_sent' in h.payload && (retry_not_sent !== true || h.task !== 'CONSULT')) return 'HANDOFF_RETRY';
    return referenceProblem(reference);
}

function validInvestigation(value: unknown, request: unknown) {
    if (
        !isRecord(value) ||
        !text(value.id) ||
        !isPreparedId(value.id) ||
        typeof value.round !== 'number' ||
        !Number.isSafeInteger(value.round) ||
        value.round < 1
    )
        return false;
    if (value.round === 1) return value.id === request && value.parent_request_id === null;
    return (
        value.id !== request &&
        text(value.parent_request_id) &&
        isPreparedId(value.parent_request_id) &&
        value.parent_request_id !== request &&
        (value.round === 2) === (value.parent_request_id === value.id)
    );
}

function reviewProblem(
    ref: Record<string, unknown>,
    r: Record<string, unknown>,
    result: Record<string, unknown>,
): Problem | undefined {
    const review = result.review;
    if (!isRecord(review)) return 'CONSULT_REVIEW';
    if (review.status !== 'AWAITING_USER_DECISION') return 'REVIEW_STATUS';
    if (review.return_to !== r.return_to) return 'REVIEW_ROOT';
    if (!Array.isArray(review.released_stages) || review.released_stages.length) return 'REVIEW_STAGES';
    if (!validInvestigation(review.investigation, ref.request_id)) return 'REVIEW_INVESTIGATION';
    if (review.request_id !== ref.request_id) return 'REVIEW_REQUEST';
    const report = review.report;
    if (
        !isRecord(report) ||
        report.format !== 'markdown' ||
        report.self_contained !== true ||
        typeof report.bytes !== 'number' ||
        !Number.isSafeInteger(report.bytes) ||
        report.bytes <= 0
    )
        return 'REVIEW_REPORT';
    if (report.path !== '.pipeline-runtime/consultations/reports/' + ref.request_id + '.md') return 'REVIEW_PATH';
    if (!digest(report.sha256)) return 'REVIEW_HASH';
    if (review.checkpoint !== [ref.request_id, ref.source_receipt_id, ref.sha256, report.sha256].join(':'))
        return 'REVIEW_CHECKPOINT';
    return undefined;
}

function digest(value: unknown): value is string {
    return text(value) && digestPattern.test(value);
}
function implementationExchange(
    task: unknown,
    payload: Record<string, unknown>,
    outcome: unknown,
    result: Record<string, unknown>,
) {
    const { plan_sha256, revision_sha256, status } = result;
    if (task !== 'RECONCILE_PR') {
        if (payload.baseline_status === 'REVALIDATION_REQUIRED') return problem('STOP', 'BASELINE_STALE');
        if (result.baseline_status === 'REVALIDATION_REQUIRED') return problem('STOP', 'RESULT_STALE');
    }
    if (!digest(plan_sha256) || plan_sha256 !== payload.plan_sha256) return invalidReceipt('RESULT_PLAN');
    if (!digest(revision_sha256)) return invalidReceipt('IMPLEMENT_REVISION');
    if (task === 'IMPLEMENT' || task === 'FIX_IMPLEMENTATION') {
        if (payload.implementation_authorized !== true) return invalidReceipt('IMPLEMENT_AUTHORIZATION');
        if (payload.unchanged !== true) return invalidReceipt('HANDOFF_UNCHANGED');
        if (
            task === 'FIX_IMPLEMENTATION' &&
            (!digest(payload.revision_sha256) || payload.revision_sha256 === revision_sha256)
        )
            return invalidReceipt('IMPLEMENT_REVISION');
        if (status !== 'TESTS_FAILED' && status !== 'IMPLEMENTED') return invalidReceipt('IMPLEMENT_STATUS');
        const passed = status === 'IMPLEMENTED';
        if (outcome !== (passed ? 'completed' : 'partial')) return invalidReceipt('RECEIPT_OUTCOME');
        if (!validRepositories(result.repositories)) return invalidReceipt('IMPLEMENT_REPOS');
        if (result.tests_passed !== passed) return invalidReceipt('IMPLEMENT_PASSED');
        if (!verifiedTests(result, passed)) return invalidReceipt('IMPLEMENT_TESTS');
        return passed ? 'REVIEW_REQUIRED' : 'CHECK_GAPS';
    }
    if (payload.revision_sha256 !== revision_sha256) return invalidReceipt('IMPLEMENT_REVISION');
    if (task === 'REVIEW_IMPLEMENTATION') {
        if (!validRepositories(payload.repositories)) return invalidReceipt('HANDOFF_REPOS');
        if (!isDeepStrictEqual(payload.repositories, result.repositories)) return invalidReceipt('IMPLEMENT_REPOS');
        if (status !== 'CHANGES_REQUESTED' && status !== 'REVIEWED') return invalidReceipt('IMPLEMENT_REVIEW_STATUS');
        const reviewed = status === 'REVIEWED';
        if (outcome !== (reviewed ? 'completed' : 'partial')) return invalidReceipt('RECEIPT_OUTCOME');
        if (!Array.isArray(result.findings) || (result.findings.length === 0) !== reviewed)
            return invalidReceipt('REVIEW_FINDINGS');
        if (!reviewed) return 'CHECK_GAPS';
        if (payload.tests_passed !== true) return invalidReceipt('HANDOFF_PASSED');
        if (!verifiedTests(payload, true)) return invalidReceipt('HANDOFF_TESTS');
        return 'REVIEWED';
    }
    if (task === 'PUBLISH_PR') {
        if (payload.pr_authorized !== true) return invalidReceipt('PR_AUTHORIZATION');
        if (payload.reviewed_revision !== revision_sha256) return invalidReceipt('HANDOFF_REVIEWED');
    }
    if (outcome === 'pending' && status === 'UNVERIFIED_EFFECT') return 'RECONCILE_ONLY';
    if (!validRepositories(payload.repositories)) return invalidReceipt('HANDOFF_REPOS');
    if (status !== 'PR_VERIFIED') return invalidReceipt('PR_STATUS');
    if (outcome !== 'completed') return invalidReceipt('RECEIPT_OUTCOME');
    if (!Array.isArray(result.pull_requests) || result.pull_requests.length !== payload.repositories.length)
        return invalidReceipt('PR_RESULTS');
    const targets = payload.repositories;
    return result.pull_requests.every((pr: unknown, i: number) => {
        const t: unknown = targets[i];
        return (
            isRecord(t) &&
            isRecord(pr) &&
            text(t.repository) &&
            pr.repository === t.repository &&
            text(t.base) &&
            pr.base === t.base &&
            text(t.branch) &&
            pr.branch === t.branch &&
            text(t.head) &&
            /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(t.head) &&
            pr.head === t.head &&
            verifiedPr(pr, t)
        );
    })
        ? 'COMPLETE'
        : invalidReceipt('PR_RESULTS');
}

const legacyHistoryMessage = 'Seleção vinculada exige relatório e histórico fresh.';
const beforeReservation = 'phase=preparation submission=not_sent';

/** Only a reconciliation hint. A receipt cannot establish that no reservation exists. */
function reconcilePreparation(
    h: Record<string, unknown> & { payload: Record<string, unknown> },
    r: Record<string, unknown>,
) {
    const { result, diagnostic } = r;
    const ref = h.payload.prepared_ref;
    const nlmPreflight =
        isRecord(diagnostic) && (diagnostic.code === 'NLM_ARGUMENTS' || diagnostic.code === 'NLM_START');
    if (
        h.task !== 'CONSULT' ||
        (nlmPreflight ? consultationProblem(h) : !hasReference(h.payload)) ||
        !isRecord(ref) ||
        !isRecord(result) ||
        result.status !== 'BLOQUEADO' ||
        result.review != null ||
        result.answer_markdown != null ||
        result.request_id !== ref.request_id ||
        result.sha256 !== ref.sha256 ||
        result.source_receipt_id !== ref.source_receipt_id ||
        !isRecord(diagnostic)
    )
        return false;
    if (diagnostic.code === 'INVALID_PREPARATION')
        return (
            (result.transport_status === 'NOT_SENT' || result.transport_status === 'BLOQUEADO') &&
            diagnostic.observed === beforeReservation + '\n' + legacyHistoryMessage
        );
    return (
        result.transport_status === 'BLOQUEADO' &&
        (diagnostic.code === 'PREPARATION_REPORT_REQUIRED' || (nlmPreflight && result.code === diagnostic.code)) &&
        text(diagnostic.observed) &&
        diagnostic.observed.startsWith(beforeReservation + '\n')
    );
}

function returnView(
    h: Record<string, unknown> & { payload: Record<string, unknown> },
    original: unknown,
): Record<string, unknown> | Problem {
    if (!isRecord(original)) return 'RECEIPT_SHAPE';
    let view = original;
    if ('from' in original || 'to' in original) {
        const { from, to, ...rest } = original;
        if ('agent' in rest || 'return_to' in rest || from !== h.to || to !== h.from) return 'RECEIPT_ADDRESS';
        view = { ...rest, agent: from, return_to: to };
    }
    if (view.id !== h.id) return 'RECEIPT_ID';
    if (view.agent !== h.to) return 'RECEIPT_AGENT';
    if (view.return_to !== h.from) return 'RECEIPT_ROOT';
    if (view.task !== h.task) return 'RECEIPT_TASK';
    // Older hosts returned an object instead of a scalar for this one pre-reservation error.
    if (
        h.task === 'CONSULT' &&
        view.outcome === 'blocked' &&
        isRecord(view.diagnostic) &&
        view.diagnostic.code === 'INVALID_PREPARATION' &&
        isDeepStrictEqual(view.diagnostic.observed, {
            phase: 'preparation',
            submission: 'not_sent',
            message: legacyHistoryMessage,
        })
    ) {
        const diagnostic = { ...view.diagnostic, observed: beforeReservation + '\n' + legacyHistoryMessage };
        const projected: Record<string, unknown> = { ...view, diagnostic };
        if (reconcilePreparation(h, projected)) return projected;
    }
    if (h.task === 'CLASSIFY_INTENT' && view.outcome === 'completed' && isRecord(view.result)) {
        const result = routingView(h.payload, view.result, view.agent);
        return typeof result === 'string' ? result : { ...view, result };
    }
    if (!('outcome' in view) && isRecord(view.result)) {
        const status = view.result.status;
        if (h.task === 'DISCOVER' && (status === 'PARTIAL' || status === 'COMPLETE_FOR_SCOPE'))
            view = { ...view, outcome: status === 'PARTIAL' ? 'partial' : 'completed' };
        else if (contractForTask(h.task) === 'CONSULT' && (status === 'OK' || status === 'PARCIAL'))
            // inspectExchange still requires the report and checkpoint. The only valid disposition is G11.
            view = { ...view, outcome: status === 'OK' ? 'completed' : 'partial' };
        else if (
            status === 'NEEDS_SELECTION' ||
            status === 'NEEDS_CLARIFICATION' ||
            status === 'PENDENTE' ||
            status === 'UNVERIFIED_EFFECT'
        )
            view = { ...view, outcome: 'pending' };
    }
    if (h.task === 'DISCOVER' && isRecord(view.result))
        return { ...view, result: discoveryView(h.payload, view.result, view.outcome) };
    return view;
}

/** Compare a single return with the original dispatch and independently observed host selection. */
export function inspectReturn(
    h: unknown,
    selectedAgent: unknown,
    original: unknown,
    accepted?: ReadonlyMap<string, unknown>,
) {
    return assessReturn(h, selectedAgent, original, accepted).decision;
}

export function assessReturn(
    h: unknown,
    selectedAgent: unknown,
    original: unknown,
    accepted?: ReadonlyMap<string, unknown>,
) {
    if (!validHandoff(h)) return invalidReceipt(handoffProblem(h) ?? 'HANDOFF_SHAPE');
    if (h.to !== selectedAgent) return invalidReceipt('SELECTED_AGENT');
    const view = returnView(h, original);
    if (typeof view === 'string') return invalidReceipt(view);
    const decision = exchange(h, view);
    if (typeof decision !== 'string' && decision.decision !== 'STOP') return decision;
    if (accepted?.has(h.id))
        return isDeepStrictEqual(view, returnView(h, accepted.get(h.id)))
            ? { decision: 'DUPLICATE' }
            : invalidReceipt('RECEIPT_CONFLICT');
    if (typeof decision !== 'string') return decision;
    if (h.task === 'DISCOVER' && isRecord(original) && view?.result !== original.result) {
        if (decision === 'CHECK_GAPS') return { decision, projection: 'DESCRIPTION_ONLY' };
        if (decision === 'COMPLETE') return { decision, projection: 'COMPLETE_FOR_SCOPE' };
    }
    // Expose only catalog identifiers. Never echo the briefing, Jira key, notes or target.
    if (decision === 'COMPLETE' && h.task === 'CLASSIFY_INTENT' && isRecord(view?.result)) {
        const { route_id, delivery_mode } = view.result;
        const choice = workflow(route_id, delivery_mode);
        if (choice)
            return {
                decision,
                route: { route_id, delivery_mode, workflow: choice.workflow, next_stage: choice.stages[1] ?? 'END' },
            };
    }
    return { decision };
}

/** A pending receipt must leave room for its answer and retain every previous response. */
export function pendingAnswers(h: { id: string; payload: Record<string, unknown> }, result: Record<string, unknown>) {
    const previous = h.payload.clarification_history ?? [];
    const history = result.clarification_history ?? previous;
    if (
        !Array.isArray(previous) ||
        !Array.isArray(history) ||
        history.length > (result.status === 'NEEDS_CLARIFICATION' ? 1 : 2) ||
        !isDeepStrictEqual(history.slice(0, previous.length), previous) ||
        ('refinement_round' in result && result.refinement_round !== history.length + 1)
    )
        return;
    const questions = new Set<string>();
    for (const [i, item] of history.entries()) {
        if (
            !isRecord(item) ||
            !text(item.question) ||
            !text(item.answer) ||
            questions.has(item.question.trim()) ||
            (i >= previous.length && (item.channel !== 'ask_questions' || item.handoff_id !== h.id))
        )
            return;
        questions.add(item.question.trim());
    }
    const question = isRecord(result.clarification) && result.clarification.question;
    if (text(question) && questions.has(question.trim())) return;
    return history as unknown[];
}

// Return only static paths. Never interpolate a key, text or diagnostic from the untrusted message.
function preparationProblem(
    h: Record<string, unknown> & { payload: Record<string, unknown> },
    result: Record<string, unknown>,
    outcome: unknown,
): Problem | undefined {
    if (result.status !== 'READY') return 'PREPARATION_STATUS';
    if (outcome !== 'completed') return 'RECEIPT_OUTCOME';
    if ('question' in result) return 'RESULT_QUESTION';
    const choice = result.source_selection;
    if (!isRecord(choice)) return 'SELECTION_REQUIRED';
    if (!digest(choice.catalog_sha256)) return 'SELECTION_CATALOG';
    if (!digest(choice.selected_sha256)) return 'SELECTION_DIGEST';
    const { available, selected, groups } = choice;
    if (!Number.isSafeInteger(available) || Number(available) < 1) return 'SELECTION_AVAILABLE';
    if (!Number.isSafeInteger(selected) || Number(selected) < 1 || Number(selected) > Number(available))
        return 'SELECTION_COUNT';
    if (
        !validSourceGroups(groups, Number(available)) ||
        (groups === 'all' ? selected !== available : groups.length > Number(selected))
    )
        return 'SELECTION_GROUPS';
    if (!isConsultationNotebookId(result.notebook_id)) return 'NOTEBOOK_ID';
    if (result.notebook_id.toLowerCase() !== result.resolved_notebook_id) return 'NOTEBOOK_RESOLVED';
    const route = workflow(result.route_id, 'CHAT');
    if (
        !route ||
        !includesContract(route.stage_ids, 'CONSULT') ||
        ('route_id' in h.payload && result.route_id !== h.payload.route_id)
    )
        return 'RESULT_ROUTE';
    if (result.workflow !== route.workflow || ('workflow' in h.payload && result.workflow !== h.payload.workflow))
        return 'RECEIPT_WORKFLOW';
    const issue = isRecord(result.scope) ? result.scope.issue_key : undefined;
    if (
        ((result.route_id === 'SUPPORT_EXTERNAL_NOTEBOOK' || result.route_id === 'LT_EXTERNAL_NOTEBOOK') &&
            (!text(issue) || !jiraKey.test(issue))) ||
        (isRecord(h.payload.scope) && h.payload.scope.issue_key != null && issue !== h.payload.scope.issue_key)
    )
        return 'SCOPE_ISSUE';
    if (result.root_agent !== undefined && result.root_agent !== h.from) return 'RESULT_ROOT';
    const ref = result.prepared_ref;
    if (!isRecord(ref)) return 'PREPARED_REF';
    if (!text(ref.request_id) || !isPreparedId(ref.request_id)) return 'PREPARED_REQUEST';
    if (!digest(ref.sha256)) return 'PREPARED_HASH';
    if (
        !text(ref.source_receipt_id) ||
        !receiptIdPattern.test(ref.source_receipt_id) ||
        (h.task === 'REFINE_PROMPT' && ref.source_receipt_id !== h.id)
    )
        return 'PREPARED_SOURCE';
    if (
        Object.keys(ref).length !== 3 ||
        (h.task === 'RECOVER_PREPARATION' &&
            (!hasReference(h.payload) || !isDeepStrictEqual(ref, h.payload.prepared_ref)))
    )
        return 'PREPARED_REF';
    return undefined;
}

/** Offline contract check over an observed pair. Domain evidence and actual effects still require review. */
export function inspectExchange(h: unknown, r: unknown, accepted?: ReadonlyMap<string, unknown>) {
    const reviewed = exchange(h, r, accepted);
    return typeof reviewed === 'string' ? reviewed : reviewed.decision;
}

function exchange(h: unknown, r: unknown, accepted?: ReadonlyMap<string, unknown>) {
    if (!validHandoff(h)) return invalidReceipt(handoffProblem(h) ?? 'HANDOFF_SHAPE');
    if (!validReceipt(r)) return invalidReceipt(envelopeProblem(r) ?? 'RECEIPT_SHAPE');
    if (!matchesReceipt(h, r)) return invalidReceipt('RECEIPT_ADDRESS');
    if (accepted?.has(h.id))
        return isDeepStrictEqual(accepted.get(h.id), r) ? 'DUPLICATE' : invalidReceipt('RECEIPT_CONFLICT');
    if (r.outcome === 'blocked' && reconcilePreparation(h, r)) return 'RECOVER_ONLY';
    const contract = contractForTask(h.task)!;
    if (contract === 'PREPARE' && h.task !== 'PREPARE' && r.outcome !== 'completed' && isRecord(r.result)) {
        if (!publicationBinding(h.payload, r.result)) return invalidReceipt('PUBLICATION_TARGET');
        if (!publicationKeys(h.payload, r.result)) return invalidReceipt('PUBLICATION_READ_BACK');
    }
    if (r.outcome === 'blocked' || r.outcome === 'failed')
        return problem('STOP', r.outcome === 'blocked' ? 'STAGE_BLOCKED' : 'STAGE_FAILED');
    const { outcome, result } = r;
    const { status } = result;
    const p = h.payload;
    // Recovery and publication tasks share the same domain guards as the original stage.
    switch (contract) {
        case 'CONSULT_ARTIFACTS':
        case 'SELECT_LOCAL_CONTEXT':
        case 'REFINE_LOCAL_PROMPT':
            return localExchange(h, r, pendingAnswers);
        case 'CONSULT': {
            const issue = consultationProblem(h);
            if (issue || !isRecord(p.prepared_ref)) return invalidReceipt(issue ?? 'HANDOFF_REF');
            if (result.request_id !== p.prepared_ref.request_id) return invalidReceipt('RESULT_REQUEST');
            if (status === 'PENDENTE' && outcome === 'pending' && !result.review) return 'RECOVER_ONLY';
            if (status !== 'OK' && status !== 'PARCIAL') return invalidReceipt('CONSULT_STATUS');
            if (outcome !== (status === 'OK' ? 'completed' : 'partial')) return invalidReceipt('RECEIPT_OUTCOME');
            const review = reviewProblem(p.prepared_ref, r, result);
            if (review) return invalidReceipt(review);
            if (result.transport_status !== 'OK' && !(status === 'PARCIAL' && result.transport_status === 'PARCIAL'))
                return invalidReceipt('CONSULT_TRANSPORT');
            return 'AWAITING_USER_DECISION';
        }
        case 'PREPARE': {
            if (
                h.task !== 'PREPARE' &&
                outcome === 'pending' &&
                (status === 'UNVERIFIED_EFFECT' || status === 'PARTIAL')
            )
                return 'RECONCILE_ONLY';
            if (
                (result.operation !== 'UPDATE' && result.operation !== 'CREATE') ||
                ('operation' in p && result.operation !== p.operation)
            )
                return invalidReceipt('PUBLICATION_OPERATION');
            if (!hasContent(result.target) || ('target' in p && !isDeepStrictEqual(result.target, p.target)))
                return invalidReceipt('PUBLICATION_TARGET');
            if (status === 'PARTIAL') return outcome === 'partial' ? 'CHECK_GAPS' : invalidReceipt('RECEIPT_OUTCOME');
            if (h.task === 'PREPARE' ? status !== 'PREVIEW_READY' : status !== 'VERIFIED' && status !== 'NO_CHANGE')
                return invalidReceipt('PUBLICATION_STATUS');
            if (outcome !== (h.task === 'PREPARE' ? 'pending' : 'completed')) return invalidReceipt('RECEIPT_OUTCOME');
            const issue = publicationProblem(h.task, p, result);
            if (issue) return invalidReceipt(issue);
            return h.task === 'PREPARE' ? 'WAIT_FOR_AUTHORIZATION' : 'COMPLETE';
        }
        case 'IMPLEMENT':
        case 'FIX_IMPLEMENTATION':
        case 'PUBLISH_PR':
        case 'REVIEW_IMPLEMENTATION':
            return implementationExchange(h.task, p, outcome, result);
        case 'VALIDATE_CODE': {
            const issue = validationProblem(p, result);
            if (issue) return invalidReceipt(issue);
            if (outcome === 'completed') {
                if (!hasContent(result.baseline)) return invalidReceipt('VALIDATION_BASE');
                if (!hasContent(result.local_evidence)) return invalidReceipt('VALIDATION_EVIDENCE');
                if (p.intent === 'IMPLEMENT') {
                    if (result.unchanged !== true) return invalidReceipt('VALIDATION_UNCHANGED');
                    if (!digest(result.plan_sha256)) return invalidReceipt('RESULT_PLAN');
                    if (!text(result.request)) return invalidReceipt('VALIDATION_INTENT');
                    if (!text(p.checkpoint) || result.checkpoint !== p.checkpoint)
                        return invalidReceipt('VALIDATION_CHECKPOINT');
                    if (!sameFindings(p.finding_ids, result.finding_ids)) return invalidReceipt('VALIDATION_FINDINGS');
                    if (
                        !Array.isArray(result.targets) ||
                        !result.targets.length ||
                        !result.targets.every(
                            (t: unknown) =>
                                isRecord(t) &&
                                text(t.source_id) &&
                                text(t.repository) &&
                                text(t.branch) &&
                                text(t.head) &&
                                Array.isArray(t.files) &&
                                t.files.length > 0 &&
                                t.files.every(text),
                        )
                    )
                        return invalidReceipt('VALIDATION_TARGETS');
                    if (!hasContent(result.test_strategy)) return invalidReceipt('VALIDATION_STRATEGY');
                }
            }
            if (result.validation_status !== 'COMPLETE' && result.validation_status !== 'PARTIAL')
                return invalidReceipt('VALIDATION_STATUS');
            if (result.readiness === 'CONDITIONAL')
                return outcome === 'partial' ? 'CHECK_GAPS' : invalidReceipt('RECEIPT_OUTCOME');
            if (result.readiness !== 'READY_FOR_LT_REVIEW') return invalidReceipt('VALIDATION_READINESS');
            if (result.validation_status !== 'COMPLETE') return invalidReceipt('VALIDATION_STATUS');
            return outcome === 'completed' ? 'COMPLETE' : invalidReceipt('RECEIPT_OUTCOME');
        }
        case 'CLASSIFY_INTENT': {
            if (status !== 'READY') return invalidReceipt('ROUTER_STATUS');
            if (outcome !== 'completed') return invalidReceipt('RECEIPT_OUTCOME');
            if (result.router !== h.to) return invalidReceipt('ROUTER_PROFILE');
            if ('delivery' in result || 'intent' in result || 'next_agent' in result || 'stages' in result)
                return invalidReceipt('ROUTER_FIELDS');
            if (result.delivery_mode === 'CHAT' && result.delivery_target != null)
                return invalidReceipt('RESULT_TARGET');
            if (
                (result.delivery_mode === 'JIRA_UPDATE' || result.delivery_mode === 'JIRA_CREATE') &&
                !publicationBinding(p, result)
            )
                return invalidReceipt('PUBLICATION_TARGET');
            if (routeProblem(result.route_id, result.delivery_mode) === 'ROUTE_UNKNOWN')
                return invalidReceipt('RESULT_ROUTE');
            const choice = workflow(result.route_id, result.delivery_mode);
            if (!choice) return invalidReceipt('RESULT_MODE');
            if (!text(result.objective)) return invalidReceipt('RECEIPT_OBJECTIVE');
            if (!isRecord(result.scope) || !matchesRoutingScope(p, result.scope)) return invalidReceipt('RESULT_SCOPE');
            if (!isRecord(result.output_requirements)) return invalidReceipt('ROUTER_OUTPUT');
            if (result.route_id === 'CLARIFY' && !text(result.question)) return invalidReceipt('RESULT_QUESTION');
            if ((choice.workflow === 'SUPPORT' || result.route_id === 'DIRECT') && requestsTechnicalSolution(p.request))
                return invalidReceipt('ROUTE_DELIVERABLE');
            return 'COMPLETE';
        }
        case 'SELECT_CONTEXT':
        case 'REFINE_PROMPT': {
            if ((h.task === 'SELECT_CONTEXT' || h.task === 'REFINE_PROMPT') && status === 'NEEDS_SELECTION') {
                if (outcome !== 'pending') return invalidReceipt('RECEIPT_OUTCOME');
                if (!text(result.question)) return invalidReceipt('RESULT_QUESTION');
                if (!Array.isArray(result.options) || !result.options.length)
                    return invalidReceipt('SELECTION_OPTIONS');
                if (result.selection_type !== 'notebook' && result.selection_type !== 'sources')
                    return invalidReceipt('SELECTION_TYPE');
                if (!digest(result.catalog_sha256)) return invalidReceipt('CATALOG_DIGEST');
                if (!pendingAnswers(h, result)) return invalidReceipt('CLARIFICATION');
                return 'WAIT_FOR_ANSWER';
            }
            if (h.task === 'SELECT_CONTEXT') {
                if (status !== 'CATALOG_READY') return invalidReceipt('CATALOG_STATUS');
                if (outcome !== 'completed') return invalidReceipt('RECEIPT_OUTCOME');
                if (!digest(result.catalog_sha256)) return invalidReceipt('CATALOG_DIGEST');
                if ('prepared_ref' in result) return invalidReceipt('PREPARED_REF');
                return 'COMPLETE';
            }
            if (h.task === 'REFINE_PROMPT' && status === 'NEEDS_CLARIFICATION') {
                if (outcome !== 'pending') return invalidReceipt('RECEIPT_OUTCOME');
                const c = result.clarification;
                if (!isRecord(c) || !text(c.question) || !text(c.reason) || !text(c.missing))
                    return invalidReceipt('CLARIFICATION');
                if (result.question !== null) return invalidReceipt('RESULT_QUESTION');
                if (!pendingAnswers(h, result)) return invalidReceipt('CLARIFICATION');
                return 'WAIT_FOR_ANSWER';
            }
            const issue = preparationProblem(h, result, outcome);
            return issue ? invalidReceipt(issue) : 'COMPLETE';
        }
        case 'DISCOVER': {
            const issues = new Set<Problem>();
            const issue = discoveryProblem(p, result, issues);
            if (issue) {
                issues.delete(issue);
                const failure = invalidReceipt(issue);
                return issues.size ? { ...failure, related: Array.from(issues, diagnostic) } : failure;
            }
            if (status === 'PARTIAL' && outcome === 'partial')
                return missingRequiredAttachment(result) ? problem('STOP', 'REQUIRED_ATTACHMENT') : 'CHECK_GAPS';
            if (status === 'COMPLETE_FOR_SCOPE' && outcome === 'completed') return 'COMPLETE';
            return invalidReceipt(
                status === 'PARTIAL' || status === 'COMPLETE_FOR_SCOPE' ? 'RECEIPT_OUTCOME' : 'DISCOVERY_STATUS',
            );
        }
        case 'AUTHOR_DELIVERABLE':
            if (!text(result.delivery_mode) || result.delivery_mode !== p.delivery_mode)
                return invalidReceipt('RESULT_MODE');
            if (status === 'PARTIAL' && outcome === 'partial') return 'CHECK_GAPS';
            if (outcome !== 'completed') return invalidReceipt('RECEIPT_OUTCOME');
            if (result.delivery_mode === 'MARKDOWN_FILE') {
                if (status !== 'FILE_VERIFIED') return invalidReceipt('FILE_STATUS');
                if (!text(result.path) || ('path' in p && p.path !== result.path))
                    return invalidReceipt('DOCUMENT_PATH');
                return 'COMPLETE';
            }
            if (status !== 'DRAFT_READY') return invalidReceipt('DRAFT_STATUS');
            if (result.delivery_mode === 'JIRA_UPDATE' || result.delivery_mode === 'JIRA_CREATE') {
                const bound = publicationBinding(p, result);
                if (!bound) return invalidReceipt('PUBLICATION_TARGET');
                if (result.delivery_mode === 'JIRA_CREATE' && Array.isArray(result.items)) {
                    const project = bound.target ?? (isRecord(result.items[0]) ? result.items[0].project : undefined);
                    if (result.items.some((item) => isRecord(item) && item.project !== project))
                        return invalidReceipt('PUBLICATION_TARGET');
                }
            }
            if (
                result.delivery_mode === 'JIRA_UPDATE' &&
                (!text(result.target) || !jiraKey.test(result.target) || ('target' in p && p.target !== result.target))
            )
                return invalidReceipt('PUBLICATION_TARGET');
            if (validProposal(result.delivery_mode, result)) return 'COMPLETE';
            if (result.delivery_mode === 'JIRA_DRAFT')
                return invalidReceipt(text(result.title) ? 'DOCUMENT_DRAFT' : 'DOCUMENT_TITLE');
            if (result.delivery_mode === 'JIRA_UPDATE') return invalidReceipt('DOCUMENT_FIELDS');
            return invalidReceipt(result.delivery_mode === 'JIRA_CREATE' ? 'DOCUMENT_ITEMS' : 'RESULT_MODE');
        default: {
            // Only trusted TypeScript registers behavior. YAML alone cannot accept a result.
            const domain = taskContracts[contract]!;
            if (!domain.validateResult?.(p, result)) return invalidReceipt('RECEIPT_RESULT');
            if (outcome === 'pending') return invalidReceipt('RECEIPT_OUTCOME');
            if (!domain.review) return outcome === 'completed' ? 'COMPLETE' : 'CHECK_GAPS';
            if (!isRecord(result.review) || !text(result.review.checkpoint)) return invalidReceipt('REVIEW_CHECKPOINT');
            return 'AWAITING_USER_DECISION';
        }
    }
}
