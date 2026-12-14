import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import { isRecord } from '../src/shared/validation.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import { initializeWorkflowDb } from '../tools/workflow-storage.ts';
import { lifecycleAction } from '../tools/workflow-lifecycle.ts';
import { workflowResult } from '../tools/workflow-mcp.ts';

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
    assert.ok(isRecord(value));
    return value;
}

function fixture(t: TestContext) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-adversarial-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    initializeWorkflowDb(root);
    const call = (name: string, input: Fields) => lifecycleAction(root, name, input, workflowResult);
    function complete(prepared: Fields, result: Fields | null, outcome = 'completed') {
        const history = fields(prepared.history);
        const dispatch = fields(prepared.dispatch);
        const ref = fields(dispatch.context_ref);
        const receipt = {
            id: ref.handoff_id,
            agent: dispatch.agent,
            return_to: 'agent-root',
            task: dispatch.task,
            outcome,
            result,
            ...(outcome === 'failed' && {
                diagnostic: {
                    code: 'TIMEOUT',
                    observed: 'request sent; response not observed',
                    next_step: 'reconcile',
                },
            }),
        };
        const saved = call('submit_workflow_result', {
            workflow_id: history.workflow_id,
            handoff_id: ref.handoff_id,
            receipt,
        });
        assert.equal(saved.decision, 'RESULT_STORED', JSON.stringify(saved));
        return call('record_workflow', {
            workflow_id: history.workflow_id,
            revision: history.revision,
            selected_agent: dispatch.agent,
            result_ref: saved.result_ref,
        });
    }
    function next(previous: Fields, payload: Fields = {}, resolution?: string) {
        const history = fields(previous.history);
        return call('prepare_workflow', {
            operation: 'next',
            workflow_id: history.workflow_id,
            revision: history.revision,
            payload,
            ...(resolution && { resolution }),
        });
    }
    function routed(route: string, delivery: string, scope: Fields = { sources: [] }) {
        const started = call('prepare_workflow', {
            operation: 'start',
            start_key: randomUUID(),
            payload: { request: 'Investigue ABC-1 no escopo informado.', scope },
        });
        assert.equal(started.decision, 'PREPARED', JSON.stringify(started));
        const result = complete(started, {
            router: 'agent-router',
            status: 'READY',
            route_id: route,
            delivery_mode: delivery,
            objective: 'Investigar ABC-1.',
            scope,
            output_requirements: { format: 'markdown' },
        });
        assert.equal(result.decision, 'COMPLETE', JSON.stringify(result));
        return result;
    }
    return { root, call, complete, next, routed };
}

test('a source discovery reservation cannot broaden the persisted routing sources', (t) => {
    const f = fixture(t);
    const sources = [{ type: 'JIRA', reference: 'ABC-1' }];
    const router = f.routed('SUPPORT_EXTERNAL_NOTEBOOK', 'CHAT', { issue_key: 'ABC-1', sources });
    const result = f.next(router, { sources: [...sources, { type: 'JIRA', reference: 'SECRET-9' }] });
    assert.equal(result.decision, 'INVALID_WORKFLOW', JSON.stringify(result));
    assert.equal(result.can_dispatch, false);
});

test('next cannot erase a persisted scope through a nonobject override', (t) => {
    const f = fixture(t);
    const router = f.routed('SUPPORT_NOTEBOOK', 'CHAT', { repositories: ['allowed-repository'], sources: [] });
    const result = f.next(router, { scope: null });
    assert.equal(result.decision, 'INVALID_WORKFLOW', JSON.stringify(result));
    assert.equal(result.can_dispatch, false);
});

test('an unanswered notebook selection cannot reserve another preparation with empty inputs', (t) => {
    const f = fixture(t);
    const router = f.routed('SUPPORT_NOTEBOOK', 'CHAT');
    const preparing = f.next(router);
    assert.equal(preparing.decision, 'PREPARED', JSON.stringify(preparing));
    const waiting = f.complete(
        preparing,
        {
            status: 'NEEDS_SELECTION',
            selection_type: 'notebook',
            catalog_sha256: 'a'.repeat(64),
            question: 'Qual notebook deve ser consultado?',
            options: ['Notebook A', 'Notebook B'],
        },
        'pending',
    );
    assert.equal(waiting.decision, 'WAIT_FOR_ANSWER', JSON.stringify(waiting));
    const repeated = f.next(waiting);
    assert.equal(repeated.can_dispatch, false, JSON.stringify(repeated));
    const withoutAnswer = f.next(waiting, {}, 'A escolha foi respondida.');
    assert.equal(withoutAnswer.can_dispatch, false, JSON.stringify(withoutAnswer));
    const answer = { user_answer: 'Notebook A', catalog_sha256: 'a'.repeat(64) };
    const resumed = f.next(waiting, answer, 'O usuário escolheu Notebook A.');
    assert.equal(resumed.can_dispatch, true, JSON.stringify(resumed));
    const packet = f.call('read_workflow_context', fields(fields(resumed.dispatch).context_ref));
    const payload = fields(fields(fields(packet.context).handoff).payload);
    assert.equal(payload.user_answer, answer.user_answer);
    assert.equal(payload.catalog_sha256, answer.catalog_sha256);
});

