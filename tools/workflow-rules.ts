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
export function workflow(route: unknown, delivery: unknown) {
    catalog ??= parse(fs.readFileSync(path.join(projectRoot, '.github/agents/catalog.yaml'), 'utf8')) as Catalog;
    if (
        !text(route) ||
        !text(delivery) ||
        !Object.hasOwn(catalog.routes, route) ||
        !Object.hasOwn(catalog.deliveries, delivery)
    )
        return undefined;
    const choice = catalog.routes[route]!,
        mode = catalog.deliveries[delivery]!;
    if (!mode.allowed_routes.includes(route)) return undefined;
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
export function routingView(payload: Fields, result: Fields, agent: unknown) {
    if ('router' in result && !('delivery' in result || 'intent' in result)) return result;
    if (('delivery' in result && 'delivery_mode' in result) || ('intent' in result && 'objective' in result))
        return undefined;
    const { delivery, intent, ...rest } = result;
    const delivery_mode = 'delivery' in result ? delivery : result.delivery_mode;
    const objective = 'intent' in result ? intent : result.objective;
    const choice = workflow(result.route_id, delivery_mode);
    if (
        !choice ||
        choice.workflow === 'IMPLEMENTATION' ||
        delivery_mode !== 'CHAT' ||
        result.delivery_target != null ||
        result.previous_route != null ||
        ('router' in result && result.router !== agent) ||
        !isRecord(result.scope) ||
        !isRecord(result.output_requirements) ||
        ('notes' in result && (!Array.isArray(result.notes) || !result.notes.every(text))) ||
        ('missing' in result && !Array.isArray(result.missing)) ||
        (result.route_id !== 'CLARIFY' && result.question != null) ||
        (choice.stages.includes('source-discovery') && !sameDiscoveryIssue(payload, result.scope, objective))
    )
        return undefined;
    if (isRecord(payload.scope)) {
        for (const field of ['notebook_id', 'repositories', 'revision', 'environment']) {
            const original = payload.scope[field];
            if (original != null && !isDeepStrictEqual(original, result.scope[field])) return undefined;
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
export function validationOrigin(payload: Fields, result: Fields) {
    const ids: unknown[] = [];
    for (const key of ['prepared_ref', 'review']) {
        if (!(key in payload)) continue;
        const source = payload[key];
        if (!isRecord(source)) return false;
        ids.push(source.request_id);
    }
    if ('request_id' in payload) ids.push(payload.request_id);
    if ('checkpoint' in payload) {
        if (!text(payload.checkpoint)) return false;
        ids.push(payload.checkpoint.split(':')[0]);
    }
    if (
        !text(result.request_id) ||
        !isPreparedId(result.request_id) ||
        !ids.length ||
        ids.some((id) => id !== result.request_id)
    )
        return false;
    if ('rounds' in payload) {
        if (!list(payload.rounds) || !list(result.request_ids)) return false;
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
                return false;
            requests.push(item.review.request_id);
        }
        if (
            new Set(requests).size !== requests.length ||
            requests.at(-1) !== result.request_id ||
            !isDeepStrictEqual(requests, result.request_ids)
        )
            return false;
    }
    return true;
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
export function authorizedPreview(payload: Fields) {
    const { preview } = payload;
    return (
        payload.authorized === true &&
        isRecord(preview) &&
        validPreview(preview) &&
        payload.operation === preview.operation &&
        payload.target === preview.target &&
        isDeepStrictEqual(payload.baseline, preview.baseline) &&
        (!('fields' in payload) || isDeepStrictEqual(payload.fields, preview.fields))
    );
}
export function publicationReady(task: unknown, p: Fields, r: Fields) {
    if (
        !['UPDATE', 'CREATE'].includes(String(p.operation)) ||
        r.operation !== p.operation ||
        !text(p.target) ||
        !isDeepStrictEqual(r.target, p.target)
    )
        return false;
    if (task === 'PREPARE') {
        if (!validPreview(r)) return false;
        if (p.strategy === 'FOCAL')
            return (
                p.operation === 'UPDATE' &&
                isDeepStrictEqual(p.fields, r.proposed_fields) &&
                validProposal('JIRA_UPDATE', p) &&
                isRecord(p.fields) &&
                isRecord(r.fields) &&
                isDeepStrictEqual(Object.keys(p.fields).sort(), Object.keys(r.fields).sort())
            );
        return isDeepStrictEqual(p.fields, r.fields);
    }
    const preview = p.preview;
    if (
        !isRecord(preview) ||
        preview.operation !== p.operation ||
        !isDeepStrictEqual(preview.target, p.target) ||
        !validPreview(preview) ||
        !isDeepStrictEqual(preview.fields, r.fields)
    )
        return false;
    if (task === 'APPLY' && !authorizedPreview(p)) return false;
    if (!list(r.read_back)) return false;
    const fields = Array.isArray(preview.fields) ? preview.fields : [preview.fields];
    return (
        fields.length === r.read_back.length &&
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
    );
}
