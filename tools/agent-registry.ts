import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { projectRoot } from '../src/shared/project-root.ts';
import { isRecord } from '../src/shared/validation.ts';
import { taskContracts } from './task-contracts.ts';

export type Stage = { id: string; task: string; contract: string; executor: string };
type Agent = {
    role: 'orchestrator' | 'router' | 'specialist';
    enabled: boolean;
    profile: string;
    prefetch: string;
    contracts: string[];
    workflows?: string[];
    contract?: string;
    portable?: { skill: string; standalone: string; helpers?: string[] };
};
type Readers = Record<string, string>;
type Prefetch = {
    bundles: Record<string, string[]>;
    sources: Record<string, Record<string, Readers>>;
};
export type Registry = {
    entry_stage: string;
    agents: Record<string, Agent>;
    stages: Record<string, Stage>;
    localStages: Record<string, Stage>;
    routes: Record<string, { workflow: string; stages: string[]; after_review?: string[] }>;
    deliveries: Record<string, { allowed_routes: string[]; stages: string[] }>;
    prefetch: Prefetch;
};

export const prefetchFile = '.github/agents/prefetch.yaml';
const catalogFile = '.github/agents/catalog.yaml';
const skill = /^\.github\/skills\/(?:[a-z0-9-]+\/)+[\w-]+\.md$/;
const instruction =
    /^(?:AGENTS\.md|docs\/workflow-lifecycle\.md|\.github\/copilot-instructions\.md|\.github\/agents\/(?:[a-z0-9-]+\.agent\.md|(?:catalog|prefetch)\.yaml))$/;
const slug = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const key = /^[A-Z][A-Z0-9_]*$/;
const workflows = ['NONE', 'SUPPORT', 'TECHNICAL_LEAD', 'IMPLEMENTATION'];

function check(condition: unknown, code: string): asserts condition {
    if (!condition) throw new Error('REGISTRY_' + code);
}

function instructionPath(file: string) {
    check(typeof file === 'string' && (instruction.test(file) || skill.test(file)), 'UNSAFE_PATH');
}

// Only the structural pass may share checks. Actual reads always walk the path again.
function target(root: string, file: string, directories?: Set<string>) {
    let name = path.resolve(root);
    try {
        const parts = file.split('/');
        const leaf = parts.pop()!;
        for (const part of parts) {
            name = path.join(name, part);
            if (directories?.has(name)) continue;
            if (!fs.lstatSync(name).isDirectory()) throw new Error();
            directories?.add(name);
        }
        name = path.join(name, leaf);
        const info = fs.lstatSync(name);
        // Windows may supply a short (8.3) temp root. Keep Node's original
        // normalization there, since native realpath expands its spelling.
        const realpath = process.platform === 'win32' && root.includes('~') ? fs.realpathSync : fs.realpathSync.native;
        if (
            !info.isFile() ||
            info.nlink !== 1 ||
            info.size < 1 ||
            info.size > 256 * 1024 ||
            path.relative(name, realpath(name))
        )
            throw new Error();
        return { name, info };
    } catch {
        throw new Error('REGISTRY_INVALID_DEPENDENCY');
    }
}

function sameFile(a: fs.Stats, b: fs.Stats) {
    return (
        a.dev === b.dev &&
        a.ino === b.ino &&
        a.size === b.size &&
        a.ctimeMs === b.ctimeMs &&
        a.mtimeMs === b.mtimeMs &&
        b.nlink === 1 &&
        b.isFile()
    );
}

function readChecked(root: string, file: string) {
    const { name, info } = target(root, file);
    try {
        const fd = fs.openSync(name, 'r');
        try {
            check(sameFile(info, fs.fstatSync(fd)), 'UNREADABLE');
            const data = fs.readFileSync(fd);
            check(data.length === info.size && sameFile(info, target(root, file).info), 'UNREADABLE');
            return new TextDecoder('utf8', { fatal: true }).decode(data);
        } finally {
            fs.closeSync(fd);
        }
    } catch {
        throw new Error('REGISTRY_UNREADABLE');
    }
}

export function readInstruction(root: string, file: string) {
    instructionPath(file);
    return readChecked(root, file);
}

// Derived maps are never accepted as instruction sources.
export function readPrefetchMap(root: string, id: string) {
    check(typeof id === 'string' && slug.test(id), 'UNSAFE_PATH');
    return readChecked(root, 'docs/agent-prefetch/' + id + '.md');
}

