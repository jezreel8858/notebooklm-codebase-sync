import type { Problem } from './workflow-diagnostics.ts';
import { isDeepStrictEqual } from 'node:util';
import { isRecord } from '../src/shared/validation.ts';
import { jiraKey } from './evidence-jira.ts';
import { registry } from './agent-registry.ts';
import { taskContracts } from './task-contracts.ts';
import { isReviewId } from './local-contract.ts';

type Fields = Record<string, unknown>;
export function routeProblem(route: unknown, delivery: unknown, stages = registry.stages) {
    if (!text(route) || !Object.hasOwn(registry.routes, route)) return 'ROUTE_UNKNOWN';
    if (!text(delivery) || !Object.hasOwn(registry.deliveries, delivery)) return 'DELIVERY_UNKNOWN';
    const choice = registry.routes[route]!,
        mode = registry.deliveries[delivery]!;
    if (!mode.allowed_routes.includes(route)) return 'DELIVERY_INCOMPATIBLE';
    const ids = [registry.entry_stage, ...choice.stages, ...(choice.after_review ?? []), ...mode.stages];
    if (ids.some((id) => !registry.agents[stages[id]!.executor]!.enabled)) return 'ROUTE_UNAVAILABLE';
    return undefined;
}

export function includesContract(ids: readonly string[], contract: string) {
    return ids.some((id) => registry.stages[id]!.contract === contract);
}

