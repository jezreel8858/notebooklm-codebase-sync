import { registry, agentTasks } from '../tools/agent-registry.ts';
import { contextTarget } from '../tools/consultation-target.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { projectRoot } from '../src/shared/project-root.ts';
import { isRecord } from '../src/shared/validation.ts';
import { withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import { hash } from '../tools/workflow-packet.ts';
import { workflowServer } from '../tools/workflow-mcp.ts';
import { buildPack, evidenceInbox } from '../tools/evidence-pack.ts';
import { initializeWorkflowDb } from '../tools/workflow-storage.ts';
import { blockedConsultationReceipt, preparationReceipt } from '../tools/preparation-receipt.ts';
import {
    allocatePreparation,
    consultationsDirectory,
    inspectPreparedConsultation,
    prepareConsultation,
    PreparationError,
    readPreparedResult,
    runPreparedConsultation,
} from '../tools/consultation-preparation.ts';
import {
    canRecoverTurn,
    readReservedConsultation,
    retryable,
    saveRecoveredTurn,
} from '../tools/consultation-journal.ts';
import { saveCatalog, sourceCatalog } from '../tools/consultation-selection.ts';
import { blocked, preparedNlm, type ConsultationResult } from '../tools/consultation-client.ts';
import type { WorkflowBinding } from '../tools/workflow-binding.ts';

type Fields = Record<string, unknown>;
const notebookId = '11111111-2222-4333-8444-555555555555';
const request = 'Analise o fluxo de autenticação no exemplo sintético.';
const question = 'Pergunta privada de teste: rastreie o fluxo de autenticação do início ao fim.';
const scope = { repositories: [], revision: null, environment: null, sources: [], target_hints: ['exemplo sintético'] };
const policy = { defaultNotebookId: notebookId, allowedNotebookIds: [notebookId] };
const sources = [{ id: 'test-source-1', title: 'flow.md', status: 2 }];
const answer: ConsultationResult = {
    status: 'OK',
    provider: 'mcp',
    notebookId,
    answer: 'A entrada chama o serviço de autenticação. A cobertura do exemplo é parcial.',
    conversationId: null,
    evidence: '{}',
    truncated: false,
};

function object(value: unknown): Fields {
    assert(isRecord(value));
    return value;
}

function revision(result: Fields) {
    const value = object(result.history).revision;
    assert(typeof value === 'number' && Number.isSafeInteger(value));
    return value;
}

function binding(result: Fields): WorkflowBinding {
    const ref = object(object(result.dispatch).context_ref);
    assert(typeof ref.workflow_id === 'string' && typeof ref.handoff_id === 'string');
    return { workflow_id: ref.workflow_id, handoff_id: ref.handoff_id };
}

function envelope(binding: WorkflowBinding, agent: string, task: string, result: Fields, outcome = 'completed') {
    return { id: binding.handoff_id, agent, return_to: 'agent-root', task, outcome, result };
}

function receiptFromYaml(yaml: string) {
    const parsed: unknown = parse(yaml.slice('```yaml\n'.length, -'```\n'.length));
    return object(object(parsed).receipt);
}

function harness(t: TestContext) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-consult-e2e-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const directory = consultationsDirectory(root);
    initializeWorkflowDb(root);
    const commands: { name: string; args: Fields }[] = [];
    function rpc(name: string, args: Fields, freshProcess = false) {
        const frame = JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: args },
        });
        let response: unknown;
        if (freshProcess) {
            const entry = pathToFileURL(path.join(projectRoot, 'tools/workflow-mcp.ts')).href;
            const code = `import { workflowServer } from ${JSON.stringify(entry)};
                let frame = ''; for await (const chunk of process.stdin) frame += chunk;
                process.stdout.write(JSON.stringify(workflowServer(process.argv[1])(frame.trim())));`;
            const processResult = spawnSync(process.execPath, ['--input-type=module', '-e', code, root], {
                input: frame + '\n',
                encoding: 'utf8',
                timeout: 10000,
            });
            assert.equal(processResult.status, 0, processResult.stderr);
            response = JSON.parse(processResult.stdout);
        } else {
            // Recreate the server for every request: no root or handler session state is retained.
            response = workflowServer(root)(frame);
        }
        commands.push({ name, args });
        const result = object(object(response).result);
        const value = object(result.structuredContent);
        assert(Array.isArray(result.content));
        assert.equal(object(result.content[0]).text, value.decision);
        return value;
    }
    function accept(reservation: Fields, receipt: Fields, decision: string) {
        const bound = binding(reservation);
        const stored = rpc('submit_workflow_result', { ...bound, receipt, summary: 'Etapa de teste registrada.' });
        assert.equal(stored.decision, 'RESULT_STORED', JSON.stringify(stored));
        assert(!JSON.stringify(stored).includes(question));
        const recorded = rpc('record_workflow', {
            workflow_id: bound.workflow_id,
            revision: revision(reservation),
            selected_agent: receipt.agent,
            result_ref: stored.result_ref,
        });
        assert.equal(recorded.decision, decision, JSON.stringify(recorded));
        assert(!JSON.stringify(recorded).includes(question));
        return recorded;
    }
    return { root, directory, rpc, accept, commands };
}

function beforePreparation(
    t: TestContext,
    pinned: Fields = scope,
    draft: Fields = scope,
    options: {
        freshProcess?: boolean;
        intelligent?: boolean;
        delivery_mode?: string;
        output_requirements?: Fields;
    } = {},
) {
    const {
        freshProcess,
        intelligent,
        delivery_mode = 'CHAT',
        output_requirements = { format: 'markdown', requirements: ['Descrever o fluxo.'] },
    } = options;
    const context = harness(t);
    const { directory, rpc, accept } = context;
    const started = rpc('prepare_workflow', {
        operation: 'start',
        start_key: randomUUID(),
        payload: { request, scope: pinned },
    });
    assert.equal(started.decision, 'PREPARED', JSON.stringify(started));
    assert.equal(started.can_dispatch, true);
    assert(!JSON.stringify(started).includes(request));
    const router = binding(started);
    const routerContext = rpc('read_workflow_context', { ...router, agent: 'agent-router' });
    assert.equal(routerContext.decision, 'CONTEXT');
    assert.equal(object(object(object(routerContext.context).handoff).payload).request, request);
    const routed = accept(
        started,
        envelope(router, 'agent-router', 'CLASSIFY_INTENT', {
            router: 'agent-router',
            status: 'READY',
            route_id: 'SUPPORT_NOTEBOOK',
            delivery_mode,
            objective: 'Analisar o fluxo de autenticação.',
            scope: pinned,
            output_requirements,
        }),
        'COMPLETE',
    );
    const prompt = rpc('prepare_workflow', {
        operation: 'next',
        workflow_id: router.workflow_id,
        revision: revision(routed),
    });
    assert.equal(prompt.decision, 'PREPARED', JSON.stringify(prompt));
    const promptBinding = binding(prompt);
    const resumed = rpc('resume_workflow', { workflow_id: promptBinding.workflow_id }, freshProcess);
    assert.equal(resumed.decision, 'RESUMED');
    assert.equal(object(object(resumed.history).pending_attempt).handoff_id, promptBinding.handoff_id);
    const restored = rpc('read_workflow_context', { ...promptBinding, agent: 'prompt-engineer' }, freshProcess);
    assert.equal(object(object(restored.context).intake).request, request);
    assert.equal(object(object(restored.context).handoff).id, promptBinding.handoff_id);
    const catalog = sourceCatalog(notebookId, 'Fontes sintéticas', sources, {}, (s) => s);
    if (intelligent) {
        const baseline = '22222222-2222-4333-8444-555555555555';
        const target = contextTarget(
            directory,
            { defaultNotebookId: baseline, allowedNotebookIds: [baseline, notebookId] },
            {
                NOTEBOOK_ID: baseline,
                NOTEBOOK_QUERY_MODE: 'intelligent',
                NOTEBOOK_INTELLIGENT_ID: notebookId,
                CONSULT_ALLOWED_NOTEBOOK_IDS: notebookId,
            },
            promptBinding,
        );
        assert(target);
        catalog.query_mode = target.query_mode;
    }
    const sourceHash = saveCatalog(directory, catalog);
    const { request_id: id } = allocatePreparation(directory);
    fs.writeFileSync(
        path.join(directory, id + '.draft.json'),
        JSON.stringify({
            schemaVersion: 1,
            requestId: id,
            timeoutSeconds: 30,
            receipt: envelope(promptBinding, 'prompt-engineer', 'REFINE_PROMPT', {
                status: 'READY',
                route_id: 'SUPPORT_NOTEBOOK',
                workflow: 'SUPPORT',
                mode: 'FLOW_TRACING',
                refinement_round: 1,
                notebook_id: notebookId,
                objective: 'Analisar o fluxo de autenticação.',
                scope: draft,
                output_requirements,
                refinements: [],
                assumptions: [],
                limitations: [],
                clarification: null,
                question,
                source_selection: { catalog_sha256: sourceHash, method: 'ask_questions', groups: [1] },
            }),
        }),
    );
    const publish = () =>
        prepareConsultation(directory, id, 'agent-root', promptBinding.handoff_id, policy, (s) => s, promptBinding);
    return { ...context, prompt, promptBinding, publish, id };
}