type Reference = (file: string) => void;
function references(root: string): Reference {
    const directories = new Set<string>();
    const files = new Set<string>();
    return (file) => {
        if (files.has(file)) return;
        instructionPath(file);
        target(root, file, directories);
        files.add(file);
    };
}

function yaml(text: string) {
    try {
        return parse(text, { maxAliasCount: 0, uniqueKeys: true, logLevel: 'error' }) as unknown;
    } catch {
        throw new Error('REGISTRY_INVALID_YAML');
    }
}

type Row = Record<string, unknown>;
function shape(value: unknown, fields: string, optional = ''): asserts value is Row {
    const required = fields.split(' ');
    const allowed = [...required, ...optional.split(' ').filter(Boolean)];
    check(
        isRecord(value) &&
            required.every((k) => Object.hasOwn(value, k)) &&
            Object.keys(value).every((k) => allowed.includes(k)),
        'FIELDS',
    );
}

function entries(value: unknown, pattern: RegExp) {
    check(
        isRecord(value) &&
            Object.keys(value).length &&
            Object.keys(value).every((id) => pattern.test(id) && !Object.hasOwn(Object.prototype, id)),
        'ID',
    );
    return Object.entries(value);
}

function list(value: unknown, pattern: RegExp): asserts value is string[] {
    check(
        Array.isArray(value) &&
            value.every((v) => typeof v === 'string' && pattern.test(v)) &&
            new Set(value).size === value.length,
        'LIST',
    );
}

// A bundle inherits only explicitly named parents. Keep the resolved order stable.
function loadPrefetch(root: string, reference: Reference): Prefetch {
    const data = yaml(readInstruction(root, prefetchFile));
    shape(data, 'version bundles sources');
    check(data.version === 1, 'PREFETCH_VERSION');
    const bundles: Record<string, string[]> = {};
    for (const [name, parents] of entries(data.bundles, slug)) {
        list(parents, slug);
        bundles[name] = parents;
    }
    const pending = new Set<string>();
    const resolved: Record<string, string[]> = {};
    function expand(name: string): string[] {
        check(Object.hasOwn(bundles, name), 'UNKNOWN_BUNDLE');
        if (resolved[name]) return resolved[name];
        check(!pending.has(name), 'CYCLIC_BUNDLE');
        pending.add(name);
        const parents = bundles[name]!.flatMap(expand);
        pending.delete(name);
        return (resolved[name] = [...new Set([name, ...parents])]);
    }
    for (const name of Object.keys(bundles)) expand(name);
    check(isRecord(data.sources) && Object.keys(data.sources).length, 'SOURCES');
    for (const [file, sections] of Object.entries(data.sources)) {
        check(
            skill.test(file) || ['AGENTS.md', 'docs/workflow-lifecycle.md', catalogFile].includes(file),
            'UNSAFE_SOURCE',
        );
        reference(file);
        check(isRecord(sections) && Object.keys(sections)[0] === '', 'SECTIONS');
        for (const [heading, readers] of Object.entries(sections)) {
            check(!/[\n\r]/.test(heading) && isRecord(readers), 'SECTIONS');
            for (const [name, phase] of Object.entries(readers))
                check(
                    Object.hasOwn(bundles, name) && typeof phase === 'string' && /^PF[a-z][a-z0-9]{0,39}$/.test(phase),
                    'PHASE',
                );
            for (const parents of Object.values(resolved))
                check(parents.filter((name) => Object.hasOwn(readers, name)).length <= 1, 'AMBIGUOUS_BUNDLE');
        }
    }
    return { bundles: resolved, sources: data.sources as Prefetch['sources'] };
}

export function prefetchPlan(id: string, source = registry) {
    const agent = source.agents[id];
    check(Object.hasOwn(source.agents, id) && agent, 'UNKNOWN_AGENT');
    const readers = source.prefetch.bundles[agent.prefetch]!;
    const plan: Record<string, Readers> = {};
    for (const [file, sections] of Object.entries(source.prefetch.sources)) {
        const phases: Readers = Object.create(null) as Readers;
        for (const [heading, bindings] of Object.entries(sections)) {
            const reader = readers.find((name) => Object.hasOwn(bindings, name));
            phases[heading] = reader ? bindings[reader]! : '';
        }
        if (Object.values(phases).some(Boolean)) plan[file] = phases;
    }
    return plan;
}

export function prefetchFiles(id: string) {
    return Object.keys(prefetchPlan(id));
}

