import { handoffProblem } from '../tools/agent-communication.ts';
import { assertWorkflowBinding } from '../tools/workflow-binding.ts';
import { hash, projectReceipt } from '../tools/workflow-packet.ts';
import { applyUpgrade } from '../tools/workflow-upgrades.ts';
import { registry, agentTasks } from '../tools/agent-registry.ts';
import { taskContracts } from '../tools/task-contracts.ts';
import { consultationTargetPolicy, consultationsDirectory } from '../tools/consultation-preparation.ts';
import { prepareContext } from '../tools/consultation-catalog.ts';
import { pinnedTarget } from '../tools/consultation-target.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import { parse, stringify } from 'yaml';
import { withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import { isRecord } from '../src/shared/validation.ts';
import { initializeWorkflowDb } from '../tools/workflow-storage.ts';
import { lifecycleAction } from '../tools/workflow-lifecycle.ts';
import { workflowResult, workflowServer } from '../tools/workflow-mcp.ts';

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
test('MCP advertises operation boundaries while preserving legacy and durable tool inventories', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-list-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    function list() {
        const response = workflowServer(root)(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
        const tools = fields(fields(response).result).tools;
        assert(Array.isArray(tools));
        return new Map(tools.map((t) => [String(fields(t).name), fields(t)]));
    }
    const legacy = list();
    assert.deepEqual([...legacy.keys()], ['check_workflow']);
    initializeWorkflowDb(root);
    const tools = list();
    assert.equal(tools.size, 12);
    assert.deepEqual(tools.get('check_workflow'), legacy.get('check_workflow'));
    function schema(name: string, required: string[]) {
        const schema = fields(tools.get(name)?.inputSchema);
        assert.equal(schema.additionalProperties, false);
        assert.deepEqual(schema.required, required);
        return fields(schema.properties);
    }
    const check = schema('check_workflow', ['operation']);
    assert.match(String(fields(check.stage_id).description), /validate_handoff.*evaluate_transition/);
    const prepare = schema('prepare_workflow', ['operation']);
    assert.deepEqual(fields(prepare.operation).enum, ['start', 'next', 'reconcile', 'upgrade']);
    assert.match(String(fields(prepare.task).description), /next.*start/);
    const record = schema('record_workflow', ['workflow_id', 'revision']);
    assert.deepEqual(fields(record.result_ref).required, ['workflow_id', 'handoff_id', 'sha256']);
    assert.equal(fields(record.result_ref).additionalProperties, false);
    for (const key of ['message', 'handoff', 'summary_redundant', 'review_decision', 'checkpoint', 'gaps_resolved'])
        assert(key in record);
    const ids = ['workflow_id', 'handoff_id'];
    const local = schema('prepare_local_consultation', ids);
    assert.match(String(fields(local.mode).description), /analítico.*recuperar/);
    assert.deepEqual(Object.keys(schema('recover_local_report', ids)), ids);
    const result = fields(schema('finalize_local_report', [...ids, 'result']).result);
    assert.deepEqual(result.required, ['status', 'evidence', 'findings', 'limitations']);
    const props = fields(result.properties);
    assert.equal(fields(props.scope_justification).maxLength, 1000);
    assert.deepEqual(fields(fields(props.relationships).items).required, [
        'text',
        'support',
        'refs',
        'source',
        'target',
    ]);
    for (const name of ['relationships', 'flow', 'findings', 'business_rules', 'limitations', 'scope_justification'])
        assert(fields(props[name]).description);
});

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
    const complete = (prepared: Fields, result: Fields | null, outcome = 'completed') => {
        const saved = submit(prepared, receipt(prepared, result, outcome));
        assert.equal(saved.decision, 'RESULT_STORED', JSON.stringify(saved));
        return call('record_workflow', finishArgs(prepared, saved));
    };
    const next = (previous: Fields, payload: Fields = {}, resolution?: string) =>
        call('prepare_workflow', { ...nextArgs(previous), payload, ...(resolution && { resolution }) });
    const payload = (reserved: Fields) =>
        fields(fields(fields(call('read_workflow_context', ref(reserved)).context).handoff).payload);
    return { root, call, start, resume, nextArgs, submit, finishArgs, complete, next, payload };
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

test('an absent store preserves legacy diagnostics and cannot create a reservation', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-absent-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const args = { workflow_id: randomUUID() };
    const run = (name: string) => lifecycleAction(root, name, args, workflowResult);
    assert.equal(run('resume_workflow').history_error, 'HISTORY_NOT_FOUND');
    assert.equal(run('prepare_workflow').workflow_error, 'WORKFLOW_STORAGE_REQUIRED');
});

test('a missing executor is invalid for a live envelope', () => {
    assert.equal(handoffProblem({ id: 'T1-1-1', from: 'agent-root', to: null }), 'HANDOFF_AGENT');
});

test('one verified database per frame, with fresh digests after the write lock and in independent helpers', (t) => {
    const f = fixture(t);
    const server = workflowServer(f.root);
    const original = fs.readFileSync;
    const contractFile = path.join(projectRoot, 'tools/workflow-rules.ts');
    let hashes = 0,
        markers = 0,
        change = false;
    t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof original>) => {
        if (args[0] === contractFile && ++hashes === 2 && change) {
            const bytes = Buffer.from(original(contractFile));
            bytes[0] = bytes[0] === 32 ? 33 : 32;
            return bytes;
        }
        if (typeof args[0] === 'string' && path.basename(args[0]) === 'workflow.active') markers++;
        return original(...args);
    });
    function call(name: string, args: Fields, expectedHashes: number) {
        hashes = markers = 0;
        const reply = invoke(server, name, args);
        assert.equal(markers, 1, name);
        assert.equal(hashes, expectedHashes, name);
        return reply;
    }
    const start = { operation: 'start', start_key: randomUUID(), payload: { request } };
    change = true;
    assert.equal(call('prepare_workflow', start, 2).workflow_error, 'WORKFLOW_CONTRACT_CHANGED');
    change = false;
    const prepared = call('prepare_workflow', start, 2);
    assert.equal(prepared.decision, 'PREPARED');
    const context = ref(prepared);
    const workflow_id = String(context.workflow_id);
    const handoff_id = String(context.handoff_id);
    assert.equal(call('read_workflow_context', context, 1).decision, 'CONTEXT');
    assert.equal(call('resume_workflow', { workflow_id }, 1).next_action, 'RECOVER');
    assert.equal(
        call('resume_workflow', { workflow_id, verifiedAtEntry: 'a'.repeat(64) }, 1).workflow_error,
        'WORKFLOW_INPUT',
    );
    hashes = 0;
    assertWorkflowBinding(f.root, { workflow_id, handoff_id }, 'agent-router', 'CLASSIFY_INTENT');
    assert.equal(hashes, 1);
    const saved = call('submit_workflow_result', { workflow_id, handoff_id, receipt: receipt(prepared) }, 2);
    assert.equal(saved.decision, 'RESULT_STORED');
    const accepted = call('record_workflow', f.finishArgs(prepared, saved), 2);
    assert.equal(accepted.decision, 'COMPLETE');
    change = true;
    assert.equal(call('prepare_workflow', f.nextArgs(accepted), 2).workflow_error, 'WORKFLOW_CONTRACT_CHANGED');
    change = false;
    assert.equal(call('resume_workflow', { workflow_id }, 1).next_action, 'PREPARE');
    const next = call('prepare_workflow', f.nextArgs(accepted), 2);
    assert.equal(next.decision, 'PREPARED');
    const pending = call(
        'prepare_workflow',
        {
            operation: 'reconcile',
            workflow_id,
            revision: history(next).revision,
            handoff_id: ref(next).handoff_id,
            disposition: 'unknown',
        },
        2,
    );
    assert.equal(pending.decision, 'RECONCILE_REQUIRED');
});

