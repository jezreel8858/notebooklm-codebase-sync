import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { activeRoot, assessReturn, inspectExchange, tasks } from '../tools/agent-communication.ts';
import { checkMessageFixture } from '../tools/compare-agent-evals.ts';
import { parse } from 'yaml';
import { agentContext } from '../tools/agent-context.ts';
import { prefetchPlan, registry } from '../tools/agent-registry.ts';
import { taskContracts } from '../tools/task-contracts.ts';
import { projectRoot } from '../src/shared/project-root.ts';

type Workflow = 'NONE' | 'SUPPORT' | 'TECHNICAL_LEAD' | 'IMPLEMENTATION';

interface AgentEntry {
    role: 'orchestrator' | 'router' | 'specialist';
    profile: string;
    contract?: string;
    workflows?: Workflow[];
}

interface Route {
    after_review?: string[];
    workflow: Workflow;
    stages: string[];
}

interface Delivery {
    allowed_routes: string[];
    stages: string[];
}

interface Catalog {
    version: number;
    entry_stage: string;
    evidence_policy: {
        contract: string;
        origins: string[];
        workflows: Workflow[];
        bind_at: string;
        modes: string[];
        publication: string;
    };
    review_policy: {
        status: string;
        automatic_advance: boolean;
        requires_explicit_user_decision: boolean;
        reuse_existing_result: boolean;
        delivery: Record<string, unknown>;
    };
    agents: Record<string, AgentEntry>;
    routes: Record<string, Route>;
    deliveries: Record<string, Delivery>;
}

interface Profile {
    name: string;
    description: string;
    model: string;
    tools: string[];
}

interface OutputRequirements {
    format: string;
    diagram_type?: string;
    requirements: string[];
}

interface RoutingCase {
    id: string;
    entry: string;
    request: string;
    expected_route: string;
    expected_delivery: string;
    expected_output_requirements?: OutputRequirements;
    expected_stages: string[];
    expected_after_review?: string[];
    previous_route?: {
        root: string;
        request_id: string;
        report_sha256: string;
        status?: string;
        report_verified?: boolean;
        decision?: string;
        scope?: string;
    };
}

function read(relativePath: string): string {
    return fs.readFileSync(path.join(projectRoot, relativePath), 'utf8');
}

function readProfile(relativePath: string): Profile {
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(read(relativePath));
    const header = match?.[1];
    assert(header, `Missing frontmatter: ${relativePath}`);
    return parse(header) as Profile;
}

const catalog = parse(read('.github/agents/catalog.yaml')) as Catalog;
const executor = (stage: string) => registry.stages[stage]!.executor;
const agentsDir = path.join(projectRoot, '.github', 'agents');
const scenarios = parse(read('eval/agent-routing/cases.yaml')) as { cases: RoutingCase[] };

function messageExamples(source: string) {
    const examples = [...source.matchAll(/^```yaml\r?\n([\s\S]*?)\r?\n```\r?$/gm)];
    assert.deepEqual(
        examples.map(([message]) => checkMessageFixture(message.trimEnd())),
        ['HANDOFF', 'RECEIPT'],
    );
    return examples.map(([, body]) => parse(body ?? '') as Record<string, unknown>);
}

test('the executable task list is derived from the registered capabilities', () => {
    const contract = read('.github/skills/agent-orchestration/references/handoff.md');
    for (const [id, capabilities] of Object.entries(tasks))
        assert.deepEqual(
            capabilities,
            registry.agents[id]!.contracts.flatMap((c) => taskContracts[c]!.tasks),
        );
    assert.deepEqual(
        Object.keys(tasks).sort(),
        Object.keys(catalog.agents)
            .filter((id) => catalog.agents[id]?.role !== 'orchestrator')
            .sort(),
    );
    const [sent, returned] = messageExamples(contract);
    assert.equal(inspectExchange(sent?.handoff, returned?.receipt), 'WAIT_FOR_ANSWER');
});

test('the READY example from prompt-engineer is one displayable receipt with the original reference', () => {
    const contract = read('.github/skills/prompt-engineering-patterns/references/prompt-contract.md');
    const examples = [...contract.matchAll(/^```yaml\r?\n(receipt:[\s\S]*?)\r?\n```\r?$/gm)];
    assert.equal(examples.length, 1);
    const [message, body] = examples[0] ?? [];
    assert.equal(checkMessageFixture(message?.trimEnd() ?? ''), 'RECEIPT');
    const { receipt } = parse(body ?? '') as {
        receipt: { id: string; agent: string; result: { status: string; prepared_ref: { source_receipt_id: string } } };
    };
    assert.equal(receipt.agent, 'prompt-engineer');
    assert.equal(receipt.result.status, 'READY');
    assert.equal(receipt.result.prepared_ref.source_receipt_id, receipt.id);
    assert(!Object.hasOwn(receipt.result, 'question'));
});

