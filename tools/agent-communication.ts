import { isDeepStrictEqual } from 'node:util';
import { isRecord } from '../src/shared/validation.ts';
import { discoveryProblem, discoveryView, missingRequiredAttachment, validDiscovery } from './discovery-receipt.ts';
import { isConsultationNotebookId } from './consultation-client.ts';
import { jiraKey } from './evidence-jira.ts';
import { isPreparedId } from './consultation-paths.ts';

import {
    workflow,
    routingView,
    publicationReady,
    validProposal,
    validRepositories,
    verifiedPr,
    verifiedTests,
    validationOrigin,
    sameFindings,
} from './workflow-rules.ts';

export const activeRoot = 'agent-root';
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
export const tasks = {
    'agent-router': ['CLASSIFY_INTENT'],
    'source-discovery': ['DISCOVER'],
    'prompt-engineer': ['REFINE_PROMPT', 'RECOVER_PREPARATION', 'SELECT_CONTEXT'],
    'notebooklm-consultant': ['CONSULT', 'RECOVER_CONSULTATION'],
    'lt-code-validator': ['VALIDATE_CODE'],
    'code-implementer': ['IMPLEMENT', 'FIX_IMPLEMENTATION', 'PUBLISH_PR', 'RECONCILE_PR'],
    'code-reviewer': ['REVIEW_IMPLEMENTATION'],
    'docs-engineer': ['AUTHOR_DELIVERABLE'],
    'jira-publisher': ['PREPARE', 'APPLY', 'RECONCILE_PUBLICATION'],
};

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
        tasks[agent as keyof typeof tasks].includes(task)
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

/** Structural checks for one live envelope. Only a pair can establish correlation. */
export function validHandoff(
    h: unknown,
): h is Record<string, unknown> & { id: string; payload: Record<string, unknown> } {
    return (
        isRecord(h) &&
        Object.keys(h).length === 5 &&
        validAddress(h.id, h.from, h.to, h.task) &&
        isRecord(h.payload) &&
        Object.keys(h.payload).length > 0
    );
}

export function validReceipt(r: unknown): r is Record<string, unknown> {
    if (!isRecord(r) || !validAddress(r.id, r.return_to, r.agent, r.task)) return false;
    const { outcome, result, diagnostic } = r;
    if (
        outcome === 'blocked' ||
        outcome === 'failed' ||
        (outcome === 'pending' && isRecord(result) && result.status === 'PENDENTE' && diagnostic !== undefined)
    ) {
        return (
            Object.keys(r).length === 7 &&
            (result === null || isRecord(result)) &&
            isRecord(diagnostic) &&
            text(diagnostic.code) &&
            text(diagnostic.observed) &&
            text(diagnostic.next_step)
        );
    }
    return (
        Object.keys(r).length === 6 &&
        (outcome === 'completed' || outcome === 'pending' || outcome === 'partial') &&
        isRecord(result) &&
        Object.keys(result).length > 0
    );
}

function hasReference(payload: Record<string, unknown>) {
    const ref = payload.prepared_ref;
    return (
        Object.keys(payload).length === 1 &&
        isRecord(ref) &&
        Object.keys(ref).length === 3 &&
        text(ref.request_id) &&
        isPreparedId(ref.request_id) &&
        text(ref.sha256) &&
        digestPattern.test(ref.sha256) &&
        text(ref.source_receipt_id) &&
        receiptIdPattern.test(ref.source_receipt_id)
    );
}