test('each reviewed release can resume and upgrade without changing a saved result or the original revision', (t) => {
    const manifest: unknown = JSON.parse(
        fs.readFileSync(path.join(projectRoot, 'tools/workflow-upgrades.json'), 'utf8'),
    );
    const releases = fields(manifest).from;
    assert(Array.isArray(releases) && releases.length);
    for (const previous of releases) {
        const f = fixture(t);
        const started = f.start();
        const saved = f.submit(started);
        withWorkflowDb(f.root, (db) => db.prepare('UPDATE investigations SET contract_sha256=?').run(String(previous)));
        const before = f.resume(started);
        const offer = fields(before.contract_upgrade);
        assert.equal(offer.from_sha256, previous);
        const upgraded = f.call('prepare_workflow', offer);
        assert.equal(upgraded.decision, 'UPGRADED');
        assert.equal(upgraded.can_dispatch, false);
        assert.deepEqual(history(upgraded), { ...history(before), contract_sha256: offer.to_sha256 });
        assert.deepEqual(history(upgraded).result_ref, saved.result_ref);
        assert.equal(f.call('record_workflow', f.finishArgs(started, saved)).decision, 'COMPLETE');
    }
});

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

test('resume selects the latest receipt by revision even if the clock moves backwards', (t) => {
    const f = fixture(t);
    const routed = f.complete(f.start(), ready());
    t.mock.method(Date, 'now', () => 1);
    const prepared = f.next(routed);
    const saved = f.call('submit_workflow_result', {
        workflow_id: history(prepared).workflow_id,
        handoff_id: ref(prepared).handoff_id,
        receipt: receipt(prepared, null, 'blocked'),
        summary: 'Contexto ausente.',
    });
    const recorded = f.call('record_workflow', f.finishArgs(prepared, saved));
    assert.equal(recorded.decision, 'STOP');
    for (const state of [history(recorded), history(f.resume(prepared))]) {
        assert.deepEqual(state.result_ref, saved.result_ref);
        assert.equal(state.summary, saved.summary);
        const diagnostic_ref = { ...ref(prepared), agent: 'agent-root' };
        assert.deepEqual(state.attention, { diagnostic_ref });
        assert(!JSON.stringify(state).includes('MISSING_INPUT'));
        const context = fields(f.call('read_workflow_context', diagnostic_ref).context);
        assert.equal(fields(fields(context.result).diagnostic).code, 'MISSING_INPUT');
    }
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
    assert.deepEqual(f.call('prepare_workflow', { ...args, disposition: 'unknown' }), unknown);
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
    assert.equal(resumed.contract_upgrade, undefined);
    const before = history(resumed);
    assert.equal(f.call('read_workflow_context', ref(started)).decision, 'CONTEXT');
    assert.equal(f.submit(started).workflow_error, 'WORKFLOW_CONTRACT_CHANGED');
    assert.equal(f.call('prepare_workflow', f.nextArgs(started)).workflow_error, 'WORKFLOW_CONTRACT_CHANGED');
    assert.deepEqual(history(f.resume(started)), before);
});

test('only the reviewed release pair can upgrade and an old reservation never becomes executable', (t) => {
    const f = fixture(t);
    const started = f.start();
    const previous = '65d618ea249e0454f4e39dec5290698394ba4390c10a06c15ea92ac1916fe209';
    withWorkflowDb(f.root, (db) => db.prepare('UPDATE investigations SET contract_sha256=?').run(previous));
    const prepare = (args: Fields) => f.call('prepare_workflow', args);
    const resumed = f.resume(started);
    const offer = fields(resumed.contract_upgrade);
    assert.equal(offer.from_sha256, previous);
    assert.equal(offer.to_sha256, history(started).contract_sha256);
    for (const change of [
        { from_sha256: 'a'.repeat(64) },
        { to_sha256: 'b'.repeat(64) },
        { revision: 0 },
        { payload: {} },
    ]) {
        assert.equal(prepare({ ...offer, ...change }).decision, 'INVALID_WORKFLOW');
        assert.deepEqual(f.resume(started), resumed);
    }
    const upgraded = prepare(offer);
    assert.equal(upgraded.decision, 'UPGRADED');
    assert.equal(upgraded.can_dispatch, false);
    assert.equal(fields(history(upgraded).pending_attempt).status, 'UNCERTAIN');
    assert.equal(prepare(offer).workflow_error, 'WORKFLOW_UPGRADE_UNAVAILABLE');
    assert.equal(f.resume(started).contract_upgrade, undefined);
    assert.equal(f.next(upgraded).workflow_error, 'WORKFLOW_ATTEMPT_ACTIVE');
    const args = {
        operation: 'reconcile',
        workflow_id: offer.workflow_id,
        handoff_id: ref(started).handoff_id,
        revision: offer.revision,
        disposition: 'not_run',
    };
    assert.equal(prepare(args).workflow_error, 'WORKFLOW_EVIDENCE_REQUIRED');
    const closed = prepare({ ...args, evidence: 'Host comprovou ausência de despacho.' });
    const replacement = f.next(closed);
    assert.equal(fields(replacement.dispatch).task, 'CLASSIFY_INTENT');
    assert.notEqual(ref(replacement).handoff_id, ref(started).handoff_id);
    assert.equal(f.submit(started).workflow_error, 'WORKFLOW_ATTEMPT_INACTIVE');
    assert.equal(
        withWorkflowDb(f.root, (db) => db.prepare('SELECT count(*) n FROM workflow_upgrades').get()?.n),
        1,
    );
});

test('upgrade preserves a saved return and retries only the blocked stage after resolution', (t) => {
    const f = fixture(t);
    const started = f.start();
    const saved = f.submit(started, receipt(started, null, 'blocked'));
    withWorkflowDb(f.root, (db) =>
        db
            .prepare('UPDATE investigations SET contract_sha256=?')
            .run('fd9ffc3a2386b6928edd8e5967dd5a10bf6c3136d395a0e68fdf8aa79793de4c'),
    );
    const upgraded = f.call('prepare_workflow', fields(f.resume(started).contract_upgrade));
    assert.deepEqual(history(upgraded).result_ref, saved.result_ref);
    assert.equal(fields(history(upgraded).pending_attempt).status, 'RESULT_READY');
    const blocked = f.call('record_workflow', f.finishArgs(started, saved));
    assert.equal(history(blocked).status, 'STOP');
    assert.equal(f.next(blocked).workflow_error, 'WORKFLOW_RESOLUTION_REQUIRED');
    assert.equal(f.next(blocked, {}, 'Esclarecimento recebido.').decision, 'PREPARED');
});

test('a new contract cannot reinterpret prior results, including a completed reference replay', (t) => {
    const f = fixture(t);
    const completed = f.start();
    const recorded = f.finishArgs(completed, f.submit(completed));
    assert.equal(f.call('record_workflow', recorded).decision, 'COMPLETE');
    const pending = f.start();
    const args = f.finishArgs(pending, f.submit(pending));
    const handoff = fields(f.call('read_workflow_context', ref(pending)).context).handoff;
    withWorkflowDb(f.root, (db) => db.prepare('UPDATE investigations SET contract_sha256=?').run('0'.repeat(64)));
    const before = history(f.resume(pending));
    const check = t.mock.fn(workflowResult);
    const record = (input: Fields) => lifecycleAction(f.root, 'record_workflow', input, check);
    assert.equal(record(args).workflow_error, 'WORKFLOW_CONTRACT_CHANGED');
    assert.equal(
        record({ ...args, result_ref: undefined, handoff, message: stringify({ receipt: receipt(pending) }) })
            .workflow_error,
        'WORKFLOW_CONTRACT_CHANGED',
    );
    assert.deepEqual(history(f.resume(pending)), before);
    const replay = record(recorded);
    assert.equal(replay.decision, 'REPLAYED');
    assert.equal(replay.can_dispatch, false);
    assert.equal(check.mock.callCount(), 0);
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
    assert.equal(f.next(routed, { objective: 'Outro objetivo.' }).workflow_error, 'WORKFLOW_SCOPE');
    assert.equal(f.next(routed, { scope: { revision: 'other' } }).workflow_error, 'WORKFLOW_SCOPE');
    const prepared = f.next(routed, { scope: { revision: scope.revision } });
    assert.equal(prepared.decision, 'PREPARED', JSON.stringify(prepared));
    const packet = f.call('read_workflow_context', ref(prepared));
    const payload = fields(fields(fields(packet.context).handoff).payload);
    assert.deepEqual(payload.scope, { ...scope, environment: null });
    assert.equal(payload.objective, 'Objetivo aceito.');
});

