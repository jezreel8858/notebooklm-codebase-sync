import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import { withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import { isRecord } from '../src/shared/validation.ts';
import { initializeWorkflowDb } from '../tools/workflow-storage.ts';
import { workflowServer } from '../tools/workflow-mcp.ts';

type Fields = Record<string, unknown>;
const request = 'private-synthetic-intake-7e54';
const fields = (value: unknown): Fields => {
    assert(isRecord(value), JSON.stringify(value));
    return value;
};
const history = (value: Fields) => fields(value.history);
const ref = (value: Fields) => fields(fields(value.dispatch).context_ref);
const ready = (overrides: Fields = {}) => ({
    router: 'agent-router',
    status: 'READY',
    route_id: 'SUPPORT_NOTEBOOK',
    delivery_mode: 'CHAT',
    objective: 'Investigar o fluxo sintético.',
    scope: { sources: [] },
    output_requirements: { format: 'markdown' },
    ...overrides,
});
function receipt(prepared: Fields, result: Fields | null = ready(), outcome = 'completed') {
    const dispatch = fields(prepared.dispatch);
    return {
        id: ref(prepared).handoff_id,
        agent: dispatch.agent,
        return_to: 'agent-root',
        task: dispatch.task,
        outcome,
        result,
        ...(outcome === 'blocked' && {
            diagnostic: { code: 'MISSING_INPUT', observed: 'Contexto ausente.', next_step: 'clarify' },
        }),
    };
}
const rpc = (name: string, args: Fields) =>
    JSON.stringify({
        jsonrpc: '2.0',
        method: 'tools/call',
        id: 1,
        params: { name, arguments: args },
    });
function invoke(server: ReturnType<typeof workflowServer>, name: string, args: Fields) {
    const response: unknown = JSON.parse(JSON.stringify(server(rpc(name, args))));
    return fields(fields(fields(response).result).structuredContent);
}
function fixture(t: TestContext) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-lifecycle-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    initializeWorkflowDb(root);
    // A fresh server on every call proves that the flow does not depend on session memory.
    const call = (name: string, args: Fields) => invoke(workflowServer(root), name, args);
    const start = (payload: Fields = { request }, start_key = randomUUID()) =>
        call('prepare_workflow', { operation: 'start', start_key, payload });
    const resume = (value: Fields) => call('resume_workflow', { workflow_id: history(value).workflow_id });
    const nextArgs = (value: Fields) => ({
        operation: 'next',
        workflow_id: history(value).workflow_id,
        revision: history(value).revision,
    });
    const submit = (prepared: Fields, value: Fields = receipt(prepared)) =>
        call('submit_workflow_result', {
            workflow_id: history(prepared).workflow_id,
            handoff_id: ref(prepared).handoff_id,
            receipt: value,
        });
    const finishArgs = (prepared: Fields, saved: Fields) => ({
        workflow_id: history(prepared).workflow_id,
        revision: history(prepared).revision,
        selected_agent: fields(prepared.dispatch).agent,
        result_ref: saved.result_ref,
    });
    return { root, call, start, resume, nextArgs, submit, finishArgs };
}

function subprocess(root: string, name: string, args: Fields): Promise<Fields> {
    const module = pathToFileURL(path.join(projectRoot, 'tools/workflow-mcp.ts')).href;
    const script = `import { workflowServer } from ${JSON.stringify(module)};
        const response = workflowServer(process.argv[1])(process.argv[2]);
        process.stdout.write(JSON.stringify(response.result.structuredContent));`;
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script, root, rpc(name, args)], {
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 15000,
        });
        let stdout = '',
            stderr = '';
        child.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString();
        });
        child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString();
        });
        child.once('error', reject);
        child.once('close', (code) => {
            if (code !== 0) return reject(new Error(stderr || `Child exited ${code}`));
            try {
                resolve(fields(JSON.parse(stdout)));
            } catch (error) {
                reject(error);
            }
        });
    });
}

test('bootstrap persists before routing and an identical creation retry never dispatches again', async (t) => {
    const f = fixture(t),
        key = randomUUID();
    const started = f.start({ request }, key);
    assert.equal(started.decision, 'PREPARED');
    assert.equal(started.can_dispatch, true);
    assert.equal(fields(started.dispatch).task, 'CLASSIFY_INTENT');
    const resumed = await subprocess(f.root, 'resume_workflow', { workflow_id: history(started).workflow_id });
    assert.equal(resumed.decision, 'RESUMED');
    assert.equal(resumed.can_dispatch, false);
    assert.equal(fields(history(resumed).pending_attempt).status, 'RESERVED');
    assert.equal(history(resumed).completed_stages, 0);
    assert.deepEqual(history(resumed), history(started));
    const replay = f.start({ request }, key);
    assert.equal(replay.decision, 'REPLAYED');
    assert.equal(replay.can_dispatch, false);
    assert(!Object.hasOwn(replay, 'dispatch'));
    assert.deepEqual(history(replay), history(started));
    assert.equal(f.start({ request: 'Outro pedido.' }, key).decision, 'INVALID_WORKFLOW');
    assert(!JSON.stringify(resumed).includes(request));
});

