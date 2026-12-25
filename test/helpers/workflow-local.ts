import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { workflowServer } from '../../tools/workflow-mcp.ts';
import { initializeWorkflowDb } from '../../tools/workflow-storage.ts';
import { isRecord } from '../../src/shared/validation.ts';
import type { Fields } from '../../tools/workflow-history.ts';

export function obj(value: unknown) {
    assert(isRecord(value), JSON.stringify(value));
    return value;
}
export const request = 'Explique o fluxo de aprovação de pedidos e o erro MINIMUM_ORDER.';
export function workspace(t: TestContext) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-e2e-'));
    t.after(() => fs.rmSync(root, { force: true, recursive: true }));
    initializeWorkflowDb(root);
    function configure(value: string, scope = '') {
        fs.writeFileSync(
            path.join(root, '.env'),
            'CONSULTATION_PROVIDER=' +
                value +
                '\nCONSULT_LOCAL_ALLOWED_SCOPES=' +
                scope +
                '\nNOTEBOOK_ID=\nNOTEBOOK_INTELLIGENT_ID=\n',
        );
    }
    let handle = workflowServer(root);
    function restart() {
        handle = workflowServer(root);
    }
    function call(name: string, args: Fields) {
        const raw = handle(
            JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', id: 1, params: { name, arguments: args } }),
        );
        const reply = obj(obj(obj(JSON.parse(JSON.stringify(raw))).result).structuredContent);
        if (name === 'recover_local_report' || reply.code) {
            const { decision, ...detail } = reply;
            assert.deepEqual(obj(obj(raw).result).content, [
                { type: 'text', text: decision },
                { type: 'text', text: JSON.stringify(detail) },
            ]);
        }
        if (['read_local_evidence', 'search_local_evidence'].includes(name))
            assert(Buffer.byteLength(JSON.stringify(raw)) <= 8192);
        return reply;
    }
    function start(options: Fields = {}) {
        return call('prepare_workflow', {
            operation: 'start',
            start_key: randomUUID(),
            payload: { request },
            ...options,
        });
    }
    function run(name: string, s: Fields, data: Fields = {}) {
        return call(name, { ...ref(s), ...data });
    }
    const next = (s: Fields, extra: Fields = {}) =>
        call('prepare_workflow', { operation: 'next', ...flow(s), ...extra });
    function complete(s: Fields, receipt: unknown) {
        const saved = run('submit_workflow_result', s, { receipt });
        assert.equal(saved.decision, 'RESULT_STORED', JSON.stringify(saved));
        const args = { ...flow(s), selected_agent: obj(s.dispatch).agent, result_ref: saved.result_ref };
        const done = call('record_workflow', args);
        assert(done.history, JSON.stringify(done));
        return done;
    }
    function make(s: Fields, result: Fields, outcome = 'completed') {
        return {
            id: ref(s).handoff_id,
            agent: obj(s.dispatch).agent,
            task: obj(s.dispatch).task,
            return_to: 'agent-root',
            outcome,
            result,
        };
    }
    return { root, call, start, configure, run, next, complete, make, restart };
}
export function ref(step: Fields) {
    assert(step.can_dispatch, JSON.stringify(step));
    const { workflow_id, handoff_id } = obj(obj(step.dispatch).context_ref);
    return { workflow_id, handoff_id };
}
export function flow(step: Fields) {
    const { workflow_id, revision } = obj(step.history);
    return { workflow_id, revision };
}