test('canonical routing cannot replace the intake source or other pinned scope, even after a blocked attempt', (t) => {
    const f = fixture(t);
    const issue = (key: string) => ({ issue_key: key, sources: [{ type: 'JIRA', reference: key }] });
    const scope = { ...issue('ABC-1'), repositories: ['original'], revision: 'main', notebook_id: randomUUID() };
    const original = f.start({ request: 'Investigue ABC-1.', scope });
    const stopped = f.complete(original, null, 'blocked');
    assert.equal(f.next(stopped, { scope: issue('XYZ-2') }, 'Retomar').workflow_error, 'WORKFLOW_SCOPE');
    const router = f.next(stopped, {}, 'Contexto disponível.');
    const route_id = 'SUPPORT_EXTERNAL_NOTEBOOK';
    for (const changed of [
        issue('XYZ-2'),
        { sources: issue('XYZ-2').sources },
        { revision: null },
        { repositories: [] },
        { notebook_id: randomUUID() },
    ]) {
        const invalid = f.submit(router, receipt(router, ready({ route_id, scope: { ...scope, ...changed } })));
        assert.equal(invalid.decision, 'INVALID_RECEIPT', JSON.stringify(invalid));
    }
    const routed = f.complete(router, ready({ route_id, scope }));
    assert.equal(f.payload(f.next(routed)).issue_key, 'ABC-1');
});

test('Jira prefix punctuation preserves the same issue from check_workflow through DISCOVER', (t) => {
    const f = fixture(t);
    const objective = 'Identificar o problema no subbug SQUAD-125 e retornar a solução técnica';
    const output_requirements = { format: 'chat', requirements: ['solução técnica'] };
    const scope = { sources: ['Jira SQUAD-125'], repositories: [], target_hints: [], discover_integrations: true };
    const payload = {
        request:
            'existe um subbug SQUAD-125 no jira que preciso corrigir, identifique o problema e me retorne a solucao tecnica',
        objective,
        output_requirements,
        scope,
        known_facts: [],
        constraints: [],
        missing: [],
    };
    const router = f.start(payload);
    const result = ready({
        route_id: 'LT_EXTERNAL_NOTEBOOK',
        delivery_target: null,
        objective,
        output_requirements: { ...output_requirements, diagram_type: null },
        scope: { ...scope, sources: ['Jira: SQUAD-125'], notebook_id: null, revision: null, environment: null },
        missing: [],
        question: null,
    });
    const returned = receipt(router, result);
    const validate = (sources: string[]) =>
        f.call('check_workflow', {
            operation: 'validate_receipt',
            handoff: {
                id: returned.id,
                from: returned.return_to,
                to: returned.agent,
                task: returned.task,
                payload: { ...payload, scope: { ...scope, sources } },
            },
            selected_agent: returned.agent,
            message: '```yaml\n' + stringify({ receipt: returned }) + '```',
        });
    assert.deepEqual(validate(scope.sources), {
        decision: 'COMPLETE',
        route: {
            route_id: 'LT_EXTERNAL_NOTEBOOK',
            delivery_mode: 'CHAT',
            workflow: 'TECHNICAL_LEAD',
            next_stage: 'source-discovery',
        },
    });
    for (const sources of [
        ['Jira SQUAD-126'],
        ['JIRASQUAD-125'],
        ['Jira SQUAD-125 extra'],
        [...scope.sources, 'Jira SQUAD-126'],
    ])
        assert.equal(validate(sources).code, 'RESULT_SCOPE');
    const discovery = f.next(f.complete(router, result));
    assert.equal(fields(discovery.dispatch).task, 'DISCOVER');
    const context = f.payload(discovery);
    assert.equal(context.issue_key, 'SQUAD-125');
    assert.deepEqual(context.sources, [{ type: 'JIRA', reference: 'SQUAD-125' }]);
});

test('Jira aliases reserve a structured discovery from the single authorized source, with or without repeated inputs', (t) => {
    const f = fixture(t);
    const sources = [{ type: 'JIRA', reference: 'SQUAD-125' }];
    for (const payload of [{}, { issue_key: 'SQUAD-125', sources }]) {
        const router = f.start({ request: 'Leia SQUAD-125.', scope: { sources } });
        const routed = f.complete(router, {
            status: 'READY',
            route_id: 'LT_EXTERNAL_NOTEBOOK',
            delivery: 'CHAT',
            intent: 'Ler SQUAD-125.',
            scope: { sources: ['Jira: SQUAD-125'] },
            output_requirements: {},
        });
        assert.equal(f.next(routed, { issue_key: 'SQUAD-126' }).workflow_error, 'WORKFLOW_SCOPE');
        assert.equal(f.next(routed, { scope: { issue_key: 'SQUAD-126' } }).workflow_error, 'WORKFLOW_SCOPE');
        const discovery = f.next(routed, payload);
        assert.equal(fields(discovery.dispatch).task, 'DISCOVER');
        const context = f.payload(discovery);
        assert.equal(context.issue_key, 'SQUAD-125');
        assert.equal(fields(context.scope).issue_key, 'SQUAD-125');
        assert.deepEqual(context.sources, sources);
    }
});

test('revision 2 accepts the documented DISCOVER briefing but reserves only the accepted Jira scope', (t) => {
    const f = fixture(t);
    const router = f.start({ request: 'Investigue o subbug SQUAD-125 no Jira e me retorne a solução técnica.' });
    const objective = 'Identificar o problema no subbug SQUAD-125 e retornar a solução técnica';
    const scope = { sources: ['Jira: SQUAD-125'], discover_integrations: true };
    const routed = f.complete(router, ready({ route_id: 'LT_EXTERNAL_NOTEBOOK', objective, scope }));
    assert.equal(history(routed).revision, 2);
    assert.equal(history(routed).status, 'source-discovery');
    const source = { type: 'JIRA', reference: 'SQUAD-125' };
    const briefing = {
        workflow: 'TECHNICAL_LEAD',
        issue_key: source.reference,
        attachment_inventory: true,
        objective: 'Identificar o problema e propor solução técnica para o subbug.',
        sources: [{ ...source, projects: ['SQUAD'], purpose: 'Requisitos, sintomas e evidências do subbug' }],
    };
    const reject = (change: Fields, field: string) => {
        const denied = f.next(routed, { ...briefing, ...change });
        assert.equal(denied.workflow_error, 'WORKFLOW_SCOPE', JSON.stringify(denied));
        assert.equal(denied.can_dispatch, false);
        assert.equal(denied.field, 'payload.' + field);
        assert.match(String(denied.next_step), /triagem/);
        assert.doesNotMatch(JSON.stringify(denied), /SQUAD|untrusted/);
    };
    for (const sources of [
        null,
        [],
        [null],
        [source, source],
        ['Jira SQUAD-126'],
        [{ ...source, type: 'OTHER' }],
        [{ ...source, projects: ['SQUAD', 'OTHER'] }],
        [{ ...source, projects: ['OTHER'] }],
        [{ ...source, purpose: 1 }],
        [{ ...source, instance: 'untrusted' }],
        [{ ...source, url: 'untrusted' }],
    ])
        reject({ sources }, 'sources');
    reject({ objective: 'Ler squad-126' }, 'objective');
    reject({ objective: null }, 'objective');
    reject({ workflow: 'SUPPORT' }, 'workflow');
    reject({ issue_key: 'SQUAD-126' }, 'issue_key');
    reject({ attachment_inventory: false }, 'attachment_inventory');
    for (const extra of [null, { sources: ['SQUAD-126'] }, { discover_integrations: false }, { instance: 'untrusted' }])
        reject({ scope: extra }, 'scope');
    assert.deepEqual(history(f.resume(routed)), history(routed));
    const discovery = f.next(routed, briefing);
    assert.equal(discovery.decision, 'PREPARED', JSON.stringify(discovery));
    assert.equal(fields(discovery.dispatch).task, 'DISCOVER');
    const packet = f.payload(discovery);
    assert.equal(packet.objective, objective);
    assert.equal(packet.issue_key, source.reference);
    assert.equal(packet.attachment_inventory, true);
    assert.deepEqual(packet.sources, [source]);
    assert.deepEqual(packet.scope, { ...scope, issue_key: source.reference });
    assert.equal(f.next(routed, briefing).workflow_error, 'WORKFLOW_REVISION');
});

