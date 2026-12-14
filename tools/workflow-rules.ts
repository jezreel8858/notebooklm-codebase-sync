import type { Problem } from './workflow-diagnostics.ts';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'yaml';
import { projectRoot } from '../src/shared/project-root.ts';
import { isRecord } from '../src/shared/validation.ts';
import { jiraKey } from './evidence-jira.ts';
import { isPreparedId } from './consultation-paths.ts';

type Fields = Record<string, unknown>;
type Catalog = {
    entry_stage: string;
    routes: Record<string, { workflow: string; stages: string[]; after_review?: string[] }>;
    deliveries: Record<string, { allowed_routes: string[]; stages: string[] }>;
};
let catalog: Catalog | undefined;
export function routeProblem(route: unknown, delivery: unknown) {
    catalog ??= parse(fs.readFileSync(path.join(projectRoot, '.github/agents/catalog.yaml'), 'utf8')) as Catalog;
    if (!text(route) || !Object.hasOwn(catalog.routes, route)) return 'ROUTE_UNKNOWN';
    if (!text(delivery) || !Object.hasOwn(catalog.deliveries, delivery)) return 'DELIVERY_UNKNOWN';
    if (!catalog.deliveries[delivery]!.allowed_routes.includes(route)) return 'DELIVERY_INCOMPATIBLE';
    return undefined;
}

export function workflow(route: unknown, delivery: unknown) {
    if (routeProblem(route, delivery) || !catalog || !text(route) || !text(delivery)) return undefined;
    const choice = catalog.routes[route]!,
        mode = catalog.deliveries[delivery]!;
    const consult = choice.stages.includes('notebooklm-consultant');
    return {
        workflow: choice.workflow,
        stages: [catalog.entry_stage, ...choice.stages, ...(consult ? [] : mode.stages)],
        after_review: consult ? [...(choice.after_review ?? []), ...mode.stages] : [],
    };
}
function text(v: unknown): v is string {
    return typeof v === 'string' && !!v.trim();
}
function list(v: unknown): v is unknown[] {
    return Array.isArray(v) && v.length > 0;
}
function oid(v: unknown) {
    return text(v) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v);
}

// A target hint may name a project or an example. Only a source can identify the issue.
function jiraSource(source: unknown) {
    if (isRecord(source) && source.type === 'JIRA') return source.reference;
    if (text(source)) return source.replace(/^Jira:\s*/i, '');
    return undefined;
}

function issueKeys(value: unknown) {
    return text(value) ? value.split(/[^\p{L}\p{N}_-]+/u).filter((part) => jiraKey.test(part)) : [];
}

// Reject a narrow, explicit contradiction. Never infer a route or permission from ticket text.
export function requestsTechnicalSolution(request: unknown) {
    if (!text(request) || !issueKeys(request.toUpperCase()).length) return false;
    const normalized = request.trim().normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ');
    // Match an affirmative instruction at a clause boundary, not a mention or "não proponha".
    const directive =
        /(?:^|[.,:;!?] ?|\be )(?:por favor,? )?(?:me )?(?:retorne|proponha|elabore|apresente|forneca|traga|quero|preciso de) (?:a |uma )?solucao tecnica\b/g;
    const existing =
        /^ (?:que )?(?:ja )?(?:foi )?(?:existente|registrada|proposta|descrita|apresentada|documentada|validada)\b/;
    for (const match of normalized.matchAll(directive)) {
        if (!existing.test(normalized.slice(match.index + match[0].length))) return true;
    }
    return false;
}

function sameDiscoveryIssue(payload: Fields, scope: Fields, objective: unknown) {
    if (!Array.isArray(scope.sources) || scope.sources.length !== 1) return false;
    const key = jiraSource(scope.sources[0]);
    if (!text(key) || !jiraKey.test(key) || issueKeys(objective).some((ref) => ref !== key)) return false;
    const original = isRecord(payload.scope) ? payload.scope : {};
    for (const field of [payload.issue_key, original.issue_key, scope.issue_key]) {
        if (field != null && field !== key) return false;
    }
    const keys = new Set(issueKeys(payload.request));
    if (Array.isArray(original.sources)) {
        for (const source of original.sources as unknown[]) {
            const ref = jiraSource(source);
            if (text(ref) && jiraKey.test(ref)) keys.add(ref);
        }
    }
    return keys.size === 1 && keys.has(key);
}

