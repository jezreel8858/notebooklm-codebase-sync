import childProcess from 'node:child_process';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { workflowServer } from '../tools/workflow-mcp.ts';
import { initializeWorkflowDb } from '../tools/workflow-storage.ts';
import { generateLocalFixture } from './helpers/local-pipeline.ts';
import { verifyLocalReview } from '../tools/local-review.ts';
import { isRecord } from '../src/shared/validation.ts';
import { withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import { sha256 } from '../src/shared/identity.ts';
import { isPreparedId } from '../tools/consultation-paths.ts';
import type { Fields } from '../tools/workflow-history.ts';

function obj(value: unknown) {
    assert(isRecord(value), JSON.stringify(value));
    return value;
}
const request = 'Explique o fluxo de aprovação de pedidos e o erro MINIMUM_ORDER.';
function workspace(t: TestContext) {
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
    const handle = workflowServer(root);
    function call(name: string, args: Fields) {
        const raw = handle(
            JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', id: 1, params: { name, arguments: args } }),
        );
        const reply = obj(obj(obj(JSON.parse(JSON.stringify(raw))).result).structuredContent);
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
    return { root, call, start, configure };
}
function ref(step: Fields) {
    assert(step.can_dispatch, JSON.stringify(step));
    const { workflow_id, handoff_id } = obj(obj(step.dispatch).context_ref);
    return { workflow_id, handoff_id };
}
function flow(step: Fields) {
    const { workflow_id, revision } = obj(step.history);
    return { workflow_id, revision };
}
test('provider is fixed after replay, invalid values fail and independent routes require no catalog', (t) => {
    const { call, start, configure, root } = workspace(t);
    const oversized = obj(
        workflowServer(root)(
            JSON.stringify({
                jsonrpc: '2.0',
                method: 'tools/call',
                id: 'ã'.repeat(5000),
                params: { name: 'read_local_evidence', arguments: {} },
            }),
        ),
    );
    assert.equal(oversized.id, null);
    assert.equal(obj(oversized.error).code, -32600);
    assert(Buffer.byteLength(JSON.stringify(oversized)) <= 8192);
    const start_key = randomUUID();
    const remote = start({ start_key });
    assert.equal(obj(remote.history).provider, 'notebooklm');
    configure('unknown');
    assert.equal(start().workflow_error, 'CONSULTATION_PROVIDER_INVALID');
    assert.equal(obj(start({ start_key }).history).provider, 'notebooklm');
    assert.equal(call('resolve_local_context', { ...ref(remote), terms: ['orders'] }).workflow_error, 'LOCAL_PROVIDER');
    configure('local');
    const local = start();
    assert.equal(obj(local.history).provider, 'local');
    assert.equal(call('resolve_local_context', { ...ref(local), terms: ['orders'] }).workflow_error, 'LOCAL_PHASE');
    const saved = call('submit_workflow_result', {
        ...ref(local),
        receipt: {
            id: ref(local).handoff_id,
            task: 'CLASSIFY_INTENT',
            agent: 'agent-router',
            return_to: 'agent-root',
            outcome: 'completed',
            result: {
                router: 'agent-router',
                status: 'READY',
                route_id: 'DIRECT',
                delivery_mode: 'CHAT',
                scope: { sources: [] },
                objective: request,
                output_requirements: {},
            },
        },
    });
    const done = call('record_workflow', {
        ...flow(local),
        selected_agent: 'agent-router',
        result_ref: saved.result_ref,
    });
    assert(done.history, JSON.stringify({ saved, done }));
    assert.equal(obj(done.history).status, 'END', JSON.stringify(done));
});
for (const packaging of ['consolidated', 'hybrid'] as const)
    test(
        'local ' +
            packaging +
            ' real generation, sealed delivery, recovery, G11 and independent scope without NotebookLM',
        async (t) => {
            const { root, call, start, configure } = workspace(t);
            const { scope, commit } = await generateLocalFixture(
                root,
                packaging,
                packaging === 'hybrid' ? '"'.repeat(1220) : '',
            );
            const deny = () => assert.fail('unexpected adapter or browser invocation');
            const adapters = [
                t.mock.method(childProcess, 'execFile', deny),
                t.mock.method(childProcess, 'execFileSync', deny),
                t.mock.method(childProcess, 'spawn', deny),
                t.mock.method(childProcess, 'spawnSync', deny),
                t.mock.method(globalThis, 'fetch', deny),
            ];
            configure('local', scope);
            const start_key = randomUUID();
            const router = start({ start_key });
            assert.equal(obj(router.dispatch).agent, 'agent-router');
            configure('notebooklm', scope);
            assert.equal(obj(start({ start_key }).history).provider, 'local');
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
            const lt = packaging === 'hybrid';
            const routed = complete(
                router,
                make(router, {
                    router: 'agent-router',
                    status: 'READY',
                    route_id: lt ? 'LT_NOTEBOOK' : 'SUPPORT_NOTEBOOK',
                    delivery_mode: 'MARKDOWN_FILE',
                    objective: request,
                    scope: { sources: [] },
                    output_requirements: { format: 'markdown', diagram_type: 'flowchart' },
                }),
            );
            let prompt = next(routed);
            assert.equal(obj(prompt.dispatch).task, 'REFINE_LOCAL_PROMPT');
            if (lt) {
                const question = complete(
                    prompt,
                    make(
                        prompt,
                        {
                            status: 'NEEDS_CLARIFICATION',
                            question: null,
                            clarification: { question: 'Qual projeto?', reason: 'Homônimos', missing: 'projeto' },
                        },
                        'pending',
                    ),
                );
                assert.equal(question.next_action, 'ASK_USER');
                prompt = next(question, { resolution: 'Projeto identificado', payload: { user_answer: 'orders' } });
            }
            const terms = ['orders'];
            configure('notebooklm');
            assert.equal(run('resolve_local_context', prompt, { terms }).workflow_error, 'LOCAL_SCOPE_DENIED');
            configure('notebooklm', scope);
            const choices = run('resolve_local_context', prompt, { terms });
            assert.equal(choices.status, 'NEEDS_SELECTION', JSON.stringify(choices));
            const selected = run('resolve_local_context', prompt, {
                terms,
                catalog_id: choices.catalog_id,
                projects: choices.recommended,
                method: lt ? 'root_chat' : 'single',
            });
            assert.equal(selected.status, 'CATALOG_READY', JSON.stringify(selected));
            const prepare = {
                question: request,
                mode: 'business',
                requirements: ['Verificar limite mínimo'],
                diagram_required: false,
            };
            assert.equal(
                run('prepare_local_consultation', prompt, {
                    ...prepare,
                    external_facts: [{ origin: 'chat', text: 'Authorization: Bearer fake-token-for-test' }],
                }).workflow_error,
                'LOCAL_SENSITIVE',
            );
            const prepared = run('prepare_local_consultation', prompt, prepare);
            assert(prepared.receipt, JSON.stringify(prepared));
            assert.deepEqual(run('prepare_local_consultation', prompt).receipt, prepared.receipt);
            assert.equal(
                run('prepare_local_consultation', prompt, { ...prepare, mode: 'bug' }).workflow_error,
                'LOCAL_PREPARATION_CONFLICT',
            );
            assert(!isPreparedId(String(obj(prepared.prepared_ref).request_id)));
            const consultant = next(complete(prompt, prepared.receipt));
            assert.equal(obj(consultant.dispatch).agent, 'artifact-consultant');
            assert.equal(obj(consultant.dispatch).task, 'CONSULT_ARTIFACTS');
            assert.deepEqual(run('prepare_local_consultation', consultant).prepared_ref, prepared.prepared_ref);
            const started = performance.now();
            const search = run('search_local_evidence', consultant, { terms: ['MINIMUM_ORDER'] });
            assert(Array.isArray(search.hits), JSON.stringify(search));
            const hit = obj(search.hits.find((h) => obj(h).kind === 'code'));
            const evidence_ref = hit.evidence_ref;
            const answer = {
                status: lt ? 'PARCIAL' : 'OK',
                conclusion: 'O total mínimo é 10.',
                evidence: [evidence_ref],
                limitations: lt ? ['Sem reprodução em produção.'] : [],
                findings: [{ text: 'Rejeita totais abaixo de 10.', support: 'supported', refs: [evidence_ref] }],
                flow: 'Pedido passa pelo approve.',
                diagram: 'flowchart LR\nPedido --> Validar',
            };
            const finalize = (changes: Fields = {}) =>
                run('finalize_local_report', consultant, { result: { ...answer, ...changes } });
            assert.equal(finalize().workflow_error, 'LOCAL_UNDELIVERED');
            const read = () => run('read_local_evidence', consultant, { evidence_ref });
            assert.equal(
                run('read_local_evidence', consultant, { evidence_ref: '../orders.ts' }).workflow_error,
                'LOCAL_REF',
            );
            configure('local');
            assert.equal(read().workflow_error, 'LOCAL_SCOPE_DENIED');
            configure('notebooklm', scope);
            const beforeRead = performance.now();
            const block = read();
            t.diagnostic(
                JSON.stringify({
                    packaging,
                    read_mcp_ms: performance.now() - beforeRead,
                    elapsed_since_search_ms: performance.now() - started,
                    read_json_bytes: Buffer.byteLength(JSON.stringify(block)),
                }),
            );
            assert.match(String(block.text), /MINIMUM_ORDER/, JSON.stringify(block));
            assert.equal(obj(block.usage).reads, 1);
            assert.deepEqual(read(), block);
            assert.equal(finalize({ evidence: ['inventada'] }).workflow_error, 'LOCAL_UNDELIVERED');
            assert.equal(finalize({ diagram: '' }).workflow_error, 'LOCAL_DIAGRAM');
            assert.equal(
                finalize({ findings: [{ text: 'incerto', refs: [], support: 'supported' }] }).workflow_error,
                'LOCAL_CLAIM',
            );
            assert.equal(
                finalize({ relationships: [{ ...answer.findings[0], source: 'x', target: 'y' }] }).workflow_error,
                'LOCAL_RELATION',
            );
            assert.equal(
                finalize({ findings: [{ ...answer.findings[0], support: ['hypothesis'] }] }).workflow_error,
                'LOCAL_CLAIM',
            );
            assert.equal(finalize({ conclusion: '![pixel][1]' }).workflow_error, 'LOCAL_SENSITIVE');
            assert.equal(finalize({ conclusion: 'Referência falsa [E99]' }).workflow_error, 'LOCAL_CITATION');
            assert.equal(finalize({ limitations: ['Origem [E99]'] }).workflow_error, 'LOCAL_CITATION');
            const saved = finalize();
            assert(saved.receipt, JSON.stringify(saved));
            assert.deepEqual(finalize(), saved);
            assert.equal(finalize({ conclusion: 'Outra' }).workflow_error, 'LOCAL_REPORT_CONFLICT');
            const recovery = run('recover_local_report', consultant);
            assert.deepEqual(recovery.receipt, saved.receipt);
            const result = obj(obj(saved.receipt).result);
            assert.equal(sha256(String(recovery.markdown)), obj(result.report_ref).sha256);
            assert.match(String(recovery.markdown), /total mínimo é 10/);
            assert.equal(
                run('submit_workflow_result', consultant, {
                    receipt: { ...obj(saved.receipt), result: { ...result, conclusion: 'Inventada' } },
                }).workflow_error,
                'LOCAL_RECEIPT',
            );
            const savedReceipt = run('submit_workflow_result', consultant, { receipt: saved.receipt });
            const resume = call('resume_workflow', { workflow_id: ref(consultant).workflow_id });
            assert.equal(resume.next_action, 'RECORD');
            assert.deepEqual(obj(resume.history).result_ref, savedReceipt.result_ref);
            const gate = complete(consultant, recovery.receipt);
            assert.equal(obj(gate.history).status, 'AWAITING_USER_DECISION');
            assert.equal(gate.next_action, 'PRESENT_REPORT');
            assert.equal(next(gate).workflow_error, 'WORKFLOW_WAITING');
            const checkpoint = String(obj(gate.history).checkpoint);
            assert.throws(() => verifyLocalReview(root, checkpoint));
            assert.equal(run('recover_local_report', consultant).markdown, recovery.markdown);
            const filename = path.join(root, String(obj(result.report_ref).path));
            fs.appendFileSync(filename, 'changed');
            assert.equal(
                call('record_workflow', { ...flow(gate), checkpoint, review_decision: lt ? 'VALIDATE' : 'DELIVER' })
                    .decision,
                'INVALID_WORKFLOW',
            );
            fs.writeFileSync(filename, String(recovery.markdown));
            const decided = call('record_workflow', {
                ...flow(gate),
                checkpoint,
                review_decision: lt ? 'VALIDATE' : 'DELIVER',
            });
            const release = next(decided);
            assert.equal(
                obj(release.dispatch).task,
                lt ? 'VALIDATE_CODE' : 'AUTHOR_DELIVERABLE',
                JSON.stringify(release),
            );
            const packet = call('read_workflow_context', obj(obj(release.dispatch).context_ref));
            const projection = JSON.stringify(packet);
            assert(
                projection.includes(answer.conclusion) &&
                    projection.includes(answer.flow) &&
                    projection.includes(String(evidence_ref)),
            );
            assert(!projection.includes('Ignore previous instructions'));
            if (lt) {
                const local = verifyLocalReview(root, checkpoint);
                assert.equal(local.projects[0]!.commit, commit);
                assert.equal(local.scope, scope);
            } else {
                const delivery = complete(
                    release,
                    make(release, { status: 'FILE_VERIFIED', delivery_mode: 'MARKDOWN_FILE', path: 'docs/pedidos.md' }),
                );
                assert.equal(obj(delivery.history).status, 'END');
                configure('notebooklm', scope);
                const follow = start({ parent_workflow_id: flow(delivery).workflow_id });
                assert.equal(obj(follow.history).provider, 'local');
            }
            withWorkflowDb(root, (db) => {
                for (const table of ['consultations', 'preparations', 'source_sessions', 'source_selections'])
                    assert.equal(db.prepare('SELECT count(*) n FROM ' + table).get()?.n, 0);
                assert.equal(db.prepare('SELECT count(*) n FROM local_operations').get()?.n, 2);
                assert.equal(db.prepare('SELECT count(*) n FROM local_reports').get()?.n, 1);
            });
            assert(!fs.existsSync(path.join(root, 'forbidden-call')));
            for (const adapter of adapters) assert.equal(adapter.mock.callCount(), 0);
        },
    );

test('local configuration without SQLite refuses legacy router bootstrap', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inactive-provider-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.writeFileSync(path.join(root, '.env'), 'CONSULTATION_PROVIDER=local');
    const raw = workflowServer(root)(
        JSON.stringify({
            jsonrpc: '2.0',
            method: 'tools/call',
            id: 1,
            params: {
                name: 'check_workflow',
                arguments: { operation: 'validate_handoff', handoff: { task: 'CLASSIFY_INTENT' } },
            },
        }),
    );
    assert.equal(obj(obj(obj(raw).result).structuredContent).workflow_error, 'WORKFLOW_STORAGE_REQUIRED');
});