const item = { project: 'ABC', type: 'Task', summary: 'Approved fixture', description: 'Approved description' };
const preview = {
    operation: 'CREATE',
    target: 'ABC',
    fields: [item],
    baseline: { project: 'ABC', types: ['Task'] },
};

function publication(t: TestContext) {
    const f = fixture(t);
    const router = f.routed('DIRECT', 'JIRA_CREATE');
    const docs = f.next(router);
    assert.equal(docs.decision, 'PREPARED', JSON.stringify(docs));
    const drafted = f.complete(docs, { status: 'DRAFT_READY', delivery_mode: 'JIRA_CREATE', items: [item] });
    assert.equal(drafted.decision, 'COMPLETE', JSON.stringify(drafted));
    const preparation = f.next(drafted, { operation: 'CREATE', target: 'ABC', fields: [item] });
    assert.equal(preparation.decision, 'PREPARED', JSON.stringify(preparation));
    const prepared = f.complete(preparation, { status: 'PREVIEW_READY', ...preview }, 'pending');
    assert.equal(prepared.decision, 'WAIT_FOR_AUTHORIZATION', JSON.stringify(prepared));
    return { ...f, prepared };
}

test('Jira APPLY must use the exact stored PREPARE target and preview', (t) => {
    const f = publication(t);
    const changed = {
        ...preview,
        target: 'OTHER',
        fields: [{ ...item, project: 'OTHER' }],
        baseline: { project: 'OTHER', types: ['Task'] },
    };
    const result = f.next(
        f.prepared,
        { ...changed, preview: changed, authorized: true },
        'User approved the displayed ABC preview.',
    );
    assert.equal(result.decision, 'INVALID_WORKFLOW', JSON.stringify(result));
    assert.equal(result.can_dispatch, false);
});

test('a failed Jira APPLY only permits read-only reconciliation of its original preview', (t) => {
    const f = publication(t);
    const apply = f.next(
        f.prepared,
        { ...preview, preview, authorized: true },
        'User approved the displayed ABC preview.',
    );
    assert.equal(apply.decision, 'PREPARED', JSON.stringify(apply));
    const failed = f.complete(apply, null, 'failed');
    const history = fields(failed.history);
    assert.equal(history.status, 'RECONCILE_ONLY', JSON.stringify(failed));
    const repeat = f.call('prepare_workflow', {
        operation: 'next',
        workflow_id: history.workflow_id,
        revision: history.revision,
        task: 'APPLY',
        payload: { ...preview, preview, authorized: true },
        resolution: 'Try again after timeout.',
    });
    assert.equal(repeat.can_dispatch, false, JSON.stringify(repeat));
    const recovery = f.next(failed);
    assert.equal(recovery.decision, 'PREPARED', JSON.stringify(recovery));
    const dispatch = fields(recovery.dispatch);
    assert.equal(dispatch.task, 'RECONCILE_PUBLICATION');
    const packet = f.call('read_workflow_context', fields(dispatch.context_ref));
    const payload = fields(fields(fields(packet.context).handoff).payload);
    assert.equal(payload.target, 'ABC');
    assert.deepEqual(payload.preview, preview);
});

test('changing an authorization guard invalidates the live contract and changes the restarted fingerprint', async (t) => {
    const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-contract-review-'));
    t.after(() => fs.rmSync(isolated, { recursive: true, force: true }));
    const moduleFile = 'tools/workflow-contract-version.ts';
    const code = fs.readFileSync(path.join(projectRoot, moduleFile), 'utf8');
    const manifest = code.match(/const files = \[([\s\S]*?)\];/);
    assert.ok(manifest?.[1]);
    const dependencies = [...manifest[1].matchAll(/'([^']+)'/g)].map((match) => match[1]!);
    for (const file of new Set([...dependencies, moduleFile, 'src/shared/project-root.ts', 'tools/workflow-mcp.ts'])) {
        const destination = path.join(isolated, file);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.copyFileSync(path.join(projectRoot, file), destination);
    }
    const url = pathToFileURL(path.join(isolated, moduleFile)).href;
    const verifier = (await import(url)) as { workflowContractHash(): string };
    const original = verifier.workflowContractHash();
    const policy = path.join(isolated, 'tools/workflow-mcp.ts');
    const previous = fs.readFileSync(policy, 'utf8');
    assert.ok(previous.includes('p.pr_authorized !== true'));
    fs.writeFileSync(policy, previous.replace('p.pr_authorized !== true', 'false'));
    assert.throws(() => verifier.workflowContractHash(), /WORKFLOW_CONTRACT_CHANGED/);
    const restarted = (await import(url + '?restart=1')) as { workflowContractHash(): string };
    assert.notEqual(restarted.workflowContractHash(), original);
});