/** Only for an observed, correlated CLASSIFY_INTENT. No inferred route, objective or authority. */
export function routingView(payload: Fields, result: Fields, agent: unknown): Fields | Problem {
    if ('router' in result && !('delivery' in result || 'intent' in result)) return result;
    if (('delivery' in result && 'delivery_mode' in result) || ('intent' in result && 'objective' in result))
        return 'ROUTER_FIELDS';
    const { delivery, intent, ...rest } = result;
    const delivery_mode = 'delivery' in result ? delivery : result.delivery_mode;
    const objective = 'intent' in result ? intent : result.objective;
    const choice = workflow(result.route_id, delivery_mode);
    if (!choice)
        return routeProblem(result.route_id, delivery_mode) === 'ROUTE_UNKNOWN' ? 'RESULT_ROUTE' : 'RESULT_MODE';
    if (choice.workflow === 'IMPLEMENTATION') return 'RESULT_ROUTE';
    if (delivery_mode !== 'CHAT') return 'RESULT_MODE';
    if (result.delivery_target != null) return 'RESULT_TARGET';
    if (result.previous_route != null) return 'RESULT_PREVIOUS';
    if ('router' in result && result.router !== agent) return 'ROUTER_PROFILE';
    if (!isRecord(result.scope)) return 'RESULT_SCOPE';
    if (!isRecord(result.output_requirements)) return 'ROUTER_OUTPUT';
    if ('notes' in result && (!Array.isArray(result.notes) || !result.notes.every(text))) return 'ROUTER_NOTES';
    if ('missing' in result && !Array.isArray(result.missing)) return 'ROUTER_MISSING';
    if (result.route_id !== 'CLARIFY' && result.question != null) return 'RESULT_QUESTION';
    if (choice.stages.includes('source-discovery') && !sameDiscoveryIssue(payload, result.scope, objective))
        return 'RESULT_SCOPE';
    if (isRecord(payload.scope)) {
        for (const field of ['notebook_id', 'repositories', 'revision', 'environment']) {
            const original = payload.scope[field];
            if (original != null && !isDeepStrictEqual(original, result.scope[field])) return 'RESULT_SCOPE';
        }
    }
    return { ...rest, router: agent, delivery_mode, objective };
}

