import { copyAgentRuntime } from './agent-runtime-fixture.ts';
import assert from 'node:assert/strict';
import childProcess, { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';
import { projectRoot } from '../src/shared/project-root.ts';
import { withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import { initializeWorkflowDb } from '../tools/workflow-storage.ts';
import { workflowServer } from '../tools/workflow-mcp.ts';
import { workflowContractHash } from '../tools/workflow-contract-version.ts';

type Reply = {
    decision: string;
    workflow_error?: string;
    next_step?: string;
    code?: string;
    can_dispatch?: boolean;
    history: { workflow_id: string; contract_sha256: string; revision: number };
    dispatch: { task: string; context_ref: object };
};

function liveServer(t: TestContext) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow live-'));
    for (const file of ['package.json', 'src']) {
        fs.cpSync(path.join(projectRoot, file), path.join(root, file), { recursive: true, filter: () => true });
    }
    copyAgentRuntime(root);
    initializeWorkflowDb(root);
    const child = spawn(process.execPath, ['tools/workflow-mcp.ts'], { cwd: root, windowsHide: true });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const exited = once(child, 'exit');
    t.after(async () => {
        child.stdin.end();
        const [status] = await exited;
        fs.rmSync(root, { recursive: true, force: true });
        assert.equal(status, 0);
    });
    let sequence = 0;
    const call = async (name: string, args: object) => {
        const id = 'frame-' + ++sequence;
        const frame = { jsonrpc: '2.0', method: 'tools/call', id, params: { name, arguments: args } };
        child.stdin.write(JSON.stringify(frame) + '\n');
        const line = await lines.next();
        assert(!line.done);
        const reply = JSON.parse(line.value) as {
            id: string;
            result: { structuredContent: Reply; content: { text: string }[]; isError: boolean };
        };
        assert.equal(reply.id, id);
        const { structuredContent: value, content, isError } = reply.result;
        assert.equal(content[0]?.text, value.decision);
        assert.equal(isError, value.decision.startsWith('INVALID_'));
        return value;
    };
    return { root, call };
}

const start = () => ({
    operation: 'start',
    start_key: randomUUID(),
    payload: {
        request:
            'existe um subbug SQUAD-125 no jira que preciso corrigir, identifique o problema e me retorne a solucao tecnica',
    },
});

test('a missing contract, a second update or a lost reload response cannot trigger a second execution', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-reload-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    initializeWorkflowDb(root);
    const server = workflowServer(root);
    const intake = start();
    const call = (name: string) => {
        const line = JSON.stringify({
            jsonrpc: '2.0',
            method: 'tools/call',
            id: 9,
            params: { name, arguments: intake },
        });
        const reply = server(line);
        assert(reply);
        assert(!JSON.stringify(reply).includes(intake.payload.request));
        return reply;
    };
    const prepare = () => {
        const reply = call('prepare_workflow');
        assert('result' in reply);
        return (reply.result as { structuredContent: Reply }).structuredContent;
    };
    const file = path.join(projectRoot, 'tools/workflow-rules.ts');
    const read = fs.readFileSync;
    let available = false;
    const guard = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
        if (args[0] !== file) return read(...args);
        if (!available) throw new Error('unreadable');
        return Buffer.from('a transient version absent when the child loads');
    });
    const missing = prepare();
    assert.equal(missing.workflow_error, 'WORKFLOW_CONTRACT_UNAVAILABLE');
    assert.equal(missing.can_dispatch, false);
    assert.match(missing.next_step!, /start_key/);
    const check = call('check_workflow');
    assert('error' in check);
    assert.equal(check.error.code, -32603);
    available = true;
    // The real child sees a different revision. It must reject the frame before opening a transaction.
    assert.equal(prepare().workflow_error, 'WORKFLOW_RELOAD_FAILED');
    const lost = t.mock.method(
        childProcess,
        'spawnSync',
        () => ({ status: null, stdout: '' }) as { status: number | null; stdout: string },
    );
    for (const response of [
        { status: null, stdout: '' },
        { status: 0, stdout: '{invalid' },
        { status: 0, stdout: 'null' },
        { status: 0, stdout: '{"id":8}' },
        { status: 0, stdout: '{"id":9,"jsonrpc":"1.0"}' },
        { status: 0, stdout: '{"id":9,"jsonrpc":"2.0","error":{}}' },
    ]) {
        lost.mock.mockImplementationOnce(() => response);
        const blocked = prepare();
        assert.equal(blocked.workflow_error, 'WORKFLOW_RELOAD_FAILED');
        assert.equal(blocked.can_dispatch, false);
    }
    assert.equal(lost.mock.callCount(), 6);
    lost.mock.restore();
    guard.mock.restore();
    assert.equal(
        withWorkflowDb(root, (db) => db.prepare('SELECT count(*) AS n FROM investigations').get()?.n),
        0,
    );
    assert.equal(prepare().decision, 'PREPARED');
});