test('DISCOVER keeps structured restrictions when the root repeats only aliases or null defaults', (t) => {
    const f = fixture(t);
    const source = { type: 'JIRA', reference: 'SQUAD-125', instance: 'bound', projects: ['SQUAD'], purpose: 'Sintoma' };
    const scope = { sources: [source] };
    const route = () => f.complete(f.start(), ready({ route_id: 'SUPPORT_EXTERNAL_NOTEBOOK', scope }));
    const routed = route();
    for (const change of [{ instance: null }, { projects: ['OTHER'] }, { purpose: 'Outro' }])
        assert.equal(f.next(routed, { sources: [{ ...source, ...change }] }).workflow_error, 'WORKFLOW_SCOPE');
    const next = f.next(routed, {
        sources: ['Jira SQUAD-125'],
        scope: { sources: [source] },
        constraints: ['Leitura'],
    });
    assert.deepEqual(f.payload(next).sources, [source]);
    assert.deepEqual(f.payload(next).constraints, ['Leitura']);
    const simple = f.complete(
        f.start(),
        ready({ route_id: 'SUPPORT_EXTERNAL_NOTEBOOK', scope: { sources: ['SQUAD-125'] } }),
    );
    const repeated = { type: 'JIRA', reference: 'SQUAD-125', instance: null };
    assert.equal(f.next(simple, { scope: { sources: [repeated] } }).decision, 'PREPARED');
});

test('blocked routers do not exhaust the automatic input budget or replace the accepted triage', (t) => {
    const f = fixture(t);
    let router = f.start();
    for (let i = 0; i < 9; i++) router = f.next(f.complete(router, null, 'blocked'), {}, 'Insumo corrigido.');
    const accepted = f.complete(router, ready());
    const next = f.call('prepare_workflow', { ...f.nextArgs(accepted), input_refs: [] });
    assert.equal(next.decision, 'PREPARED', JSON.stringify(next));
    const packet = fields(f.call('read_workflow_context', ref(next)).context);
    assert.deepEqual(packet.inputs, [{ handoff_id: ref(router).handoff_id, receipt: receipt(router) }]);
});

test('selection and clarification answers must match the actual pending question', (t) => {
    const f = fixture(t);
    const prompt = f.next(f.complete(f.start(), ready()));
    const catalog_sha256 = 'a'.repeat(64);
    const selection = f.complete(
        prompt,
        {
            status: 'NEEDS_SELECTION',
            question: 'Qual fonte?',
            options: ['A', 'B'],
            catalog_sha256,
            selection_type: 'sources',
        },
        'pending',
    );
    for (const bad of [
        { route_id: 'SUPPORT_NOTEBOOK' },
        { user_answer: '  ', catalog_sha256 },
        { user_answer: 'A' },
        { user_answer: 'A', catalog_sha256: 'b'.repeat(64) },
        { user_answer: 'A', catalog_sha256, selection_type: 'notebook' },
        { user_answer: 'A', catalog_sha256, handoff_id: 'T1-1-1' },
    ])
        assert.equal(f.next(selection, bad, 'Respondido').workflow_error, 'WORKFLOW_ANSWER_REQUIRED');
    const selected = f.next(selection, { user_answer: 'A', catalog_sha256 }, 'Fonte A.');
    const question = 'Qual fluxo?';
    const waiting = f.complete(
        selected,
        {
            status: 'NEEDS_CLARIFICATION',
            question: null,
            clarification: { question, reason: 'Escopo', missing: 'fluxo' },
        },
        'pending',
    );
    const answer = { handoff_id: ref(selected).handoff_id, question, channel: 'root_chat', answer: 'Login' };
    for (const bad of [
        { user_answer: '' },
        { clarification_history: [{ ...answer, handoff_id: ref(prompt).handoff_id }] },
        { user_answer: 'Login', refinement_round: 1 },
    ])
        assert.equal(f.next(waiting, bad, 'Respondido').workflow_error, 'WORKFLOW_ANSWER_REQUIRED');
    const followUp = f.next(waiting, { user_answer: 'Login' }, 'O fluxo de login.');
    const continued = f.payload(followUp);
    assert.deepEqual(continued.clarification_history, [answer]);
    assert.equal(continued.refinement_round, 2);
    const second = {
        status: 'NEEDS_CLARIFICATION',
        question: null,
        clarification_history: [answer],
        refinement_round: 2,
        clarification: { question: 'Qual ambiente?', reason: 'Escopo', missing: 'ambiente' },
    };
    for (const change of [
        { clarification_history: [], refinement_round: 1 },
        { clarification_history: [{ ...answer, answer: 'Logout' }] },
        { refinement_round: 3 },
        { clarification: { ...second.clarification, question } },
    ]) {
        assert.equal(
            f.submit(followUp, receipt(followUp, { ...second, ...change }, 'pending')).decision,
            'INVALID_RECEIPT',
        );
    }
    const pending = f.complete(followUp, second, 'pending');
    const last = f.next(pending, { user_answer: 'Teste' }, 'Ambiente de teste.');
    const completed = f.payload(last);
    assert.equal(completed.refinement_round, 3);
    assert.equal(
        f.submit(
            last,
            receipt(
                last,
                {
                    ...second,
                    refinement_round: 3,
                    clarification_history: completed.clarification_history,
                    clarification: { ...second.clarification, question: 'Mais uma pergunta?' },
                },
                'pending',
            ),
        ).decision,
        'INVALID_RECEIPT',
    );
});

test('review derives the accepted implementation proof and rejects substitutions before reserving', (t) => {
    const f = fixture(t);
    const router = f.complete(f.start(), ready({ route_id: 'IMPLEMENTATION_FIX' }));
    const plan_sha256 = 'd'.repeat(64);
    const implement = f.next(router, {
        plan_sha256,
        revision_sha256: '0'.repeat(64),
        implementation_authorized: true,
        unchanged: true,
    });
    const repo = {
        repository: 'abc',
        branch: 'fix',
        base: 'main',
        head: '1'.repeat(40),
        baseline: '0'.repeat(40),
        paths: ['src/index.ts'],
    };
    const proof = {
        plan_sha256,
        revision_sha256: 'a'.repeat(64),
        repositories: [repo],
        tests_passed: true,
        test_runs: [{ repository: repo.repository, head: repo.head, command: 'npm test', exit_code: 0 }],
    };
    const accepted = f.complete(implement, { status: 'IMPLEMENTED', ...proof });
    assert.equal(accepted.decision, 'REVIEW_REQUIRED');
    for (const change of [
        { plan_sha256: 'c'.repeat(64) },
        { revision_sha256: 'b'.repeat(64) },
        { repositories: [{ ...repo, repository: 'xyz' }] },
        { tests_passed: false },
        { test_runs: [{ ...proof.test_runs[0], command: 'other' }] },
    ])
        assert.equal(f.next(accepted, { ...proof, ...change }).workflow_error, 'WORKFLOW_SCOPE');
    const review = f.next(accepted);
    const actual = f.payload(review);
    for (const [key, value] of Object.entries(proof)) assert.deepEqual(actual[key], value);
    const reviewed = f.complete(review, {
        status: 'REVIEWED',
        plan_sha256,
        revision_sha256: proof.revision_sha256,
        repositories: [repo],
        findings: [],
    });
    assert.equal(history(reviewed).status, 'END');
});

test('a source choice preserves the prior clarification and cannot change its round or route', (t) => {
    const f = fixture(t);
    const prompt = f.next(f.complete(f.start(), ready()));
    const answer = {
        handoff_id: ref(prompt).handoff_id,
        channel: 'ask_questions',
        question: 'Fluxo?',
        answer: 'Login',
    };
    const catalog_sha256 = 'd'.repeat(64);
    const waiting = f.complete(
        prompt,
        {
            status: 'NEEDS_SELECTION',
            question: 'Fonte?',
            selection_type: 'sources',
            options: ['A', 'B'],
            catalog_sha256,
            clarification_history: [answer],
            refinement_round: 2,
        },
        'pending',
    );
    const response = { user_answer: 'A', catalog_sha256 };
    assert.equal(
        f.next(waiting, { ...response, clarification_history: [] }, 'A').workflow_error,
        'WORKFLOW_ANSWER_REQUIRED',
    );
    assert.equal(f.next(waiting, { ...response, refinement_round: 1 }, 'A').workflow_error, 'WORKFLOW_ANSWER_REQUIRED');
    assert.equal(f.next(waiting, { ...response, route_id: 'DIRECT' }, 'A').workflow_error, 'WORKFLOW_SCOPE');
    const next = f.next(waiting, response, 'A');
    assert.deepEqual(f.payload(next).clarification_history, [answer]);
    assert.equal(f.payload(next).refinement_round, 2);
});