test('receipt correlation rejects mismatches and separates pending, partial and terminal results', () => {
    const from = activeRoot;
    const prepared_ref = {
        request_id: 'prep-00000000-0000-4000-8000-000000000001',
        source_receipt_id: 'T01-01-01',
        sha256: 'a'.repeat(64),
    };
    const contract = read('.github/skills/source-discovery/references/receipt.md').split('```yaml');
    const briefing = parse(contract[1]?.split('```')[0] ?? '') as Record<string, unknown>;
    function pair(to: string, task: string, outcome: string, result: unknown, context?: Record<string, unknown>) {
        const id = 'T01-02-01';
        const payload =
            context ??
            (task === 'CONSULT' || task === 'RECOVER_PREPARATION'
                ? { prepared_ref }
                : task === 'DISCOVER'
                  ? briefing
                  : { objective: 'cenário sintético' });
        const h = { id, from, to, task, payload };
        const r = { id, return_to: from, agent: to, task, outcome, result };
        for (const patch of [
            { id: 'T02-02-01' },
            { task: 'OTHER' },
            { return_to: 'wrong' },
            { agent: 'other' },
            { result: null },
        ]) {
            assert.equal(inspectExchange(h, { ...r, ...patch }), 'INVALID_RECEIPT');
        }
        assert.equal(inspectExchange({ ...h, from: 'lt-root' }, { ...r, return_to: 'lt-root' }), 'INVALID_RECEIPT');
        const accepted = new Map([[id, structuredClone(r)]]);
        assert.equal(inspectExchange(h, r, accepted), 'DUPLICATE');
        assert.equal(inspectExchange(h, { ...r, result: { status: 'OTHER' } }, accepted), 'INVALID_RECEIPT');
        return inspectExchange(h, r);
    }
    const discovery = parse(contract[2]?.split('```')[0] ?? '') as { findings: Record<string, unknown>[] };
    assert.equal(pair('source-discovery', 'DISCOVER', 'completed', discovery), 'COMPLETE');
    for (const patch of [{ id: 'D01' }, { attachment_ref: 'D01' }, { origin_ref: null }]) {
        assert.equal(
            pair('source-discovery', 'DISCOVER', 'completed', {
                ...discovery,
                findings: [{ ...discovery.findings[0], ...patch }],
            }),
            'INVALID_RECEIPT',
        );
    }
    assert.equal(pair('source-discovery', 'DISCOVER', 'partial', { status: 'PARTIAL' }), 'INVALID_RECEIPT');
    assert.equal(
        pair('source-discovery', 'DISCOVER', 'partial', {
            ...discovery,
            status: 'PARTIAL',
            limitations: ['Sem imagem'],
        }),
        'CHECK_GAPS',
    );
    const ready = {
        status: 'READY',
        prepared_ref,
        workflow: 'SUPPORT',
        route_id: 'SUPPORT_NOTEBOOK',
        notebook_id: '11111111-2222-4333-8444-555555555555',
        resolved_notebook_id: '11111111-2222-4333-8444-555555555555',
        source_selection: {
            catalog_sha256: 'a'.repeat(64),
            selected_sha256: 'b'.repeat(64),
            groups: [1],
            selected: 1,
            available: 1,
        },
    };
    assert.equal(pair('prompt-engineer', 'RECOVER_PREPARATION', 'completed', ready), 'COMPLETE');
    for (const patch of [
        { notebook_id: 'invalid' },
        { source_selection: { ...ready.source_selection, selected: 2 } },
        { route_id: 'SUPPORT_EXTERNAL_NOTEBOOK' },
    ])
        assert.equal(
            pair('prompt-engineer', 'RECOVER_PREPARATION', 'completed', { ...ready, ...patch }),
            'INVALID_RECEIPT',
        );
    assert.equal(
        pair('prompt-engineer', 'RECOVER_PREPARATION', 'completed', {
            ...ready,
            prepared_ref: { ...prepared_ref, sha256: 'b'.repeat(64) },
        }),
        'INVALID_RECEIPT',
    );
    for (const [agent, task] of [
        ['agent-router', 'CLASSIFY_INTENT'],
        ['prompt-engineer', 'REFINE_PROMPT'],
        ['prompt-engineer', 'RECOVER_PREPARATION'],
    ] as const)
        assert.equal(pair(agent, task, 'completed', { status: 'READY' }), 'INVALID_RECEIPT');
    const catalog_sha256 = 'a'.repeat(64);
    assert.equal(
        pair('prompt-engineer', 'SELECT_CONTEXT', 'completed', { status: 'CATALOG_READY', catalog_sha256 }),
        'COMPLETE',
    );
    assert.equal(pair('prompt-engineer', 'SELECT_CONTEXT', 'completed', { status: 'READY' }), 'INVALID_RECEIPT');
    assert.equal(
        pair('prompt-engineer', 'REFINE_PROMPT', 'pending', {
            status: 'NEEDS_SELECTION',
            selection_type: 'sources',
            catalog_sha256,
            question: 'Quais fontes?',
            options: ['1. Web', '2. API'],
        }),
        'WAIT_FOR_ANSWER',
    );
    assert.equal(
        pair('notebooklm-consultant', 'CONSULT', 'pending', {
            status: 'PENDENTE',
            request_id: 'prep-00000000-0000-4000-8000-000000000001',
        }),
        'RECOVER_ONLY',
    );
    assert.equal(
        pair(
            'lt-code-validator',
            'VALIDATE_CODE',
            'partial',
            {
                validation_status: 'COMPLETE',
                readiness: 'CONDITIONAL',
                request_id: prepared_ref.request_id,
            },
            { prepared_ref },
        ),
        'CHECK_GAPS',
    );
    assert.equal(
        pair('lt-code-validator', 'VALIDATE_CODE', 'completed', {
            validation_status: 'PARTIAL',
            readiness: 'READY_FOR_LT_REVIEW',
        }),
        'INVALID_RECEIPT',
    );
    const draft = { delivery_mode: 'JIRA_DRAFT', status: 'DRAFT_READY', title: 'Exemplo', draft: 'Diagnóstico' };
    assert.equal(
        pair('docs-engineer', 'AUTHOR_DELIVERABLE', 'completed', draft, { delivery_mode: 'JIRA_DRAFT' }),
        'COMPLETE',
    );
    assert.equal(
        pair('docs-engineer', 'AUTHOR_DELIVERABLE', 'completed', { status: 'DRAFT_READY' }),
        'INVALID_RECEIPT',
    );
    const preview = { operation: 'UPDATE', target: 'SQUAD-125', fields: { summary: 'proposta' } };
    assert.equal(
        pair(
            'jira-publisher',
            'PREPARE',
            'pending',
            {
                ...preview,
                status: 'PREVIEW_READY',
                baseline: { key: preview.target, updated: 'v1', fields: { summary: 'antes' } },
            },
            preview,
        ),
        'WAIT_FOR_AUTHORIZATION',
    );
    const items = [{ project: 'SQUAD', type: 'Bug', summary: 'Exemplo', description: 'Erro' }];
    const create = { operation: 'CREATE', target: 'SQUAD', fields: items };
    const baseline = { project: 'SQUAD', types: ['Bug'] };
    const readyCreate = { ...create, status: 'PREVIEW_READY', baseline };
    assert.equal(pair('jira-publisher', 'PREPARE', 'pending', readyCreate, create), 'WAIT_FOR_AUTHORIZATION');
    assert.equal(
        pair('jira-publisher', 'PREPARE', 'pending', { ...preview, status: 'PREVIEW_READY' }, preview),
        'INVALID_RECEIPT',
    );
    const apply = { ...create, authorized: true, preview: readyCreate, baseline };
    const verified = {
        ...create,
        status: 'VERIFIED',
        read_back: [{ key: 'SQUAD-88', updated: 'v1', fields: items[0] }],
    };
    assert.equal(pair('jira-publisher', 'APPLY', 'completed', verified, apply), 'COMPLETE');
    for (const patch of [{ authorized: false }, { baseline: {} }, { fields: [] }])
        assert.equal(pair('jira-publisher', 'APPLY', 'completed', verified, { ...apply, ...patch }), 'INVALID_RECEIPT');
    for (const mode of ['JIRA_UPDATE', 'JIRA_CREATE']) {
        const deliver = { delivery_mode: mode };
        assert.equal(
            pair('docs-engineer', 'AUTHOR_DELIVERABLE', 'completed', { ...deliver, status: 'DRAFT_READY' }, deliver),
            'INVALID_RECEIPT',
        );
        assert.equal(
            pair(
                'docs-engineer',
                'AUTHOR_DELIVERABLE',
                'completed',
                { ...deliver, status: 'DRAFT_READY', ...(mode === 'JIRA_UPDATE' ? preview : { items }) },
                deliver,
            ),
            'COMPLETE',
        );
    }
    assert.equal(pair('jira-publisher', 'PREPARE', 'pending', { status: 'PREVIEW_READY' }), 'INVALID_RECEIPT');
    assert.equal(pair('jira-publisher', 'PREPARE', 'completed', { status: 'VERIFIED' }), 'INVALID_RECEIPT');
    assert.equal(pair('jira-publisher', 'APPLY', 'pending', { status: 'PARTIAL' }), 'RECONCILE_ONLY');
    assert.equal(
        pair('jira-publisher', 'RECONCILE_PUBLICATION', 'pending', { status: 'UNVERIFIED_EFFECT' }),
        'RECONCILE_ONLY',
    );
});