function throughPreparation(t: TestContext) {
    const context = beforePreparation(t, scope, scope, { freshProcess: true });
    return { ...context, ...reserveConsultation(context, context.prompt, context.publish()) };
}

function reserveConsultation(
    context: ReturnType<typeof harness>,
    prompt: Fields,
    ready: ReturnType<typeof prepareConsultation>,
) {
    const { rpc, accept } = context;
    const promptBinding = binding(prompt);
    const yaml = preparationReceipt(ready, promptBinding.handoff_id, 'REFINE_PROMPT');
    const prepared = accept(prompt, receiptFromYaml(yaml), 'COMPLETE');
    assert.deepEqual(object(prepared.history).prepared_ref, ready.prepared_ref);
    const consultation = rpc('prepare_workflow', {
        operation: 'next',
        workflow_id: promptBinding.workflow_id,
        revision: revision(prepared),
    });
    assert.equal(consultation.decision, 'PREPARED', JSON.stringify(consultation));
    const consultant = binding(consultation);
    const consumerContext = rpc('read_workflow_context', { ...consultant, agent: object(consultation.dispatch).agent });
    const handoff = object(object(consumerContext.context).handoff);
    assert.deepEqual(object(handoff.payload).prepared_ref, ready.prepared_ref);
    assert.equal(handoff.task, 'CONSULT');
    const remote = {
        list: async () => sources,
        add: async () => assert.fail('unexpected source publication'),
        delete: async () => assert.fail('unexpected source deletion'),
        get: async () => assert.fail('unexpected source download'),
    };
    return { consultation, consultant, ref: ready.prepared_ref, remote };
}

const previousContract = '3bbad617c611ac46723bdfb3976373834175d474309385b69fce359316117169';
const requestedDiagram = { format: 'mermaid', diagram_type: 'sequenceDiagram', requirements: ['Descrever o fluxo.'] };

const pr61Contract = '0683841fe8c81ca84c6e7d6e54ed4af3ba8dbe084571f9126029a421e39b651f';
const pr60Contract = 'e91daa2648e55d9653b89731a10d34210a47dbf223d9200cb5d9dfd03efa5f5a';
for (const [delivery_mode, previous] of [
    ['MARKDOWN_FILE', previousContract],
    ['JIRA_DRAFT', 'c430b4879362b40504fdea666d2db750560dc90b60318013dec7764bfcfd4852'],
    ['MARKDOWN_FILE', pr60Contract],
    ['JIRA_DRAFT', pr61Contract],
] as const) {
    test(`G11 DELIVER preserves the analytical consultation for ${delivery_mode} authorship from ${previous.slice(0, 7)}`, async (t) => {
        const f = beforePreparation(t, scope, scope, { delivery_mode, output_requirements: requestedDiagram });
        const { rpc, accept, root, directory } = f;
        const { consultation, consultant, ref, remote } = reserveConsultation(f, f.prompt, f.publish());
        const { workflow_id } = consultant;
        const next = (state: Fields) =>
            rpc('prepare_workflow', { operation: 'next', workflow_id, revision: revision(state) });
        const code = 'sequenceDiagram\nEntrada->>Auth: validar sessão';
        const raw = answer.answer + '\n\n```mermaid\n' + code + '\n```';
        let calls = 0;
        const response = await runPreparedConsultation(
            directory,
            ref,
            'agent-root',
            async () => {
                calls++;
                return { ...answer, answer: raw };
            },
            {
                targetPolicy: () => policy,
                workflow: consultant,
                evidenceRemote: remote,
                sanitizeReportQuestion: (s) => s,
            },
        );
        const { review } = response;
        assert(review);
        const evidence = [
            { id: 'E01', repository: 'demo', path: 'flow.md', lines: '1-3', citation_mapping: 'NOT_CHECKED' },
        ];
        const limitations = ['Execução não observada.'];
        const trace = { grounding: 'INFERRED', evidence_refs: ['E01'] };
        const edge = { origin: 'Entrada', destination: 'Auth', ...trace };
        const facts = {
            status: 'PARCIAL',
            review,
            report_ref: review.report,
            prepared_ref: ref,
            mode: 'FLOW_TRACING',
            request_id: ref.request_id,
            scope: { environment: null, revisions: ['demo@abc123'] },
            conclusion: { summary: 'A entrada delega a validação.', ...trace },
            findings: [{ id: 'A01', description: 'Auth valida a sessão.', ...trace }],
            relationships: [{ ...edge, execution: 'not_demonstrated' }],
            flow: [{ step: 1, action: 'validar sessão', ...edge }],
            diagram: { format: 'mermaid', diagram_type: 'sequenceDiagram', code, evidence_refs: ['E01'], limitations },
            hypotheses: [{ description: 'Sessão vencida', confirmation: 'Verificar validade.' }],
            impacts: [{ target: 'Auth', effect: 'Sessão recusada', ...trace }],
            business_rules: [{ condition: 'expirada', result: 'recusar', ...trace }],
            data_lineage: [{ field: 'sessão', ...edge }],
            alternatives: ['Renovar a sessão.'],
            validation: { mode_validation: { status: 'NOT_CHECKED', reason: 'Sem registros V1.' } },
            recommended_actions: ['Conferir a expiração.'],
            evidence,
            limitations,
        };
        const result = {
            ...facts,
            transport_status: response.result.status,
            answer: raw,
            answer_markdown: raw,
            provider: 'irrelevant-provider',
            conversation_id: 'irrelevant-conversation',
            journal: 'irrelevant-journal',
        };
        const waiting = accept(
            consultation,
            envelope(consultant, 'notebooklm-consultant', 'CONSULT', result, 'partial'),
            'AWAITING_USER_DECISION',
        );
        assert.equal(next(waiting).workflow_error, 'WORKFLOW_WAITING');
        const authorized = rpc('record_workflow', {
            workflow_id,
            revision: revision(waiting),
            checkpoint: review.checkpoint,
            review_decision: 'DELIVER',
        });
        assert.equal(authorized.decision, 'RECORDED');
        const docs = next(authorized);
        assert.equal(docs.next_action, 'DISPATCH');
        const author = { ...binding(docs), agent: 'docs-engineer' };
        const read = (restart = false) => structuredClone(rpc('read_workflow_context', author, restart));
        const context = object(read(true).context);
        assert.equal(context.contract, 'AUTHOR_DELIVERABLE');
        assert.equal(object(context.review_decision).decision, 'DELIVER');
        assert.equal(object(context.review_decision).checkpoint, review.checkpoint);
        const payload = object(object(context.handoff).payload);
        assert.equal(payload.delivery_mode, delivery_mode);
        assert.deepEqual(payload.output_requirements, requestedDiagram);
        function consultInput(packet: Fields) {
            assert(Array.isArray(packet.inputs));
            return object(
                object(packet.inputs.find((input) => object(input).handoff_id === consultant.handoff_id)).receipt,
            );
        }
        assert.deepEqual(consultInput(context).result, facts);
        assert.deepEqual(read().context, context);
        assert.equal(next(docs).workflow_error, 'WORKFLOW_ATTEMPT_ACTIVE');

        // The old seven-field view included the raw answer. Only its original reservation may use that digest.
        const historical = structuredClone(context);
        if (previous !== pr60Contract && previous !== pr61Contract) {
            consultInput(historical).result = {
                status: facts.status,
                review,
                evidence,
                limitations,
                answer: raw,
                report_ref: review.report,
                prepared_ref: ref,
            };
            withWorkflowDb(root, (db) =>
                db
                    .prepare('UPDATE workflow_attempts SET projection_sha256=? WHERE workflow_id=? AND handoff_id=?')
                    .run(hash(historical), workflow_id, author.handoff_id),
            );
            assert.equal(read().workflow_error, 'WORKFLOW_CONTEXT_INVALID');
        }
        withWorkflowDb(root, (db) =>
            db.prepare('UPDATE investigations SET contract_sha256=? WHERE id=?').run(previous, workflow_id),
        );
        assert.deepEqual(read().context, historical);
        const resumed = rpc('resume_workflow', { workflow_id });
        assert.equal(resumed.can_dispatch, false);
        const upgraded = rpc('prepare_workflow', object(resumed.contract_upgrade));
        assert.equal(upgraded.decision, 'UPGRADED');
        assert.equal(upgraded.can_dispatch, false);
        assert.equal(revision(upgraded), revision(docs));
        assert.deepEqual(object(upgraded.history).prepared_ref, ref);
        const inspected = read();
        assert.equal(inspected.attempt_status, 'UNCERTAIN');
        assert.deepEqual(inspected.context, historical);
        assert.equal(next(upgraded).workflow_error, 'WORKFLOW_ATTEMPT_ACTIVE');
        assert.equal(calls, 1);
        withWorkflowDb(root, (db) =>
            assert.deepEqual(
                db
                    .prepare('SELECT task FROM workflow_attempts WHERE workflow_id=? ORDER BY reserved_revision')
                    .all(workflow_id)
                    .map((row) => row.task),
                ['CLASSIFY_INTENT', 'REFINE_PROMPT', 'CONSULT', 'AUTHOR_DELIVERABLE'],
            ),
        );
    });
}