test('a pinned child keeps the original tool set and stops if disk changes again after import', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-pinned-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    initializeWorkflowDb(root);
    const digest = workflowContractHash();
    // The worker's baseline matches its parent. Only the next read sees an update.
    const preload = `import fs from 'node:fs';
        const read = fs.readFileSync;
        let loaded = false;
        fs.readFileSync = (file, ...args) => {
            if (String(file).endsWith('workflow-rules.ts') && !args.length) {
                if (loaded) return Buffer.from('another update');
                loaded = true;
            }
            return read(file, ...args);
        };`;
    const input =
        JSON.stringify({
            jsonrpc: '2.0',
            method: 'tools/call',
            id: 3,
            params: { name: 'prepare_workflow', arguments: start() },
        }) + '\n';
    const run = (enabled: boolean) => {
        const child = childProcess.spawnSync(
            process.execPath,
            [
                '--import',
                'data:text/javascript,' + encodeURIComponent(preload),
                path.join(projectRoot, 'tools/workflow-mcp.ts'),
                '--pinned',
                digest,
                String(enabled),
                root,
            ],
            { input, encoding: 'utf8', windowsHide: true, timeout: 15000 },
        );
        assert.equal(child.status, 0, child.stderr);
        return JSON.parse(child.stdout) as { error?: { code: number }; result?: { structuredContent: Reply } };
    };
    assert.equal(run(false).error?.code, -32602);
    assert.equal(run(true).result?.structuredContent.workflow_error, 'WORKFLOW_RELOAD_FAILED');
    assert.equal(
        withWorkflowDb(root, (db) => db.prepare('SELECT count(*) AS n FROM investigations').get()?.n),
        0,
    );
});

test('a running stdio server loads the updated contract for new starts and never rebinds an existing flow', async (t) => {
    const { root, call } = liveServer(t);
    const route = { operation: 'validate_route', route_id: 'LT_EXTERNAL_NOTEBOOK', delivery_mode: 'CHAT' };
    assert.equal((await call('check_workflow', route)).decision, 'ROUTE');
    const original = start();
    const first = await call('prepare_workflow', original);
    assert.equal(first.decision, 'PREPARED');
    const catalog = path.join(root, '.github/agents/catalog.yaml');
    const previous = fs.readFileSync(catalog, 'utf8');
    const stamp = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(catalog, stamp, stamp);
    const before = fs.statSync(catalog);
    assert.equal((await call('check_workflow', route)).decision, 'ROUTE');
    fs.writeFileSync(catalog, previous.replaceAll('LT_EXTERNAL_NOTEBOOK', 'QA_EXTERNAL_NOTEBOOK'));
    fs.utimesSync(catalog, stamp, stamp);
    assert.equal(fs.statSync(catalog).size, before.size);
    assert.equal(fs.statSync(catalog).mtimeMs, before.mtimeMs);
    const intake = start();
    const fresh = await call('prepare_workflow', intake);
    assert.equal(fresh.decision, 'PREPARED', JSON.stringify(fresh));
    assert.equal(fresh.can_dispatch, true);
    assert.equal(fresh.dispatch.task, 'CLASSIFY_INTENT');
    assert.notEqual(fresh.history.contract_sha256, first.history.contract_sha256);
    assert.equal((await call('check_workflow', route)).code, 'ROUTE_UNKNOWN');
    assert.equal((await call('check_workflow', { ...route, route_id: 'QA_EXTERNAL_NOTEBOOK' })).decision, 'ROUTE');
    for (const [args, prepared] of [
        [original, first],
        [intake, fresh],
    ] as const) {
        const replay = await call('prepare_workflow', args);
        assert.equal(replay.decision, 'REPLAYED');
        assert.equal(replay.can_dispatch, false);
        assert.deepEqual(replay.history, prepared.history);
    }
    const { workflow_id, revision } = first.history;
    const blocked = await call('prepare_workflow', { operation: 'next', workflow_id, revision });
    assert.equal(blocked.workflow_error, 'WORKFLOW_CONTRACT_CHANGED');
    assert.equal(blocked.can_dispatch, false);
    assert.deepEqual((await call('resume_workflow', { workflow_id })).history, first.history);
    assert.equal((await call('read_workflow_context', first.dispatch.context_ref)).decision, 'CONTEXT');
    fs.writeFileSync(catalog, previous);
    assert.equal((await call('check_workflow', route)).decision, 'ROUTE');
    assert.equal(
        withWorkflowDb(root, (db) => db.prepare('SELECT count(*) AS n FROM workflow_attempts').get()?.n),
        2,
    );
});
