import type { Problem } from './workflow-diagnostics.ts';
import { jiraKey } from './evidence-jira.ts';
import { isRecord } from '../src/shared/validation.ts';

function text(value: unknown): value is string {
    return typeof value === 'string' && !!value.trim();
}

function coverage(value: unknown, key: string) {
    if (!isRecord(value) || !Array.isArray(value.missing_or_omitted) || !Array.isArray(value.items_read)) return false;
    const { calls, items_read } = value;
    if (typeof calls !== 'number' || !Number.isSafeInteger(calls) || calls < 0) return false;
    if (!calls) return !items_read.length;
    return items_read.some((item: unknown) =>
        isRecord(item) ? item.key === key : text(item) && item.split(/[\s:(]/, 1)[0] === key,
    );
}

function hasOrigin(value: unknown, keys: ReadonlySet<string>) {
    if (!text(value)) return false;
    // A named Jira issue must match exactly. Do not turn a filename into an inferred issue.
    const named = /^([A-Z][A-Z0-9_]*-\d+)(?:\b|$)/.exec(value)?.[1];
    return !named || keys.has(named);
}

type Finding = { origin_ref: unknown; attachment_ref?: string | null };
function findings(value: unknown, keys: ReadonlySet<string>, issues: Set<Problem>): value is Finding[] {
    if (!Array.isArray(value)) return false;
    const ids = new Set<string>();
    for (const item of value as unknown[]) {
        if (!isRecord(item)) return false;
        if (!text(item.id) || !/^F\d{2,5}$/.test(item.id) || ids.has(item.id)) issues.add('FINDING_ID');
        else ids.add(item.id);
        if (!text(item.kind) || !['OBSERVED', 'REPORTED', 'INFERRED', 'CONFLICT'].includes(item.kind))
            issues.add('FINDING_KIND');
        if (!text(item.statement)) issues.add('FINDING_STATEMENT');
        if (!hasOrigin(item.origin_ref, keys)) issues.add('FINDING_ORIGIN');
        if (item.attachment_ref != null && (!text(item.attachment_ref) || !/^ATT\d{2,5}$/.test(item.attachment_ref))) {
            issues.add('ATTACHMENT_LINK');
            return false;
        }
    }
    return true;
}

function requirements(items: unknown, pattern: RegExp, keys: ReadonlySet<string>): items is unknown[] {
    if (!Array.isArray(items)) return false;
    const ids = new Set<string>();
    for (const item of items as unknown[]) {
        if (
            !isRecord(item) ||
            !text(item.id) ||
            !pattern.test(item.id) ||
            ids.has(item.id) ||
            !text(item.description) ||
            !text(item.origin) ||
            !['JIRA', 'USER_TEXT', 'PROPOSED'].includes(item.origin) ||
            (item.origin === 'JIRA' && !hasOrigin(item.origin_ref, keys))
        )
            return false;
        ids.add(item.id);
    }
    return true;
}

type Fields = Record<string, unknown>;

// Older observations have just a reason. A transfer counter never proves visual access.
function imageObservation(item: Fields) {
    if (!('image' in item)) return true;
    if (!isRecord(item.image)) return false;
    const { download, visual } = item.image;
    if (download === 'FAILED' || download === 'NOT_REQUESTED')
        return item.status === 'OMITTED' && visual === 'UNAVAILABLE';
    if (download !== 'DOWNLOADED' && download !== 'UNKNOWN') return false;
    return item.status === 'ANALYZED'
        ? visual === 'VERIFIED'
        : visual === 'TRUNCATED' || visual === 'UNAVAILABLE' || visual === 'UNREADABLE';
}

function inventoryProblem(
    payload: Fields,
    result: Fields,
    keys: ReadonlySet<string>,
    facts: Finding[],
    issues: Set<Problem>,
): Problem | undefined {
    const data = result.attachments;
    // Old partial returns may describe a gap, never attest a file without an inventory.
    if (data === undefined)
        return !('attachment_inventory' in payload) &&
            result.status === 'PARTIAL' &&
            facts.every((f) => f.attachment_ref == null)
            ? undefined
            : 'DISCOVERY_ATTACHMENTS';
    if (!isRecord(data) || !Array.isArray(data.items)) return 'DISCOVERY_ATTACHMENTS';
    const { items, discovered } = data;
    if (discovered === null ? result.status !== 'PARTIAL' : discovered !== items.length) return 'ATTACHMENT_COUNT';
    const seen = new Set<string>(),
        read = new Map<string, string>();
    const ids = new Set<string>();
    for (const item of items as unknown[]) {
        if (!isRecord(item)) return 'DISCOVERY_ATTACHMENTS';
        if (!text(item.id) || !/^ATT\d{2,5}$/.test(item.id) || ids.has(item.id)) return 'ATTACHMENT_ID';
        if (!text(item.issue) || !keys.has(item.issue)) return 'ATTACHMENT_ISSUE';
        if (!text(item.attachment_id)) return 'ATTACHMENT_SOURCE';
        if (item.materiality !== 'OPTIONAL' && item.materiality !== 'REQUIRED') return 'ATTACHMENT_MATERIALITY';
        if (item.status !== 'ANALYZED' && item.status !== 'OMITTED') {
            // This drift explicitly says no visual evidence. Report associated gaps, never accept it.
            if (item.status !== 'DOWNLOADED_NOT_VERIFIED') return 'ATTACHMENT_STATUS';
            issues.add('ATTACHMENT_STATUS');
        }
        if (!imageObservation(item)) issues.add('ATTACHMENT_IMAGE');
        const key = item.issue + ':' + item.attachment_id;
        if (seen.has(key)) return 'ATTACHMENT_SOURCE';
        seen.add(key);
        ids.add(item.id);
        if (item.status === 'ANALYZED') {
            if (!text(item.observation)) issues.add('ATTACHMENT_OBSERVATION');
            read.set(item.id, item.issue);
        } else {
            if (!text(item.reason)) issues.add('ATTACHMENT_REASON');
            if (item.materiality === 'REQUIRED' && result.status !== 'PARTIAL') issues.add('REQUIRED_ATTACHMENT');
        }
    }
    if (data.analyzed !== read.size) issues.add('ATTACHMENT_ANALYZED');
    if (data.omitted !== items.length - read.size) issues.add('ATTACHMENT_OMITTED');
    for (const fact of facts) {
        if (fact.attachment_ref == null) continue;
        const key = read.get(fact.attachment_ref);
        if (!key || !hasOrigin(fact.origin_ref, new Set([key]))) issues.add('ATTACHMENT_LINK');
    }
    return undefined;
}

// Project presentation drift only. The full result must still pass the strict exchange checks.
export function discoveryView(payload: Fields, result: Fields, outcome: unknown): Fields {
    const { attachments, findings, intake } = result;
    const key = payload.issue_key;
    if (
        result.workflow !== 'TECHNICAL_LEAD' ||
        !text(key) ||
        !isRecord(intake) ||
        !isRecord(intake.jira_retrieval) ||
        !intake.jira_retrieval.calls
    )
        return result;
    // An explicit scope assessment must corroborate the envelope. Never infer it from completion alone.
    if (
        outcome === 'completed' &&
        result.status === 'COMPLETED' &&
        payload.attachment_inventory === true &&
        intake.jira_retrieval.status === 'COMPLETE_FOR_SCOPE'
    )
        return { ...result, status: 'COMPLETE_FOR_SCOPE' };
    // Some hosts link a reported example in the Jira description to its omitted illustration.
    if (
        outcome !== 'partial' ||
        result.status !== 'PARTIAL' ||
        !isRecord(attachments) ||
        !Array.isArray(attachments.items) ||
        !Array.isArray(findings)
    )
        return result;
    const illustrations = new Set<string>();
    for (const item of attachments.items as unknown[]) {
        if (
            isRecord(item) &&
            text(item.id) &&
            item.issue === key &&
            item.status === 'OMITTED' &&
            item.materiality === 'OPTIONAL' &&
            item.observation == null &&
            isRecord(item.image) &&
            item.image.download === 'DOWNLOADED' &&
            imageObservation(item)
        )
            illustrations.add(item.id);
    }
    if (!illustrations.size) return result;
    let changed = false;
    const projected = (findings as unknown[]).map((fact) => {
        if (
            !isRecord(fact) ||
            fact.kind !== 'REPORTED' ||
            fact.origin_ref !== key + ':description' ||
            !text(fact.attachment_ref) ||
            !illustrations.has(fact.attachment_ref)
        )
            return fact;
        changed = true;
        return { ...fact, attachment_ref: null };
    });
    return changed ? { ...result, findings: projected } : result;
}

export function missingRequiredAttachment(result: Fields) {
    return (
        isRecord(result.attachments) &&
        Array.isArray(result.attachments.items) &&
        result.attachments.items.some(
            (i: unknown) => isRecord(i) && i.materiality === 'REQUIRED' && i.status === 'OMITTED',
        )
    );
}

/** Return fixed field paths only. The root still assesses authority and material gaps. */
export function discoveryProblem(payload: Fields, result: Fields, issues = new Set<Problem>()): Problem | undefined {
    const { workflow, sources, intake, limitations } = result;
    if (workflow !== payload.workflow) return 'RECEIPT_WORKFLOW';
    if (!text(result.objective)) return 'RECEIPT_OBJECTIVE';
    if (!Array.isArray(limitations)) return 'RECEIPT_LIMITS';
    if (!Array.isArray(payload.sources) || !payload.sources.length) return 'HANDOFF_SOURCES';
    if (!Array.isArray(sources) || !sources.length) return 'DISCOVERY_SOURCES';

    const requested = payload.sources;
    const keys = new Set<string>();
    for (const source of sources as unknown[]) {
        if (
            !isRecord(source) ||
            source.type !== 'JIRA' ||
            !text(source.reference) ||
            !jiraKey.test(source.reference) ||
            keys.has(source.reference) ||
            !requested.some(
                (entry: unknown) =>
                    isRecord(entry) &&
                    entry.type === source.type &&
                    entry.reference === source.reference &&
                    (source.instance ?? null) === (entry.instance ?? null),
            )
        )
            return 'DISCOVERY_SOURCES';
        keys.add(source.reference);
    }
    const facts = result.findings === undefined ? [] : result.findings;
    if (!findings(facts, keys, issues)) return issues.values().next().value ?? 'DISCOVERY_FINDINGS';
    const issue = inventoryProblem(payload, result, keys, facts, issues);
    if (issue) issues.add(issue);
    if (issues.size) return issues.values().next().value;
    const first: unknown = requested[0];
    const principal = payload.issue_key ?? (isRecord(first) ? first.reference : null);
    if (!text(principal) || !keys.has(principal) || (keys.size !== requested.length && result.status !== 'PARTIAL'))
        return 'DISCOVERY_SOURCES';
    const hasFindings = facts.length > 0;
    const hasLimits = limitations.some(text);
    if (workflow === 'SUPPORT') {
        const entries = result.coverage;
        if (!hasFindings) return 'DISCOVERY_FINDINGS';
        const covered =
            Array.isArray(entries) &&
            [...keys].every((key) =>
                entries.some((entry: unknown) => isRecord(entry) && entry.type === 'JIRA' && coverage(entry, key)),
            ) &&
            (result.status !== 'PARTIAL' ||
                hasLimits ||
                entries.some(
                    (entry: unknown) =>
                        isRecord(entry) &&
                        Array.isArray(entry.missing_or_omitted) &&
                        entry.missing_or_omitted.some(text),
                ));
        return covered ? undefined : 'DISCOVERY_COVERAGE';
    }
    if (workflow !== 'TECHNICAL_LEAD') return 'RECEIPT_WORKFLOW';
    if (!isRecord(intake) || intake.workflow !== workflow) return 'DISCOVERY_INTAKE';
    if (
        !isRecord(intake.work_item) ||
        intake.work_item.source !== 'JIRA' ||
        !text(intake.work_item.key) ||
        intake.work_item.key !== principal
    )
        return 'DISCOVERY_WORK';
    if (!text(intake.objective)) return 'DISCOVERY_OBJECTIVE';
    if (!requirements(intake.requirements, /^R\d{2,5}$/, keys)) return 'DISCOVERY_REQUIREMENTS';
    if (!requirements(intake.acceptance, /^AC\d{2,5}$/, keys)) return 'DISCOVERY_ACCEPTANCE';
    const jira = intake.jira_retrieval;
    if (!isRecord(jira) || !coverage(jira, intake.work_item.key) || !Array.isArray(jira.missing_or_omitted))
        return 'DISCOVERY_JIRA';
    if (
        jira.status === 'NOT_NEEDED'
            ? jira.calls !== 0
            : !jira.calls || (jira.status !== 'COMPLETE_FOR_SCOPE' && jira.status !== 'PARTIAL')
    )
        return 'DISCOVERY_JIRA_STATUS';
    if (jira.status === 'PARTIAL' && result.status !== 'PARTIAL') return 'RECEIPT_STATUS';
    if (result.status === 'PARTIAL' && !hasLimits && !jira.missing_or_omitted.some(text)) return 'RECEIPT_LIMITS';
    if (!hasFindings && !intake.requirements.length && !intake.acceptance.length) return 'DISCOVERY_FINDINGS';
    return undefined;
}

export function validDiscovery(payload: Fields, result: Fields) {
    return discoveryProblem(payload, result) === undefined;
}