test('abbreviated Jira triage and optional truncated image reach a bound LT consultation and stop at G11', async (t) => {
    const context = harness(t);
    const { rpc, directory, accept } = context;
    const key = 'DEMO-125';
    const original = 'Identifique o problema no Jira DEMO-125 e proponha uma solução técnica.';
    const start_key = randomUUID();
    const bad = rpc('prepare_workflow', {
        operation: 'start',
        start_key,
        payload: { objective: original, sources: ['Jira: ' + key], delivery_mode: 'CHAT' },
    });
    assert.equal(bad.workflow_error, 'WORKFLOW_INTAKE');
    assert.equal(bad.field, 'payload.request');
    assert.equal(bad.can_dispatch, false);
    const router = rpc('prepare_workflow', { operation: 'start', start_key, payload: { request: original } });
    const { workflow_id } = binding(router);
    const next = (stage: Fields) =>
        rpc('prepare_workflow', { operation: 'next', workflow_id, revision: revision(stage) });
    const routed = accept(
        router,
        envelope(binding(router), 'agent-router', 'CLASSIFY_INTENT', {
            router: 'agent-router',
            status: 'READY',
            route_id: 'LT_EXTERNAL_NOTEBOOK',
            delivery_mode: 'CHAT',
            objective: 'Propor solução técnica para o bug.',
            output_requirements: { requirements: ['Identificar o problema', 'Propor solução técnica'] },
            scope: { sources: ['Jira: ' + key], repositories: [], target_hints: [], discover_integrations: false },
        }),
        'COMPLETE',
    );
    const discovery = next(routed);
    const workflow = 'TECHNICAL_LEAD';
    const work_item = { key, type: 'BUG', title: 'Teste sintético', source: 'JIRA' };
    const origin_ref = key + ':description';
    const summary = 'Etapa de teste registrada.';
    const partial = envelope(
        binding(discovery),
        'source-discovery',
        'DISCOVER',
        {
            workflow,
            status: 'PARTIAL',
            objective: original,
            sources: [{ type: 'JIRA', reference: key }],
            findings: [{ id: 'F01', kind: 'REPORTED', statement: 'Sintoma descrito no texto.', origin_ref }],
            attachments: {
                discovered: 1,
                analyzed: 0,
                omitted: 1,
                items: [
                    {
                        id: 'ATT01',
                        issue: key,
                        attachment_id: '77',
                        materiality: 'OPTIONAL',
                        status: 'OMITTED',
                        image: { download: 'DOWNLOADED', visual: 'TRUNCATED' },
                        reason: 'Ilustração não verificada.',
                    },
                ],
            },
            intake: {
                workflow,
                work_item,
                objective: original,
                jira_retrieval: { status: 'PARTIAL', calls: 2, items_read: [key], missing_or_omitted: ['ATT01'] },
                requirements: [{ id: 'R01', description: 'Regra relatada.', origin: 'JIRA', origin_ref }],
                acceptance: [],
            },
            limitations: ['Imagem não verificada.'],
        },
        'partial',
    );
    const waiting = accept(discovery, { ...partial, summary }, 'CHECK_GAPS');
    assert.equal(revision(waiting), 4);
    const assessment = { workflow_id, revision: 4, gaps_resolved: true };
    assert.equal(rpc('record_workflow', { ...assessment, revision: 3 }).workflow_error, 'WORKFLOW_RESULT_REF');
    const assessed = rpc('record_workflow', assessment);
    assert.equal(assessed.decision, 'COMPLETE');
    assert.equal(assessed.can_dispatch, false);
    assert.equal(rpc('record_workflow', assessment).decision, 'REPLAYED');
    const first = next(assessed);
    const readPrompt = (stage: Fields) =>
        object(rpc('read_workflow_context', { ...binding(stage), agent: 'prompt-engineer' }).context);
    const packet = readPrompt(first);
    const payload = object(object(packet.handoff).payload);
    assert.equal(payload.request, original);
    assert.equal(payload.refinement_round, 1);
    assert.deepEqual(payload.clarification_history, []);
    assert.equal(object(payload.scope).issue_key, key);
    assert.equal(object(payload.scope).discover_integrations, false);
    assert.equal(object(payload.scope).revision, null);
    assert.equal(object(payload.scope).environment, null);
    assert.equal(object(payload.output_requirements).format, null);
    assert.deepEqual(object(payload.output_requirements).requirements, [
        'Identificar o problema',
        'Propor solução técnica',
    ]);
    assert(Array.isArray(packet.inputs));
    assert.deepEqual(object(packet.inputs[1]).receipt, partial);
    // Assessing textual sufficiency does not answer the developer's omission question.
    const pending = accept(
        first,
        envelope(
            binding(first),
            'prompt-engineer',
            'REFINE_PROMPT',
            {
                status: 'NEEDS_CLARIFICATION',
                question: null,
                refinement_round: 1,
                clarification: {
                    question: 'Prosseguir sem a imagem?',
                    reason: 'Imagem truncada.',
                    missing: 'Aceite da limitação.',
                },
            },
            'pending',
        ),
        'WAIT_FOR_ANSWER',
    );
    assert.equal(next(pending).can_dispatch, false);
    const user_answer = 'Sim, prossiga com o relato textual sem a imagem.';
    const prompt = rpc('prepare_workflow', {
        operation: 'next',
        workflow_id,
        revision: revision(pending),
        resolution: 'Omissão opcional aceita no chat.',
        payload: { user_answer },
    });
    const promptBinding = binding(prompt);
    const resumed = readPrompt(prompt);
    assert(Array.isArray(resumed.inputs));
    assert.deepEqual(object(resumed.inputs[1]).receipt, partial);
    const continued = object(object(resumed.handoff).payload);
    assert.equal(continued.refinement_round, 2);
    assert(Array.isArray(continued.clarification_history));
    assert.equal(object(continued.clarification_history[0]).answer, user_answer);
    const id = allocatePreparation(directory).request_id;
    const inbox = evidenceInbox(directory, id, true);
    fs.writeFileSync(
        path.join(path.dirname(inbox), 'inventory.json'),
        JSON.stringify({
            issue: key,
            request: original,
            context: 'Sintoma descrito no texto.',
            items: [
                { id: 'ATT01', origin: 'jira', attachment: '77', required: false, omit: 'Ilustração não verificada.' },
            ],
        }),
    );
    const evidence = buildPack(directory, id, 'agent-root', (s) => s);
    assert.equal(evidence.text_only, true);
    const catalog_sha256 = saveCatalog(
        directory,
        sourceCatalog(notebookId, 'Teste', sources, {}, (s) => s),
    );
    const draft = envelope(promptBinding, 'prompt-engineer', 'REFINE_PROMPT', {
        status: 'READY',
        mode: 'SOLUTION_ADVISORY',
        notebook_id: notebookId,
        route_id: continued.route_id,
        workflow: continued.workflow,
        objective: continued.objective,
        refinement_round: continued.refinement_round,
        clarification_history: continued.clarification_history,
        scope: continued.scope,
        output_requirements: continued.output_requirements,
        evidence_sha256: evidence.sha256,
        normalization: { work_item, requirement_ids: ['R01'], acceptance_ids: [] },
        refinements: [],
        assumptions: [],
        limitations: partial.result.limitations,
        clarification: null,
        question,
        source_selection: { catalog_sha256, method: 'ask_questions', groups: [1] },
    });
    fs.writeFileSync(
        path.join(directory, id + '.draft.json'),
        JSON.stringify({
            schemaVersion: 1,
            requestId: id,
            timeoutSeconds: 30,
            receipt: draft,
        }),
    );
    const ready = prepareConsultation(
        directory,
        id,
        'agent-root',
        promptBinding.handoff_id,
        policy,
        (s) => s,
        promptBinding,
    );
    assert.equal(ready.output_requirements.format, 'texto');
    assert.equal(ready.evidence_mode, 'inline');
    const { consultation, consultant, ref, remote } = reserveConsultation(context, prompt, ready);
    const response = await runPreparedConsultation(directory, ref, 'agent-root', async () => answer, {
        targetPolicy: () => policy,
        workflow: consultant,
        evidenceRemote: remote,
        sanitizeReportQuestion: (s) => s,
    });
    assert(response.review);
    const conclusion = { summary: 'A entrada chama o serviço de autenticação.', grounding: 'INFERRED' };
    const review = accept(
        consultation,
        envelope(consultant, 'notebooklm-consultant', 'CONSULT', {
            conclusion,
            answer: answer.answer,
            status: response.result.status,
            transport_status: response.result.status,
            request_id: id,
            review: response.review,
        }),
        'AWAITING_USER_DECISION',
    );
    assert.equal(next(review).workflow_error, 'WORKFLOW_WAITING');
    // A consultation accepted before the upgrade must still inform a new reservation after it.
    withWorkflowDb(context.root, (db) =>
        db.prepare('UPDATE investigations SET contract_sha256=? WHERE id=?').run(previousContract, workflow_id),
    );
    const offer = rpc('resume_workflow', { workflow_id }).contract_upgrade;
    const upgraded = rpc('prepare_workflow', object(offer));
    assert.equal(upgraded.decision, 'UPGRADED');
    assert.equal(upgraded.can_dispatch, false);
    assert.equal(next(upgraded).workflow_error, 'WORKFLOW_WAITING');
    const authorized = rpc('record_workflow', {
        workflow_id,
        revision: revision(upgraded),
        checkpoint: response.review.checkpoint,
        review_decision: 'VALIDATE',
    });
    const validation = next(authorized);
    assert.equal(validation.next_action, 'DISPATCH', JSON.stringify(validation));
    const validationPacket = object(
        rpc('read_workflow_context', { ...binding(validation), agent: 'lt-code-validator' }).context,
    );
    assert.equal(object(validationPacket.review_decision).decision, 'VALIDATE');
    assert(Array.isArray(validationPacket.inputs));
    const proof = object(object(object(validationPacket.inputs.at(-1)).receipt).result);
    assert.deepEqual(proof.review, response.review);
    assert.deepEqual(proof.conclusion, conclusion);
    assert.equal(proof.request_id, id);
    assert(!('transport_status' in proof || 'answer' in proof));
});

