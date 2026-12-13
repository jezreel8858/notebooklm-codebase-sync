import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { stringify } from 'yaml';
import { projectRoot } from '../src/shared/project-root.ts';
import { inspectReturn, tasks } from '../tools/agent-communication.ts';
import { diagnostic, workflowProblems, type Problem } from '../tools/workflow-diagnostics.ts';
import { workflowResult, checkWorkflow } from '../tools/workflow-mcp.ts';

const secret = 'DO_NOT_ECHO_7392';
const route = { route_id: 'LT_EXTERNAL_NOTEBOOK', delivery_mode: 'CHAT' };
const id = 'T01-02-01',
    hash = 'a'.repeat(64),
    request_id = 'prep-00000000-0000-4000-8000-000000000001';
const prepared_ref = { request_id, sha256: hash, source_receipt_id: id };
const discovery = {
    workflow: 'TECHNICAL_LEAD',
    issue_key: 'TEAM-1',
    attachment_inventory: true,
    sources: [{ type: 'JIRA', reference: 'TEAM-1' }],
};
const received = (task: string, payload: object, result: unknown, patch: object = {}) => {
    const agent = Object.entries(tasks).find(([, group]) => group.includes(task))?.[0];
    assert(agent);
    const handoff = { id, from: 'agent-root', to: agent, task, payload };
    const receipt = { id, agent, return_to: handoff.from, task, outcome: 'completed', result, ...patch };
    return { operation: 'validate_receipt', handoff, selected_agent: agent, message: stringify({ receipt }) };
};
function rejects(input: unknown, decision: string, code: Problem) {
    const actual = workflowResult(input);
    assert.equal(checkWorkflow(input), decision, code);
    assert.deepEqual(actual, { decision, ...diagnostic(code) }, code);
    assert(!JSON.stringify(actual).includes(secret));
}

test('every catalog entry has a fixed path, rule and documented action, with no orphan codes', () => {
    const source = ['workflow-mcp', 'agent-communication', 'compare-agent-evals', 'discovery-receipt', 'workflow-rules']
        .map((name) => fs.readFileSync(path.join(projectRoot, 'tools', name + '.ts'), 'utf8'))
        .join('\n');
    const contract = fs.readFileSync(
        path.join(projectRoot, '.github/skills/agent-orchestration/references/execution.md'),
        'utf8',
    );
    for (const code of Object.keys(workflowProblems) as Problem[]) {
        const detail = diagnostic(code);
        assert.equal(detail.version, 1);
        assert.match(detail.field, /^[a-z_][a-z_0-9]*(?:\[\])?(?:\.[a-z_][a-z_0-9]*(?:\[\])?)*$/);
        assert(detail.expected.trim() && detail.next_step.trim() && detail.owner);
        assert(contract.includes('`' + detail.action + '`'), detail.action);
        assert(source.includes("'" + code + "'"), code);
    }
});

test('route, stage, decision and dispatch faults have distinct safe remedies', () => {
    const op = { operation: 'validate_route', ...route };
    rejects(null, 'INVALID_INPUT', 'INPUT_SHAPE');
    rejects({ ...op, operation: secret }, 'INVALID_INPUT', 'OPERATION_UNKNOWN');
    rejects({ ...op, route_id: secret }, 'INVALID_ROUTE', 'ROUTE_UNKNOWN');
    rejects({ ...op, delivery_mode: secret }, 'INVALID_ROUTE', 'DELIVERY_UNKNOWN');
    rejects({ ...op, route_id: 'CLARIFY', delivery_mode: 'JIRA_CREATE' }, 'INVALID_ROUTE', 'DELIVERY_INCOMPATIBLE');
    const transition = { operation: 'evaluate_transition', ...route };
    rejects(transition, 'INVALID_TRANSITION', 'STAGES_REQUIRED');
    rejects({ ...transition, accepted_stages: ['agent-router', secret] }, 'INVALID_TRANSITION', 'STAGES_ORDER');
    const after = {
        ...transition,
        accepted_stages: ['agent-router', 'source-discovery', 'prompt-engineer', 'notebooklm-consultant'],
    };
    assert.deepEqual(workflowResult(after), { decision: 'AWAITING_USER_DECISION' });
    rejects({ ...after, review_decision: 'DELIVER' }, 'INVALID_TRANSITION', 'REVIEW_PREREQUISITE');
    rejects({ ...after, review_decision: secret }, 'INVALID_TRANSITION', 'REVIEW_DECISION');
    const req = { operation: 'validate_handoff', ...route, accepted_stages: ['agent-router'] };
    const { handoff } = received('DISCOVER', discovery, {});
    for (const [patch, code] of [
        [{ id: secret }, 'HANDOFF_ID'],
        [{ from: secret }, 'HANDOFF_ROOT'],
        [{ to: secret }, 'HANDOFF_AGENT'],
        [{ task: secret }, 'HANDOFF_TASK'],
        [{ payload: {} }, 'HANDOFF_PAYLOAD'],
        [{ extra: secret }, 'HANDOFF_SHAPE'],
    ] as const)
        rejects({ ...req, handoff: { ...handoff, ...patch } }, 'INVALID_HANDOFF', code);
    for (const [patch, code] of [
        [{ attachment_inventory: false }, 'HANDOFF_INVENTORY'],
        [{ issue_key: null }, 'HANDOFF_KEY'],
        [{ sources: [] }, 'HANDOFF_SOURCES'],
        [{ route_id: secret }, 'HANDOFF_ROUTE'],
        [{ workflow: secret }, 'HANDOFF_WORKFLOW'],
        [{ delivery_mode: secret }, 'HANDOFF_DELIVERY'],
    ] as const)
        rejects({ ...req, handoff: { ...handoff, payload: { ...discovery, ...patch } } }, 'INVALID_HANDOFF', code);
    assert.deepEqual(workflowResult({ ...req, handoff }), { decision: 'HANDOFF' });
    const implement = { ...req, route_id: 'IMPLEMENTATION', accepted_stages: ['agent-router', 'lt-code-validator'] };
    const dispatch = (patch: object) => ({
        ...implement,
        handoff: received('IMPLEMENT', { plan_sha256: hash, ...patch }, {}).handoff,
    });
    rejects(dispatch({}), 'INVALID_HANDOFF', 'IMPLEMENT_AUTHORIZATION');
    assert.equal(diagnostic('IMPLEMENT_AUTHORIZATION').action, 'REQUEST_DECISION');
    rejects(dispatch({ baseline_status: 'REVALIDATION_REQUIRED' }), 'STOP', 'BASELINE_STALE');
});

