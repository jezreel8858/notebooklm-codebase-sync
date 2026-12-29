import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { parse, stringify } from 'yaml';
import { projectRoot } from '../src/shared/project-root.ts';
import { createWorkflowDb, withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import { historyAction, historySchema } from '../tools/workflow-history.ts';
import { workflowResult, workflowServer } from '../tools/workflow-mcp.ts';

const request = 'private-test-only-text';
const prepared_ref = {
    request_id: 'prep-00000000-0000-4000-8000-000000000001',
    source_receipt_id: 'T01-02-01',
    sha256: 'a'.repeat(64),
};
const report = {
    format: 'markdown',
    self_contained: true,
    bytes: 100,
    sha256: 'b'.repeat(64),
    path: '.pipeline-runtime/consultations/reports/' + prepared_ref.request_id + '.md',
};
const checkpoint = [prepared_ref.request_id, prepared_ref.source_receipt_id, prepared_ref.sha256, report.sha256].join(
    ':',
);

function observation(id: string, to: string, task: string, payload: object, result: object, outcome = 'completed') {
    return {
        handoff: { id, from: 'agent-root', to, task, payload },
        selected_agent: to,
        message: stringify(
            {
                receipt: {
                    id,
                    agent: to,
                    return_to: 'agent-root',
                    task,
                    outcome,
                    result,
                    ...(outcome === 'blocked' && {
                        diagnostic: { code: 'MISSING_INPUT', observed: 'draft_path', next_step: 'resume' },
                    }),
                },
            },
            { lineWidth: 0 },
        ),
    };
}
const classification = observation(
    'T01-01-01',
    'agent-router',
    'CLASSIFY_INTENT',
    { request },
    {
        router: 'agent-router',
        status: 'READY',
        route_id: 'SUPPORT_NOTEBOOK',
        delivery_mode: 'CHAT',
        objective: request,
        scope: { sources: [] },
        output_requirements: { format: 'markdown' },
    },
);
const preparation = observation(
    'T01-02-01',
    'prompt-engineer',
    'REFINE_PROMPT',
    { route_id: 'SUPPORT_NOTEBOOK' },
    {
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
    },
);
const answer = {
    status: 'OK',
    transport_status: 'OK',
    request_id: prepared_ref.request_id,
    review: {
        status: 'AWAITING_USER_DECISION',
        return_to: 'agent-root',
        released_stages: [],
        investigation: { id: prepared_ref.request_id, round: 1, parent_request_id: null },
        request_id: prepared_ref.request_id,
        report,
        checkpoint,
    },
};

function setup(t: TestContext) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-history-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const list = () =>
        (
            workflowServer(root)(JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 1 })) as {
                result: { tools: { name: string }[] };
            }
        ).result.tools.map((t) => t.name);
    assert.deepEqual(list(), ['check_workflow']);
    const disabled = workflowServer(root);
    createWorkflowDb(root, (db) => db.exec(historySchema));
    assert.deepEqual(list(), [
        'check_workflow',
        'record_workflow',
        'resume_workflow',
        'resolve_local_context',
        'prepare_local_consultation',
        'search_local_evidence',
        'read_local_evidence',
        'finalize_local_report',
        'recover_local_report',
        'prepare_workflow',
        'read_workflow_context',
        'submit_workflow_result',
    ]);
    // New handler per call models an IDE restart. No session memory is needed.
    function call(name: string, args: object) {
        const response = workflowServer(root)(
            JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', id: 1, params: { name, arguments: args } }),
        ) as {
            result: {
                structuredContent: { decision: string; history_error?: string; history: Record<string, unknown> };
                content: { text: string }[];
            };
        };
        assert(!JSON.stringify(response).includes(request));
        const result = response.result.structuredContent;
        assert.equal(result.decision, response.result.content[0]!.text);
        return result;
    }
    const envelope = call('check_workflow', { operation: 'validate_handoff', handoff: classification.handoff }).history;
    const workflow_id = envelope.workflow_id;
    assert.equal(envelope.revision, 0);
    const record = (revision: number, data: object) => call('record_workflow', { workflow_id, revision, ...data });
    const resume = () => call('resume_workflow', { workflow_id });
    return { root, call, record, resume, workflow_id, disabled };
}