test('a permitted notebook and a valid draft still have to match the reserved scope before publication', (t) => {
    for (const pin of [
        { notebook_id: '22222222-2222-4333-8444-555555555555' },
        { repositories: ['original'] },
        { revision: 'main' },
    ]) {
        const { publish, root, id } = beforePreparation(t, { ...scope, ...pin }, { ...scope, notebook_id: notebookId });
        assert.throws(publish, (e) => e instanceof PreparationError && e.code === 'WORKFLOW_SCOPE');
        withWorkflowDb(root, (db) => {
            assert.equal(db.prepare('SELECT 1 FROM preparations WHERE request_id=?').get(id), undefined);
            assert.equal(db.prepare('SELECT 1 FROM workflow_preparations WHERE request_id=?').get(id), undefined);
        });
    }
});

test('invalid READY references and false projections never freeze the result, and record checks the binding again', (t) => {
    const { rpc, publish, prompt, promptBinding: b, root } = beforePreparation(t, { ...scope, notebook_id: null });
    const ready = publish();
    const receipt = receiptFromYaml(preparationReceipt(ready, b.handoff_id, 'REFINE_PROMPT'));
    const lateQuestion = rpc('submit_workflow_result', {
        ...b,
        receipt: envelope(
            b,
            'prompt-engineer',
            'REFINE_PROMPT',
            {
                status: 'NEEDS_CLARIFICATION',
                question: null,
                clarification: { question: 'Qual fluxo?', reason: 'Escopo', missing: 'fluxo' },
            },
            'pending',
        ),
    });
    assert.equal(lateQuestion.workflow_error, 'WORKFLOW_PREPARATION_CONFLICT');
    for (const changed of [
        { prepared_ref: { ...ready.prepared_ref, sha256: '0'.repeat(64) } },
        { scope: { ...scope, revision: 'other' } },
        { source_selection: { ...ready.source_selection, selected_sha256: '0'.repeat(64) } },
    ]) {
        const rejected = rpc('submit_workflow_result', {
            ...b,
            receipt: { ...receipt, result: { ...ready, ...changed } },
        });
        assert.equal(rejected.decision, 'INVALID_WORKFLOW', JSON.stringify(rejected));
        assert.equal(rpc('read_workflow_context', { ...b, agent: 'agent-root' }).attempt_status, 'RESERVED');
    }
    const saved = rpc('submit_workflow_result', { ...b, receipt });
    assert.equal(saved.decision, 'RESULT_STORED');
    const record = () =>
        rpc('record_workflow', {
            workflow_id: b.workflow_id,
            revision: revision(prompt),
            selected_agent: 'prompt-engineer',
            result_ref: saved.result_ref,
        });
    const replaceHash = (hash: string) =>
        withWorkflowDb(root, (db) =>
            db
                .prepare('UPDATE workflow_preparations SET preparation_sha256=? WHERE request_id=?')
                .run(hash, ready.prepared_ref.request_id),
        );
    replaceHash('0'.repeat(64));
    assert.equal(record().workflow_error, 'WORKFLOW_PREPARATION_REQUIRED');
    replaceHash(ready.prepared_ref.sha256);
    assert.equal(record().decision, 'COMPLETE');
});

test('loss of the publication link during recovery never permits a new prompt or a guessed reference', (t) => {
    const { rpc, root, publish, prompt, promptBinding: binding } = beforePreparation(t);
    const { prepared_ref } = publish();
    const closed = rpc('prepare_workflow', {
        operation: 'reconcile',
        ...binding,
        revision: revision(prompt),
        disposition: 'unknown',
    });
    assert.equal(object(closed.history).status, 'RECOVER_ONLY');
    withWorkflowDb(root, (db) =>
        db.prepare('DELETE FROM workflow_preparations WHERE request_id=?').run(prepared_ref.request_id),
    );
    const next = { operation: 'next', workflow_id: binding.workflow_id, revision: revision(closed) };
    assert.equal(
        rpc('prepare_workflow', { ...next, payload: { prepared_ref } }).workflow_error,
        'WORKFLOW_PREPARATION_REQUIRED',
    );
    assert.equal(rpc('prepare_workflow', { ...next, task: 'REFINE_PROMPT' }).can_dispatch, false);
});

