import { isDeepStrictEqual } from 'node:util';
import { isRecord } from '../src/shared/validation.ts';
import { isPreparedId } from './consultation-paths.ts';

export const activeRoot = 'agent-root';
export const historicalRoot = 'lt-root';
export const receiptIdPattern = /^T\d{1,8}-\d{1,8}-\d{1,8}$/;
export const digestPattern = /^[0-9a-f]{64}$/;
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
    if (outcome === 'blocked' || outcome === 'failed') {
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
        if (status === 'TESTS_FAILED' && outcome === 'partial') return 'CHECK_GAPS';
        return status === 'IMPLEMENTED' && outcome === 'completed' && result.tests_passed === true
            ? 'REVIEW_REQUIRED'
            : 'INVALID_RECEIPT';
    }
    if (payload.revision_sha256 !== revision_sha256) return 'INVALID_RECEIPT';
    if (task === 'REVIEW_IMPLEMENTATION') {
        if (
            status === 'CHANGES_REQUESTED' &&
            outcome === 'partial' &&
            Array.isArray(result.findings) &&
            result.findings.length
        )
            return 'CHECK_GAPS';
        return status === 'REVIEWED' &&
            outcome === 'completed' &&
            payload.tests_passed === true &&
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
        !Array.isArray(payload.repositories) ||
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
            pr.draft === true &&
            text(pr.url) &&
            pr.url.startsWith('https://')
        );
    })
        ? 'COMPLETE'
        : 'INVALID_RECEIPT';
}

/** Offline contract check over an observed pair. Domain evidence and actual effects still require review. */
export function inspectExchange(h: unknown, r: unknown, accepted?: ReadonlyMap<string, unknown>) {
    if (!validHandoff(h) || !validReceipt(r) || !matchesReceipt(h, r)) return 'INVALID_RECEIPT';
    if (accepted?.has(h.id)) return isDeepStrictEqual(accepted.get(h.id), r) ? 'DUPLICATE' : 'INVALID_RECEIPT';
    const { outcome, result } = r;
    if (outcome === 'blocked' || outcome === 'failed') return 'STOP';
    if (!isRecord(result)) return 'INVALID_RECEIPT';
    const status = result.status;
    switch (h.to) {
        case 'notebooklm-consultant':
            if (!hasReference(h.payload) || !isRecord(h.payload.prepared_ref)) return 'INVALID_RECEIPT';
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
            if (h.task === 'PREPARE' && status === 'PREVIEW_READY' && outcome === 'pending')
                return 'WAIT_FOR_AUTHORIZATION';
            if (
                h.task !== 'PREPARE' &&
                outcome === 'pending' &&
                (status === 'UNVERIFIED_EFFECT' || status === 'PARTIAL')
            )
                return 'RECONCILE_ONLY';
            if (status === 'PARTIAL' && outcome === 'partial') return 'CHECK_GAPS';
            return h.task !== 'PREPARE' && (status === 'VERIFIED' || status === 'NO_CHANGE') && outcome === 'completed'
                ? 'COMPLETE'
                : 'INVALID_RECEIPT';
        case 'code-implementer':
        case 'code-reviewer':
            return implementationExchange(h.task, h.payload, outcome, result);
        case 'lt-code-validator':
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
                    !isDeepStrictEqual(h.payload.finding_ids, result.finding_ids))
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
        case 'prompt-engineer':
            if (
                (h.task === 'SELECT_CONTEXT' || h.task === 'REFINE_PROMPT') &&
                status === 'NEEDS_SELECTION' &&
                outcome === 'pending'
            )
                return text(result.question) &&
                    Array.isArray(result.options) &&
                    result.options.length > 0 &&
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
                return 'WAIT_FOR_ANSWER';
            return status === 'READY' && outcome === 'completed' ? 'COMPLETE' : 'INVALID_RECEIPT';
        case 'source-discovery':
        case 'docs-engineer':
            if (h.to === 'source-discovery' && result.findings !== undefined) {
                const ids = new Set<string>();
                if (!Array.isArray(result.findings)) return 'INVALID_RECEIPT';
                for (const item of result.findings as unknown[]) {
                    if (
                        !isRecord(item) ||
                        !text(item.id) ||
                        !/^F\d{2,5}$/.test(item.id) ||
                        ids.has(item.id) ||
                        !text(item.origin_ref) ||
                        (item.attachment_ref != null &&
                            (!text(item.attachment_ref) || !/^ATT\d{2,5}$/.test(item.attachment_ref)))
                    )
                        return 'INVALID_RECEIPT';
                    ids.add(item.id);
                }
            }
            if (status === 'PARTIAL' && outcome === 'partial') return 'CHECK_GAPS';
            return outcome === 'completed' &&
                (h.to === 'source-discovery'
                    ? status === 'COMPLETE_FOR_SCOPE'
                    : status === 'FILE_VERIFIED' || status === 'DRAFT_READY')
                ? 'COMPLETE'
                : 'INVALID_RECEIPT';
        default:
            return 'INVALID_RECEIPT';
    }
}