export function consultationInput(h: Record<string, unknown>) {
    if (!isRecord(h.payload)) return false;
    const { retry_not_sent, ...reference } = h.payload;
    return (
        (!('retry_not_sent' in h.payload) || (retry_not_sent === true && h.task === 'CONSULT')) &&
        hasReference(reference)
    );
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

function bindsReview(ref: Record<string, unknown>, r: Record<string, unknown>, result: Record<string, unknown>) {
    const review = result.review;
    if (
        !isRecord(review) ||
        review.status !== 'AWAITING_USER_DECISION' ||
        review.return_to !== r.return_to ||
        !Array.isArray(review.released_stages) ||
        review.released_stages.length ||
        !validInvestigation(review.investigation, ref.request_id) ||
        review.request_id !== ref.request_id
    )
        return false;
    const report = review.report;
    return (
        isRecord(report) &&
        report.format === 'markdown' &&
        report.self_contained === true &&
        report.path === '.pipeline-runtime/consultations/reports/' + ref.request_id + '.md' &&
        typeof report.bytes === 'number' &&
        Number.isSafeInteger(report.bytes) &&
        report.bytes > 0 &&
        text(report.sha256) &&
        digestPattern.test(report.sha256) &&
        review.checkpoint === [ref.request_id, ref.source_receipt_id, ref.sha256, report.sha256].join(':')
    );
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
    if (
        task !== 'RECONCILE_PR' &&
        (payload.baseline_status === 'REVALIDATION_REQUIRED' || result.baseline_status === 'REVALIDATION_REQUIRED')
    )
        return 'STOP';
    if (!digest(plan_sha256) || plan_sha256 !== payload.plan_sha256 || !digest(revision_sha256))
        return 'INVALID_RECEIPT';
    if (task === 'IMPLEMENT' || task === 'FIX_IMPLEMENTATION') {
        if (
            payload.implementation_authorized !== true ||
            payload.unchanged !== true ||
            (task === 'FIX_IMPLEMENTATION' &&
                (!digest(payload.revision_sha256) || payload.revision_sha256 === revision_sha256))
        )
            return 'INVALID_RECEIPT';
        if (status === 'TESTS_FAILED' && outcome === 'partial' && verifiedTests(result, false)) return 'CHECK_GAPS';
        return status === 'IMPLEMENTED' && outcome === 'completed' && verifiedTests(result, true)
            ? 'REVIEW_REQUIRED'
            : 'INVALID_RECEIPT';
    }
    if (payload.revision_sha256 !== revision_sha256) return 'INVALID_RECEIPT';
    if (task === 'REVIEW_IMPLEMENTATION') {
        if (!validRepositories(payload.repositories) || !isDeepStrictEqual(payload.repositories, result.repositories))
            return 'INVALID_RECEIPT';
        if (
            status === 'CHANGES_REQUESTED' &&
            outcome === 'partial' &&
            Array.isArray(result.findings) &&
            result.findings.length
        )
            return 'CHECK_GAPS';
        return status === 'REVIEWED' &&
            outcome === 'completed' &&
            verifiedTests(payload, true) &&
            Array.isArray(result.findings) &&
            result.findings.length === 0
            ? 'REVIEWED'
            : 'INVALID_RECEIPT';
    }
    if (task === 'PUBLISH_PR' && (payload.pr_authorized !== true || payload.reviewed_revision !== revision_sha256))
        return 'INVALID_RECEIPT';
    if (outcome === 'pending' && status === 'UNVERIFIED_EFFECT') return 'RECONCILE_ONLY';
    if (
        status !== 'PR_VERIFIED' ||
        outcome !== 'completed' ||
        !validRepositories(payload.repositories) ||
        !payload.repositories.length ||
        !Array.isArray(result.pull_requests) ||
        result.pull_requests.length !== payload.repositories.length
    )
        return 'INVALID_RECEIPT';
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
        : 'INVALID_RECEIPT';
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
    if (
        h.task !== 'CONSULT' ||
        !hasReference(h.payload) ||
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
        (diagnostic.code === 'PREPARATION_REPORT_REQUIRED' || diagnostic.code === 'INVALID_BROWSER_MODE') &&
        text(diagnostic.observed) &&
        diagnostic.observed.startsWith(beforeReservation + '\n')
    );
}

function returnView(h: Record<string, unknown> & { payload: Record<string, unknown> }, original: unknown) {
    if (!isRecord(original)) return undefined;
    let view = original;
    if ('from' in original || 'to' in original) {
        const { from, to, ...rest } = original;
        if ('agent' in rest || 'return_to' in rest || from !== h.to || to !== h.from) return undefined;
        view = { ...rest, agent: from, return_to: to };
    }
    if (!matchesReceipt(h, view)) return undefined;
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
        return result && { ...view, result };
    }
    if (!('outcome' in view) && isRecord(view.result)) {
        const status = view.result.status;
        if (h.task === 'DISCOVER' && (status === 'PARTIAL' || status === 'COMPLETE_FOR_SCOPE'))
            view = { ...view, outcome: status === 'PARTIAL' ? 'partial' : 'completed' };
        else if (h.to === 'notebooklm-consultant' && (status === 'OK' || status === 'PARCIAL'))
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
    if (!validHandoff(h)) return { decision: 'INVALID_RECEIPT', field: 'handoff' };
    if (h.to !== selectedAgent) return { decision: 'INVALID_RECEIPT', field: 'selected_agent' };
    const view = returnView(h, original);
    const decision = inspectExchange(h, view);
    if (decision === 'INVALID_RECEIPT' && (h.to === 'prompt-engineer' || h.task === 'DISCOVER')) {
        if (!view) return { decision, field: 'receipt.identity' };
        if (!('outcome' in view)) return { decision, field: 'receipt.outcome' };
        if (!validReceipt(view) || !isRecord(view.result)) return { decision, field: 'receipt' };
        if (h.task === 'DISCOVER') {
            const field = discoveryProblem(h.payload, view.result);
            if (field) return { decision, field };
            if (view.result.status === 'PARTIAL' || view.result.status === 'COMPLETE_FOR_SCOPE')
                return { decision, field: 'receipt.outcome' };
        }
        if (h.to === 'prompt-engineer' && view.result.status === 'READY' && h.task !== 'SELECT_CONTEXT')
            return { decision, field: preparationProblem(h, view.result, view.outcome) };
        return { decision, field: 'receipt.result.status' };
    }
    if (decision !== 'INVALID_RECEIPT' && accepted?.has(h.id))
        return {
            decision: isDeepStrictEqual(view, returnView(h, accepted.get(h.id))) ? 'DUPLICATE' : 'INVALID_RECEIPT',
        };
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

// Return only static paths. Never interpolate a key, text or diagnostic from the untrusted message.
function preparationProblem(
    h: Record<string, unknown> & { payload: Record<string, unknown> },
    result: Record<string, unknown>,
    outcome: unknown,
) {
    if (result.status !== 'READY') return 'receipt.result.status';
    if (outcome !== 'completed') return 'receipt.outcome';
    if ('question' in result) return 'receipt.result.question';
    const choice = result.source_selection;
    if (!isRecord(choice)) return 'receipt.result.source_selection';
    if (!digest(choice.catalog_sha256)) return 'receipt.result.source_selection.catalog_sha256';
    if (!digest(choice.selected_sha256)) return 'receipt.result.source_selection.selected_sha256';
    const { available, selected, groups } = choice;
    if (!Number.isSafeInteger(available) || Number(available) < 1) return 'receipt.result.source_selection.available';
    if (!Number.isSafeInteger(selected) || Number(selected) < 1 || Number(selected) > Number(available))
        return 'receipt.result.source_selection.selected';
    if (
        !validSourceGroups(groups, Number(available)) ||
        (groups === 'all' ? selected !== available : groups.length > Number(selected))
    )
        return 'receipt.result.source_selection.groups';
    if (!isConsultationNotebookId(result.notebook_id)) return 'receipt.result.notebook_id';
    if (result.notebook_id.toLowerCase() !== result.resolved_notebook_id) return 'receipt.result.resolved_notebook_id';
    const route = workflow(result.route_id, 'CHAT');
    if (
        !route?.stages.includes('notebooklm-consultant') ||
        ('route_id' in h.payload && result.route_id !== h.payload.route_id)
    )
        return 'receipt.result.route_id';
    if (result.workflow !== route.workflow || ('workflow' in h.payload && result.workflow !== h.payload.workflow))
        return 'receipt.result.workflow';
    const issue = isRecord(result.scope) ? result.scope.issue_key : undefined;
    if (
        ((result.route_id === 'SUPPORT_EXTERNAL_NOTEBOOK' || result.route_id === 'LT_EXTERNAL_NOTEBOOK') &&
            (!text(issue) || !jiraKey.test(issue))) ||
        (isRecord(h.payload.scope) && h.payload.scope.issue_key != null && issue !== h.payload.scope.issue_key)
    )
        return 'receipt.result.scope.issue_key';
    if (result.root_agent !== undefined && result.root_agent !== h.from) return 'receipt.result.root_agent';
    const ref = result.prepared_ref;
    if (!isRecord(ref)) return 'receipt.result.prepared_ref';
    if (!text(ref.request_id) || !isPreparedId(ref.request_id)) return 'receipt.result.prepared_ref.request_id';
    if (!digest(ref.sha256)) return 'receipt.result.prepared_ref.sha256';
    if (
        !text(ref.source_receipt_id) ||
        !receiptIdPattern.test(ref.source_receipt_id) ||
        (h.task === 'REFINE_PROMPT' && ref.source_receipt_id !== h.id)
    )
        return 'receipt.result.prepared_ref.source_receipt_id';
    if (
        Object.keys(ref).length !== 3 ||
        (h.task === 'RECOVER_PREPARATION' &&
            (!hasReference(h.payload) || !isDeepStrictEqual(ref, h.payload.prepared_ref)))
    )
        return 'receipt.result.prepared_ref';
    return undefined;
}

/** Offline contract check over an observed pair. Domain evidence and actual effects still require review. */
export function inspectExchange(h: unknown, r: unknown, accepted?: ReadonlyMap<string, unknown>) {
    if (!validHandoff(h) || !validReceipt(r) || !matchesReceipt(h, r)) return 'INVALID_RECEIPT';
    if (accepted?.has(h.id)) return isDeepStrictEqual(accepted.get(h.id), r) ? 'DUPLICATE' : 'INVALID_RECEIPT';
    const { outcome, result } = r;
    if (outcome === 'blocked' && reconcilePreparation(h, r)) return 'RECOVER_ONLY';
    if (outcome === 'blocked' || outcome === 'failed') return 'STOP';
    if (!isRecord(result)) return 'INVALID_RECEIPT';
    const status = result.status;
    switch (h.to) {
        case 'notebooklm-consultant':
            if (!consultationInput(h) || !isRecord(h.payload.prepared_ref)) return 'INVALID_RECEIPT';
            if (result.request_id !== h.payload.prepared_ref.request_id) return 'INVALID_RECEIPT';
            if (status === 'PENDENTE' && outcome === 'pending' && !result.review) return 'RECOVER_ONLY';
            if (!bindsReview(h.payload.prepared_ref, r, result)) return 'INVALID_RECEIPT';
            return (status === 'OK' && outcome === 'completed' && result.transport_status === 'OK') ||
                (status === 'PARCIAL' &&
                    outcome === 'partial' &&
                    (result.transport_status === 'OK' || result.transport_status === 'PARCIAL'))
                ? 'AWAITING_USER_DECISION'
                : 'INVALID_RECEIPT';
        case 'jira-publisher':
            if (
                h.task !== 'PREPARE' &&
                outcome === 'pending' &&
                (status === 'UNVERIFIED_EFFECT' || status === 'PARTIAL')
            )
                return 'RECONCILE_ONLY';
            if (
                (result.operation !== 'UPDATE' && result.operation !== 'CREATE') ||
                !hasContent(result.target) ||
                ('operation' in h.payload && result.operation !== h.payload.operation) ||
                ('target' in h.payload && !isDeepStrictEqual(result.target, h.payload.target))
            )
                return 'INVALID_RECEIPT';
            if (status !== 'PARTIAL' && !publicationReady(h.task, h.payload, result)) return 'INVALID_RECEIPT';
            if (h.task === 'PREPARE' && status === 'PREVIEW_READY' && outcome === 'pending')
                return 'WAIT_FOR_AUTHORIZATION';
            if (status === 'PARTIAL' && outcome === 'partial') return 'CHECK_GAPS';
            return h.task !== 'PREPARE' && (status === 'VERIFIED' || status === 'NO_CHANGE') && outcome === 'completed'
                ? 'COMPLETE'
                : 'INVALID_RECEIPT';
        case 'code-implementer':
        case 'code-reviewer':
            return implementationExchange(h.task, h.payload, outcome, result);
        case 'lt-code-validator':
            if (!validationOrigin(h.payload, result)) return 'INVALID_RECEIPT';
            if (
                outcome === 'completed' &&
                (!text(result.request_id) ||
                    !isPreparedId(result.request_id) ||
                    !hasContent(result.baseline) ||
                    !hasContent(result.local_evidence))
            )
                return 'INVALID_RECEIPT';
            if (
                h.payload.intent === 'IMPLEMENT' &&
                outcome === 'completed' &&
                (result.unchanged !== true ||
                    !digest(result.plan_sha256) ||
                    !text(result.request) ||
                    !text(h.payload.checkpoint) ||
                    result.checkpoint !== h.payload.checkpoint ||
                    !Array.isArray(h.payload.finding_ids) ||
                    !h.payload.finding_ids.length ||
                    !sameFindings(h.payload.finding_ids, result.finding_ids) ||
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
                    ) ||
                    !hasContent(result.test_strategy))
            )
                return 'INVALID_RECEIPT';
            if (result.validation_status !== 'COMPLETE' && result.validation_status !== 'PARTIAL')
                return 'INVALID_RECEIPT';
            if (result.readiness === 'CONDITIONAL' && outcome === 'partial') return 'CHECK_GAPS';
            return result.readiness === 'READY_FOR_LT_REVIEW' &&
                result.validation_status === 'COMPLETE' &&
                outcome === 'completed'
                ? 'COMPLETE'
                : 'INVALID_RECEIPT';
        case 'agent-router':
            return status === 'READY' &&
                outcome === 'completed' &&
                result.router === h.to &&
                !('delivery' in result || 'intent' in result || 'next_agent' in result || 'stages' in result) &&
                (result.delivery_mode !== 'CHAT' || result.delivery_target == null) &&
                workflow(result.route_id, result.delivery_mode) &&
                text(result.objective) &&
                isRecord(result.scope) &&
                isRecord(result.output_requirements) &&
                (result.route_id !== 'CLARIFY' || text(result.question))
                ? 'COMPLETE'
                : 'INVALID_RECEIPT';
        case 'prompt-engineer':
            if (
                (h.task === 'SELECT_CONTEXT' || h.task === 'REFINE_PROMPT') &&
                status === 'NEEDS_SELECTION' &&
                outcome === 'pending'
            )
                return text(result.question) &&
                    Array.isArray(result.options) &&
                    result.options.length > 0 &&
                    (result.selection_type === 'notebook' || result.selection_type === 'sources') &&
                    text(result.catalog_sha256) &&
                    digestPattern.test(result.catalog_sha256)
                    ? 'WAIT_FOR_ANSWER'
                    : 'INVALID_RECEIPT';
            if (h.task === 'SELECT_CONTEXT')
                return status === 'CATALOG_READY' &&
                    outcome === 'completed' &&
                    text(result.catalog_sha256) &&
                    digestPattern.test(result.catalog_sha256) &&
                    !('prepared_ref' in result)
                    ? 'COMPLETE'
                    : 'INVALID_RECEIPT';
            if (h.task === 'REFINE_PROMPT' && status === 'NEEDS_CLARIFICATION' && outcome === 'pending')
                return isRecord(result.clarification) &&
                    text(result.clarification.question) &&
                    text(result.clarification.reason) &&
                    text(result.clarification.missing) &&
                    result.question === null
                    ? 'WAIT_FOR_ANSWER'
                    : 'INVALID_RECEIPT';
            return preparationProblem(h, result, outcome) ? 'INVALID_RECEIPT' : 'COMPLETE';
        case 'source-discovery':
            if (!validDiscovery(h.payload, result)) return 'INVALID_RECEIPT';
            if (status === 'PARTIAL' && outcome === 'partial' && missingRequiredAttachment(result)) return 'STOP';
            if (status === 'PARTIAL' && outcome === 'partial') return 'CHECK_GAPS';
            return status === 'COMPLETE_FOR_SCOPE' && outcome === 'completed' ? 'COMPLETE' : 'INVALID_RECEIPT';
        case 'docs-engineer':
            if (!text(result.delivery_mode) || result.delivery_mode !== h.payload.delivery_mode)
                return 'INVALID_RECEIPT';
            if (status === 'PARTIAL' && outcome === 'partial') return 'CHECK_GAPS';
            if (outcome !== 'completed') return 'INVALID_RECEIPT';
            if (result.delivery_mode === 'MARKDOWN_FILE')
                return status === 'FILE_VERIFIED' &&
                    text(result.path) &&
                    (!('path' in h.payload) || h.payload.path === result.path)
                    ? 'COMPLETE'
                    : 'INVALID_RECEIPT';
            if (status !== 'DRAFT_READY') return 'INVALID_RECEIPT';
            if ('target' in h.payload && result.delivery_mode === 'JIRA_UPDATE' && h.payload.target !== result.target)
                return 'INVALID_RECEIPT';
            return validProposal(result.delivery_mode, result) ? 'COMPLETE' : 'INVALID_RECEIPT';
        default:
            return 'INVALID_RECEIPT';
    }
}