function profile(root: string, id: string, agent: Row) {
    check(agent.profile === '.github/agents/' + id + '.agent.md', 'PROFILE_PATH');
    const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(readInstruction(root, agent.profile));
    check(header?.[1], 'PROFILE');
    const meta = yaml(header[1]);
    check(isRecord(meta) && meta.name === id && typeof meta.model === 'string' && meta.model.trim(), 'PROFILE');
    list(meta.tools, /^[\w/-]+$/);
    check(
        meta.tools.length && meta.tools.includes('run_subagent') === (agent.role === 'orchestrator'),
        'PROFILE_TOOLS',
    );
}

function validateAgents(root: string, config: Row, prefetch: Prefetch, reference: Reference) {
    const agents: Record<string, Agent> = {};
    for (const [id, agent] of entries(config.agents, slug)) {
        shape(agent, 'role profile purpose enabled contracts prefetch', 'contract workflows portable');
        check(typeof agent.purpose === 'string' && agent.purpose.trim() && typeof agent.enabled === 'boolean', 'AGENT');
        check(typeof agent.prefetch === 'string' && Object.hasOwn(prefetch.bundles, agent.prefetch), 'PREFETCH');
        profile(root, id, agent);
        list(agent.contracts, key);
        check(
            agent.contracts.every((c) => Object.hasOwn(taskContracts, c)),
            'UNKNOWN_CONTRACT',
        );
        if (agent.role === 'orchestrator') {
            check(agent.contracts.length === 0 && agent.enabled && !agent.contract && !agent.workflows, 'ORCHESTRATOR');
        } else {
            check(
                agent.contracts.length && typeof agent.contract === 'string' && skill.test(agent.contract),
                'CONTRACT_PATH',
            );
            reference(agent.contract);
            if (agent.role === 'router')
                check(
                    agent.contracts.length === 1 && agent.contracts[0] === 'CLASSIFY_INTENT' && !agent.workflows,
                    'ROUTER',
                );
            else {
                check(agent.role === 'specialist' && !agent.contracts.includes('CLASSIFY_INTENT'), 'ROLE');
                list(agent.workflows, key);
                check(agent.workflows.length && agent.workflows.every((w) => workflows.includes(w)), 'WORKFLOW');
            }
        }
        if (agent.portable !== undefined) {
            shape(agent.portable, 'skill standalone', 'helpers');
            if (agent.portable.helpers !== undefined) list(agent.portable.helpers, /^[a-z][a-z0-9-]*(?::[a-z0-9-]+)*$/);
            for (const file of [agent.portable.skill, agent.portable.standalone]) {
                check(typeof file === 'string' && skill.test(file), 'PORTABLE_PATH');
                reference(file);
            }
        }
        agents[id] = agent as Agent;
    }
    for (const role of ['orchestrator', 'router'])
        check(Object.values(agents).filter((a) => a.role === role).length === 1, 'ROLE_COUNT');
    return agents;
}

function validateStages(config: Row, agents: Record<string, Agent>) {
    const stages: Record<string, Stage> = {};
    for (const [id, stage] of entries(config.stages, slug)) {
        shape(stage, 'task contract executor');
        check(typeof stage.executor === 'string' && Object.hasOwn(agents, stage.executor), 'EXECUTOR');
        const agent = agents[stage.executor]!;
        check(typeof stage.contract === 'string' && agent.contracts.includes(stage.contract), 'INCOMPATIBLE_EXECUTOR');
        check(typeof stage.task === 'string' && taskContracts[stage.contract]!.tasks[0] === stage.task, 'STAGE_TASK');
        check((id === config.entry_stage) === (agent.role === 'router'), 'ENTRY_STAGE');
        stages[id] = { id, task: stage.task, contract: stage.contract, executor: stage.executor };
    }
    check(typeof config.entry_stage === 'string' && Object.hasOwn(stages, config.entry_stage), 'ENTRY_STAGE');
    return stages;
}