export function sameFindings(a: unknown, b: unknown) {
    return (
        list(a) &&
        list(b) &&
        a.length === b.length &&
        new Set(a).size === a.length &&
        new Set(b).size === b.length &&
        a.every((id) => text(id) && /^A\d{1,6}$/.test(id) && b.includes(id))
    );
}
export function validationProblem(payload: Fields, result: Fields): Problem | undefined {
    const ids: string[] = [];
    for (const key of ['prepared_ref', 'review']) {
        if (!(key in payload)) continue;
        const source = payload[key];
        if (!isRecord(source)) return key === 'review' ? 'HANDOFF_REVIEW' : 'HANDOFF_REF';
        if (!text(source.request_id) || !isPreparedId(source.request_id))
            return key === 'review' ? 'HANDOFF_REVIEW' : 'HANDOFF_REQUEST';
        ids.push(source.request_id);
    }
    if ('request_id' in payload) {
        if (!text(payload.request_id) || !isPreparedId(payload.request_id)) return 'HANDOFF_VALIDATION_ID';
        ids.push(payload.request_id);
    }
    if ('checkpoint' in payload) {
        const id = text(payload.checkpoint) && payload.checkpoint.split(':')[0];
        if (!id || !isPreparedId(id)) return 'HANDOFF_CHECKPOINT';
        ids.push(id);
    }
    if (!ids.length) return 'HANDOFF_VALIDATION_LINK';
    if (!text(result.request_id) || !isPreparedId(result.request_id) || ids.some((id) => id !== result.request_id))
        return 'RESULT_REQUEST';
    if ('rounds' in payload) {
        if (!list(payload.rounds)) return 'HANDOFF_ROUNDS';
        if (!list(result.request_ids)) return 'VALIDATION_REQUESTS';
        const requests: string[] = [];
        for (const item of payload.rounds) {
            if (
                !isRecord(item) ||
                !isRecord(item.prepared_ref) ||
                !isRecord(item.review) ||
                !text(item.review.request_id) ||
                !isPreparedId(item.review.request_id) ||
                item.review.request_id !== item.prepared_ref.request_id
            )
                return 'HANDOFF_ROUNDS';
            requests.push(item.review.request_id);
        }
        if (new Set(requests).size !== requests.length || requests.at(-1) !== result.request_id)
            return 'HANDOFF_ROUNDS';
        if (!isDeepStrictEqual(requests, result.request_ids)) return 'VALIDATION_REQUESTS';
    }
    return undefined;
}
export function validRepositories(value: unknown): value is Fields[] {
    return (
        list(value) &&
        value.every(
            (r) =>
                isRecord(r) &&
                text(r.repository) &&
                text(r.base) &&
                text(r.branch) &&
                r.branch !== r.base &&
                oid(r.head) &&
                oid(r.baseline) &&
                r.head !== r.baseline &&
                list(r.paths) &&
                r.paths.every(text),
        ) &&
        new Set((value as Fields[]).map((r) => r.repository)).size === value.length
    );
}
export function verifiedTests(result: Fields, passed: boolean) {
    const runs = result.test_runs,
        repos = result.repositories;
    return (
        validRepositories(repos) &&
        list(runs) &&
        runs.every(
            (t) =>
                isRecord(t) &&
                text(t.command) &&
                Number.isSafeInteger(t.exit_code) &&
                repos.some((r) => r.repository === t.repository && r.head === t.head),
        ) &&
        repos.every((r) => runs.some((t) => isRecord(t) && t.repository === r.repository && t.head === r.head)) &&
        runs.every((t) => isRecord(t) && t.exit_code === 0) === passed &&
        result.tests_passed === passed
    );
}

export function verifiedPr(pr: Fields, target: Fields) {
    if (
        pr.state !== 'OPEN' ||
        pr.draft !== true ||
        !text(pr.url) ||
        !text(target.repository) ||
        pr.base_sha !== target.baseline ||
        !Number.isSafeInteger(pr.number) ||
        Number(pr.number) < 1
    )
        return false;
    try {
        const repo = new URL(target.repository),
            url = new URL(pr.url);
        if (
            !['https:', 'ssh:'].includes(repo.protocol) ||
            url.protocol !== 'https:' ||
            url.username ||
            url.password ||
            url.search ||
            url.hash ||
            url.hostname !== repo.hostname ||
            (repo.protocol === 'https:' && url.port !== repo.port)
        )
            return false;
        const project = repo.pathname.replace(/\.git$/, '').replace(/\/$/, '');
        return ['/pull/', '/-/merge_requests/', '/pull-requests/'].some(
            (prefix) => url.pathname === project + prefix + String(pr.number),
        );
    } catch {
        return false;
    }
}