test('a published prompt survives a lost helper response or a projection failure with read-only recovery', (t) => {
    for (const crashed of [true, false]) {
        const { rpc, accept, publish, directory, prompt, promptBinding: b } = beforePreparation(t);
        const ready = publish();
        const ref = ready.prepared_ref;
        const context = rpc('read_workflow_context', { ...b, agent: 'agent-root' });
        assert.deepEqual(object(context.context).prepared_ref, ref);
        const closed = crashed
            ? rpc('prepare_workflow', {
                  operation: 'reconcile',
                  ...b,
                  revision: revision(prompt),
                  disposition: 'unknown',
              })
            : accept(
                  prompt,
                  {
                      ...envelope(b, 'prompt-engineer', 'REFINE_PROMPT', { prepared_ref: ref }, 'blocked'),
                      diagnostic: {
                          code: 'PROJECTION',
                          observed: 'Falha de projeção',
                          next_step: 'Recuperar projeção',
                      },
                  },
                  'STOP',
              );
        assert.equal(closed.can_dispatch, false);
        if (crashed) {
            assert.equal(object(closed.history).status, 'RECOVER_ONLY');
            const contradicted = rpc('prepare_workflow', {
                operation: 'reconcile',
                ...b,
                revision: revision(closed),
                disposition: 'not_run',
                evidence: 'Não executado',
            });
            assert.equal(contradicted.workflow_error, 'WORKFLOW_EFFECT_UNCERTAIN');
        }
        const resumed = rpc('resume_workflow', { workflow_id: b.workflow_id });
        assert.deepEqual(object(resumed.history).prepared_ref, ref);
        const forbidden = rpc('prepare_workflow', {
            operation: 'next',
            workflow_id: b.workflow_id,
            revision: revision(resumed),
            task: 'REFINE_PROMPT',
            resolution: 'Repetir a preparação.',
        });
        assert.equal(forbidden.can_dispatch, false);
        const next = rpc('prepare_workflow', {
            operation: 'next',
            workflow_id: b.workflow_id,
            revision: revision(resumed),
            ...(crashed
                ? {}
                : {
                      task: 'RECOVER_PREPARATION',
                      payload: { prepared_ref: ref },
                      resolution: 'Recuperar somente a projeção.',
                  }),
        });
        assert.equal(next.decision, 'PREPARED', JSON.stringify(next));
        assert.equal(object(next.dispatch).task, 'RECOVER_PREPARATION');
        const recovered = binding(next);
        const packet = rpc('read_workflow_context', { ...recovered, agent: 'prompt-engineer' });
        assert.deepEqual(object(object(packet.context).handoff).payload, { prepared_ref: ref });
        const projection = inspectPreparedConsultation(directory, ref, 'agent-root', recovered);
        const yaml = preparationReceipt(projection, recovered.handoff_id, 'RECOVER_PREPARATION');
        const recorded = accept(next, receiptFromYaml(yaml), 'COMPLETE');
        assert.deepEqual(object(recorded.history).prepared_ref, ref);
        assert.equal(readReservedConsultation(directory, ref.request_id, ref.sha256), null);
    }
});

test('MCP and real prepared helpers finish a reference-only consultation after context loss and preserve G11', async (t) => {
    const { directory, rpc, accept, commands, consultation, consultant, ref, remote } = throughPreparation(t);
    const options = {
        targetPolicy: () => policy,
        workflow: consultant,
        evidenceRemote: remote,
        sanitizeReportQuestion: (s: string) => s,
    };
    await assert.rejects(
        runPreparedConsultation(directory, ref, 'agent-root', async () => assert.fail('binding was omitted'), {
            targetPolicy: () => policy,
            evidenceRemote: remote,
            sanitizeReportQuestion: (s) => s,
        }),
        (error) => error instanceof PreparationError && error.code === 'WORKFLOW_BINDING_REQUIRED',
    );
    let calls = 0;
    const result = await runPreparedConsultation(
        directory,
        ref,
        'agent-root',
        async (prepared) => {
            calls++;
            assert.equal(prepared.question, question);
            assert.deepEqual(prepared.sourcePlan?.selected, ['test-source-1']);
            return answer;
        },
        options,
    );
    assert(result.review);
    assert.equal(result.review.status, 'AWAITING_USER_DECISION');
    const recorded = accept(
        consultation,
        envelope(consultant, 'notebooklm-consultant', 'CONSULT', {
            status: result.result.status,
            transport_status: result.result.status,
            request_id: ref.request_id,
            review: result.review,
        }),
        'AWAITING_USER_DECISION',
    );
    assert.equal(object(recorded.history).status, 'AWAITING_USER_DECISION');
    const cannotAdvance = rpc('prepare_workflow', {
        operation: 'next',
        workflow_id: consultant.workflow_id,
        revision: revision(recorded),
    });
    assert.equal(cannotAdvance.decision, 'INVALID_WORKFLOW');
    assert.equal(cannotAdvance.can_dispatch, false);
    const stale = rpc('record_workflow', {
        workflow_id: consultant.workflow_id,
        revision: revision(recorded),
        review_decision: 'CLOSE',
        checkpoint: 'different-checkpoint',
    });
    assert.equal(stale.workflow_error, 'HISTORY_CHECKPOINT');
    assert.equal(stale.can_dispatch, false);
    const closed = rpc('record_workflow', {
        workflow_id: consultant.workflow_id,
        revision: revision(recorded),
        review_decision: 'CLOSE',
        checkpoint: result.review.checkpoint,
    });
    assert.equal(closed.decision, 'RECORDED', JSON.stringify(closed));
    assert.equal(object(closed.history).status, 'END');
    const last = rpc('resume_workflow', { workflow_id: consultant.workflow_id }, true);
    assert.equal(object(last.history).status, 'END');
    assert.deepEqual(object(last.history).prepared_ref, ref);
    await assert.rejects(
        runPreparedConsultation(
            directory,
            ref,
            'agent-root',
            async () => assert.fail('completed effect cannot repeat'),
            options,
        ),
        (error) => error instanceof PreparationError && error.code === 'WORKFLOW_ATTEMPT_STALE',
    );
    assert.equal(calls, 1);
    for (const { args } of commands.filter(
        (item) => item.name === 'record_workflow' && !('review_decision' in item.args),
    )) {
        assert('result_ref' in args);
        assert(!('message' in args || 'handoff' in args || 'receipt' in args));
        assert(!JSON.stringify(args).includes(question));
    }
});