test('MCP exposes history only on the active server and preserves error details for text clients', (t) => {
    const { root, disabled, workflow_id } = setup(t);
    const enabled = workflowServer(root);
    const rpc = (name: unknown, args: object) =>
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    for (const reply of [
        disabled(rpc('resume_workflow', { workflow_id })),
        enabled(rpc('unknown_tool', {})),
        enabled(rpc(null, {})),
    ]) {
        assert(reply && 'error' in reply);
        assert.equal(reply.error.code, -32602);
        assert.equal(reply.error.data.code, 'RPC_PARAMS');
    }
    const router = rpc('check_workflow', { operation: 'validate_handoff', handoff: classification.handoff });
    const legacy = disabled(router);
    assert(legacy && 'result' in legacy);
    assert.deepEqual(legacy.result, {
        content: [{ type: 'text', text: 'HANDOFF' }],
        structuredContent: { decision: 'HANDOFF' },
        isError: false,
    });
    const missing = enabled(rpc('resume_workflow', { workflow_id }));
    assert(missing && 'result' in missing);
    assert.deepEqual(missing.result, {
        content: [
            { type: 'text', text: 'INVALID_HISTORY' },
            { type: 'text', text: JSON.stringify({ history_error: 'HISTORY_NOT_FOUND' }) },
        ],
        structuredContent: { decision: 'INVALID_HISTORY', history_error: 'HISTORY_NOT_FOUND' },
        isError: true,
    });
});

test('SQLite history stores only correlated projections, is append-only and resumes by exact ID', (t) => {
    const { root, call, record, resume } = setup(t);
    assert.equal(call('check_workflow', { operation: 'validate_receipt', ...classification }).decision, 'COMPLETE');
    assert.equal(resume().history_error, 'HISTORY_NOT_FOUND');
    assert.equal(call('resume_workflow', { workflow_id: '../' }).history_error, 'HISTORY_ID');
    assert.equal(record(0, { ...classification, selected_agent: 'prompt-engineer' }).decision, 'INVALID_RECEIPT');
    assert.equal(record(0, { ...classification, accepted_stages: ['agent-router'] }).history_error, 'HISTORY_INPUT');
    assert.equal(resume().history_error, 'HISTORY_NOT_FOUND');
    const first = record(0, classification);
    assert.equal(first.decision, 'COMPLETE');
    assert.deepEqual(record(0, classification), first);
    assert.deepEqual(resume().history, first.history);
    assert.equal(first.history.status, 'prompt-engineer');
    assert.equal(
        record(0, { ...classification, message: classification.message.replace(request, 'other') }).history_error,
        'HISTORY_CONFLICT',
    );
    assert.equal(record(0, preparation).history_error, 'HISTORY_REVISION');
    assert.equal(
        record(1, observation('T01-03-01', 'notebooklm-consultant', 'CONSULT', { prepared_ref }, answer)).decision,
        'INVALID_HISTORY',
    );
    assert.deepEqual(resume().history.accepted_stages, ['agent-router']);
    assert.equal(record(1, preparation).decision, 'COMPLETE');
    assert.deepEqual(resume().history.prepared_ref, prepared_ref);
    assert.equal(record(0, classification).decision, 'INVALID_HISTORY');
    assert.equal(record(2, { ...classification, gaps_resolved: true }).decision, 'INVALID_HISTORY');
    withWorkflowDb(root, (db) => {
        assert.equal(db.prepare('SELECT count(*) n FROM workflow_steps').get()?.n, 2);
        assert.equal(db.prepare('SELECT count(*) n FROM agent_receipts').get()?.n, 2);
    });
    for (const file of fs.readdirSync(path.join(root, '.pipeline-runtime')).filter((f) => f.includes('.db')))
        assert(!fs.readFileSync(path.join(root, '.pipeline-runtime', file)).includes(request));
});