export function validProposal(mode: unknown, result: Fields) {
    if (mode === 'JIRA_DRAFT') return text(result.title) && text(result.draft);
    if (mode === 'JIRA_UPDATE')
        return (
            text(result.target) &&
            jiraKey.test(result.target) &&
            isRecord(result.fields) &&
            Object.keys(result.fields).length > 0 &&
            Object.entries(result.fields).every(([k, v]) => ['summary', 'description'].includes(k) && text(v))
        );
    return (
        mode === 'JIRA_CREATE' &&
        list(result.items) &&
        result.items.length <= 5 &&
        result.items.every(
            (i) =>
                isRecord(i) &&
                text(i.project) &&
                text(i.type) &&
                text(i.summary) &&
                text(i.description) &&
                (!('parent' in i) || text(i.parent)) &&
                Object.keys(i).every((k) => ['project', 'type', 'summary', 'description', 'parent'].includes(k)),
        )
    );
}
export function validPreview(preview: Fields) {
    const { baseline, fields, target } = preview;
    if (!isRecord(baseline) || !text(target)) return false;
    if (preview.operation === 'CREATE') {
        const types = baseline.types;
        return (
            validProposal('JIRA_CREATE', { items: fields }) &&
            baseline.project === target &&
            list(types) &&
            list(fields) &&
            fields.every((item) => isRecord(item) && item.project === target && types.includes(item.type))
        );
    }
    const previous = baseline.fields;
    return (
        preview.operation === 'UPDATE' &&
        validProposal('JIRA_UPDATE', preview) &&
        baseline.key === target &&
        text(baseline.updated) &&
        isRecord(previous) &&
        isRecord(fields) &&
        Object.keys(fields).every((k) => Object.hasOwn(previous, k))
    );
}
export function previewProblem(payload: Fields): Problem | undefined {
    const { preview } = payload;
    if (payload.authorized !== true) return 'JIRA_AUTHORIZATION';
    if (!isRecord(preview) || !validPreview(preview)) return 'HANDOFF_PREVIEW';
    if (payload.operation !== preview.operation) return 'HANDOFF_OPERATION';
    if (payload.target !== preview.target) return 'HANDOFF_TARGET';
    if (!isDeepStrictEqual(payload.baseline, preview.baseline)) return 'HANDOFF_BASELINE';
    if ('fields' in payload && !isDeepStrictEqual(payload.fields, preview.fields)) return 'HANDOFF_FIELDS';
    return undefined;
}

export function publicationProblem(task: unknown, p: Fields, r: Fields): Problem | undefined {
    if (p.operation !== 'UPDATE' && p.operation !== 'CREATE') return 'HANDOFF_OPERATION';
    if (r.operation !== p.operation) return 'PUBLICATION_OPERATION';
    if (!text(p.target)) return 'HANDOFF_TARGET';
    if (!isDeepStrictEqual(r.target, p.target)) return 'PUBLICATION_TARGET';
    if (task === 'PREPARE') {
        if (!validProposal('JIRA_' + p.operation, p.operation === 'CREATE' ? { items: r.fields } : r))
            return 'PUBLICATION_FIELDS';
        if (!validPreview(r)) return 'PUBLICATION_BASELINE';
        if (p.strategy === 'FOCAL') {
            if (p.operation !== 'UPDATE' || !validProposal('JIRA_UPDATE', p)) return 'HANDOFF_FIELDS';
            if (
                !isDeepStrictEqual(p.fields, r.proposed_fields) ||
                !isRecord(p.fields) ||
                !isRecord(r.fields) ||
                !isDeepStrictEqual(Object.keys(p.fields).sort(), Object.keys(r.fields).sort())
            )
                return 'PUBLICATION_FIELDS';
        } else if (!isDeepStrictEqual(p.fields, r.fields)) return 'PUBLICATION_FIELDS';
        return undefined;
    }
    const preview = p.preview;
    if (
        !isRecord(preview) ||
        preview.operation !== p.operation ||
        !isDeepStrictEqual(preview.target, p.target) ||
        !validPreview(preview)
    )
        return 'HANDOFF_PREVIEW';
    if (!isDeepStrictEqual(preview.fields, r.fields)) return 'PUBLICATION_FIELDS';
    if (task === 'APPLY') {
        const issue = previewProblem(p);
        if (issue) return issue;
    }
    if (!list(r.read_back)) return 'PUBLICATION_READ_BACK';
    const fields = Array.isArray(preview.fields) ? preview.fields : [preview.fields];
    return fields.length === r.read_back.length &&
        r.read_back.every(
            (entry, i) =>
                isRecord(entry) &&
                text(entry.key) &&
                text(entry.updated) &&
                (r.operation === 'UPDATE'
                    ? entry.key === p.target
                    : entry.key.startsWith(String(p.target) + '-') && jiraKey.test(entry.key)) &&
                isDeepStrictEqual(entry.fields, fields[i]),
        ) &&
        new Set((r.read_back as Fields[]).map((e) => e.key)).size === fields.length
        ? undefined
        : 'PUBLICATION_READ_BACK';
}