test('missing checksums and structurally invalid stored receipts never advance the durable workflow', (t) => {
    const f = fixture(t);
    const started = f.start();
    const saved = f.submit(started);
    const args = f.finishArgs(started, saved);
    const workflowId = String(args.workflow_id);
    withWorkflowDb(f.root, (db) =>
        db.prepare('UPDATE workflow_attempts SET receipt_sha256=NULL WHERE workflow_id=?').run(workflowId),
    );
    assert.equal(history(f.resume(started)).result_ref, undefined);
    assert.equal(f.call('read_workflow_context', ref(started)).workflow_error, 'WORKFLOW_RESULT_INVALID');
    // Even a matching digest cannot replace the domain validation on record.
    const invalid = '{}';
    const sha256 = createHash('sha256').update(invalid).digest('hex');
    withWorkflowDb(f.root, (db) =>
        db
            .prepare('UPDATE workflow_attempts SET receipt=?,receipt_sha256=? WHERE workflow_id=?')
            .run(invalid, sha256, workflowId),
    );
    const rejected = f.call('record_workflow', { ...args, result_ref: { ...fields(saved.result_ref), sha256 } });
    assert.equal(rejected.decision, 'INVALID_RECEIPT', JSON.stringify(rejected));
    assert.equal(history(f.resume(started)).revision, args.revision);
});

test('inline recording uses the reserved context and supports replay after losing the response', (t) => {
    const f = fixture(t);
    const started = f.start();
    const { workflow_id, revision } = history(started);
    const handoff = fields(fields(f.call('read_workflow_context', ref(started)).context).handoff);
    const args = {
        workflow_id,
        revision,
        selected_agent: handoff.to,
        handoff,
        message: stringify({ receipt: receipt(started, ready({ route_id: 'NOTEBOOK_CATALOG' })) }),
    };
    const invalid = f.call('record_workflow', { ...args, message: 'invalid' });
    assert.match(String(invalid.decision), /^INVALID_/);
    const changed = f.call('record_workflow', { ...args, handoff: { ...handoff, payload: { request: 'Changed' } } });
    assert.equal(changed.workflow_error, 'WORKFLOW_HANDOFF');
    assert.equal(history(f.resume(started)).result_ref, undefined);
    const accepted = f.call('record_workflow', { ...args, summary_redundant: false });
    assert.equal(accepted.decision, 'COMPLETE', JSON.stringify(accepted));
    assert.equal(f.call('record_workflow', args).decision, 'REPLAYED');
    assert.equal(fields(f.next(accepted).dispatch).task, 'SELECT_CONTEXT');
    assert.equal(
        lifecycleAction(f.root, 'unsupported', { workflow_id }, workflowResult).workflow_error,
        'WORKFLOW_OPERATION',
    );
    assert.equal(
        f.call('prepare_workflow', { operation: 'invalid', workflow_id }).workflow_error,
        'WORKFLOW_OPERATION',
    );
});

test('only the identical tool summary can be removed before envelope validation, hashing and replay', (t) => {
    const f = fixture(t);
    const started = f.start();
    const canonical = receipt(started);
    const summary = 'Triagem pronta.';
    const { workflow_id, handoff_id } = ref(started);
    const save = (value: Fields) =>
        f.call('submit_workflow_result', { workflow_id, handoff_id, receipt: value, summary });
    assert.equal(save({ ...canonical, summary: 'Diferente.' }).workflow_error, 'WORKFLOW_SUMMARY');
    assert.equal(f.submit(started, { ...canonical, summary }).workflow_error, 'WORKFLOW_SUMMARY');
    assert.equal(save({ ...canonical, summary, extra: true }).code, 'RECEIPT_SHAPE');
    const stored = save({ ...canonical, summary });
    const replay = save(canonical);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.result_ref, stored.result_ref);
    assert.equal(save({ ...canonical, summary, outcome: 'partial' }).workflow_error, 'WORKFLOW_RESULT_CONFLICT');
});

test('a second gap assessment accepts the recorded discovery without a new dispatch', (t) => {
    const f = fixture(t);
    const contract = fs.readFileSync(
        path.join(projectRoot, '.github/skills/source-discovery/references/receipt.md'),
        'utf8',
    );
    const [sent, returned] = [
        ...contract.matchAll(/^\x60{3}yaml\r?\n((?:handoff|receipt):[\s\S]*?)\r?\n\x60{3}\r?$/gm),
    ];
    assert(sent?.[1] && returned?.[1]);
    const input = fields(fields(fields(parse(sent[1])).handoff).payload);
    const output = fields(fields(parse(returned[1])).receipt);
    const scope = { issue_key: input.issue_key, sources: input.sources };
    const route = () => f.next(f.complete(f.start(), ready({ route_id: 'LT_EXTERNAL_NOTEBOOK', scope })));
    const discovery = route();
    const saved = f.submit(discovery, { ...output, id: ref(discovery).handoff_id });
    assert.equal(saved.decision, 'RESULT_STORED', JSON.stringify(saved));
    const args = f.finishArgs(discovery, saved);
    const waiting = f.call('record_workflow', args);
    assert.equal(history(waiting).status, 'CHECK_GAPS');
    const resolved = { ...args, revision: history(waiting).revision, gaps_resolved: true };
    const accepted = f.call('record_workflow', resolved);
    assert.equal(accepted.decision, 'COMPLETE');
    assert.equal(history(accepted).status, 'prompt-engineer');
    assert.equal(f.call('record_workflow', resolved).decision, 'REPLAYED');
    assert.equal(history(f.resume(discovery)).completed_stages, 2);
    const first = f.next(accepted);
    const stopped = f.complete(first, null, 'blocked');
    const retried = f.next(stopped, {}, 'Corrigido antes de publicar.');
    const packet = fields(f.call('read_workflow_context', ref(retried)).context);
    assert(Array.isArray(packet.inputs));
    assert.deepEqual(
        packet.inputs.map((item: unknown) => fields(item).handoff_id),
        ['T1-1-1', 'T1-2-2', 'T1-3-3'],
    );
    assert.equal(f.payload(retried).refinement_round, 1);

    const required = route();
    const material = fields(output.result);
    const items = fields(material.attachments).items;
    assert(Array.isArray(items));
    fields(items[0]).materiality = 'REQUIRED';
    const blocked = f.complete(required, material, 'partial');
    assert.equal(blocked.code, 'REQUIRED_ATTACHMENT');
    const { workflow_id, revision } = history(blocked);
    assert.equal(
        f.call('record_workflow', { workflow_id, revision, gaps_resolved: true }).workflow_error,
        'WORKFLOW_RESULT_REF',
    );
    assert.equal(history(f.resume(required)).status, 'STOP');
});

test('a pre-publication retry preserves the original request and prior answers without granting extra rounds', (t) => {
    const f = fixture(t);
    const scope = { repositories: ['original'], revision: 'main', environment: 'test' };
    const routed = f.complete(f.start(), ready({ scope }));
    assert.equal(f.next(routed, { request: 'Outro objetivo.' }).workflow_error, 'WORKFLOW_SCOPE');
    assert.equal(f.next(routed, { refinement_round: 2 }).workflow_error, 'WORKFLOW_ANSWER_REQUIRED');
    assert.equal(f.next(routed, { clarification_history: [{}] }).workflow_error, 'WORKFLOW_ANSWER_REQUIRED');
    const first = f.next(routed, { request, refinement_round: 1, clarification_history: [] });
    assert.deepEqual(f.payload(first).scope, scope);
    const answer = {
        handoff_id: ref(first).handoff_id,
        channel: 'ask_questions',
        question: 'Qual fluxo?',
        answer: 'Login',
    };
    const stopped = f.complete(
        first,
        { status: 'BLOCKED', refinement_round: 2, clarification_history: [answer] },
        'blocked',
    );
    assert.equal(f.next(stopped, { clarification_history: [] }, 'Retomar').workflow_error, 'WORKFLOW_ANSWER_REQUIRED');
    const second = f.next(stopped, {}, 'Acesso restabelecido.');
    assert.deepEqual(f.payload(second).clarification_history, [answer]);
    assert.equal(f.payload(second).refinement_round, 2);
    const invalid = f.complete(second, { status: 'BLOCKED', clarification_history: [] }, 'blocked');
    assert.equal(f.next(invalid, {}, 'Retomar').workflow_error, 'WORKFLOW_ANSWER_REQUIRED');
});