function validateRoutes(config: Row, agents: Record<string, Agent>, stages: Record<string, Stage>) {
    const routes: Registry['routes'] = {};
    function resolve(ids: string[], workflow: string) {
        return ids.map((id) => {
            check(Object.hasOwn(stages, id), 'UNKNOWN_STAGE');
            const stage = stages[id]!;
            check(agents[stage.executor]!.workflows?.includes(workflow), 'INCOMPATIBLE_WORKFLOW');
            return stage;
        });
    }
    for (const [id, route] of entries(config.routes, key)) {
        shape(route, 'workflow stages', 'after_review purpose');
        check(typeof route.workflow === 'string' && workflows.includes(route.workflow), 'WORKFLOW');
        list(route.stages, slug);
        const after = route.after_review === undefined ? [] : route.after_review;
        list(after, slug);
        const path = resolve([...route.stages, ...after], route.workflow);
        check((route.workflow === 'NONE') === (path.length === 0), 'EMPTY_ROUTE');
        const consult = path.findIndex((s) => taskContracts[s.contract]!.review);
        // Reserved scopes cannot opt out of required gates or import an effect from another scope.
        check(!id.endsWith('_NOTEBOOK') || consult >= 0, 'MISSING_REVIEW_GATE');
        check(
            (id === 'NOTEBOOK_CATALOG') ===
                path.some((s) => ['SELECT_CONTEXT', 'SELECT_LOCAL_CONTEXT'].includes(s.task)),
            'SELECTION_SCOPE',
        );
        check((id === 'PULL_REQUEST') === path.some((s) => s.task === 'PUBLISH_PR'), 'PR_SCOPE');
        check((id === 'IMPLEMENTATION') === path.some((s) => s.task === 'IMPLEMENT'), 'IMPLEMENTATION_SCOPE');
        check((id === 'IMPLEMENTATION_FIX') === path.some((s) => s.task === 'FIX_IMPLEMENTATION'), 'FIX_SCOPE');
        check(id !== 'LT_REVIEW' || path.at(-1)?.task === 'VALIDATE_CODE', 'VALIDATION');
        check(id !== 'IMPLEMENTATION_REVIEW' || path.at(-1)?.task === 'REVIEW_IMPLEMENTATION', 'INDEPENDENT_REVIEW');
        check(
            consult < 0
                ? after.length === 0
                : consult === route.stages.length - 1 &&
                      after.length === Number(route.workflow === 'TECHNICAL_LEAD') &&
                      path.slice(consult + 1).every((s) => s.task === 'VALIDATE_CODE'),
            'REVIEW_GATE',
        );
        for (const [index, stage] of path.entries()) {
            const { task } = stage;
            check(task !== 'CONSULT_ARTIFACTS' || path[index - 1]?.task === 'REFINE_LOCAL_PROMPT', 'PREPARATION');
            check(task !== 'CONSULT' || path[index - 1]?.task === 'REFINE_PROMPT', 'PREPARATION');
            check(!['AUTHOR_DELIVERABLE', 'PREPARE'].includes(task), 'DELIVERY_STAGE');
            if (['IMPLEMENT', 'FIX_IMPLEMENTATION'].includes(task)) {
                const reviewer = path[index + 1];
                check(
                    reviewer?.task === 'REVIEW_IMPLEMENTATION' && reviewer.executor !== stage.executor,
                    'INDEPENDENT_REVIEW',
                );
                check(task !== 'IMPLEMENT' || path[index - 1]?.task === 'VALIDATE_CODE', 'VALIDATION');
            }
        }
        routes[id] = route as Registry['routes'][string];
    }
    const deliveries: Registry['deliveries'] = {};
    for (const [id, mode] of entries(config.deliveries, key)) {
        shape(mode, 'allowed_routes stages', 'purpose');
        list(mode.allowed_routes, key);
        list(mode.stages, slug);
        check(mode.allowed_routes.length, 'ALLOWED_ROUTES');
        for (const routeId of mode.allowed_routes) {
            check(Object.hasOwn(routes, routeId), 'UNKNOWN_ROUTE');
            const route = routes[routeId]!;
            const delivery = resolve(mode.stages, route.workflow);
            const all = [...route.stages, ...(route.after_review ?? []), ...mode.stages];
            check(new Set(all).size === all.length, 'DUPLICATE_STAGE');
            check(
                id === 'CHAT'
                    ? !delivery.length
                    : delivery[0]?.task === 'AUTHOR_DELIVERABLE' &&
                          !['CLARIFY', 'OUTSIDE_SCOPE', 'MAINTENANCE_HANDOFF', 'NOTEBOOK_CATALOG'].includes(routeId),
                'DELIVERY',
            );
            const publish = id === 'JIRA_UPDATE' || id === 'JIRA_CREATE';
            check(
                publish ? delivery.length === 2 && delivery[1]?.task === 'PREPARE' : delivery.length <= 1,
                'PUBLICATION',
            );
        }
        deliveries[id] = mode as Registry['deliveries'][string];
    }
    check(deliveries.CHAT && deliveries.CHAT.allowed_routes.length === Object.keys(routes).length, 'CHAT');
    return { routes, deliveries };
}