test('a blocked refinement keeps bounded references for local recovery without approving an attempt', (t) => {
    const { record, resume } = setup(t);
    record(0, classification);
    const hints = {
        request_id: prepared_ref.request_id,
        evidence_sha256: '1'.repeat(64),
        notebook_id: '11111111-2222-4333-8444-555555555555',
        source_selection: { catalog_sha256: '2'.repeat(64), method: 'ask_questions', groups: [7, 13] },
    };
    const failure = observation(
        'T01-02-01',
        'prompt-engineer',
        'REFINE_PROMPT',
        { route_id: 'SUPPORT_NOTEBOOK' },
        {
            ...hints,
            status: 'BLOCKED',
            draft_path: request,
            source_selection: { ...hints.source_selection, title: request },
        },
        'blocked',
    );
    assert.equal(record(1, failure).decision, 'STOP');
    const state = resume().history;
    assert.deepEqual(state.pending_preparation, hints);
    assert.deepEqual(state.accepted_stages, ['agent-router']);
    assert.equal(state.prepared_ref, undefined);
});

test('an incomplete or untrusted selection never promotes more than the validated allocation', (t) => {
    const { record, resume } = setup(t);
    assert.equal(record(0, classification).decision, 'COMPLETE');
    const allocation = { request_id: prepared_ref.request_id, evidence_sha256: '1'.repeat(64) };
    const choice = {
        ...allocation,
        notebook_id: '11111111-2222-4333-8444-555555555555',
        source_selection: { catalog_sha256: '2'.repeat(64), method: 'unknown', groups: [1] },
    };
    const invalid = { ...allocation, evidence_sha256: 'invalid' };
    for (const [index, hints] of [invalid, allocation, choice].entries()) {
        const failure = observation(
            'T01-02-0' + (index + 1),
            'prompt-engineer',
            'REFINE_PROMPT',
            { route_id: 'SUPPORT_NOTEBOOK' },
            { ...hints, status: 'BLOCKED' },
            'blocked',
        );
        assert.equal(record(index + 1, failure).decision, 'STOP');
        assert.deepEqual(resume().history.pending_preparation, index === 0 ? undefined : allocation);
    }
    assert.deepEqual(resume().history.accepted_stages, ['agent-router']);
});

test('a storage failure in legacy history stays distinct from a missing workflow', (t) => {
    const { root, workflow_id } = setup(t);
    fs.unlinkSync(path.join(root, '.pipeline-runtime', 'workflow.active'));
    const result = historyAction(root, 'resume_workflow', { workflow_id }, workflowResult);
    assert.deepEqual(result, { decision: 'INVALID_HISTORY', history_error: 'HISTORY_UNAVAILABLE' });
});

test('a gap assessment can accept exactly the previously recorded discovery without a second dispatch', (t) => {
    const { record, resume } = setup(t);
    const contract = fs.readFileSync(
        path.join(projectRoot, '.github/skills/source-discovery/references/receipt.md'),
        'utf8',
    );
    const [sent, returned] = [...contract.matchAll(/^```yaml\r?\n((?:handoff|receipt):[\s\S]*?)\r?\n```\r?$/gm)];
    const { handoff } = parse(sent![1]!);
    const observed = { handoff, selected_agent: handoff.to, message: returned![1] };
    const route = {
        ...classification,
        message: classification.message.replace('SUPPORT_NOTEBOOK', 'LT_EXTERNAL_NOTEBOOK'),
    };
    assert.equal(record(0, route).history.status, 'source-discovery');
    const pending = record(1, observed);
    assert.equal(pending.history.status, 'CHECK_GAPS');
    assert.deepEqual(record(1, observed), pending);
    const accept = { ...observed, gaps_resolved: true };
    assert.equal(record(2, { ...accept, message: observed.message + '\n' }).decision, 'INVALID_HISTORY');
    const accepted = record(2, accept);
    assert.equal(accepted.history.status, 'prompt-engineer');
    assert.deepEqual(accepted.history.accepted_stages, ['agent-router', 'source-discovery']);
    assert.deepEqual(record(2, accept), accepted);
    assert.equal(resume().history.revision, 3);
});

