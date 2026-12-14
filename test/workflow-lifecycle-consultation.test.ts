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
import { workflowServer } from '../tools/workflow-mcp.ts';
import { initializeWorkflowDb } from '../tools/workflow-storage.ts';
import { blockedConsultationReceipt, preparationReceipt } from '../tools/preparation-receipt.ts';
import {
    allocatePreparation,
    consultationsDirectory,
    prepareConsultation,
    PreparationError,
    readPreparedResult,
    runPreparedConsultation,
} from '../tools/consultation-preparation.ts';
import { readReservedConsultation, retryable } from '../tools/consultation-journal.ts';
import { saveCatalog, sourceCatalog } from '../tools/consultation-selection.ts';
import { blocked, type ConsultationResult } from '../tools/consultation-client.ts';
import type { WorkflowBinding } from '../tools/workflow-binding.ts';

type Fields = Record<string, unknown>;
const notebookId = '11111111-2222-4333-8444-555555555555';
const request = 'Analise o fluxo de autenticação no exemplo sintético.';
const question = 'Pergunta privada de teste: rastreie o fluxo de autenticação do início ao fim.';
const scope = { repositories: [], revision: null, environment: null, target_hints: ['exemplo sintético'] };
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

function throughPreparation(t: TestContext) {
    const context = harness(t);
    const { directory, rpc, accept } = context;
    const started = rpc('prepare_workflow', {
        operation: 'start',
        start_key: randomUUID(),
        payload: { request, scope },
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
            delivery_mode: 'CHAT',
            objective: 'Analisar o fluxo de autenticação.',
            scope,
            output_requirements: { format: 'markdown', requirements: ['Descrever o fluxo.'] },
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
    const resumed = rpc('resume_workflow', { workflow_id: promptBinding.workflow_id }, true);
    assert.equal(resumed.decision, 'RESUMED');
    assert.equal(object(object(resumed.history).pending_attempt).handoff_id, promptBinding.handoff_id);
    const restored = rpc('read_workflow_context', { ...promptBinding, agent: 'prompt-engineer' }, true);
    assert.equal(object(object(restored.context).intake).request, request);
    assert.equal(object(object(restored.context).handoff).id, promptBinding.handoff_id);
    const sourceHash = saveCatalog(
        directory,
        sourceCatalog(notebookId, 'Fontes sintéticas', sources, {}, (s) => s),
    );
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
                scope,
                output_requirements: { format: 'markdown', requirements: ['Descrever o fluxo.'] },
                refinements: [],
                assumptions: [],
                limitations: [],
                clarification: null,
                question,
                source_selection: { catalog_sha256: sourceHash, method: 'ask_questions', groups: [1] },
            }),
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
    const yaml = preparationReceipt(ready, promptBinding.handoff_id, 'REFINE_PROMPT');
    const prepared = accept(prompt, receiptFromYaml(yaml), 'COMPLETE');
    assert.deepEqual(object(prepared.history).prepared_ref, ready.prepared_ref);
    const consultation = rpc('prepare_workflow', {
        operation: 'next',
        workflow_id: router.workflow_id,
        revision: revision(prepared),
    });
    assert.equal(consultation.decision, 'PREPARED', JSON.stringify(consultation));
    const consultant = binding(consultation);
    const consumerContext = rpc('read_workflow_context', { ...consultant, agent: 'notebooklm-consultant' });
    const handoff = object(object(consumerContext.context).handoff);
    assert.deepEqual(object(handoff.payload).prepared_ref, ready.prepared_ref);
    assert.equal(handoff.task, 'CONSULT');
    const remote = {
        list: async () => sources,
        add: async () => assert.fail('unexpected source publication'),
        delete: async () => assert.fail('unexpected source deletion'),
        get: async () => assert.fail('unexpected source download'),
    };
    return { ...context, consultation, consultant, ref: ready.prepared_ref, remote };
}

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
        async (prepared, settings) => {
            calls++;
            assert.equal(prepared.question, question);
            assert.equal(settings.history, 'fresh');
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

test('an uncertain live consultation recovers its original journal through a new MCP attempt without another send', async (t) => {
    const { directory, rpc, accept, consultation, consultant, ref, remote } = throughPreparation(t);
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
            'notebooklm-consultant',
            'CONSULT',
            { status: 'PENDENTE', request_id: ref.request_id },
            'pending',
        );
        const stored = rpc('submit_workflow_result', { ...consultant, receipt: pendingReceipt });
        assert.equal(stored.decision, 'RESULT_STORED', JSON.stringify(stored));
        const recorded = rpc('record_workflow', {
            workflow_id: consultant.workflow_id,
            revision: revision(uncertain),
            selected_agent: 'notebooklm-consultant',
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
        assert.notEqual(recoveryBinding.handoff_id, consultant.handoff_id);
        const recoveryContext = rpc('read_workflow_context', { ...recoveryBinding, agent: 'notebooklm-consultant' });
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
            envelope(recoveryBinding, 'notebooklm-consultant', 'RECOVER_CONSULTATION', {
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
    const retry = rpc('prepare_workflow', {
        operation: 'next',
        workflow_id: consultant.workflow_id,
        revision: revision(confirmed),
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
    const again = accept(
        retry,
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