function validatePolicies(reference: Reference, config: Row, stages: Record<string, Stage>) {
    const review = config.review_policy;
    shape(review, 'delivery status automatic_advance requires_explicit_user_decision reuse_existing_result');
    shape(review.delivery, 'format self_contained return_to');
    check(
        review.delivery.format === 'markdown' &&
            review.delivery.self_contained === true &&
            review.delivery.return_to === 'originating_root' &&
            review.status === 'AWAITING_USER_DECISION' &&
            review.automatic_advance === false &&
            review.requires_explicit_user_decision === true &&
            review.reuse_existing_result === true,
        'REVIEW_POLICY',
    );
    const evidence = config.evidence_policy;
    shape(evidence, 'contract origins workflows bind_at modes publication');
    check(
        typeof evidence.contract === 'string' &&
            skill.test(evidence.contract) &&
            evidence.publication === 'explicit_operator_only' &&
            typeof evidence.bind_at === 'string' &&
            stages[evidence.bind_at]?.task === 'REFINE_PROMPT',
        'EVIDENCE_POLICY',
    );
    reference(evidence.contract);
    list(evidence.origins, /^(?:chat|jira)$/);
    list(evidence.workflows, /^(?:SUPPORT|TECHNICAL_LEAD)$/);
    list(evidence.modes, /^(?:inline|sources)$/);
}

export function loadRegistry(root: string): Registry {
    const config = yaml(readInstruction(root, catalogFile));
    shape(config, 'version entry_stage agents stages local_stages routes deliveries review_policy evidence_policy');
    check(config.version === 3 && typeof config.entry_stage === 'string', 'VERSION');
    const tasks = Object.values(taskContracts).flatMap((c) => c.tasks);
    check(new Set(tasks).size === tasks.length, 'DUPLICATE_TASK');
    for (const [id, c] of Object.entries(taskContracts)) {
        check(key.test(id) && c.tasks.length && c.tasks.every((t) => key.test(t)), 'STATIC_CONTRACT');
        check(
            [c.recover, c.reconcile, c.authorized].every((t) => t === undefined || c.tasks.includes(t)),
            'CONTRACT_TASK',
        );
        check(c.inputs?.every((input) => Object.hasOwn(taskContracts, input)) ?? true, 'CONTRACT_INPUT');
    }
    const reference = references(root);
    const prefetch = loadPrefetch(root, reference);
    const agents = validateAgents(root, config, prefetch, reference);
    const stages = validateStages(config, agents);
    validatePolicies(reference, config, stages);
    const { routes, deliveries } = validateRoutes(config, agents, stages);
    const variants = entries(config.local_stages, slug);
    const localContracts = new Map([
        ['CONSULT', 'CONSULT_ARTIFACTS'],
        ['REFINE_PROMPT', 'REFINE_LOCAL_PROMPT'],
        ['SELECT_CONTEXT', 'SELECT_LOCAL_CONTEXT'],
    ]);
    const localStages = { ...stages };
    const overrides = validateStages(
        {
            ...config,
            stages: {
                [config.entry_stage]: (config.stages as Row)[config.entry_stage],
                ...Object.fromEntries(variants),
            },
        },
        agents,
    );
    for (const [id, stage] of Object.entries(stages)) {
        if (localContracts.has(stage.contract)) {
            check(overrides[id]?.contract === localContracts.get(stage.contract), 'LOCAL_CONTRACT');
            localStages[id] = overrides[id]!;
        }
    }
    check(
        variants.every(([id]) => stages[id] && localContracts.has(stages[id]!.contract)),
        'LOCAL_STAGE',
    );
    validateRoutes(config, agents, localStages);
    return { entry_stage: config.entry_stage, agents, stages, localStages, routes, deliveries, prefetch };
}

// A process uses a single snapshot. The MCP checks its global fingerprint before each operation.
export const registry = loadRegistry(projectRoot);
export const agentTasks: Record<string, string[]> = Object.fromEntries(
    Object.entries(registry.agents)
        .filter(([, a]) => a.enabled && a.contracts.length)
        .map(([id, a]) => [id, a.contracts.flatMap((c) => taskContracts[c]!.tasks)]),
);