test('a rejected return identifies the field per task, without authorizing a second execution', () => {
    const plan = { plan_sha256: hash, revision_sha256: hash };
    const repo = {
        repository: 'https://example.invalid/repo',
        branch: 'topic',
        base: 'main',
        head: hash,
        baseline: 'b'.repeat(64),
        paths: ['file'],
    };
    const cases: [string, object, object, Problem][] = [
        ['CLASSIFY_INTENT', { request: secret }, { router: 'agent-router', status: 'UNKNOWN' }, 'ROUTER_STATUS'],
        ['DISCOVER', discovery, { workflow: discovery.workflow, status: 'PARTIAL' }, 'RECEIPT_OBJECTIVE'],
        ['REFINE_PROMPT', { objective: secret }, { status: 'READY' }, 'SELECTION_REQUIRED'],
        ['RECOVER_PREPARATION', { prepared_ref }, { status: 'READY', source_selection: {} }, 'SELECTION_CATALOG'],
        ['SELECT_CONTEXT', { objective: secret }, { status: 'CATALOG_READY' }, 'CATALOG_DIGEST'],
        ['CONSULT', { prepared_ref }, { request_id, status: 'OK' }, 'CONSULT_REVIEW'],
        ['RECOVER_CONSULTATION', { prepared_ref }, { request_id: secret }, 'RESULT_REQUEST'],
        ['VALIDATE_CODE', { request_id }, { request_id, baseline: 'version' }, 'VALIDATION_EVIDENCE'],
        [
            'IMPLEMENT',
            { ...plan, implementation_authorized: true, unchanged: true },
            { ...plan, status: 'IMPLEMENTED' },
            'IMPLEMENT_REPOS',
        ],
        [
            'FIX_IMPLEMENTATION',
            { ...plan, implementation_authorized: true, unchanged: true },
            plan,
            'IMPLEMENT_REVISION',
        ],
        [
            'REVIEW_IMPLEMENTATION',
            { ...plan, repositories: [repo] },
            { ...plan, repositories: [repo], status: 'REVIEWED' },
            'REVIEW_FINDINGS',
        ],
        ['PUBLISH_PR', { ...plan, repositories: [repo] }, plan, 'PR_AUTHORIZATION'],
        ['RECONCILE_PR', { ...plan, repositories: [repo] }, { ...plan, status: 'PR_VERIFIED' }, 'PR_RESULTS'],
        [
            'AUTHOR_DELIVERABLE',
            { delivery_mode: 'JIRA_DRAFT' },
            { delivery_mode: 'JIRA_DRAFT', status: 'DRAFT_READY', title: secret },
            'DOCUMENT_DRAFT',
        ],
        ['PREPARE', { operation: 'UPDATE' }, { operation: 'CREATE' }, 'PUBLICATION_OPERATION'],
        [
            'APPLY',
            { operation: 'UPDATE', target: 'TEAM-1' },
            { operation: 'UPDATE', target: secret },
            'PUBLICATION_TARGET',
        ],
        [
            'RECONCILE_PUBLICATION',
            { operation: 'UPDATE', target: 'TEAM-1' },
            { operation: 'UPDATE', target: 'TEAM-1', status: 'VERIFIED' },
            'HANDOFF_PREVIEW',
        ],
    ];
    assert.deepEqual(new Set(cases.map(([task]) => task)), new Set(Object.values(tasks).flat()));
    for (const [task, payload, result, code] of cases)
        rejects(received(task, payload, result), 'INVALID_RECEIPT', code);
    const uncertain = received(
        'APPLY',
        { operation: 'UPDATE' },
        { status: 'UNVERIFIED_EFFECT' },
        { outcome: 'pending' },
    );
    assert.deepEqual(workflowResult(uncertain), { decision: 'RECONCILE_ONLY' });
    const blocked = received('DISCOVER', discovery, null, {
        outcome: 'blocked',
        diagnostic: { code: secret, observed: secret, next_step: secret },
    });
    rejects(blocked, 'STOP', 'STAGE_BLOCKED');
    assert.equal(diagnostic('DISCOVERY_STATUS').action, 'REQUEST_CORRECTION');
    assert.match(diagnostic('DISCOVERY_STATUS').expected, /COMPLETE_FOR_SCOPE/);
});