test('implementation is pinned to the plan accepted from code validation', (t) => {
    const f = fixture(t);
    const route = f.complete(f.start(), ready({ route_id: 'IMPLEMENTATION' }));
    const request_id = 'prep-' + randomUUID();
    const checkpoint = request_id + ':verified';
    const finding_ids = ['A1'];
    const validate = f.next(route, { intent: 'IMPLEMENT', checkpoint, finding_ids });
    const plan_sha256 = '2'.repeat(64);
    const approved = f.complete(validate, {
        request_id,
        checkpoint,
        finding_ids,
        plan_sha256,
        request,
        unchanged: true,
        validation_status: 'COMPLETE',
        readiness: 'READY_FOR_LT_REVIEW',
        baseline: 'main',
        local_evidence: ['src/index.ts'],
        test_strategy: 'npm test',
        targets: [
            { source_id: 'code', repository: 'abc', branch: 'fix', head: 'a'.repeat(40), files: ['src/index.ts'] },
        ],
    });
    assert.equal(approved.decision, 'COMPLETE', JSON.stringify(approved));
    const authorization = { unchanged: true, implementation_authorized: true };
    assert.equal(f.next(approved, { ...authorization, plan_sha256: '3'.repeat(64) }).workflow_error, 'WORKFLOW_SCOPE');
    const implement = f.next(approved, authorization);
    assert.equal(fields(implement.dispatch).task, 'IMPLEMENT');
    assert.equal(f.payload(implement).plan_sha256, plan_sha256);
    const input = f.payload(implement);
    withWorkflowDb(f.root, (db) =>
        db
            .prepare('UPDATE investigations SET provider=NULL, contract_sha256=? WHERE id=?')
            .run(
                '0683841fe8c81ca84c6e7d6e54ed4af3ba8dbe084571f9126029a421e39b651f',
                String(history(implement).workflow_id),
            ),
    );
    const migration = f.call('prepare_workflow', fields(f.resume(implement).contract_upgrade));
    assert.equal(migration.decision, 'UPGRADED');
    assert.equal(migration.can_dispatch, false);
    assert.deepEqual(f.payload(implement), input);
});