for (const executor of ['notebooklm-consultant', 'fixture-consultant'])
    test(
        'an uncertain live consultation recovers its original journal through a new MCP attempt without another send: ' +
            executor,
        async (t) => {
            const stage = registry.stages.consultation!;
            const originalExecutor = stage.executor;
            if (executor !== originalExecutor) {
                registry.agents[executor] = {
                    ...registry.agents[originalExecutor]!,
                    profile: '.github/agents/fixture-consultant.agent.md',
                };
                agentTasks[executor] = agentTasks[originalExecutor]!;
                stage.executor = executor;
                t.after(() => {
                    stage.executor = originalExecutor;
                    delete agentTasks[executor];
                    delete registry.agents[executor];
                });
            }
            const { directory, rpc, accept, consultation, consultant, ref, remote } = throughPreparation(t);
            assert.equal(object(consultation.dispatch).agent, executor);
            const projected = object(rpc('read_workflow_context', { ...consultant, agent: executor }).context);
            assert.deepEqual(projected.inputs, []);
            assert.deepEqual(projected.intake, {});
            assert.equal(projected.stage_id, stage.id);
            let calls = 0;
            let started!: () => void;
            let release!: (value: ConsultationResult) => void;
            const entered = new Promise<void>((resolve) => {
                started = resolve;
            });
            const pending = new Promise<ConsultationResult>((resolve) => {
                release = resolve;
            });
            const options = {
                targetPolicy: () => policy,
                workflow: consultant,
                evidenceRemote: remote,
                sanitizeReportQuestion: (s: string) => s,
            };
            const original = runPreparedConsultation(
                directory,
                ref,
                'agent-root',
                async () => {
                    calls++;
                    started();
                    return pending;
                },
                options,
            );
            await entered;
            try {
                assert.equal(readReservedConsultation(directory, ref.request_id, ref.sha256)?.status, 'PENDENTE');
                const uncertain = rpc('prepare_workflow', {
                    operation: 'reconcile',
                    ...consultant,
                    revision: revision(consultation),
                    disposition: 'unknown',
                });
                assert.equal(uncertain.decision, 'RECONCILE_REQUIRED', JSON.stringify(uncertain));
                const local = await runPreparedConsultation(
                    directory,
                    ref,
                    'agent-root',
                    async () => assert.fail('recovery cannot send'),
                    { ...options, recoverOnly: true },
                );
                assert.equal(local.result.status, 'PENDENTE');
                const pendingReceipt = envelope(
                    consultant,
                    executor,
                    'CONSULT',
                    { status: 'PENDENTE', request_id: ref.request_id },
                    'pending',
                );
                const stored = rpc('submit_workflow_result', { ...consultant, receipt: pendingReceipt });
                assert.equal(stored.decision, 'RESULT_STORED', JSON.stringify(stored));
                const recorded = rpc('record_workflow', {
                    workflow_id: consultant.workflow_id,
                    revision: revision(uncertain),
                    selected_agent: executor,
                    result_ref: stored.result_ref,
                });
                assert.equal(recorded.decision, 'RECOVER_ONLY', JSON.stringify(recorded));
                const recovery = rpc('prepare_workflow', {
                    operation: 'next',
                    workflow_id: consultant.workflow_id,
                    revision: revision(recorded),
                });
                assert.equal(recovery.decision, 'PREPARED', JSON.stringify(recovery));
                const recoveryBinding = binding(recovery);
                assert.equal(object(recovery.dispatch).stage_id, stage.id);
                assert.equal(object(recovery.dispatch).agent, executor);
                assert.notEqual(recoveryBinding.handoff_id, consultant.handoff_id);
                const recoveryContext = rpc('read_workflow_context', { ...recoveryBinding, agent: executor });
                assert.equal(object(object(recoveryContext.context).handoff).task, 'RECOVER_CONSULTATION');
                release(answer);
                await original;
                const recovered = await runPreparedConsultation(
                    directory,
                    ref,
                    'agent-root',
                    async () => assert.fail('stored reply must not resend'),
                    {
                        ...options,
                        workflow: recoveryBinding,
                        recoverOnly: true,
                    },
                );
                assert.equal(recovered.result.status, 'OK');
                assert(recovered.review);
                const completed = accept(
                    recovery,
                    envelope(recoveryBinding, executor, 'RECOVER_CONSULTATION', {
                        status: recovered.result.status,
                        transport_status: recovered.result.status,
                        request_id: ref.request_id,
                        review: recovered.review,
                    }),
                    'AWAITING_USER_DECISION',
                );
                assert.equal(object(completed.history).status, 'AWAITING_USER_DECISION');
                assert.equal(calls, 1);
            } finally {
                release(answer);
                await original;
            }
        },
    );

test('a blocked browser turn survives a failed recovery and release change, then reaches G11 without a second send', async (t) => {
    const { root, directory, rpc, accept, consultation, consultant, ref, remote } = throughPreparation(t);
    const { workflow_id } = consultant;
    let sends = 0;
    const options = { targetPolicy: () => policy, evidenceRemote: remote, sanitizeReportQuestion: (s: string) => s };
    const first = await runPreparedConsultation(
        directory,
        ref,
        'agent-root',
        async () => {
            sends++;
            return {
                ...blocked('BROWSER_TURN_QUESTION', 'Divergência após envio.', {
                    phase: 'query',
                    submission: 'reply_received',
                }),
                provider: 'browser',
            };
        },
        { ...options, workflow: consultant },
    );
    const waiting = accept(
        consultation,
        receiptFromYaml(blockedConsultationReceipt(first, consultant.handoff_id, 'CONSULT')),
        'RECOVER_ONLY',
    );
    const next = (state: Fields, args: Fields = {}) =>
        rpc('prepare_workflow', { operation: 'next', workflow_id, revision: revision(state), ...args });
    const readOnly = async (reservation: Fields) => {
        assert.equal(object(reservation.dispatch).task, 'RECOVER_CONSULTATION');
        return runPreparedConsultation(directory, ref, 'agent-root', async () => assert.fail('no second send'), {
            ...options,
            workflow: binding(reservation),
            recoverOnly: true,
        });
    };
    const retry = next(waiting);
    const unchanged = await readOnly(retry);
    assert.deepEqual(unchanged.result, first.result);
    const blockedAgain = accept(
        retry,
        receiptFromYaml(blockedConsultationReceipt(unchanged, binding(retry).handoff_id, 'RECOVER_CONSULTATION')),
        'RECOVER_ONLY',
    );
    assert.match(String(object(object(blockedAgain.history).attention).next_step), /preserve a reserva/);
    withWorkflowDb(root, (db) =>
        db
            .prepare('UPDATE investigations SET contract_sha256=? WHERE id=?')
            .run('fd9ffc3a2386b6928edd8e5967dd5a10bf6c3136d395a0e68fdf8aa79793de4c', workflow_id),
    );
    assert.equal(next(blockedAgain).workflow_error, 'WORKFLOW_CONTRACT_CHANGED');
    assert.equal(canRecoverTurn(directory, ref.request_id, ref.sha256), false);
    const resumed = rpc('resume_workflow', { workflow_id });
    const upgraded = rpc('prepare_workflow', object(resumed.contract_upgrade), true);
    assert.equal(upgraded.decision, 'UPGRADED');
    assert.equal(upgraded.can_dispatch, false);
    assert.deepEqual(upgraded.history, JSON.parse(JSON.stringify(blockedAgain.history)));
    assert.equal(canRecoverTurn(directory, ref.request_id, ref.sha256), true);
    const force = { task: 'CONSULT', payload: { retry_not_sent: true }, resolution: 'Correção instalada.' };
    assert.equal(next(upgraded, force).workflow_error, 'WORKFLOW_RETRY_UNAVAILABLE');
    const partial: ConsultationResult = {
        ...answer,
        status: 'PARCIAL',
        provider: 'browser',
        evidence: JSON.stringify({
            browser_capture: {
                capture_version: 1,
                capture_integrity: 'LIMITED',
                request_attribution: 'OPERATOR_CONFIRMED',
            },
        }),
    };
    const save = (value: ConsultationResult, sha = ref.sha256) =>
        saveRecoveredTurn(directory, ref.request_id, sha, unchanged.result, value);
    assert.throws(() => save(answer));
    assert.throws(() => save(partial, 'a'.repeat(64)));
    save(partial);
    assert.throws(() => save(partial));
    assert.equal(next(upgraded, force).workflow_error, 'WORKFLOW_RETRY_UNAVAILABLE');
    const reservation = next(upgraded);
    assert.notEqual(binding(reservation).handoff_id, binding(retry).handoff_id);
    const recovered = await readOnly(reservation);
    assert.deepEqual(recovered.result, partial);
    assert(recovered.review);
    assert.equal(recovered.review.source_selection?.verified, false);
    assert.equal(recovered.review.report.capture_integrity, 'LIMITED');
    assert.match(fs.readFileSync(path.join(root, recovered.review.report.path), 'utf8'), /operador reconheceu/);
    const done = accept(
        reservation,
        envelope(
            binding(reservation),
            'notebooklm-consultant',
            'RECOVER_CONSULTATION',
            {
                status: 'PARCIAL',
                transport_status: 'PARCIAL',
                request_id: ref.request_id,
                review: recovered.review,
            },
            'partial',
        ),
        'AWAITING_USER_DECISION',
    );
    assert.equal(next(done).workflow_error, 'WORKFLOW_WAITING');
    assert.equal(canRecoverTurn(directory, ref.request_id, ref.sha256), false);
    assert.equal(sends, 1);
    withWorkflowDb(root, (db) => {
        const journal = db.prepare('SELECT status,result FROM consultations WHERE request_id=?').all(ref.request_id);
        assert.equal(journal.length, 1);
        assert.equal(journal[0]?.status, 'BLOQUEADO');
        assert.equal(JSON.parse(String(journal[0]?.result)).code, 'BROWSER_TURN_QUESTION');
        db.prepare("UPDATE consultation_recoveries SET result='{}'").run();
    });
    assert.throws(() => readPreparedResult(root, ref, 'agent-root'), /divergente/);
});