test('implementation cannot advance across different findings, plans, revisions or publication targets', () => {
    const plan_sha256 = '1'.repeat(64),
        revision_sha256 = '2'.repeat(64),
        changed = '3'.repeat(64);
    const check = (
        task: string,
        payload: Record<string, unknown>,
        result: Record<string, unknown>,
        outcome = 'completed',
    ) => {
        const agent =
            task === 'VALIDATE_CODE'
                ? 'lt-code-validator'
                : task === 'REVIEW_IMPLEMENTATION'
                  ? 'code-reviewer'
                  : 'code-implementer';
        const id = 'T01-03-01';
        return inspectExchange(
            { id, from: activeRoot, to: agent, task, payload },
            { id, agent, return_to: activeRoot, task, result, outcome },
        );
    };
    const request_id = 'prep-00000000-0000-4000-8000-000000000001';
    const scope = {
        checkpoint: request_id + ':T01-01-01:' + plan_sha256 + ':' + revision_sha256,
        finding_ids: ['A03', 'A01'],
    };
    const repo = {
        repository: 'https://git.example.invalid/team/orders.git',
        head: 'a'.repeat(40),
        base: 'develop',
        branch: 'codex/fix-demo',
        baseline: 'b'.repeat(40),
        paths: ['src/api.ts'],
    };
    const run = { repository: repo.repository, head: repo.head, command: 'npm test', exit_code: 0 };
    const validation = {
        ...scope,
        request_id,
        finding_ids: ['A01', 'A03'],
        baseline: repo.baseline,
        local_evidence: ['V01'],
        test_strategy: ['npm test'],
        targets: [
            {
                source_id: 'source',
                repository: repo.repository,
                branch: repo.base,
                head: repo.baseline,
                files: repo.paths,
            },
        ],
        validation_status: 'COMPLETE',
        readiness: 'READY_FOR_LT_REVIEW',
        unchanged: true,
        request: 'orders',
        plan_sha256,
    };
    const intent = { ...scope, intent: 'IMPLEMENT' };
    assert.equal(check('VALIDATE_CODE', intent, validation), 'COMPLETE');
    for (const update of [
        { unchanged: false },
        { checkpoint: 'other' },
        { finding_ids: ['A02'] },
        { plan_sha256: 'missing' },
    ])
        assert.equal(check('VALIDATE_CODE', intent, { ...validation, ...update }), 'INVALID_RECEIPT');
    const approval = { plan_sha256, implementation_authorized: true, unchanged: true };
    const implementation = {
        plan_sha256,
        revision_sha256,
        repositories: [repo],
        test_runs: [run],
        tests_passed: true,
        status: 'IMPLEMENTED',
    };
    assert.equal(check('IMPLEMENT', approval, implementation), 'REVIEW_REQUIRED');
    for (const patch of [
        { repositories: [] },
        { test_runs: [] },
        { test_runs: [{ ...run, head: repo.baseline }] },
        { test_runs: [run, { ...run, repository: 'other' }] },
    ])
        assert.equal(check('IMPLEMENT', approval, { ...implementation, ...patch }), 'INVALID_RECEIPT');
    assert.equal(
        check('IMPLEMENT', { ...approval, implementation_authorized: false }, implementation),
        'INVALID_RECEIPT',
    );
    assert.equal(check('IMPLEMENT', approval, { ...implementation, tests_passed: false }), 'INVALID_RECEIPT');
    assert.equal(
        check(
            'IMPLEMENT',
            approval,
            { ...implementation, status: 'TESTS_FAILED', tests_passed: false, test_runs: [{ ...run, exit_code: 1 }] },
            'partial',
        ),
        'CHECK_GAPS',
    );
    assert.equal(check('FIX_IMPLEMENTATION', { ...approval, revision_sha256 }, implementation), 'INVALID_RECEIPT');
    assert.equal(
        check('FIX_IMPLEMENTATION', { ...approval, revision_sha256 }, { ...implementation, revision_sha256: changed }),
        'REVIEW_REQUIRED',
    );
    const reviewed = { plan_sha256, revision_sha256, repositories: [repo], findings: [], status: 'REVIEWED' };
    assert.equal(check('REVIEW_IMPLEMENTATION', implementation, reviewed), 'REVIEWED');
    assert.equal(
        check('REVIEW_IMPLEMENTATION', implementation, { ...reviewed, revision_sha256: changed }),
        'INVALID_RECEIPT',
    );
    assert.equal(
        check(
            'REVIEW_IMPLEMENTATION',
            implementation,
            { ...reviewed, findings: ['V01'], status: 'CHANGES_REQUESTED' },
            'partial',
        ),
        'CHECK_GAPS',
    );
    const publish = {
        plan_sha256,
        revision_sha256,
        reviewed_revision: revision_sha256,
        pr_authorized: true,
        repositories: [repo],
    };
    const pr = {
        ...repo,
        draft: true,
        state: 'OPEN',
        number: 1,
        base_sha: repo.baseline,
        url: 'https://git.example.invalid/team/orders/pull/1',
    };
    const verified = { plan_sha256, revision_sha256, status: 'PR_VERIFIED', pull_requests: [pr] };
    assert.equal(check('PUBLISH_PR', publish, verified), 'COMPLETE');
    assert.equal(check('PUBLISH_PR', { ...publish, baseline_status: 'REVALIDATION_REQUIRED' }, verified), 'STOP');
    for (const update of [{ pr_authorized: false }, { reviewed_revision: changed }, { repositories: [repo, repo] }])
        assert.equal(check('PUBLISH_PR', { ...publish, ...update }, verified), 'INVALID_RECEIPT');
    for (const update of [
        { state: 'CLOSED' },
        { base_sha: repo.head },
        { url: 'https://other.invalid/team/orders/pull/1' },
        { url: 'https://git.example.invalid/team/other/pull/1' },
        { draft: false },
        { branch: 'other' },
        { base: 'main' },
        { head: 'b'.repeat(40) },
    ])
        assert.equal(
            check('PUBLISH_PR', publish, { ...verified, pull_requests: [{ ...pr, ...update }] }),
            'INVALID_RECEIPT',
        );
    assert.equal(
        check('PUBLISH_PR', publish, { ...verified, status: 'UNVERIFIED_EFFECT' }, 'pending'),
        'RECONCILE_ONLY',
    );
    assert.equal(check('RECONCILE_PR', { ...publish, pr_authorized: false }, verified), 'COMPLETE');
});