test('an uncertain PR retains its original target and revision for read-only reconciliation', (t) => {
    const f = fixture(t);
    const routed = f.complete(f.start(), ready({ route_id: 'PULL_REQUEST' }));
    const repo = {
        repository: 'https://example.test/org/project',
        base: 'main',
        branch: 'fix',
        head: '1'.repeat(40),
        baseline: '0'.repeat(40),
        paths: ['src/index.ts'],
    };
    const proof = { plan_sha256: 'a'.repeat(64), revision_sha256: 'b'.repeat(64) };
    const publish = f.next(routed, {
        ...proof,
        repositories: [repo],
        pr_authorized: true,
        reviewed_revision: proof.revision_sha256,
    });
    assert.equal(fields(publish.dispatch).task, 'PUBLISH_PR');
    const pending = f.complete(publish, { ...proof, status: 'UNVERIFIED_EFFECT' }, 'pending');
    assert.equal(pending.decision, 'RECONCILE_ONLY');
    assert.equal(f.next(pending, { repositories: [{ ...repo, branch: 'other' }] }).workflow_error, 'WORKFLOW_SCOPE');
    const read = f.next(pending, { repositories: [repo] });
    assert.equal(fields(read.dispatch).task, 'RECONCILE_PR');
    assert.deepEqual(f.payload(read), f.payload(publish));
    const done = f.complete(read, {
        ...proof,
        status: 'PR_VERIFIED',
        pull_requests: [
            {
                ...repo,
                base_sha: repo.baseline,
                url: repo.repository + '/pull/1',
                state: 'OPEN',
                draft: true,
                number: 1,
            },
        ],
    });
    assert.equal(history(done).status, 'END');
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

test('intelligent context stays pinned across active attempt resume and still checks current authorization', async (t) => {
    const f = fixture(t);
    const next = f.next(f.complete(f.start(), ready()));
    const workflow = { workflow_id: String(history(next).workflow_id), handoff_id: String(ref(next).handoff_id) };
    const directory = consultationsDirectory(f.root);
    const baseline = '11111111-2222-4333-8444-555555555555',
        id = '22222222-2222-4333-8444-555555555555';
    const env = {
        NOTEBOOK_ID: baseline,
        NOTEBOOK_INTELLIGENT_ID: id,
        CONSULT_ALLOWED_NOTEBOOK_IDS: id,
        NOTEBOOK_QUERY_MODE: 'intelligent',
    };
    const options = {
        env,
        policy: consultationTargetPolicy(env),
        workflow,
        directory,
        stateFile: path.join(f.root, '.pipeline-state.json'),
        sanitize: (s: string) => s,
        preflight: async () => ({ ok: true }),
        run: async (args: string[]) => {
            assert.equal(args[1], 'list');
            assert.equal(pinnedTarget(directory, workflow)?.notebook_id, id);
            return {
                code: 0,
                stdout: JSON.stringify(
                    args[0] === 'notebook'
                        ? [
                              { id, title: 'Exp' },
                              { id: baseline, title: 'Base' },
                          ]
                        : [{ id: 's', title: 'Fixture', status: 2 }],
                ),
            };
        },
    };
    const first = await prepareContext([], options);
    assert.equal(fields(first.sources).notebook_id, id, JSON.stringify(first));
    env.NOTEBOOK_QUERY_MODE = 'baseline';
    const resumed = await prepareContext([], options);
    assert.deepEqual(resumed.sources, first.sources);
    const revoked = await prepareContext([], {
        ...options,
        policy: consultationTargetPolicy({ NOTEBOOK_ID: baseline }),
    });
    assert.equal(revoked.status, 'BLOQUEADO');
    assert.deepEqual(history(f.resume(next)), history(next));
});

test('distinct stage identities, same executor and task, domain preparation and mandatory human review', (t) => {
    const f = fixture(t);
    const route = registry.routes.SUPPORT_NOTEBOOK!;
    const previous = route.stages;
    const executor = 'fixture-advisor';
    const tasks = ['SAMPLE_PREPARE', 'SAMPLE_CONSULT'];
    registry.agents[executor] = {
        ...registry.agents['notebooklm-consultant']!,
        contracts: tasks,
        prefetch: 'delegated',
    };
    agentTasks[executor] = tasks;
    const bindings = ['sample-first', 'sample-second', 'sample-consultation'];
    t.after(() => {
        route.stages = previous;
        delete registry.agents[executor];
        delete agentTasks[executor];
        for (const key of tasks) delete taskContracts[key];
        for (const key of bindings) delete registry.stages[key];
    });
    taskContracts.SAMPLE_PREPARE = {
        tasks: ['SAMPLE_PREPARE'],
        validateResult: (_payload, result) => result.status === 'READY' && result.manifest === 'synthetic',
    };
    taskContracts.SAMPLE_CONSULT = {
        tasks: ['SAMPLE_CONSULT'],
        review: true,
        inputs: ['SAMPLE_PREPARE'],
        validateInput: (p) => p.manifest === 'synthetic',
        validateResult: (p, r) =>
            p.manifest === r.manifest &&
            r.status === 'OK' &&
            r.report === '# Resultado sintético' &&
            isRecord(r.review) &&
            r.review.markdown === r.report &&
            r.review.checkpoint === 'sample-1',
    };
    for (const [i, id] of bindings.entries()) {
        const task = tasks[Number(i === 2)]!;
        registry.stages[id] = { executor, id, task, contract: task };
    }
    route.stages = bindings;
    const router = f.start({ request, private_jira: 'irrelevant-data' });
    const accepted = f.complete(router, ready());
    const first = f.next(accepted);
    assert.equal(fields(first.dispatch).stage_id, 'sample-first');
    const prep = { status: 'READY', manifest: 'synthetic' };
    const second = f.next(f.complete(first, prep));
    assert.equal(fields(second.dispatch).stage_id, 'sample-second');
    assert.equal(fields(second.dispatch).agent, executor);
    assert.equal(fields(second.dispatch).task, fields(first.dispatch).task);
    const prepared = f.complete(second, prep);
    assert.equal(f.next(prepared).workflow_error, 'WORKFLOW_HANDOFF');
    const payload = { manifest: 'synthetic' };
    assert.equal(
        f.call('prepare_workflow', { ...f.nextArgs(prepared), payload, input_refs: [ref(router).handoff_id] })
            .workflow_error,
        'WORKFLOW_INPUT_REFS',
    );
    const consult = f.next(prepared, payload);
    assert.equal(consult.next_action, 'DISPATCH');
    const projected = () => fields(f.call('read_workflow_context', ref(consult)).context);
    const context = projected();
    assert.equal(context.contract, 'SAMPLE_CONSULT');
    assert(!/irrelevant-data|notebook_id|prepared_ref/.test(JSON.stringify(context)));
    assert(Array.isArray(context.inputs));
    assert.deepEqual(
        context.inputs.map((i) => fields(i).handoff_id),
        [ref(first).handoff_id, ref(second).handoff_id],
    );
    assert.equal(f.resume(consult).next_action, 'RECOVER');
    assert.deepEqual(projected(), context);
    assert.equal(
        f.submit(
            consult,
            receipt(consult, {
                ...payload,
                status: 'OK',
                report: '# Resultado sintético',
                review: { checkpoint: 'sample-1', markdown: 'changed' },
            }),
        ).decision,
        'INVALID_RECEIPT',
    );
    const reported = f.complete(consult, {
        ...payload,
        status: 'OK',
        report: '# Resultado sintético',
        review: { checkpoint: 'sample-1', markdown: '# Resultado sintético' },
    });
    assert.equal(reported.next_action, 'PRESENT_REPORT');
    assert.equal(history(reported).status, 'AWAITING_USER_DECISION');
    assert.equal(f.next(reported).workflow_error, 'WORKFLOW_WAITING');
    const { workflow_id, revision } = history(reported);
    const close = f.call('record_workflow', {
        workflow_id,
        revision,
        review_decision: 'CLOSE',
        checkpoint: 'sample-1',
    });
    assert.equal(close.next_action, 'COMPLETE');
});

test('stored stage, composition and original version constrain resumption and recording', (t) => {
    const f = fixture(t);
    const start = f.start();
    const id = String(history(start).workflow_id);
    const update = (sql: string) => withWorkflowDb(f.root, (db) => db.prepare(sql).run(id));
    update("UPDATE workflow_attempts SET stage_id='other' WHERE workflow_id=?");
    assert.equal(f.submit(start).workflow_error, 'WORKFLOW_HANDOFF');
    assert.equal(f.call('read_workflow_context', ref(start)).workflow_error, 'WORKFLOW_CONTEXT_INVALID');
    update("UPDATE investigations SET composition='[]' WHERE id=?");
    assert.equal(f.submit(start).decision, 'INVALID_WORKFLOW');
    assert.equal(f.resume(start).can_dispatch, false);
});

test('only unambiguous old reservations can be rebound, with transactional rollback on conflict', (t) => {
    for (const mode of ['normal', 'corrupt', 'incomplete', 'invalid-route', 'out-of-order']) {
        const f = fixture(t);
        const first = f.start();
        const initial = f.complete(first, ready());
        const next = f.next(initial);
        const id = String(history(next).workflow_id);
        withWorkflowDb(f.root, (db) => {
            db.exec(
                "UPDATE investigations SET composition=NULL, contract_sha256='256280dee475c363c145fcdf8e19d278246165af6b100d72f615a8b5492e2599';UPDATE workflow_attempts SET stage_id=NULL",
            );
            if (mode === 'corrupt') db.exec("UPDATE workflow_attempts SET agent='unknown' WHERE status='RESERVED'");
            if (mode === 'incomplete') db.exec('DELETE FROM workflow_attempts');
            if (mode === 'invalid-route') db.exec("UPDATE investigations SET route_id='UNKNOWN'");
            if (mode === 'out-of-order') db.exec('UPDATE workflow_steps SET position=4');
        });
        const view = f.resume(next);
        assert.equal(view.can_dispatch, false);
        const result = f.call('prepare_workflow', fields(view.contract_upgrade));
        if (mode !== 'normal') {
            assert.equal(result.decision, 'INVALID_WORKFLOW');
            assert.equal(
                withWorkflowDb(
                    f.root,
                    (db) => db.prepare('SELECT count(*) n FROM workflow_attempts WHERE stage_id IS NOT NULL').get()?.n,
                ),
                0,
            );
        } else {
            assert.equal(result.decision, 'UPGRADED', JSON.stringify(result));
            assert.equal(fields(history(result).pending_attempt).status, 'UNCERTAIN');
            assert.equal(fields(history(result).pending_attempt).stage_id, 'preparation');
            assert.equal(history(result).workflow_id, id);
        }
    }
});

test('reconciling a reservation never changes the original context, even at a new revision', (t) => {
    const f = fixture(t);
    const start = f.start();
    const { workflow_id, revision } = history(start);
    const original = f.call('read_workflow_context', ref(start));
    const later = f.call('prepare_workflow', {
        operation: 'reconcile',
        workflow_id,
        revision,
        handoff_id: ref(start).handoff_id,
        disposition: 'unknown',
    });
    assert.notEqual(history(later).revision, revision);
    assert.deepEqual(f.call('read_workflow_context', ref(start)).context, original.context);
    withWorkflowDb(f.root, (db) =>
        db.exec('UPDATE workflow_attempts SET reserved_revision=NULL,projection_sha256=NULL,stage_id=NULL'),
    );
    assert.equal(fields(f.call('read_workflow_context', ref(start)).context).legacy, true);
});

test('a pending catalog choice resumes SELECT_CONTEXT with the exact answer binding', (t) => {
    const f = fixture(t);
    const initial = f.complete(f.start(), ready({ route_id: 'NOTEBOOK_CATALOG' }));
    const first = f.next(initial);
    const catalog_sha256 = 'c'.repeat(64);
    const waiting = f.complete(
        first,
        {
            status: 'NEEDS_SELECTION',
            question: 'Qual notebook?',
            options: ['A', 'B'],
            selection_type: 'notebook',
            catalog_sha256,
        },
        'pending',
    );
    const resumed = f.resume(waiting);
    assert.equal(resumed.can_dispatch, false);
    assert.equal(history(resumed).status, 'WAIT_FOR_ANSWER');
    const choice = { handoff_id: ref(first).handoff_id, user_answer: 'B', catalog_sha256, selection_type: 'notebook' };
    assert.equal(f.next(resumed, choice).workflow_error, 'WORKFLOW_RESOLUTION_REQUIRED');
    for (const bad of [
        { user_answer: '' },
        { handoff_id: 'T1-1-1' },
        { catalog_sha256: 'b'.repeat(64) },
        { selection_type: 'sources' },
        { refinement_round: 2 },
    ])
        assert.equal(f.next(resumed, { ...choice, ...bad }, 'B').workflow_error, 'WORKFLOW_ANSWER_REQUIRED');
    const selected = f.next(resumed, choice, 'B');
    assert.equal(fields(selected.dispatch).task, 'SELECT_CONTEXT');
    assert.equal(fields(selected.dispatch).stage_id, fields(first.dispatch).stage_id);
    assert.notEqual(ref(selected).handoff_id, ref(first).handoff_id);
    assert.equal(f.payload(selected).user_answer, 'B');
    assert.equal(f.payload(selected).catalog_sha256, catalog_sha256);
    assert.equal(f.next(resumed, choice, 'B').can_dispatch, false);
    const done = f.complete(selected, { status: 'CATALOG_READY', catalog_sha256 });
    assert.equal(history(done).status, 'END');
});

test('authorship receives the technical opinion while old reservations retain their exact projection', (t) => {
    const f = fixture(t);
    const route = f.complete(f.start(), ready({ route_id: 'LT_REVIEW', delivery_mode: 'MARKDOWN_FILE' }));
    const request_id = 'prep-' + randomUUID();
    const validation = f.next(route, { request_id });
    const prior = {
        validation_status: 'COMPLETE',
        readiness: 'READY_FOR_LT_REVIEW',
        baseline: 'main',
        local_evidence: ['V01 src/file.ts:2'],
        findings: ['A01'],
        limitations: ['Evidência local'],
    };
    const facts = {
        ...prior,
        request_id,
        work_item: { type: 'story' },
        consultation_status: 'OK',
        conclusion: 'Preservar a decisão D01.',
        claims: [{ id: 'V01', verdict: 'CONFIRMED' }],
        as_is: 'Fluxo atual',
        decisions: [{ id: 'D01', rationale: 'V01' }],
        to_be: 'Fluxo proposto',
        contracts: ['interface'],
        impacts: ['consumidor'],
        diagrams: ['sequenceDiagram\nA->>B: pedido'],
        requirements: ['R01'],
        acceptance_criteria: ['AC01'],
        delivery: ['T01'],
        acceptance_trace: ['R01/AC01 → D01/T01'],
        validation_plan: ['caso zero'],
        not_executed: ['integração'],
        risks: ['compatibilidade'],
        open_questions: ['prazo'],
        recommended_next_step: 'Validar em ambiente isolado.',
    };
    const accepted = f.complete(validation, {
        ...facts,
        implementation_diff: 'excluded',
        browser: 'excluded',
        journal: 'excluded',
        pr_authorized: true,
    });
    const docs = f.next(accepted);
    const read = () => f.call('read_workflow_context', ref(docs));
    const current = fields(read().context);
    assert(Array.isArray(current.inputs));
    const validated = fields(current.inputs.find((input) => fields(input).handoff_id === ref(validation).handoff_id));
    assert.deepEqual(fields(validated.receipt).result, facts);
    assert.deepEqual(read().context, current);
    const reduced = structuredClone(current);
    const oldInput = fields(
        (reduced.inputs as Fields[]).find((input) => input.handoff_id === ref(validation).handoff_id),
    );
    fields(oldInput.receipt).result = prior;
    const workflowId = String(history(docs).workflow_id);
    const priorHash = 'c430b4879362b40504fdea666d2db750560dc90b60318013dec7764bfcfd4852';
    const setDigest = (digest: string) =>
        withWorkflowDb(f.root, (db) =>
            db
                .prepare('UPDATE workflow_attempts SET projection_sha256=? WHERE workflow_id=? AND handoff_id=?')
                .run(digest, workflowId, String(ref(docs).handoff_id)),
        );
    setDigest(hash(reduced));
    assert.equal(read().workflow_error, 'WORKFLOW_CONTEXT_INVALID');
    withWorkflowDb(f.root, (db) =>
        db.prepare('UPDATE investigations SET contract_sha256=? WHERE id=?').run(priorHash, workflowId),
    );
    assert.deepEqual(read().context, reduced);
    // Both upgrades can occur at the same business revision. Only the first
    // contract sealed the reduced LT view, even though both reduced CONSULT.
    const intermediate = '3bbad617c611ac46723bdfb3976373834175d474309385b69fce359316117169';
    for (const [from_sha256, to_sha256] of [
        [priorHash, intermediate],
        [intermediate, String(history(docs).contract_sha256)],
    ] as const) {
        withWorkflowDb(f.root, (db) =>
            applyUpgrade(db, {
                operation: 'upgrade',
                workflow_id: workflowId,
                revision: Number(history(docs).revision),
                from_sha256,
                to_sha256,
            }),
        );
        assert.deepEqual(read().context, reduced);
    }
    setDigest(hash({ ...reduced, revision: 0 }));
    assert.equal(read().workflow_error, 'WORKFLOW_CONTEXT_INVALID');
});

test('a recovered consultation gives both consumers the same evidence without provider content', () => {
    const facts = {
        request_id: 'prep-' + randomUUID(),
        conclusion: { summary: 'Recuperado.' },
        limitations: ['Parcial.'],
    };
    const task = 'RECOVER_CONSULTATION';
    for (const consumer of ['AUTHOR_DELIVERABLE', 'VALIDATE_CODE']) {
        const result = {
            ...facts,
            answer: 'raw',
            answer_markdown: 'raw',
            transport_status: 'OK',
            provider: 'excluded',
        };
        assert.deepEqual(projectReceipt(consumer, { task, result }), { task, result: facts });
    }
});

test('document authors get validated findings and limits without the implementation diff or transport state', () => {
    const facts = {
        local_evidence: ['src/file.ts:2'],
        readiness: 'READY_FOR_LT_REVIEW',
        limitations: ['synthetic'],
        baseline: 'main',
    };
    const receipt = {
        task: 'VALIDATE_CODE',
        result: { ...facts, implementation_diff: 'unrelated', browser: 'unrelated' },
    };
    assert.deepEqual(projectReceipt('AUTHOR_DELIVERABLE', receipt), { task: 'VALIDATE_CODE', result: facts });
});

test('unrelated catalog material cannot reenter a documentation handoff through explicit payload', (t) => {
    const f = fixture(t);
    const routed = f.complete(f.start(), ready({ route_id: 'DIRECT', delivery_mode: 'MARKDOWN_FILE' }));
    assert.equal(f.next(routed, { notebook_candidates: ['private'] }).workflow_error, 'WORKFLOW_SCOPE');
});
test('two independent controllers link only one consultative child, keeping uncertainty and legacy forks visible', async (t) => {
    const f = fixture(t);
    const parent = f.complete(f.start(), ready());
    const id = String(history(parent).workflow_id);
    // Synthetic closed parent. The complete consultation and chain are exercised in workflow-local.
    withWorkflowDb(f.root, (db) => {
        db.prepare("UPDATE investigations SET status='END' WHERE id=?").run(id);
        db.prepare("UPDATE agent_receipts SET checkpoint='fixture' WHERE workflow_id=?").run(id);
        db.prepare("INSERT INTO user_decisions VALUES (?,3,'fixture','DELIVER',0)").run(id);
    });
    const start = (start_key: string) =>
        f.call('prepare_workflow', { operation: 'start', parent_workflow_id: id, start_key, payload: { request } });
    const keys = [randomUUID(), randomUUID()];
    const children = keys.map((k) => f.complete(start(k), ready()));
    const results = await Promise.all(children.map((c) => subprocess(f.root, 'prepare_workflow', f.nextArgs(c))));
    assert.equal(results.filter((r) => r.can_dispatch).length, 1, JSON.stringify(results));
    const winner = results.find((r) => r.can_dispatch)!;
    const index = results.findIndex((r) => !r.can_dispatch);
    const blocked = results[index]!;
    assert.equal(blocked.workflow_error, 'ROUND_ALREADY_LINKED');
    assert.deepEqual(history(blocked), history(winner));
    const replay = start(keys[1 - index]!);
    assert.equal(replay.decision, 'REPLAYED');
    assert.equal(replay.can_dispatch, false);
    const uncertain = f.call('prepare_workflow', {
        ...f.nextArgs(winner),
        operation: 'reconcile',
        handoff_id: ref(winner).handoff_id,
        disposition: 'unknown',
    });
    assert.equal(uncertain.decision, 'RECONCILE_REQUIRED', JSON.stringify(uncertain));
    const waiting = f.next(children[index]!);
    assert.equal(waiting.can_dispatch, false);
    assert.deepEqual(history(waiting), history(uncertain));
    assert.equal(fields(history(waiting).pending_attempt).status, 'UNCERTAIN');
    const review = f.complete(start(randomUUID()), ready({ route_id: 'LT_REVIEW' }));
    assert.equal(fields(f.next(review).dispatch).task, 'VALIDATE_CODE');
    // Import a second historical reservation. Neither sibling is selected by row order.
    withWorkflowDb(f.root, (db) =>
        db
            .prepare(
                `INSERT INTO workflow_attempts
        (workflow_id,handoff_id,revision,agent,task,handoff,handoff_sha256,status,created_at,updated_at)
        VALUES(?,'T1-2-2',3,'prompt-engineer','REFINE_PROMPT','{}',?,'UNCERTAIN',0,0)`,
            )
            .run(String(history(children[index]!).workflow_id), 'a'.repeat(64)),
    );
    const ambiguous = f.next(f.complete(start(randomUUID()), ready()));
    assert.equal(ambiguous.workflow_error, 'ROUND_LINK_AMBIGUOUS');
    assert.equal(ambiguous.can_dispatch, false);
    assert.equal(ambiguous.history, undefined);
});