test('a confirmed pre-reservation failure can consult the same reference only after local recovery and explicit resolution', async (t) => {
    const { root, directory, rpc, accept, consultation, consultant, ref, remote } = throughPreparation(t);
    let beforeReservation: PreparationError | undefined;
    try {
        await runPreparedConsultation(
            directory,
            ref,
            'agent-root',
            async () => assert.fail('missing report cannot send'),
            {
                targetPolicy: () => policy,
                workflow: consultant,
                evidenceRemote: remote,
            },
        );
        assert.fail('selected preparation requires a report');
    } catch (error) {
        assert(error instanceof PreparationError);
        assert.equal(error.code, 'PREPARATION_REPORT_REQUIRED');
        beforeReservation = error;
    }
    assert.equal(readReservedConsultation(directory, ref.request_id, ref.sha256), null);
    const first = {
        result: blocked(beforeReservation.code, beforeReservation.message, beforeReservation.diagnostic),
        preparation: readPreparedResult(root, ref, 'agent-root').preparation,
    };
    const waiting = accept(
        consultation,
        receiptFromYaml(blockedConsultationReceipt(first, consultant.handoff_id, 'CONSULT')),
        'RECOVER_ONLY',
    );
    const premature = rpc('prepare_workflow', {
        operation: 'next',
        workflow_id: consultant.workflow_id,
        revision: revision(waiting),
        task: 'CONSULT',
        resolution: 'O relatório será solicitado, ainda sem a recuperação local.',
    });
    assert.equal(premature.decision, 'INVALID_WORKFLOW');
    const recovery = rpc('prepare_workflow', {
        operation: 'next',
        workflow_id: consultant.workflow_id,
        revision: revision(waiting),
    });
    assert.equal(recovery.decision, 'PREPARED', JSON.stringify(recovery));
    const recoveryBinding = binding(recovery);
    const recovered = await runPreparedConsultation(
        directory,
        ref,
        'agent-root',
        async () => assert.fail('local recovery cannot send'),
        {
            targetPolicy: () => policy,
            workflow: recoveryBinding,
            recoverOnly: true,
        },
    );
    assert.equal(recovered.result.status, 'BLOQUEADO');
    assert('code' in recovered.result);
    assert.equal(recovered.result.code, 'PREPARATION_NOT_SUBMITTED');
    assert.deepEqual(recovered.result.diagnostic, { phase: 'journal', submission: 'not_sent' });
    assert.equal(readReservedConsultation(directory, ref.request_id, ref.sha256), null);
    const confirmed = accept(
        recovery,
        receiptFromYaml(blockedConsultationReceipt(recovered, recoveryBinding.handoff_id, 'RECOVER_CONSULTATION')),
        'RECOVER_ONLY',
    );
    const withoutResolution = rpc('prepare_workflow', {
        operation: 'next',
        workflow_id: consultant.workflow_id,
        revision: revision(confirmed),
        task: 'CONSULT',
    });
    assert.equal(withoutResolution.decision, 'INVALID_WORKFLOW');
    const reattempt = rpc('prepare_workflow', {
        operation: 'next',
        workflow_id: consultant.workflow_id,
        revision: revision(confirmed),
        task: 'CONSULT',
        resolution:
            'Recuperação local confirmou ausência de reserva. Corrigido --receipt-only --report, preservando a referência.',
    });
    assert.equal(reattempt.decision, 'PREPARED', JSON.stringify(reattempt));
    const nextBinding = binding(reattempt);
    const context = rpc('read_workflow_context', { ...nextBinding, agent: 'notebooklm-consultant' });
    const handoff = object(object(context.context).handoff);
    assert.equal(handoff.task, 'CONSULT');
    assert.deepEqual(handoff.payload, { prepared_ref: ref });
    let calls = 0;
    const result = await runPreparedConsultation(
        directory,
        ref,
        'agent-root',
        async () => {
            calls++;
            return answer;
        },
        {
            targetPolicy: () => policy,
            workflow: nextBinding,
            evidenceRemote: remote,
            sanitizeReportQuestion: (s) => s,
        },
    );
    assert(result.review);
    const complete = accept(
        reattempt,
        envelope(nextBinding, 'notebooklm-consultant', 'CONSULT', {
            status: result.result.status,
            transport_status: result.result.status,
            request_id: ref.request_id,
            review: result.review,
        }),
        'AWAITING_USER_DECISION',
    );
    assert.equal(object(complete.history).status, 'AWAITING_USER_DECISION');
    assert.equal(calls, 1);
});

test('an eligible journal failure permits one explicitly resolved retry after recovery and rejects a third provider attempt', async (t) => {
    const { root, directory, rpc, accept, consultation, consultant, ref, remote } = throughPreparation(t);
    let calls = 0;
    const failBeforeSend = async () => {
        calls++;
        return blocked('BROWSER_SOURCES', 'Inventário sintético indisponível antes do envio.', {
            phase: 'query',
            submission: 'not_sent',
        });
    };
    const options = { targetPolicy: () => policy, evidenceRemote: remote, sanitizeReportQuestion: (s: string) => s };
    const first = await runPreparedConsultation(directory, ref, 'agent-root', failBeforeSend, {
        ...options,
        workflow: consultant,
    });
    assert(retryable(first.result));
    const waiting = accept(
        consultation,
        receiptFromYaml(blockedConsultationReceipt(first, consultant.handoff_id, 'CONSULT')),
        'RECOVER_ONLY',
    );
    const premature = rpc('prepare_workflow', {
        operation: 'next',
        workflow_id: consultant.workflow_id,
        revision: revision(waiting),
        task: 'CONSULT',
        payload: { retry_not_sent: true },
        resolution: 'Apenas o recibo declara falha antes do envio; recuperação pendente.',
    });
    assert.equal(premature.decision, 'INVALID_WORKFLOW');
    function reconcileDispatch(reserved: Fields) {
        const operation = { operation: 'reconcile', ...binding(reserved) };
        const uncertain = rpc('prepare_workflow', {
            ...operation,
            revision: revision(reserved),
            disposition: 'unknown',
        });
        const reconciled = rpc('prepare_workflow', {
            ...operation,
            revision: revision(uncertain),
            disposition: 'not_run',
            evidence: 'Host confirmou que a tentativa reservada não foi despachada.',
        });
        return { uncertain, reconciled };
    }
    function replaceUndispatched(previous: Fields, options: Fields = {}) {
        const next = { operation: 'next', workflow_id: consultant.workflow_id, ...options };
        const original = rpc('prepare_workflow', { ...next, revision: revision(previous) });
        assert.equal(original.decision, 'PREPARED');
        const { reconciled } = reconcileDispatch(original);
        assert.equal(reconciled.decision, 'RECONCILED', JSON.stringify(reconciled));
        assert.equal(object(reconciled.history).status, 'RECOVER_ONLY');
        const replacement = rpc('prepare_workflow', { ...next, revision: revision(reconciled) });
        assert.notEqual(binding(replacement).handoff_id, binding(original).handoff_id);
        return replacement;
    }
    const recovery = replaceUndispatched(waiting);
    assert.equal(recovery.decision, 'PREPARED', JSON.stringify(recovery));
    const recoveryBinding = binding(recovery);
    const recovered = await runPreparedConsultation(
        directory,
        ref,
        'agent-root',
        async () => assert.fail('recovery cannot send'),
        {
            ...options,
            workflow: recoveryBinding,
            recoverOnly: true,
        },
    );
    assert.deepEqual(recovered.result, first.result);
    assert(retryable(readReservedConsultation(directory, ref.request_id, ref.sha256)));
    const confirmed = accept(
        recovery,
        receiptFromYaml(blockedConsultationReceipt(recovered, recoveryBinding.handoff_id, 'RECOVER_CONSULTATION')),
        'RECOVER_ONLY',
    );
    for (const missing of [
        { payload: { retry_not_sent: true } },
        { resolution: 'Origem conferida no journal, mas a solicitação não declara retry.' },
    ]) {
        const invalid = rpc('prepare_workflow', {
            operation: 'next',
            workflow_id: consultant.workflow_id,
            revision: revision(confirmed),
            task: 'CONSULT',
            ...missing,
        });
        assert.equal(invalid.decision, 'INVALID_WORKFLOW');
    }
    const retry = replaceUndispatched(confirmed, {
        task: 'CONSULT',
        payload: { retry_not_sent: true },
        resolution:
            'Falha BROWSER_SOURCES/not_sent confirmada no journal e inventário corrigido. Autoriza uma retomada da mesma referência.',
    });
    assert.equal(retry.decision, 'PREPARED', JSON.stringify(retry));
    const retryBinding = binding(retry);
    const context = rpc('read_workflow_context', { ...retryBinding, agent: 'notebooklm-consultant' });
    assert.deepEqual(object(object(context.context).handoff).payload, { prepared_ref: ref, retry_not_sent: true });
    const second = await runPreparedConsultation(directory, ref, 'agent-root', failBeforeSend, {
        ...options,
        workflow: retryBinding,
        retryNotSent: true,
    });
    assert(retryable(second.result));
    assert.equal(calls, 2);
    const { uncertain, reconciled } = reconcileDispatch(retry);
    assert.equal(reconciled.workflow_error, 'WORKFLOW_EFFECT_UNCERTAIN');
    const again = accept(
        { ...retry, history: uncertain.history },
        receiptFromYaml(blockedConsultationReceipt(second, retryBinding.handoff_id, 'CONSULT')),
        'RECOVER_ONLY',
    );
    const lastRecovery = rpc('prepare_workflow', {
        operation: 'next',
        workflow_id: consultant.workflow_id,
        revision: revision(again),
    });
    assert.equal(lastRecovery.decision, 'PREPARED', JSON.stringify(lastRecovery));
    const lastBinding = binding(lastRecovery);
    const lastResult = await runPreparedConsultation(
        directory,
        ref,
        'agent-root',
        async () => assert.fail('recovery cannot send'),
        {
            ...options,
            workflow: lastBinding,
            recoverOnly: true,
        },
    );
    const exhausted = accept(
        lastRecovery,
        receiptFromYaml(blockedConsultationReceipt(lastResult, lastBinding.handoff_id, 'RECOVER_CONSULTATION')),
        'RECOVER_ONLY',
    );
    const third = rpc('prepare_workflow', {
        operation: 'next',
        workflow_id: consultant.workflow_id,
        revision: revision(exhausted),
        task: 'CONSULT',
        payload: { retry_not_sent: true },
        resolution: 'Segunda falha ainda informa not_sent, mas o retry desta referência já foi usado.',
    });
    assert.equal(third.decision, 'INVALID_WORKFLOW');
    assert.equal(third.can_dispatch, false);
    assert.equal(calls, 2);
    withWorkflowDb(root, (db) => {
        assert.equal(
            db.prepare('SELECT count(*) AS n FROM consultations WHERE request_id=?').get(ref.request_id)?.n,
            2,
        );
        assert.equal(
            db.prepare('SELECT count(*) AS n FROM consultations WHERE request_id=? AND retry=1').get(ref.request_id)?.n,
            1,
        );
    });
});