test('catalog covers every workspace agent exactly once with real profile and contract paths', () => {
    assert.equal(catalog.version, 3);
    assert.equal(executor(catalog.entry_stage), 'agent-router');
    assert.equal(catalog.agents[executor(catalog.entry_stage)]?.role, 'router');
    const profiles = fs.readdirSync(agentsDir).filter((name) => name.endsWith('.agent.md'));
    const registered = Object.keys(catalog.agents).map((id) => id + '.agent.md');
    assert.deepEqual(profiles.sort(), registered.sort());
    for (const [id, entry] of Object.entries(catalog.agents)) {
        assert.match(id, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
        assert.equal(entry.profile, `.github/agents/${id}.agent.md`);
        const profile = readProfile(entry.profile);
        assert.equal(profile.name, id);
        assert(profile.description.trim());
        assert(profile.model.trim());
        assert(Array.isArray(profile.tools) && profile.tools.length > 0);
        assert.equal(new Set(profile.tools).size, profile.tools.length);
        assert(profile.tools.every((tool) => tool.trim() && !tool.includes('*')));
        assert(['orchestrator', 'router', 'specialist'].includes(entry.role));
        if (entry.role !== 'orchestrator') {
            assert(entry.contract);
            assert(read(entry.contract).trim());
        }
    }
});

test('every profile has exactly its authorized tools; new capabilities require an explicit test change', () => {
    const shared = [
        'context-mode/ctx_batch',
        'context-mode/ctx_search',
        'context-mode/ctx_resume',
        'workflow-contract/read_workflow_context',
    ];
    const expected: Record<string, string[]> = {
        'agent-root': [
            'read_file',
            'run_subagent',
            'workflow-contract/check_workflow',
            'workflow-contract/prepare_workflow',
            'workflow-contract/record_workflow',
            'workflow-contract/resume_workflow',
            'workflow-contract/recover_local_report',
        ],
        'agent-router': ['read_file'],
        'prompt-engineer': [
            'ask_questions',
            'context-mode/ctx_execute',
            'create_file',
            'read_file',
            'run_in_terminal',
            'workflow-contract/resolve_local_context',
            'workflow-contract/prepare_local_consultation',
        ],
        'artifact-consultant': [
            'read_file',
            'workflow-contract/prepare_local_consultation',
            'workflow-contract/search_local_evidence',
            'workflow-contract/read_local_evidence',
            'workflow-contract/finalize_local_report',
            'workflow-contract/recover_local_report',
        ],
        'notebooklm-consultant': ['context-mode/ctx_execute', 'read_file', 'run_in_terminal'],
        'source-discovery': [
            'mcp-atlassian/jira_download_attachments',
            'mcp-atlassian/jira_get_issue',
            'mcp-atlassian/jira_get_issue_images',
            'mcp-atlassian/jira_search',
            'mcp-atlassian/jira_search_fields',
            'read_file',
        ],
        'lt-code-validator': [
            'context-mode/ctx_execute',
            'create_file',
            'file_search',
            'grep_search',
            'list_dir',
            'read_file',
            'run_in_terminal',
        ],
        'code-implementer': [
            'create_file',
            'file_search',
            'grep_search',
            'read_file',
            'replace_string_in_file',
            'run_in_terminal',
        ],
        'code-reviewer': ['file_search', 'grep_search', 'read_file', 'run_in_terminal'],
        'docs-engineer': ['create_file', 'read_file', 'replace_string_in_file'],
        'jira-publisher': [
            'mcp-atlassian-write/jira_create_issue',
            'mcp-atlassian-write/jira_get_create_fields',
            'mcp-atlassian-write/jira_get_issue',
            'mcp-atlassian-write/jira_get_project_issue_types',
            'mcp-atlassian-write/jira_update_issue',
            'read_file',
        ],
    };
    assert.deepEqual(Object.keys(catalog.agents).sort(), Object.keys(expected).sort());
    for (const [id, entry] of Object.entries(catalog.agents)) {
        assert.deepEqual(
            [...readProfile(entry.profile).tools].sort(),
            [
                ...expected[id]!,
                ...shared,
                ...(id === 'agent-root' ? [] : ['workflow-contract/submit_workflow_result']),
            ].sort(),
            id,
        );
    }
    assert.deepEqual(
        Object.keys(catalog.agents).filter((id) => catalog.agents[id]?.role === 'orchestrator'),
        ['agent-root'],
    );
    assert.equal(catalog.agents['agent-router']?.role, 'router');
});

test('routes dispatch only compatible specialists once and keep independent LT validation last', () => {
    for (const [id, route] of Object.entries(catalog.routes)) {
        assert(Array.isArray(route.stages), id);
        assert.equal(new Set(route.stages).size, route.stages.length, id);
        assert(['NONE', 'SUPPORT', 'TECHNICAL_LEAD', 'IMPLEMENTATION'].includes(route.workflow), id);
        if (route.workflow === 'NONE') {
            assert.deepEqual(route.stages, [], id);
            continue;
        }
        assert(route.stages.length > 0, id);
        for (const slug of [...route.stages, ...(route.after_review ?? [])]) {
            const agent = catalog.agents[executor(slug)];
            assert(agent, `Unknown destination: ${slug}`);
            assert.equal(agent.role, 'specialist');
            assert(agent.workflows?.includes(route.workflow), id);
        }
        if (route.stages.includes('discovery')) {
            assert.equal(route.stages[0], 'discovery', id);
        }
        if (id === 'LT_REVIEW') {
            assert.equal(route.workflow, 'TECHNICAL_LEAD');
            assert.deepEqual(route.stages, ['validation']);
        } else if (route.workflow === 'TECHNICAL_LEAD') {
            assert.equal(route.stages.at(-1), 'consultation', id);
            assert.deepEqual(route.after_review, ['validation'], id);
        } else if (route.workflow === 'IMPLEMENTATION') {
            const expected: Record<string, string[]> = {
                IMPLEMENTATION: ['lt-code-validator', 'code-implementer', 'code-reviewer'],
                IMPLEMENTATION_REVIEW: ['code-reviewer'],
                IMPLEMENTATION_FIX: ['code-implementer', 'code-reviewer'],
                PULL_REQUEST: ['code-implementer'],
            };
            assert.deepEqual(route.stages.map(executor), expected[id]);
        } else {
            assert(!route.stages.includes('validation'), id);
        }
    }
});

test('review policy interrupts the single root after consultation or recovery before any validation or delivery', () => {
    const policy = catalog.review_policy;
    assert(taskContracts[registry.stages.consultation!.contract]!.review);
    assert(taskContracts[registry.localStages.consultation!.contract]!.review);
    assert.deepEqual(policy, {
        delivery: { format: 'markdown', self_contained: true, return_to: 'originating_root' },
        status: 'AWAITING_USER_DECISION',
        automatic_advance: false,
        requires_explicit_user_decision: true,
        reuse_existing_result: true,
    });
    for (const agent of Object.values(catalog.agents).filter((agent) => agent.role === 'orchestrator')) {
        assert(read(agent.profile).includes(policy.status));
    }
    for (const contract of ['execution', 'continuity']) {
        assert(read('.github/skills/agent-orchestration/references/' + contract + '.md').includes(policy.status));
    }
    const terminal = read('.github/skills/notebook-terminal/SKILL.md');
    for (const command of ['prepared', 'recover-prepared']) {
        assert(
            terminal
                .split(/\r?\n/)
                .some(
                    (line) =>
                        line.startsWith('node tools/consult-notebook.ts ' + command + ' ') &&
                        line.endsWith('--receipt-yaml <handoff.id> --receipt-only --report'),
                ),
        );
    }
});

test('local consultation uses the registered, non-exportable specialist and the existing review consumers', () => {
    const stage = registry.localStages.consultation!;
    const agent = registry.agents[stage.executor]!;
    assert.equal(stage.executor, 'artifact-consultant');
    assert.deepEqual(tasks[stage.executor], ['CONSULT_ARTIFACTS']);
    assert.equal(agent.portable, undefined);
    assert.equal(readProfile(agent.profile).model, 'MAI Code 2');
    for (const consumer of ['VALIDATE_CODE', 'AUTHOR_DELIVERABLE'])
        assert(taskContracts[consumer]!.inputs!.includes(stage.contract));
    for (const id of ['selection', 'preparation']) assert.equal(registry.localStages[id]!.executor, executor(id));
});

test('every NotebookLM route refines the prompt immediately before its single consultation stage', () => {
    for (const [id, route] of Object.entries(catalog.routes)) {
        const index = route.stages.indexOf('consultation');
        if (id === 'NOTEBOOK_CATALOG') {
            assert.deepEqual(route.stages, ['selection']);
            continue;
        }
        if (index === -1) {
            assert(!route.stages.includes('preparation'), id);
            continue;
        }
        assert(index > 0, id);
        assert.equal(route.stages[index - 1], 'preparation', id);
        assert.equal(route.stages.indexOf('preparation'), route.stages.lastIndexOf('preparation'), id);
    }
    for (const delivery of Object.values(catalog.deliveries)) {
        assert(!delivery.stages.includes('preparation'));
        assert(!delivery.stages.includes('consultation'));
    }
});

test('router accepts only combinations declared by the catalog for all 75 route and delivery pairs', () => {
    const h = {
        id: 'T01-01-01',
        from: activeRoot,
        to: 'agent-router',
        task: 'CLASSIFY_INTENT',
        payload: { objective: 'teste' },
    };
    let checked = 0,
        rejected = 0;
    for (const [route_id, route] of Object.entries(catalog.routes))
        for (const [delivery_mode, delivery] of Object.entries(catalog.deliveries)) {
            const external = route.stages.includes('discovery');
            const briefing = external ? { ...h, payload: { request: 'Consultar SQUAD-125 no Jira' } } : h;
            const result = {
                status: 'READY',
                router: h.to,
                route_id,
                delivery_mode,
                scope: { sources: external ? ['Jira: SQUAD-125'] : [] },
                output_requirements: {},
                objective: 'teste',
                question: route_id === 'CLARIFY' ? 'Alvo?' : null,
            };
            const receipt = {
                id: h.id,
                agent: h.to,
                return_to: h.from,
                task: h.task,
                outcome: 'completed',
                result,
            };
            const actual = inspectExchange(briefing, receipt);
            const allowed = delivery.allowed_routes.includes(route_id);
            assert.equal(actual, allowed ? 'COMPLETE' : 'INVALID_RECEIPT', route_id + ' ' + delivery_mode);
            const { objective, delivery_mode: mode, ...fields } = result;
            const drift = { ...receipt, result: { ...fields, delivery: mode, intent: objective } };
            assert.equal(inspectExchange(briefing, drift), 'INVALID_RECEIPT');
            const observed = assessReturn(briefing, h.to, drift);
            const recoverable = allowed && mode === 'CHAT' && route.workflow !== 'IMPLEMENTATION';
            assert.deepEqual(
                observed,
                recoverable
                    ? {
                          decision: 'COMPLETE',
                          route: {
                              route_id,
                              delivery_mode,
                              workflow: route.workflow,
                              next_stage: route.stages[0] ? executor(route.stages[0]) : 'END',
                          },
                      }
                    : allowed && route.workflow === 'IMPLEMENTATION'
                      ? { decision: 'INVALID_RECEIPT', field: 'receipt.result.route_id', code: 'RESULT_ROUTE' }
                      : { decision: 'INVALID_RECEIPT', field: 'receipt.result.delivery_mode', code: 'RESULT_MODE' },
                route_id + ' ' + mode,
            );
            checked++;
            if (!allowed) rejected++;
        }
    assert.equal(checked, 75);
    assert.equal(rejected, 32);
});
test('delivery modes append only compatible specialists and terminal routes never authorize delivery', () => {
    const terminal = new Set(['CLARIFY', 'MAINTENANCE_HANDOFF', 'OUTSIDE_SCOPE', 'NOTEBOOK_CATALOG']);
    const expected: Record<string, string[]> = {
        CHAT: [],
        JIRA_DRAFT: ['docs-engineer'],
        MARKDOWN_FILE: ['docs-engineer'],
        JIRA_UPDATE: ['docs-engineer', 'jira-publisher'],
        JIRA_CREATE: ['docs-engineer', 'jira-publisher'],
    };
    assert.deepEqual(Object.keys(catalog.deliveries).sort(), Object.keys(expected).sort());
    for (const [mode, delivery] of Object.entries(catalog.deliveries)) {
        assert.deepEqual(delivery.stages.map(executor), expected[mode], mode);
        assert.equal(new Set(delivery.allowed_routes).size, delivery.allowed_routes.length, mode);
        const allowed = Object.keys(catalog.routes).filter(
            (id) => mode === 'CHAT' || (!terminal.has(id) && catalog.routes[id]?.workflow !== 'IMPLEMENTATION'),
        );
        assert.deepEqual([...delivery.allowed_routes].sort(), allowed.sort(), mode);
        for (const id of delivery.allowed_routes) {
            const route = catalog.routes[id];
            assert(route, id);
            const stages = [...route.stages, ...(route.after_review ?? []), ...delivery.stages];
            assert.equal(new Set(stages).size, stages.length, mode);
            if (route.workflow !== 'TECHNICAL_LEAD' || id === 'LT_REVIEW') assert.equal(route.after_review, undefined);
            for (const slug of delivery.stages) {
                const agent = catalog.agents[executor(slug)];
                assert(agent, slug);
                assert.equal(agent.role, 'specialist');
                assert(agent.workflows?.includes(route.workflow), slug);
            }
            if (id === 'LT_REVIEW') {
                assert.equal(route.workflow, 'TECHNICAL_LEAD');
                assert.deepEqual(route.stages, ['validation']);
            } else if (route.workflow === 'TECHNICAL_LEAD') {
                assert.equal(route.stages.at(-1), 'consultation', id);
                assert.deepEqual(route.after_review, ['validation'], id);
            }
        }
    }
});

test('synthetic routing cases cover all canonical routes and delivery modes with expected dispatch order', () => {
    const ids = new Set<string>();
    const covered = new Set<string>();
    const deliveries = new Set<string>();
    for (const scenario of scenarios.cases) {
        assert(!ids.has(scenario.id), scenario.id);
        ids.add(scenario.id);
        assert(scenario.request.trim(), scenario.id);
        assert.equal(scenario.entry, activeRoot);
        const route = catalog.routes[scenario.expected_route];
        assert(route, `Unknown expected route: ${scenario.expected_route}`);
        const delivery = catalog.deliveries[scenario.expected_delivery];
        assert(delivery, `Unknown expected delivery: ${scenario.expected_delivery}`);
        assert(delivery.allowed_routes.includes(scenario.expected_route), scenario.id);
        const consultation = route.stages.includes('consultation');
        const initial = [catalog.entry_stage, ...route.stages, ...(consultation ? [] : delivery.stages)];
        const deferred = consultation ? [...(route.after_review ?? []), ...delivery.stages] : [];
        assert.deepEqual(initial.map(executor), scenario.expected_stages, scenario.id);
        assert.deepEqual(deferred.map(executor), scenario.expected_after_review ?? [], scenario.id);
        if (consultation) assert.equal(initial.at(-1), 'consultation');
        if (
            scenario.expected_route === 'LT_REVIEW' ||
            scenario.expected_route === 'IMPLEMENTATION' ||
            scenario.previous_route?.decision === 'FOLLOW_UP'
        ) {
            assert(scenario.previous_route);
            assert.equal(scenario.previous_route.root, scenario.entry);
            assert.match(scenario.previous_route.request_id, /^prep-[a-f0-9-]{36}$/);
            assert.match(scenario.previous_route.report_sha256, /^[a-f0-9]{64}$/);
            assert.equal(scenario.previous_route.status, catalog.review_policy.status);
            assert.equal(scenario.previous_route.report_verified, true);
            assert.equal(
                scenario.previous_route.decision,
                consultation ? 'FOLLOW_UP' : scenario.expected_route === 'IMPLEMENTATION' ? 'IMPLEMENT' : 'VALIDATE',
            );
            assert(scenario.previous_route.scope);
        }
        covered.add(scenario.expected_route);
        deliveries.add(scenario.expected_delivery);
    }
    assert.deepEqual([...covered].sort(), Object.keys(catalog.routes).sort());
    assert.deepEqual([...deliveries].sort(), Object.keys(catalog.deliveries).sort());
});

function prefetchPaths(profilePath: string) {
    const { name } = readProfile(profilePath);
    const plan = prefetchPlan(name);
    const groups = read(profilePath)
        .replaceAll('\r\n', '\n')
        .split('\n## Pre-fetch\n')[1]!
        .split('\n## ')[0]!
        .split('\n### Essencial\n')[1]!
        .split('\n### Condicional\n');
    assert.equal(groups.length, 2, name);
    function paths(group: string) {
        const keys = new Set([...group.matchAll(/^- `(PF[a-z0-9]+)` — \S/gm)].map((match) => match[1]));
        return Object.keys(plan).filter((file) => Object.values(plan[file]!).some((phase) => keys.has(phase)));
    }
    return { essential: paths(groups[0]!), conditional: paths(groups[1]!) };
}

test('every agent declares essential and phase-specific instructions with existing canonical paths', () => {
    for (const [id, entry] of Object.entries(catalog.agents)) {
        const { essential, conditional } = prefetchPaths(entry.profile);
        assert(essential.includes('AGENTS.md'), id);
        assert(essential.includes('.github/skills/agent-orchestration/references/handoff.md'), id);
        assert(
            essential.some((target) => target.endsWith('/SKILL.md')),
            id,
        );
        const all = [...essential, ...conditional];
        assert.deepEqual(new Set(all), new Set(Object.keys(prefetchPlan(id))), id);
        if (entry.role === 'orchestrator') {
            assert(conditional.includes('.github/agents/catalog.yaml'), id);
            assert(conditional.includes('.github/skills/agent-orchestration/references/execution.md'), id);
            assert(conditional.includes('.github/skills/agent-orchestration/references/continuity.md'), id);
            assert(conditional.includes('.github/skills/agent-orchestration/references/delivery.md'), id);
            assert(!all.includes('.github/skills/agent-orchestration/references/routing.md'), id);
        } else if (entry.role === 'router') {
            assert.deepEqual(essential.sort(), [
                '.github/agents/catalog.yaml',
                '.github/skills/agent-orchestration/SKILL.md',
                '.github/skills/agent-orchestration/references/handoff.md',
                '.github/skills/agent-orchestration/references/routing.md',
                '.github/skills/context-mode-usage/SKILL.md',
                'AGENTS.md',
            ]);
            assert.deepEqual(conditional, [
                'docs/workflow-lifecycle.md',
                '.github/skills/agent-orchestration/references/handoff.md',
            ]);
        } else {
            assert(entry.contract && all.includes(entry.contract), id);
            assert(!all.includes('.github/agents/catalog.yaml'), id);
            const orchestration = [...new Set(all)].filter((target) =>
                target.startsWith('.github/skills/agent-orchestration/'),
            );
            assert.deepEqual(orchestration, ['.github/skills/agent-orchestration/references/handoff.md'], id);
        }
    }
    assert.equal(read('CLAUDE.md').trim(), '@AGENTS.md');
});

test('Copilot and each profile bootstrap their own phase without depending on automatic skill discovery', () => {
    const host = read('.github/copilot-instructions.md');
    const example = /```json\s+([\s\S]*?)\s+```/.exec(host)?.[1];
    assert(example);
    assert.deepEqual(JSON.parse(example), {
        commands: ['node tools/agent-context.ts agent-root PFinicio'],
        queries: ['PFinicio'],
    });
    const paths = ['AGENTS.md', '.github/skills/context-mode-usage/SKILL.md'];
    for (const [id, entry] of Object.entries(catalog.agents)) {
        const { tools } = readProfile(entry.profile);
        assert.equal(tools[0], 'context-mode/ctx_batch', id);
        assert.equal(tools.at(-1), 'read_file', id);
        const bootstrap = read(entry.profile).split('## Pre-fetch')[1]!.split('### Essencial')[0]!;
        for (const term of [
            'ctx_batch',
            ...paths,
            'node tools/agent-context.ts ' + id + ' PFinicio',
            'consulta `PFinicio`',
            'indisponibilidade técnica comprovada',
        ])
            assert(bootstrap.includes(term), id + ' ' + term);
        const { essential } = prefetchPaths(entry.profile);
        assert.deepEqual(essential.slice(0, 2), paths, id);
    }
});

test('DISCOVER can read its prerequisites from the workspace without a profile base directory', () => {
    const { essential, conditional } = prefetchPaths(catalog.agents['source-discovery']!.profile);
    assert(essential.includes('.github/skills/source-discovery/SKILL.md'));
    assert(essential.includes('.github/skills/source-discovery/references/receipt.md'));
    assert(conditional.includes('.github/skills/jira-mcp-usage/SKILL.md'));
    assert(conditional.includes('.github/skills/lt-demand-analysis/references/work-item-contract.md'));
});

test('both hosts and evidence specialists load the attachment contract without widening agent access', () => {
    const policy = catalog.evidence_policy;
    assert.deepEqual(policy.origins, ['chat', 'jira']);
    assert.deepEqual(policy.workflows, ['SUPPORT', 'TECHNICAL_LEAD']);
    assert.deepEqual(policy.modes, ['inline', 'sources']);
    assert.equal(policy.publication, 'explicit_operator_only');
    assert.equal(executor(policy.bind_at), 'prompt-engineer');
    for (const id of ['agent-root', 'source-discovery', executor(policy.bind_at), 'notebooklm-consultant']) {
        assert(prefetchPaths(catalog.agents[id]!.profile).conditional.includes(policy.contract), id);
    }
});

test('prompt authoring and consultation load only their respective instructions', () => {
    const synthesizer = catalog.agents['prompt-engineer'];
    const consultant = catalog.agents['notebooklm-consultant'];
    assert(synthesizer && consultant);
    const author = prefetchPaths(synthesizer.profile);
    const consumer = prefetchPaths(consultant.profile);
    const contract = '.github/skills/prompt-engineering-patterns/references/prompt-contract.md';
    const grounding = '.github/skills/notebook-grounding/SKILL.md';
    const engineering = '.github/skills/prompt-engineering-patterns/SKILL.md';
    const terminal = '.github/skills/notebook-terminal/SKILL.md';
    assert(author.essential.includes(contract));
    assert(author.conditional.includes(grounding));
    assert(author.conditional.includes(engineering));
    const profile = read(synthesizer.profile);
    assert(profile.indexOf('PFrefinar') < profile.indexOf('PFsintese'));
    assert(![...author.essential, ...author.conditional].includes(terminal));
    assert(consumer.essential.includes(terminal));
    assert(![...consumer.essential, ...consumer.conditional].includes(contract));
    const response = '.github/skills/notebook-grounding/references/response-contract.md';
    const evidence = '.github/skills/notebook-grounding/references/evidence-policy.md';
    for (const profile of [author, consumer]) {
        assert(profile.conditional.includes(response));
        assert(profile.conditional.includes(evidence));
        assert(!profile.essential.includes(response));
        assert(!profile.essential.includes(evidence));
    }
    assert(![...consumer.essential, ...consumer.conditional].includes(grounding));
    assert(![...consumer.essential, ...consumer.conditional].includes(engineering));
});

test('all profiles expose ordered operational sections and a numbered protocol', () => {
    const expected = [
        'Escopo e Guardrails',
        'Pre-fetch',
        'Contrato de entrada',
        'Protocolo operacional',
        'Contrato de saída',
        'Condições de parada',
        'Checklist de conclusão',
    ];
    for (const [id, entry] of Object.entries(catalog.agents)) {
        const profile = read(entry.profile).replace(/\r\n/g, '\n');
        const output = profile.split('\n## Contrato de saída\n')[1]?.split('\n## ')[0] ?? '';
        assert(profile.includes('# Responsabilidade\n'), id);
        const guardrails = profile.split('\n## Escopo e Guardrails\n')[1]?.split('\n## ')[0] ?? '';
        assert(guardrails.trim() && output.trim(), id);
        if (entry.role !== 'orchestrator') {
            assert.match(profile, /context_ref/, id);
            assert.match(agentContext(id, 'PFduravel'), /receipt[\s\S]*submit_workflow_result[\s\S]*result_ref/, id);
            assert.match(output, /handoff comum/, id);
        }
        const common = read('.github/skills/agent-orchestration/references/handoff.md');
        assert.match(common, /único bloco Markdown[\s\S]*envia somente .handoff.[\s\S]*devolve somente .receipt./);
        assert.deepEqual(
            [...profile.matchAll(/^## (.+)$/gm)].map((match) => match[1]),
            expected,
            id,
        );
        const protocol = profile.split('\n## Protocolo operacional\n')[1]?.split('\n## ')[0] ?? '';
        const steps = [...protocol.matchAll(/^(\d+)\.\s+\S/gm)].map((match) => Number(match[1]));
        assert(steps.length >= 3, id);
        assert.deepEqual(
            steps,
            steps.map((_, index) => index + 1),
            id,
        );
        if (entry.role === 'orchestrator') {
            assert(profile.includes('Router First obrigatório'), id);
            assert(profile.includes('run_subagent'), id);
        }
        const checklist = profile.split('\n## Checklist de conclusão\n')[1] ?? '';
        assert.match(checklist, /^- \[ \] \S/m, id);
    }
});

test('canonical login handoff and routing receipt preserve correlation, target and requested diagram', () => {
    const source = read('.github/skills/agent-orchestration/SKILL.md');
    const blocks = messageExamples(source);
    interface RoutingHandoff {
        id: string;
        from: string;
        to: string;
        task: string;
        payload: { request: string; output_requirements: OutputRequirements; scope: unknown };
    }
    interface RoutingReceipt {
        id: string;
        agent: string;
        return_to: string;
        task: string;
        outcome: string;
        result: {
            router: string;
            status: string;
            route_id: string;
            delivery_mode: string;
            output_requirements: OutputRequirements;
            scope: unknown;
        };
    }
    const handoff = (blocks[0] as { handoff: RoutingHandoff }).handoff;
    const receipt = (blocks[1] as { receipt: RoutingReceipt }).receipt;
    const scenario = scenarios.cases.find(({ id }) => id === 'login-sequence-diagram');
    assert(scenario);
    assert.equal(inspectExchange(handoff, receipt), 'COMPLETE');
    assert.equal(handoff.from, scenario.entry);
    assert.equal(handoff.to, executor(catalog.entry_stage));
    assert.equal(handoff.task, 'CLASSIFY_INTENT');
    assert.equal(handoff.payload.request, scenario.request);
    assert.equal(receipt.id, handoff.id);
    assert.equal(receipt.agent, handoff.to);
    assert.equal(receipt.return_to, handoff.from);
    assert.equal(receipt.task, handoff.task);
    assert.equal(receipt.outcome, 'completed');
    assert.equal(receipt.result.router, handoff.to);
    assert.equal(receipt.result.status, 'READY');
    assert.equal(receipt.result.route_id, scenario.expected_route);
    assert.equal(receipt.result.delivery_mode, scenario.expected_delivery);
    assert.deepEqual(receipt.result.scope, handoff.payload.scope);
    assert.deepEqual(handoff.payload.output_requirements, scenario.expected_output_requirements);
    assert.deepEqual(receipt.result.output_requirements, handoff.payload.output_requirements);
});
