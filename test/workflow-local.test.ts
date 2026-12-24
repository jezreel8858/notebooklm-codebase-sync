import childProcess from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { workflowServer } from '../tools/workflow-mcp.ts';
import { generateLocalFixture } from './helpers/local-pipeline.ts';
import { verifyLocalReview } from '../tools/local-review.ts';
import { withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import { hashIdentity, sha256 } from '../src/shared/identity.ts';
import { isPreparedId } from '../tools/consultation-paths.ts';
import type { Fields } from '../tools/workflow-history.ts';
import { flow, obj, ref, request, workspace } from './helpers/workflow-local.ts';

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
test('local selection binds human answers to this workflow, catalog and numbered page of homonyms', (t) => {
    const { root, configure, start, run, next, make, complete } = workspace(t);
    const scope = sha256('approved');
    configure('local', scope);
    const projects = Array.from({ length: 9 }, (_, index) => ({
        id: sha256(String(index)),
        name: 'orders',
        repo: 'repo-' + index,
        branch: 'branch-' + index,
        snapshot: sha256('tree-' + index),
        profile: 'all',
    }));
    const [a, b] = withWorkflowDb(root, (db) => {
        for (const project of projects)
            db.prepare(
                "INSERT INTO local_generations(id, territory, generation, manifest_identity, status) VALUES (?,?,?,?,'ready')",
            ).run(project.id, project.id.slice(0, 16), project.id, project.snapshot);
        return ['dev', 'qa'].map((environment) => {
            const body = { scope, environment, projects, partial: false, unavailable: [], relations: [] };
            const id = hashIdentity(body);
            db.prepare('INSERT INTO local_catalogs VALUES (?,?,?,0,?)').run(
                id,
                scope,
                environment,
                JSON.stringify(body),
            );
            for (const project of projects) db.prepare('INSERT INTO local_members VALUES (?,?)').run(id, project.id);
            return id;
        });
    })!;
    function prompt() {
        const router = start();
        return next(
            complete(
                router,
                make(router, {
                    router: 'agent-router',
                    status: 'READY',
                    route_id: 'SUPPORT_NOTEBOOK',
                    delivery_mode: 'MARKDOWN_FILE',
                    objective: request,
                    scope: { sources: [] },
                    output_requirements: { format: 'markdown' },
                }),
            ),
        );
    }
    const resolve = (step: Fields, extra: Fields = {}) =>
        run('resolve_local_context', step, { terms: ['orders'], catalog_id: a, ...extra });
    const first = prompt();
    const options = resolve(first);
    assert.deepEqual(options.recommended, []);
    assert.equal(options.more, true);
    assert(Array.isArray(options.projects) && options.projects.length === 8);
    const [left, right] = options.projects.map((p) => obj(p).id);
    assert.match(String(obj(options.clarification).question), /branch-/);
    const question = complete(
        first,
        make(first, { status: 'NEEDS_CLARIFICATION', question: null, clarification: options.clarification }, 'pending'),
    );
    const resolution = 'Opção escolhida';
    assert.equal(next(question, { resolution }).workflow_error, 'WORKFLOW_ANSWER_REQUIRED');
    const resumed = next(question, { resolution, payload: { user_answer: '1' } });
    const pick = { method: 'root_chat', catalog_sha256: options.catalog_sha256, projects: [left] };
    const other = resolve(resumed, { catalog_id: b });
    assert.equal(resolve(resumed, { ...pick, projects: [right] }).workflow_error, 'LOCAL_SELECTION');
    for (const change of [
        { catalog_id: b },
        { catalog_id: b, catalog_sha256: other.catalog_sha256 },
        { catalog_sha256: sha256('wrong') },
        { method: 'ask_questions', user_answer: '2', projects: [right] },
        { user_answer: '2' },
    ])
        assert.equal(resolve(resumed, { ...pick, ...change }).workflow_error, 'LOCAL_SELECTION_REQUIRED');
    const ask = prompt();
    const page = resolve(ask);
    const input = { method: 'ask_questions', catalog_sha256: page.catalog_sha256, projects: [left] };
    assert.notEqual(page.catalog_sha256, options.catalog_sha256);
    assert.equal(resolve(ask, { method: 'single', projects: [left] }).workflow_error, 'LOCAL_SELECTION_REQUIRED');
    assert.equal(resolve(ask, pick).workflow_error, 'LOCAL_SELECTION_REQUIRED');
    assert.equal(
        resolve(ask, { ...input, method: 'root_chat', user_answer: '1' }).workflow_error,
        'LOCAL_SELECTION_REQUIRED',
    );
    for (const user_answer of [undefined, '', 'orders', 'opção A'])
        assert.equal(resolve(ask, { ...input, user_answer }).workflow_error, 'LOCAL_SELECTION_REQUIRED');
    for (const user_answer of ['2', '9', '1,1'])
        assert.equal(resolve(ask, { ...input, user_answer }).workflow_error, 'LOCAL_SELECTION');
    assert.equal(resolve(ask, { ...input, user_answer: '1', page: 1 }).workflow_error, 'LOCAL_SELECTION_REQUIRED');
    withWorkflowDb(root, (db) => {
        for (const table of ['local_selection', 'local_pins'])
            assert.equal(db.prepare('SELECT count(*) n FROM ' + table).get()?.n, 0);
    });
    assert.deepEqual(resolve(resumed, pick).projects, [left]);
    assert.deepEqual(resolve(resumed).projects, [left]);
    assert.equal(resolve(resumed, { projects: [right] }).workflow_error, 'LOCAL_SELECTION');
    const last = resolve(ask, { page: 1 });
    assert(Array.isArray(last.projects) && last.projects.length === 1);
    const chosen = [obj(last.projects[0]).id];
    const answer = resolve(ask, {
        ...input,
        page: 1,
        catalog_sha256: last.catalog_sha256,
        user_answer: '1',
        projects: chosen,
    });
    assert.deepEqual(answer.projects, chosen);
    assert.equal(answer.can_dispatch, false);

    // A second, unrelated clarification cannot replace an answer already recorded by ask_questions.
    const withHistory = prompt();
    const presented = resolve(withHistory);
    const waiting = complete(
        withHistory,
        make(
            withHistory,
            {
                status: 'NEEDS_CLARIFICATION',
                question: null,
                clarification: { question: 'Qual operação?', reason: 'Confirmar fluxo', missing: 'operação' },
                clarification_history: [
                    {
                        handoff_id: ref(withHistory).handoff_id,
                        channel: 'ask_questions',
                        question: obj(presented.clarification).question,
                        answer: '1',
                    },
                ],
            },
            'pending',
        ),
    );
    const continued = next(waiting, { resolution: 'Operação definida', payload: { user_answer: 'Aprovação' } });
    const recorded = { method: 'ask_questions', catalog_sha256: presented.catalog_sha256 };
    assert.equal(
        resolve(continued, { ...recorded, user_answer: '2', projects: [right] }).workflow_error,
        'LOCAL_SELECTION_REQUIRED',
    );
    assert.deepEqual(resolve(continued, { ...recorded, projects: [left] }).projects, [left]);
    configure('local');
    assert.equal(resolve(ask).workflow_error, 'LOCAL_SCOPE_DENIED');
});

for (const [packaging, external] of [
    ['consolidated', false],
    ['hybrid', false],
    ['consolidated', true],
    ['hybrid', true],
] as const)
    test(
        'local ' +
            (external ? 'external ' : '') +
            packaging +
            ' real generation, sealed delivery, recovery, G11 and independent scope without NotebookLM',
        async (t) => {
            const { root, call, start, configure, run, next, make, complete } = workspace(t);
            const { scope, commit, directory } = await generateLocalFixture(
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
            const lt = packaging === 'hybrid';
            const route = {
                router: 'agent-router',
                status: 'READY',
                route_id: lt ? 'LT_NOTEBOOK' : 'SUPPORT_NOTEBOOK',
                delivery_mode: 'MARKDOWN_FILE',
                objective: request,
                scope: { sources: [] },
                output_requirements: { format: 'markdown', diagram_type: 'flowchart' },
            };
            const key = 'DEMO-42';
            const workflow = lt ? 'TECHNICAL_LEAD' : 'SUPPORT';
            const origin_ref = key + ':description';
            const reporting = { status: 'COMPLETE_FOR_SCOPE', items_read: [key], calls: 1, missing_or_omitted: [] };
            const work_item = { key, type: 'BUG', source: 'JIRA', title: 'Exemplo sintético' };
            const routed = complete(
                router,
                make(
                    router,
                    external
                        ? {
                              ...route,
                              route_id: lt ? 'LT_EXTERNAL_NOTEBOOK' : 'SUPPORT_EXTERNAL_NOTEBOOK',
                              scope: { sources: ['Jira: ' + key] },
                          }
                        : route,
                ),
            );
            let prompt = next(routed);
            if (external) {
                const facts = {
                    workflow,
                    status: 'COMPLETE_FOR_SCOPE',
                    objective: request,
                    sources: [{ type: 'JIRA', reference: key }],
                    limitations: [],
                    attachments: { discovered: 0, analyzed: 0, omitted: 0, items: [] },
                    findings: [{ id: 'F01', kind: 'REPORTED', statement: 'Limite do pedido.', origin_ref }],
                    ...(lt
                        ? {
                              intake: {
                                  workflow,
                                  work_item,
                                  objective: request,
                                  jira_retrieval: reporting,
                                  requirements: [
                                      { id: 'R01', description: 'Regra relatada.', origin: 'JIRA', origin_ref },
                                  ],
                                  acceptance: [],
                              },
                          }
                        : { coverage: [{ type: 'JIRA', ...reporting }] }),
                };
                prompt = next(complete(prompt, make(prompt, facts)));
            }
            assert.equal(obj(prompt.dispatch).task, 'REFINE_LOCAL_PROMPT');
            const terms = ['orders'];
            configure('notebooklm');
            assert.equal(run('resolve_local_context', prompt, { terms }).workflow_error, 'LOCAL_SCOPE_DENIED');
            configure('notebooklm', scope);
            const choices = run('resolve_local_context', prompt, { terms });
            assert.equal(choices.status, 'NEEDS_SELECTION', JSON.stringify(choices));
            if (lt) {
                const question = complete(
                    prompt,
                    make(
                        prompt,
                        {
                            status: 'NEEDS_CLARIFICATION',
                            question: null,
                            clarification: choices.clarification,
                        },
                        'pending',
                    ),
                );
                assert.equal(question.next_action, 'ASK_USER');
                prompt = next(question, { resolution: 'Projeto identificado', payload: { user_answer: '1' } });
                assert.equal(
                    run('resolve_local_context', prompt, { terms, method: 'single', projects: choices.recommended })
                        .workflow_error,
                    'LOCAL_SELECTION_REQUIRED',
                );
            }
            const selected = run('resolve_local_context', prompt, {
                ...(lt && { catalog_sha256: choices.catalog_sha256 }),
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
            const reason = 'Faltam evidências sobre o caminho de exceção.';
            const answer = {
                status: lt ? 'PARCIAL' : 'OK',
                conclusion: 'O total mínimo é 10.',
                evidence: [evidence_ref],
                limitations: lt ? ['Sem reprodução em produção.'] : [],
                findings: [{ text: 'Rejeita totais abaixo de 10.', support: 'supported', refs: [evidence_ref] }],
                flow: 'Pedido passa pelo approve.',
                ...(lt ? { diagram_unavailable: reason } : { diagram: 'flowchart LR\nPedido --> Validar' }),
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
                finalize({ diagram: undefined, diagram_unavailable: undefined }).workflow_error,
                'LOCAL_DIAGRAM',
            );
            assert.equal(
                finalize({ status: 'OK', diagram: undefined, diagram_unavailable: reason }).workflow_error,
                'LOCAL_DIAGRAM',
            );
            assert.equal(
                finalize({
                    status: 'PARCIAL',
                    diagram: 'flowchart LR\nA --> B',
                    diagram_unavailable: reason,
                    limitations: [reason],
                }).workflow_error,
                'LOCAL_DIAGRAM',
            );
            if (lt) {
                assert.equal(finalize({ diagram_unavailable: 'Lacuna [E99]' }).workflow_error, 'LOCAL_CITATION');
                assert.equal(finalize({ limitations: [] }).workflow_error, 'LOCAL_LIMITATIONS');
            }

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
            if (lt) {
                assert.equal(result.diagram, undefined);
                assert(String(recovery.markdown).includes(reason));
                assert.doesNotMatch(String(recovery.markdown), /mermaid/);
            } else assert.match(String(recovery.markdown), /Pedido --> Validar/);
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
            if (!external && !lt) {
                const previous = '7da7327e9d9e084677238ee5a1b20dde00b751d13882f09be9d86c7a5b52eea4';
                const workflow_id = String(ref(consultant).workflow_id);
                withWorkflowDb(root, (db) =>
                    db.prepare('UPDATE investigations SET contract_sha256=? WHERE id=?').run(previous, workflow_id),
                );
                const upgrade = obj(call('resume_workflow', { workflow_id }).contract_upgrade);
                assert.equal(upgrade.from_sha256, previous);
                const migrated = call('prepare_workflow', upgrade);
                assert.equal(migrated.decision, 'UPGRADED', JSON.stringify(migrated));
                assert.equal(migrated.can_dispatch, false);
                assert.deepEqual(obj(migrated.history).result_ref, savedReceipt.result_ref);
                assert.deepEqual(obj(migrated.history).prepared_ref, prepared.prepared_ref);
                assert.equal(obj(migrated.history).review_decision, undefined);
                assert.deepEqual(run('recover_local_report', consultant).receipt, saved.receipt);
            }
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
                assert(projection.includes(reason) && projection.includes('diagram_unavailable'));
                const local = verifyLocalReview(root, checkpoint);
                assert.equal(local.projects[0]!.commit, commit);
                assert.equal(local.scope, scope);
            } else {
                const delivery = complete(
                    release,
                    make(release, {
                        status: 'FILE_VERIFIED',
                        delivery_mode: 'MARKDOWN_FILE',
                        path: 'docs/pedidos.md',
                    }),
                );
                assert.equal(obj(delivery.history).status, 'END');
                configure('notebooklm', scope);
                await t.test(
                    'a new LT_REVIEW requires a fresh, narrow human decision and preserves the original report',
                    () => {
                        const parent_workflow_id = flow(delivery).workflow_id;
                        const review = (scope: Fields = { sources: [] }) => {
                            const triage = start({ parent_workflow_id });
                            return complete(
                                triage,
                                make(triage, { ...route, route_id: 'LT_REVIEW', delivery_mode: 'CHAT', scope }),
                            );
                        };
                        const validation = {
                            decision: 'VALIDATE',
                            checkpoint,
                            projects: selected.projects,
                            focus: 'Verificar somente o limite mínimo',
                        };
                        const child = review({ sources: [], repositories: ['orders'], revision: commit });
                        const childId = String(flow(child).workflow_id);
                        assert.throws(() => verifyLocalReview(root, checkpoint), /LOCAL_REVIEW_REQUIRED/);
                        assert.equal(next(child).workflow_error, 'LOCAL_REVIEW_REQUIRED');
                        assert.equal(next(child, { payload: { validation } }).workflow_error, 'WORKFLOW_INPUT');
                        for (const patch of [
                            { decision: 'DELIVER' },
                            { decision: 'CLOSE' },
                            { checkpoint: checkpoint + '0' },
                            { projects: ['b'.repeat(64)] },
                            { focus: '' },
                        ]) {
                            assert.equal(next(child, { validation: { ...validation, ...patch } }).can_dispatch, false);
                        }
                        for (const restriction of [
                            { environment: 'other' },
                            { revision: 'unknown' },
                            { repositories: ['outside'] },
                        ]) {
                            assert.equal(
                                next(review({ sources: [], ...restriction }), { validation }).workflow_error,
                                'LOCAL_REVIEW_SCOPE',
                            );
                        }
                        const update = (status: string) =>
                            withWorkflowDb(root, (db) =>
                                db.prepare('UPDATE local_generations SET status=?').run(status),
                            );
                        update('retired');
                        assert.equal(next(child, { validation }).workflow_error, 'LOCAL_GENERATION_UNAVAILABLE');
                        update('ready');
                        const hidden = directory + '-unavailable';
                        fs.renameSync(directory, hidden);
                        try {
                            assert.equal(next(child, { validation }).workflow_error, 'LOCAL_GENERATION_UNAVAILABLE');
                        } finally {
                            fs.renameSync(hidden, directory);
                        }
                        const granted = next(child, { validation });
                        assert.equal(granted.can_dispatch, true, JSON.stringify(granted));
                        assert.equal(obj(granted.dispatch).task, 'VALIDATE_CODE');
                        const ctx = call('read_workflow_context', obj(obj(granted.dispatch).context_ref));
                        const payload = obj(obj(obj(ctx.context).handoff).payload);
                        assert.equal(payload.focus, validation.focus);
                        assert.equal(payload.checkpoint, checkpoint);
                        assert.deepEqual(payload.prepared_ref, result.prepared_ref);
                        assert.deepEqual(payload.review, result.review);
                        assert.equal(verifyLocalReview(root, checkpoint, childId).projects[0]!.commit, commit);
                        assert.throws(() => verifyLocalReview(root, checkpoint), /LOCAL_REVIEW_REQUIRED/);
                        assert.throws(() => verifyLocalReview(root, checkpoint, randomUUID()), /LOCAL_REVIEW_REQUIRED/);
                        assert.throws(
                            () => verifyLocalReview(root, checkpoint + '0', childId),
                            /LOCAL_REVIEW_REQUIRED/,
                        );
                        configure('local');
                        assert.throws(() => verifyLocalReview(root, checkpoint, childId), /LOCAL_SCOPE_DENIED/);
                        assert.equal(
                            call('read_workflow_context', obj(obj(granted.dispatch).context_ref)).workflow_error,
                            'LOCAL_SCOPE_DENIED',
                        );
                        configure('notebooklm', scope);
                        fs.writeFileSync(filename, String(recovery.markdown).replace('10', '11'));
                        assert.throws(() => verifyLocalReview(root, checkpoint, childId), /LOCAL_REPORT_INTEGRITY/);
                        fs.writeFileSync(filename, String(recovery.markdown));
                        withWorkflowDb(root, (db) => {
                            assert.equal(
                                db
                                    .prepare('SELECT decision FROM user_decisions WHERE workflow_id=?')
                                    .get(String(parent_workflow_id))?.decision,
                                'DELIVER',
                            );
                            assert.equal(
                                db.prepare('SELECT count(*) n FROM local_pins WHERE workflow=?').get(childId)?.n,
                                1,
                            );
                            db.prepare("UPDATE local_validations SET focus='ampliado' WHERE workflow_id=?").run(
                                childId,
                            );
                        });
                        assert.throws(() => verifyLocalReview(root, checkpoint, childId), /LOCAL_REVIEW_INTEGRITY/);
                        withWorkflowDb(root, (db) =>
                            db
                                .prepare('UPDATE local_validations SET focus=? WHERE workflow_id=?')
                                .run(validation.focus, childId),
                        );
                        assert.equal(verifyLocalReview(root, checkpoint, childId).scope, scope);
                        const checked = complete(
                            granted,
                            make(granted, {
                                request_id: result.request_id,
                                validation_status: 'COMPLETE',
                                readiness: 'READY_FOR_LT_REVIEW',
                                baseline: commit,
                                findings: ['Limite mínimo confirmado no clone sintético.'],
                                local_evidence: ['orders.ts:3'],
                                limitations: [],
                            }),
                        );
                        assert.equal(obj(checked.history).status, 'END', JSON.stringify(checked));
                        assert.throws(() => verifyLocalReview(root, checkpoint, childId), /LOCAL_REVIEW_REQUIRED/);
                        assert.equal(
                            withWorkflowDb(
                                root,
                                (db) =>
                                    db.prepare('SELECT count(*) n FROM local_pins WHERE workflow=?').get(childId)?.n,
                            ),
                            0,
                        );
                    },
                );
                let last = delivery;
                const followConsultant = () => {
                    const follow = start({ parent_workflow_id: flow(last).workflow_id });
                    assert.equal(obj(follow.history).provider, 'local');
                    const refine = next(complete(follow, make(follow, route)));
                    assert.equal(run('resolve_local_context', refine, { terms }).status, 'CATALOG_READY');
                    const child = run('prepare_local_consultation', refine, prepare);
                    return next(complete(refine, child.receipt));
                };
                await t.test('abstention requires its own search, no unsupported claims, explicit gaps and G11', () => {
                    const attempt = followConsultant();
                    const abstain = (extra: Fields = {}) =>
                        run('finalize_local_report', attempt, {
                            result: {
                                status: 'PARCIAL',
                                abstention: true,
                                findings: [],
                                evidence: [],
                                limitations: ['Sem suporte para confirmar a exceção.'],
                                diagram_unavailable: reason,
                                ...extra,
                            },
                        });
                    assert.equal(abstain().workflow_error, 'LOCAL_SEARCH_REQUIRED');
                    const empty = run('search_local_evidence', attempt, { terms: ['trace_ausente_748421'] });
                    assert.deepEqual(empty.hits, []);
                    assert.equal(obj(empty.usage).searches, 2);
                    assert.equal(abstain({ status: 'OK' }).workflow_error, 'LOCAL_ABSTENTION');
                    assert.equal(abstain({ conclusion: 'O limite é 10.' }).workflow_error, 'LOCAL_ABSTENTION');
                    assert.equal(abstain({ findings: answer.findings }).workflow_error, 'LOCAL_ABSTENTION');
                    assert.equal(abstain({ evidence: [evidence_ref] }).workflow_error, 'LOCAL_ABSTENTION');
                    assert.equal(abstain({ impacts: answer.findings }).workflow_error, 'LOCAL_CLAIM');
                    assert.equal(abstain({ limitations: ['Fonte [E1]'] }).workflow_error, 'LOCAL_CITATION');
                    assert.equal(abstain({ limitations: [] }).workflow_error, 'LOCAL_LIMITATIONS');
                    assert.equal(abstain({ diagram_unavailable: undefined }).workflow_error, 'LOCAL_DIAGRAM');
                    const abstained = abstain();
                    const receipt = obj(abstained.receipt);
                    assert.equal(receipt.outcome, 'partial');
                    assert.equal(obj(obj(receipt.result).verification).references, 'NOT_APPLICABLE');
                    const gate = complete(attempt, receipt);
                    assert.equal(gate.next_action, 'PRESENT_REPORT');
                    assert.equal(next(gate).workflow_error, 'WORKFLOW_WAITING');
                    const report = run('recover_local_report', attempt);
                    assert.deepEqual(report.receipt, receipt);
                    assert.match(String(report.markdown), /Abstenção/);
                    assert.doesNotMatch(String(report.markdown), /mermaid|\[E\d+\]/);
                    assert(String(report.markdown).includes(reason));
                    const approved = call('record_workflow', {
                        ...flow(gate),
                        checkpoint: obj(gate.history).checkpoint,
                        review_decision: 'DELIVER',
                    });
                    const author = next(approved);
                    const packet = call('read_workflow_context', obj(obj(author.dispatch).context_ref));
                    assert(JSON.stringify(packet).includes('"abstention":true'));
                    last = complete(
                        author,
                        make(author, {
                            status: 'FILE_VERIFIED',
                            delivery_mode: 'MARKDOWN_FILE',
                            path: 'docs/pedidos.md',
                        }),
                    );
                    const duplicate = start({ parent_workflow_id: flow(delivery).workflow_id });
                    const linked = next(complete(duplicate, make(duplicate, route)));
                    assert.equal(linked.workflow_error, 'ROUND_ALREADY_LINKED');
                    assert.equal(linked.can_dispatch, false);
                    assert.equal(flow(linked).workflow_id, flow(last).workflow_id);
                    assert.deepEqual(obj(linked.history).result_ref, obj(last.history).result_ref);
                });
                await t.test('an operational block stops without a report or release', () => {
                    const attempt = followConsultant();
                    const stopped = complete(attempt, {
                        ...make(attempt, { status: 'BLOCKED' }, 'blocked'),
                        diagnostic: {
                            code: 'MODEL_UNAVAILABLE',
                            observed: 'Sem modelo.',
                            next_step: 'Verificar disponibilidade.',
                        },
                    });
                    assert.equal(obj(stopped.history).status, 'STOP');
                    assert.equal(stopped.can_dispatch, false);
                    assert.equal(next(stopped).workflow_error, 'WORKFLOW_RESOLUTION_REQUIRED');
                });
            }
            withWorkflowDb(root, (db) => {
                for (const table of ['consultations', 'preparations', 'source_sessions', 'source_selections'])
                    assert.equal(db.prepare('SELECT count(*) n FROM ' + table).get()?.n, 0);
                assert.equal(db.prepare('SELECT count(*) n FROM local_operations').get()?.n, lt ? 2 : 3);
                assert.equal(db.prepare('SELECT count(*) n FROM local_reports').get()?.n, lt ? 1 : 2);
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