/** Resolve the declarative route once. Legacy callers see executors, durable callers use IDs. */
export function workflow(route: unknown, delivery: unknown, stages = registry.stages) {
    if (routeProblem(route, delivery, stages) || !text(route) || !text(delivery)) return undefined;
    const choice = registry.routes[route]!,
        mode = registry.deliveries[delivery]!;
    const requires_review = choice.stages.some((id) => taskContracts[stages[id]!.contract]!.review);
    const stage_ids = [registry.entry_stage, ...choice.stages, ...(requires_review ? [] : mode.stages)];
    const after_review_ids = requires_review ? [...(choice.after_review ?? []), ...mode.stages] : [];
    const executor = (id: string) => stages[id]!.executor;
    return {
        workflow: choice.workflow,
        stage_ids,
        after_review_ids,
        requires_review,
        stages: stage_ids.map(executor),
        after_review: after_review_ids.map(executor),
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
    if (text(source)) return source.replace(/^Jira(?::\s*|[ \t]+)/i, '');
    return undefined;
}

/** Normalize only explicit Jira sources. Hints and prose never authorize discovery. */
export function discoveryScope(scope: Fields) {
    const sources = Array.isArray(scope.sources)
        ? scope.sources.map((source: unknown) => {
              const key = jiraSource(source);
              return text(source) && text(key) && jiraKey.test(key) ? { type: 'JIRA', reference: key } : source;
          })
        : [];
    const keys = sources.map(jiraSource).filter((key): key is string => text(key) && jiraKey.test(key));
    const issue_key = scope.issue_key ?? (keys.length === 1 ? keys[0] : undefined);
    if (!sources.length && text(issue_key)) sources.push({ type: 'JIRA', reference: issue_key });
    return { issue_key, sources };
}

/** Both canonical and projected receipts must respect the same explicit intake. */
export function matchesRoutingScope(payload: Fields, scope: Fields) {
    const original = isRecord(payload.scope) ? payload.scope : {};
    const routed = discoveryScope(scope);
    for (const [key, value] of Object.entries(original)) {
        if (key !== 'issue_key' && key !== 'sources' && value != null && !isDeepStrictEqual(value, scope[key]))
            return false;
    }
    const inputs = [payload, original];
    for (const input of inputs) {
        if (input.issue_key != null && input.issue_key !== routed.issue_key) return false;
        if (input.sources != null && !isDeepStrictEqual(discoveryScope(input).sources, routed.sources)) return false;
        if (
            input.issue_key != null &&
            !Array.isArray(input.sources) &&
            routed.sources.some((source) => jiraSource(source) !== input.issue_key)
        )
            return false;
    }
    // Without a structured binding, names in the request can veto a different Jira key.
    // Never create a source, choose a primary issue or grant access from prose.
    if (text(payload.request) && inputs.every((input) => input.sources == null && input.issue_key == null)) {
        const mentioned = new Set(issueKeys(payload.request.toUpperCase()));
        for (const source of routed.sources) {
            const key = jiraSource(source);
            if (mentioned.size && text(key) && jiraKey.test(key.toUpperCase()) && !mentioned.has(key)) return false;
        }
    }
    return routed.issue_key == null || routed.sources.some((source) => jiraSource(source) === routed.issue_key);
}

function issueKeys(value: unknown) {
    return text(value) ? value.split(/[^\p{L}\p{N}_-]+/u).filter((part) => jiraKey.test(part)) : [];
}

// The domain briefing can repeat a Jira source with descriptive defaults. Never merge
// these into the persisted source, even if the caller omitted an existing restriction.
function repeatsSources(value: unknown, sources: unknown[]) {
    if (!Array.isArray(value) || value.length !== sources.length) return false;
    return discoveryScope({ sources: value }).sources.every((entry: unknown, i: number) => {
        const source = sources[i];
        if (isDeepStrictEqual(entry, source)) return true;
        if (!isRecord(entry) || !isRecord(source) || source.type !== 'JIRA' || entry.type !== 'JIRA') return false;
        const key = source.reference;
        if (!text(key) || !jiraKey.test(key) || entry.reference !== key) return false;
        return Object.entries(entry).every(([field, item]) => {
            if (Object.hasOwn(source, field)) return isDeepStrictEqual(item, source[field]);
            if (field === 'projects') return isDeepStrictEqual(item, [key.split('-')[0]]);
            if (field === 'purpose') return text(item);
            return field === 'instance' && item === null;
        });
    });
}

/** DISCOVER reuses the accepted objective and scope. Return only fixed field names on conflict. */
export function discoveryInputs(base: Fields, supplied: Fields): Fields | string {
    if (!isRecord(base.scope)) return 'scope';
    const scope = base.scope;
    const { issue_key, sources } = discoveryScope(scope);
    const primary = issue_key ?? supplied.issue_key;
    if (!text(primary) || !sources.some((entry: unknown) => jiraSource(entry) === primary)) return 'issue_key';
    const bound: Fields = { ...base, issue_key: primary, attachment_inventory: true };
    for (const field of [
        'workflow',
        'route_id',
        'delivery_mode',
        'output_requirements',
        'issue_key',
        'attachment_inventory',
    ])
        if (field in supplied && !isDeepStrictEqual(supplied[field], bound[field])) return field;
    if ('sources' in supplied && !repeatsSources(supplied.sources, sources)) return 'sources';
    if ('scope' in supplied) {
        if (!isRecord(supplied.scope)) return 'scope';
        for (const [field, value] of Object.entries(supplied.scope)) {
            if (field === 'sources' ? !repeatsSources(value, sources) : !isDeepStrictEqual(value, scope[field]))
                return 'scope';
        }
    }
    if ('objective' in supplied && supplied.objective !== base.objective) {
        const objective = supplied.objective;
        if (
            !text(objective) ||
            issueKeys(objective.toUpperCase()).some((key) => !sources.some((s: unknown) => jiraSource(s) === key))
        )
            return 'objective';
    }
    return { ...supplied, ...bound, sources };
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
    if (includesContract(choice.stage_ids, 'DISCOVER') && !sameDiscoveryIssue(payload, result.scope, objective))
        return 'RESULT_SCOPE';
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
        if (!text(source.request_id) || !isReviewId(source.request_id))
            return key === 'review' ? 'HANDOFF_REVIEW' : 'HANDOFF_REQUEST';
        ids.push(source.request_id);
    }
    if ('request_id' in payload) {
        if (!text(payload.request_id) || !isReviewId(payload.request_id)) return 'HANDOFF_VALIDATION_ID';
        ids.push(payload.request_id);
    }
    if ('checkpoint' in payload) {
        const id = text(payload.checkpoint) && payload.checkpoint.split(':')[0];
        if (!id || !isReviewId(id)) return 'HANDOFF_CHECKPOINT';
        ids.push(id);
    }
    if (!ids.length) return 'HANDOFF_VALIDATION_LINK';
    if (!text(result.request_id) || !isReviewId(result.request_id) || ids.some((id) => id !== result.request_id))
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
                !isReviewId(item.review.request_id) ||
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

/** The issue used as a source is independent of the authorized delivery target. */
export function publicationBinding(...sources: Fields[]): Fields | undefined {
    const bound: Fields = {};
    for (const source of sources) {
        const scope = isRecord(source.scope) ? source.scope : {};
        for (const target of [scope.delivery_target, source.delivery_target, source.target]) {
            if (target == null) continue;
            if (!text(target) || ('target' in bound && bound.target !== target)) return;
            bound.target = target;
        }
        for (const key of ['instance', 'alias', 'integration', 'strategy']) {
            if (source[key] == null) continue;
            if (key in bound && !isDeepStrictEqual(source[key], bound[key])) return;
            bound[key] = source[key];
        }
    }
    return bound;
}

/** Merge partial observations in the original order, never replacing an observed key. */
export function publicationKeys(payload: Fields, observed: Fields) {
    const fields = payload.fields ?? (isRecord(payload.preview) ? payload.preview.fields : undefined);
    const count = Array.isArray(fields) ? fields.length : 1;
    const keys = Array<string | null>(count).fill(null);
    for (const source of [payload, observed]) {
        const read = source.read_back;
        if (read != null && !Array.isArray(read)) return;
        const entries = read?.map((item: unknown) => (isRecord(item) ? item.key : null));
        for (const values of [source.key != null ? [source.key] : [], source.keys ?? [], entries ?? []]) {
            if (!Array.isArray(values) || values.length > count) return;
            for (const [i, key] of values.entries()) {
                if (key == null) continue;
                if (!text(key) || !jiraKey.test(key) || (keys[i] && keys[i] !== key)) return;
                if (
                    payload.operation === 'UPDATE'
                        ? key !== payload.target
                        : !key.startsWith(String(payload.target) + '-')
                )
                    return;
                keys[i] = key;
            }
        }
    }
    const known = keys.filter(Boolean);
    return new Set(known).size === known.length ? keys : undefined;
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
    if (payload.target !== preview.target || !publicationBinding(payload, preview)) return 'HANDOFF_TARGET';
    if (!isDeepStrictEqual(payload.baseline, preview.baseline)) return 'HANDOFF_BASELINE';
    if ('fields' in payload && !isDeepStrictEqual(payload.fields, preview.fields)) return 'HANDOFF_FIELDS';
    return undefined;
}

export function publicationProblem(task: unknown, p: Fields, r: Fields): Problem | undefined {
    if (p.operation !== 'UPDATE' && p.operation !== 'CREATE') return 'HANDOFF_OPERATION';
    if (r.operation !== p.operation) return 'PUBLICATION_OPERATION';
    if (!text(p.target)) return 'HANDOFF_TARGET';
    if (!isDeepStrictEqual(r.target, p.target) || !publicationBinding(p, r)) return 'PUBLICATION_TARGET';
    if (task === 'PREPARE') {
        if (!validProposal('JIRA_' + p.operation, p.operation === 'CREATE' ? { items: r.fields } : r))
            return 'PUBLICATION_FIELDS';
        if (!validPreview(r)) return 'PUBLICATION_BASELINE';
        if (p.strategy === 'FOCAL' || r.strategy === 'FOCAL') {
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
    if (!list(r.read_back) || !publicationKeys(p, r)) return 'PUBLICATION_READ_BACK';
    if (task === 'RECONCILE_PUBLICATION' && p.operation === 'CREATE' && !publicationKeys(p, {})?.every(Boolean))
        return 'PUBLICATION_READ_BACK';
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