test('saving a result does not advance; recording and replay preserve exactly one accepted step', (t) => {
    const f = fixture(t),
        started = f.start();
    const saved = f.submit(started);
    assert.equal(saved.decision, 'RESULT_STORED', JSON.stringify(saved));
    assert.equal(saved.can_dispatch, false);
    const pending = f.resume(started);
    assert.equal(history(pending).revision, history(started).revision);
    assert.equal(history(pending).completed_stages, 0);
    assert.equal(fields(history(pending).pending_attempt).status, 'RESULT_READY');
    assert.deepEqual(history(pending).result_ref, saved.result_ref);
    assert.equal(f.call('prepare_workflow', f.nextArgs(pending)).can_dispatch, false);
    assert.deepEqual(f.submit(started).result_ref, saved.result_ref);
    assert.equal(f.submit(started, receipt(started, ready({ objective: 'Alterado.' }))).decision, 'INVALID_WORKFLOW');
    const completed = f.call('record_workflow', f.finishArgs(started, saved));
    assert.equal(completed.decision, 'COMPLETE', JSON.stringify(completed));
    assert.equal(history(completed).completed_stages, 1);
    assert.equal(history(completed).status, 'prompt-engineer');
    const replay = f.call('record_workflow', f.finishArgs(started, saved));
    assert.equal(replay.decision, 'REPLAYED');
    assert.equal(replay.can_dispatch, false);
    assert.deepEqual(history(replay), history(completed));
    assert(!JSON.stringify(f.resume(started)).includes(request));
});

test('two independent processes competing for the same revision obtain only one next dispatch', async (t) => {
    const f = fixture(t),
        started = f.start();
    const saved = f.submit(started);
    const completed = f.call('record_workflow', f.finishArgs(started, saved));
    const results = await Promise.all([1, 2].map(() => subprocess(f.root, 'prepare_workflow', f.nextArgs(completed))));
    assert.equal(results.filter((r) => r.can_dispatch === true).length, 1, JSON.stringify(results));
    assert.equal(results.filter((r) => r.decision === 'INVALID_WORKFLOW').length, 1);
    const winner = results.find((r) => r.can_dispatch === true)!;
    assert.equal(fields(winner.dispatch).agent, 'prompt-engineer');
    assert.equal(fields(winner.dispatch).task, 'REFINE_PROMPT');
    assert.deepEqual(history(f.resume(started)), history(winner));
    const lateReplay = f.call('record_workflow', f.finishArgs(started, saved));
    assert.equal(lateReplay.decision, 'REPLAYED');
    assert.equal(lateReplay.can_dispatch, false);
    assert.deepEqual(history(lateReplay), history(winner));
    const context = f.call('read_workflow_context', ref(winner));
    assert.equal(context.decision, 'CONTEXT');
    assert.equal(fields(fields(context.context).handoff).id, ref(winner).handoff_id);
});

test('cross-workflow results, wrong agents and stale revisions cannot consume a reservation', (t) => {
    const f = fixture(t),
        first = f.start(),
        second = f.start();
    const saved = f.submit(first),
        other = f.submit(second);
    const before = f.resume(second);
    const invalid = [
        { ...f.finishArgs(second, saved) },
        { ...f.finishArgs(second, other), selected_agent: 'prompt-engineer' },
        { ...f.finishArgs(second, other), revision: 0 },
    ];
    for (const args of invalid) {
        assert.equal(f.call('record_workflow', args).decision, 'INVALID_WORKFLOW');
        assert.deepEqual(history(f.resume(second)), history(before));
    }
    assert.equal(
        f.call('read_workflow_context', { ...ref(second), agent: 'source-discovery' }).decision,
        'INVALID_WORKFLOW',
    );
    assert.equal(f.call('read_workflow_context', { ...ref(second), agent: 'agent-root' }).decision, 'CONTEXT');
    const forged = receipt(second);
    forged.agent = 'prompt-engineer';
    assert.equal(f.submit(second, forged).decision, 'INVALID_WORKFLOW');
    assert.equal(f.call('record_workflow', f.finishArgs(second, other)).decision, 'COMPLETE');
});