test('only a complete corrected return clears rejection, and a repeated stop remains a duplicate', () => {
    const original = received('SELECT_CONTEXT', { objective: secret }, { status: 'UNKNOWN', catalog_sha256: hash });
    rejects(original, 'INVALID_RECEIPT', 'CATALOG_STATUS');
    const message = original.message.replace('status: UNKNOWN', 'status: CATALOG_READY');
    rejects({ ...original, message: message.replace(hash, secret) }, 'INVALID_RECEIPT', 'CATALOG_DIGEST');
    assert.deepEqual(workflowResult({ ...original, message }), { decision: 'COMPLETE' });
    rejects({ ...original, message, selected_agent: secret }, 'INVALID_RECEIPT', 'SELECTED_AGENT');
    rejects(
        { ...original, message: 'receipt:\n  bad: [', selected_agent: secret },
        'INVALID_RECEIPT',
        'SELECTED_AGENT',
    );
    const { handoff } = original;
    const blocked = {
        id,
        agent: handoff.to,
        return_to: handoff.from,
        task: handoff.task,
        outcome: 'blocked',
        result: null,
        diagnostic: { code: secret, observed: secret, next_step: secret },
    };
    const accepted = new Map([[id, blocked]]);
    assert.equal(inspectReturn(handoff, handoff.to, blocked, accepted), 'DUPLICATE');
    assert.equal(inspectReturn(handoff, handoff.to, { ...blocked, outcome: 'failed' }, accepted), 'INVALID_RECEIPT');
});

test('stdio exposes versioned errors to structured and text-only clients without copying input', () => {
    const call = (args: unknown) => ({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'check_workflow', arguments: args },
    });
    const observation = received('DISCOVER', discovery, { status: 'PARTIAL' }, { id: secret });
    const input = [
        '{',
        JSON.stringify({ jsonrpc: '1.0', id: 8, method: secret }),
        JSON.stringify({ jsonrpc: '2.0', id: 9, method: secret }),
        JSON.stringify(call(null)),
        'x'.repeat(256 * 1024 + 1),
        JSON.stringify(call(observation)),
        JSON.stringify(call({ ...observation, message: 'receipt:\n  a: [' + secret })),
        JSON.stringify(call({ ...route, operation: 'validate_route' })),
    ];
    const run = spawnSync(process.execPath, [path.join(projectRoot, 'tools/workflow-mcp.ts')], {
        encoding: 'utf8',
        input: input.join('\n') + '\n',
        timeout: 15000,
        windowsHide: true,
    });
    assert.equal(run.status, 0, run.stderr);
    assert(!run.stdout.includes(secret));
    const replies = run.stdout
        .trim()
        .split(/\r?\n/)
        .map(
            (line) =>
                JSON.parse(line) as {
                    error: { data: unknown };
                    result: { isError: boolean; content: { text: string }[]; structuredContent: unknown };
                },
        );
    assert.equal(replies.length, input.length);
    for (const [index, code] of (
        ['RPC_PARSE', 'RPC_REQUEST', 'RPC_METHOD', 'RPC_PARAMS', 'RPC_SIZE'] as const
    ).entries())
        assert.deepEqual(replies[index]?.error.data, diagnostic(code));
    for (const [index, code] of (['RECEIPT_ID', 'MESSAGE_YAML'] as const).entries()) {
        const { result } = replies[5 + index]!;
        assert.equal(result.isError, true);
        assert.equal(result.content[0]?.text, 'INVALID_RECEIPT');
        assert.deepEqual(JSON.parse(result.content[1]!.text), diagnostic(code));
        assert.deepEqual(result.structuredContent, { decision: 'INVALID_RECEIPT', ...diagnostic(code) });
    }
    assert.deepEqual(replies.at(-1)?.result.structuredContent, { decision: 'ROUTE' });
});