test('uncertain consultation keeps its reference and requires recovery before the G11 decision', (t) => {
    const { record, resume } = setup(t);
    record(0, classification);
    record(1, preparation);
    const pending = { status: 'PENDENTE', request_id: prepared_ref.request_id };
    const uncertain = observation(
        'T01-03-01',
        'notebooklm-consultant',
        'CONSULT',
        { prepared_ref },
        pending,
        'pending',
    );
    assert.equal(record(2, uncertain).decision, 'RECOVER_ONLY');
    assert.equal(resume().history.status, 'RECOVER_ONLY');
    assert.equal(
        record(3, observation('T01-03-02', 'notebooklm-consultant', 'CONSULT', { prepared_ref }, answer)).decision,
        'INVALID_HISTORY',
    );
    const recover = observation('T01-03-02', 'notebooklm-consultant', 'RECOVER_CONSULTATION', { prepared_ref }, answer);
    assert.equal(record(3, recover).decision, 'AWAITING_USER_DECISION');
    assert.equal(resume().history.checkpoint, checkpoint);
    assert.equal(
        record(4, { review_decision: 'DELIVER', checkpoint: checkpoint + '0' }).history_error,
        'HISTORY_CHECKPOINT',
    );
    assert.equal(record(4, { review_decision: 'VALIDATE', checkpoint }).decision, 'INVALID_HISTORY');
    assert.equal(resume().history.status, 'AWAITING_USER_DECISION');
    const close = { review_decision: 'CLOSE', checkpoint };
    const last = record(4, close);
    assert.equal(last.history.status, 'END');
    assert.equal(last.history.revision, 5);
    assert.deepEqual(record(4, close), last);
    assert.equal(record(5, { review_decision: 'DELIVER', checkpoint }).decision, 'INVALID_HISTORY');
    assert.equal(resume().history.review_decision, 'CLOSE');
});

test('legacy LT delivery requires the validated stage and the same human checkpoint', (t) => {
    const { record, resume } = setup(t);
    const route_id = 'LT_NOTEBOOK';
    const route = {
        ...classification,
        message: classification.message.replace('SUPPORT_NOTEBOOK', route_id).replace('CHAT', 'JIRA_DRAFT'),
    };
    const ready = {
        ...preparation,
        handoff: { ...preparation.handoff, payload: { route_id } },
        message: preparation.message.replace('SUPPORT_NOTEBOOK', route_id).replace('SUPPORT', 'TECHNICAL_LEAD'),
    };
    assert.equal(record(0, route).decision, 'COMPLETE');
    assert.equal(record(1, ready).decision, 'COMPLETE');
    const consult = observation('T01-03-01', 'notebooklm-consultant', 'CONSULT', { prepared_ref }, answer);
    assert.equal(record(2, consult).decision, 'AWAITING_USER_DECISION');
    const deliver = { checkpoint, review_decision: 'DELIVER' };
    assert.equal(record(3, deliver).decision, 'INVALID_HISTORY');
    assert.equal(record(3, { checkpoint, review_decision: 'VALIDATE' }).history.status, 'lt-code-validator');
    assert.equal(record(4, deliver).decision, 'INVALID_HISTORY');
    const validation = observation(
        'T01-04-01',
        'lt-code-validator',
        'VALIDATE_CODE',
        { checkpoint },
        {
            request_id: prepared_ref.request_id,
            baseline: 'synthetic revision',
            local_evidence: ['example.ts'],
            validation_status: 'COMPLETE',
            readiness: 'READY_FOR_LT_REVIEW',
        },
    );
    assert.equal(record(4, validation).history.status, 'END');
    assert.equal(record(5, deliver).history.status, 'docs-engineer');
    assert.equal(resume().history.review_decision, 'DELIVER');
});