test('restart with an unresolved reservation requires evidence before retry and rejects a late old result', async (t) => {
    const f = fixture(t),
        started = f.start();
    const unknown = await subprocess(f.root, 'prepare_workflow', {
        operation: 'reconcile',
        workflow_id: history(started).workflow_id,
        revision: history(started).revision,
        handoff_id: ref(started).handoff_id,
        disposition: 'unknown',
    });
    assert.equal(unknown.decision, 'RECONCILE_REQUIRED');
    assert.equal(unknown.can_dispatch, false);
    assert.equal(f.call('prepare_workflow', f.nextArgs(unknown)).can_dispatch, false);
    const args = {
        operation: 'reconcile',
        workflow_id: history(unknown).workflow_id,
        revision: history(unknown).revision,
        handoff_id: ref(started).handoff_id,
        disposition: 'not_run',
    };
    assert.equal(f.call('prepare_workflow', args).decision, 'INVALID_WORKFLOW');
    const reconciled = f.call('prepare_workflow', {
        ...args,
        evidence: 'Host rejeitou a chamada antes de iniciar o agente.',
    });
    assert.equal(reconciled.decision, 'RECONCILED');
    const retried = f.call('prepare_workflow', f.nextArgs(reconciled));
    assert.equal(retried.decision, 'PREPARED', JSON.stringify(retried));
    assert.notEqual(ref(retried).handoff_id, ref(started).handoff_id);
    assert.equal(fields(retried.dispatch).agent, 'agent-router');
    const before = f.resume(retried);
    assert.equal(f.submit(started).decision, 'INVALID_WORKFLOW');
    assert.deepEqual(history(f.resume(retried)), history(before));
});

test('a changed pinned contract blocks mutations while retaining explicit inspection and resume', (t) => {
    const f = fixture(t),
        started = f.start();
    withWorkflowDb(f.root, (db) =>
        db
            .prepare('UPDATE investigations SET contract_sha256=? WHERE id=?')
            .run('0'.repeat(64), String(history(started).workflow_id)),
    );
    const resumed = f.resume(started);
    assert.equal(resumed.decision, 'RESUMED');
    const before = history(resumed);
    assert.equal(f.call('read_workflow_context', ref(started)).decision, 'CONTEXT');
    assert.equal(f.submit(started).workflow_error, 'WORKFLOW_CONTRACT_CHANGED');
    assert.equal(f.call('prepare_workflow', f.nextArgs(started)).workflow_error, 'WORKFLOW_CONTRACT_CHANGED');
    assert.deepEqual(history(f.resume(started)), before);
});

test('loss of an active database cannot silently recreate storage or enable legacy execution', (t) => {
    const f = fixture(t),
        started = f.start(),
        server = workflowServer(f.root);
    const database = path.join(f.root, '.pipeline-runtime', 'workflow.db');
    fs.renameSync(database, database + '.unavailable');
    for (const [name, args] of [
        ['resume_workflow', { workflow_id: history(started).workflow_id }],
        ['prepare_workflow', f.nextArgs(started)],
    ] as const) {
        const result = invoke(server, name, args);
        assert.equal(result.decision, 'INVALID_WORKFLOW');
        assert.equal(result.can_dispatch, false);
    }
    assert(!fs.existsSync(database));
    assert(fs.existsSync(path.join(f.root, '.pipeline-runtime', 'workflow.active')));
});

test('a blocked initial router can retry and the accepted routing result supplies the next scope', (t) => {
    const f = fixture(t),
        started = f.start();
    const blocked = f.call(
        'record_workflow',
        f.finishArgs(started, f.submit(started, receipt(started, null, 'blocked'))),
    );
    assert.equal(history(blocked).status, 'STOP', JSON.stringify(blocked));
    assert.equal(history(blocked).completed_stages, 0);
    assert.equal(f.call('prepare_workflow', f.nextArgs(blocked)).can_dispatch, false);
    const retried = f.call('prepare_workflow', {
        ...f.nextArgs(blocked),
        resolution: 'O usuário forneceu o contexto solicitado.',
    });
    const scope = { sources: [], repositories: ['allowed-repository'], revision: 'accepted-revision' };
    const routed = f.call(
        'record_workflow',
        f.finishArgs(retried, f.submit(retried, receipt(retried, ready({ scope, objective: 'Objetivo aceito.' })))),
    );
    assert.equal(routed.decision, 'COMPLETE', JSON.stringify(routed));
    const prepared = f.call('prepare_workflow', f.nextArgs(routed));
    assert.equal(prepared.decision, 'PREPARED', JSON.stringify(prepared));
    const packet = f.call('read_workflow_context', ref(prepared));
    const payload = fields(fields(fields(packet.context).handoff).payload);
    assert.deepEqual(payload.scope, scope);
    assert.equal(payload.objective, 'Objetivo aceito.');
});

test('oversized recoverable context is rejected atomically and compact responses omit intake', (t) => {
    const f = fixture(t),
        key = randomUUID();
    const tooLarge = f.start({ request: 'x'.repeat(128 * 1024 + 1) }, key);
    assert.equal(tooLarge.workflow_error, 'WORKFLOW_CONTEXT_LIMIT');
    const started = f.start({ request: request + 'x'.repeat(40000) }, key);
    assert.equal(started.decision, 'PREPARED', JSON.stringify(started));
    const before = f.resume(started);
    assert(!JSON.stringify(started).includes(request));
    assert(!JSON.stringify(before).includes(request));
    const oversizedResult = f.submit(started, receipt(started, ready({ objective: 'x'.repeat(60000) })));
    assert.equal(oversizedResult.workflow_error, 'WORKFLOW_CONTEXT_LIMIT', JSON.stringify(oversizedResult));
    assert.deepEqual(history(f.resume(started)), history(before));
    assert.equal(f.submit(started).decision, 'RESULT_STORED');
});