test('intelligent context preserves authorized selection, recovery by reference and G11 across a mode change', async (t) => {
    const f = beforePreparation(t, scope, scope, { intelligent: true });
    const ready = f.publish();
    const { ref, consultant, remote, consultation } = reserveConsultation(f, f.prompt, ready);
    const options = {
        workflow: consultant,
        targetPolicy: () => ({ ...policy, defaultNotebookId: '22222222-2222-4333-8444-555555555555' }),
        evidenceEnv: { NOTEBOOK_QUERY_MODE: 'baseline' },
        evidenceRemote: remote,
        sanitizeReportQuestion: (s: string) => s,
    };
    const result = await runPreparedConsultation(
        f.directory,
        ref,
        'agent-root',
        async (request) => {
            assert.equal(request.notebookId, notebookId);
            assert.deepEqual(request.sourcePlan?.selected, ['test-source-1']);
            return answer;
        },
        options,
    );
    const recovered = await runPreparedConsultation(
        f.directory,
        ref,
        'agent-root',
        async () => assert.fail('no replay'),
        { ...options, recoverOnly: true },
    );
    assert.deepEqual(recovered.review, result.review);
    assert.equal(result.review?.status, 'AWAITING_USER_DECISION');
    const waiting = f.accept(
        consultation,
        envelope(consultant, 'notebooklm-consultant', 'CONSULT', {
            status: result.result.status,
            transport_status: result.result.status,
            request_id: ref.request_id,
            review: result.review,
        }),
        'AWAITING_USER_DECISION',
    );
    assert.equal(object(waiting.history).status, 'AWAITING_USER_DECISION');
});

for (const historical of [false, true]) {
    test(
        'durable NLM_ARGUMENTS requires accepted recovery and resolution ' +
            (historical ? 'with a prior reservation' : 'before any reservation'),
        async (t) => {
            const ctx = beforePreparation(t, scope, scope);
            const { directory, rpc, accept } = ctx;
            const { consultation, consultant, ref, remote } = reserveConsultation(ctx, ctx.prompt, ctx.publish());
            const options = {
                targetPolicy: () => policy,
                evidenceRemote: remote,
                sanitizeReportQuestion: (s: string) => s,
            };
            let calls = 0;
            const send = async () => {
                calls++;
                return answer;
            };
            const preflight = preparedNlm(async () => ({ executable: 'nlm.cmd', args: [] }), 'win32');
            const first = await runPreparedConsultation(
                directory,
                ref,
                'agent-root',
                historical
                    ? async () =>
                          blocked('NLM_ARGUMENTS', 'Falha anterior.', { phase: 'initialize', submission: 'not_sent' })
                    : send,
                {
                    ...options,
                    workflow: consultant,
                    ...(historical ? {} : { preflight }),
                },
            );
            assert('code' in first.result && first.result.code === 'NLM_ARGUMENTS');
            assert.equal(calls, 0);
            const record = (step: Fields, result: typeof first, task: 'CONSULT' | 'RECOVER_CONSULTATION') =>
                accept(
                    step,
                    receiptFromYaml(blockedConsultationReceipt(result, binding(step).handoff_id, task)),
                    'RECOVER_ONLY',
                );
            const next = (step: Fields, args: Fields = {}) =>
                rpc('prepare_workflow', {
                    operation: 'next',
                    workflow_id: consultant.workflow_id,
                    revision: revision(step),
                    ...args,
                });
            const waiting = record(consultation, first, 'CONSULT');
            const resume = {
                task: 'CONSULT',
                resolution: 'Executável corrigido.',
                ...(historical ? { payload: { retry_not_sent: true } } : {}),
            };
            assert.equal(next(waiting, resume).decision, 'INVALID_WORKFLOW');
            const recovery = next(waiting);
            const local = await runPreparedConsultation(directory, ref, 'agent-root', send, {
                ...options,
                workflow: binding(recovery),
                recoverOnly: true,
            });
            assert(
                'code' in local.result &&
                    local.result.code === (historical ? 'NLM_ARGUMENTS' : 'PREPARATION_NOT_SUBMITTED'),
            );
            const confirmed = record(recovery, local, 'RECOVER_CONSULTATION');
            assert.equal(next(confirmed, { ...resume, resolution: '' }).decision, 'INVALID_WORKFLOW');
            assert.equal(
                next(confirmed, { ...resume, payload: historical ? {} : { retry_not_sent: true } }).decision,
                'INVALID_WORKFLOW',
            );
            const approved = next(confirmed, resume);
            assert.equal(approved.decision, 'PREPARED', JSON.stringify(approved));
            const workflow = binding(approved);
            const done = await runPreparedConsultation(directory, ref, 'agent-root', send, {
                ...options,
                workflow,
                retryNotSent: historical,
                preflight: preparedNlm(async () => ({ executable: 'nlm.exe', args: [] }), 'win32'),
            });
            assert.deepEqual(done.preparation.prepared_ref, ref);
            assert.equal(calls, 1);
            assert(done.review);
            accept(
                approved,
                envelope(workflow, 'notebooklm-consultant', 'CONSULT', {
                    status: done.result.status,
                    transport_status: done.result.status,
                    request_id: ref.request_id,
                    review: done.review,
                }),
                'AWAITING_USER_DECISION',
            );
        },
    );
}
