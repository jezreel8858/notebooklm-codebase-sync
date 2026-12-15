import { composition } from '../tools/workflow-composition.ts';
import { contractForTask } from '../tools/task-contracts.ts';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import { registry } from '../tools/agent-registry.ts';
import { tasks } from '../tools/agent-communication.ts';
import { initializeWorkflowDb } from '../tools/workflow-storage.ts';
import { workflowContractHash } from '../tools/workflow-contract-version.ts';
import {
    assertWorkflowBinding,
    assertWorkflowRead,
    preparationInScope,
    validateWorkflowBinding,
} from '../tools/workflow-binding.ts';
import {
    allocatePreparation,
    consultationsDirectory,
    inspectPreparedConsultation,
    prepareConsultation,
    PreparationError,
    runPreparedConsultation,
    type PreparedReference,
} from '../tools/consultation-preparation.ts';
import { readReservedConsultation } from '../tools/consultation-journal.ts';
import { saveCatalog, sourceCatalog } from '../tools/consultation-selection.ts';
import { blocked, type ConsultationResult } from '../tools/consultation-client.ts';

const rootAgent = 'agent-root';
const notebook = '11111111-2222-4333-8444-555555555555';
const policy = { defaultNotebookId: notebook, allowedNotebookIds: [notebook], legacyAllSources: true };
const reply: ConsultationResult = {
    status: 'OK',
    notebookId: notebook,
    answer: 'Resposta sintética.',
    evidence: '{}',
    truncated: false,
    conversationId: null,
};

function errorCode(code: string) {
    return (error: unknown) => error instanceof PreparationError && error.code === code;
}

function workspace(t: TestContext) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-binding-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const directory = consultationsDirectory(root);
    initializeWorkflowDb(root);
    return { root, directory };
}

function reserve(
    root: string,
    workflowId: string,
    handoffId: string,
    agent: string,
    task: string,
    payload: Record<string, unknown> = { route_id: 'SUPPORT_NOTEBOOK' },
) {
    const stages = composition('SUPPORT_NOTEBOOK', 'CHAT');
    const handoff = { id: handoffId, from: rootAgent, to: agent, task, payload };
    const body = JSON.stringify(handoff);
    withWorkflowDb(root, (db) => {
        db.prepare(
            `INSERT INTO investigations(id,route_id,delivery_mode,revision,status,updated_at,contract_sha256,composition)
             VALUES(?,'SUPPORT_NOTEBOOK','CHAT',0,?,0,?,?) ON CONFLICT(id) DO NOTHING`,
        ).run(workflowId, agent, workflowContractHash(), JSON.stringify(stages));
        db.prepare("UPDATE workflow_attempts SET status='COMPLETED' WHERE workflow_id=?").run(workflowId);
        db.prepare('UPDATE investigations SET revision=revision+1,status=? WHERE id=?').run(agent, workflowId);
        const revision = Number(db.prepare('SELECT revision FROM investigations WHERE id=?').get(workflowId)?.revision);
        db.prepare(
            `INSERT INTO workflow_attempts(workflow_id,handoff_id,revision,stage_id,agent,task,handoff,handoff_sha256,status,created_at,updated_at)
             VALUES(?,?,?,?,?,?,?,?,'RESERVED',0,0)`,
        ).run(
            workflowId,
            handoffId,
            revision,
            stages.find((s) => s.contract === contractForTask(task))!.id,
            agent,
            task,
            body,
            createHash('sha256').update(body).digest('hex'),
        );
    });
    return { workflow_id: workflowId, handoff_id: handoffId };
}

function draft(directory: string, handoffId: string, selected = false) {
    const { request_id: id } = allocatePreparation(directory);
    const result: Record<string, unknown> = {
        status: 'READY',
        route_id: 'SUPPORT_NOTEBOOK',
        workflow: 'SUPPORT',
        mode: 'FLOW_TRACING',
        refinement_round: 1,
        notebook_id: selected ? notebook : null,
        objective: 'Rastrear o fluxo de teste.',
        scope: { repositories: [], revision: null, environment: null, target_hints: [] },
        output_requirements: { format: 'markdown', requirements: ['Descrever o fluxo.'] },
        refinements: [],
        assumptions: [],
        limitations: [],
        clarification: null,
        question: 'Rastreie o fluxo do exemplo sintético.',
    };
    if (selected) {
        const catalog = sourceCatalog(
            notebook,
            'Fontes de teste',
            [{ id: 'source-1', title: 'demo.md', status: 2 }],
            {},
            (s) => s,
        );
        result.source_selection = {
            catalog_sha256: saveCatalog(directory, catalog),
            method: 'ask_questions',
            groups: [1],
        };
    }
    fs.writeFileSync(
        path.join(directory, id + '.draft.json'),
        JSON.stringify({
            schemaVersion: 1,
            requestId: id,
            timeoutSeconds: 30,
            receipt: {
                id: handoffId,
                agent: 'prompt-engineer',
                return_to: rootAgent,
                task: 'REFINE_PROMPT',
                outcome: 'completed',
                result,
            },
        }),
    );
    return id;
}

function prepared(t: TestContext, selected = false) {
    const space = workspace(t);
    const workflowId = randomUUID();
    const binding = reserve(space.root, workflowId, 'T01-02-01', 'prompt-engineer', 'REFINE_PROMPT');
    const id = draft(space.directory, binding.handoff_id, selected);
    const ready = prepareConsultation(space.directory, id, rootAgent, binding.handoff_id, policy, undefined, binding);
    return { ...space, workflowId, binding, ref: ready.prepared_ref };
}

function consultBinding(root: string, workflowId: string, ref: PreparedReference) {
    return reserve(root, workflowId, 'T01-03-01', 'notebooklm-consultant', 'CONSULT', { prepared_ref: ref });
}

test('binding identifiers are checked before resolving a workflow or artifact', (t) => {
    const { root } = workspace(t);
    for (const value of [
        undefined,
        {},
        { workflow_id: '../x', handoff_id: 'T01-01-01' },
        { workflow_id: randomUUID(), handoff_id: '../x' },
    ])
        assert.throws(() => validateWorkflowBinding(value), errorCode('INVALID_WORKFLOW_BINDING'));
    assert.throws(
        () =>
            assertWorkflowBinding(
                root,
                { workflow_id: randomUUID(), handoff_id: 'T01-01-01' },
                'prompt-engineer',
                'REFINE_PROMPT',
            ),
        errorCode('WORKFLOW_ATTEMPT_NOT_FOUND'),
    );
});

test('a preparation and its workflow ownership are published atomically', (t) => {
    const { root, directory } = workspace(t);
    const binding = reserve(root, randomUUID(), 'T01-02-01', 'prompt-engineer', 'REFINE_PROMPT');
    assert.throws(
        () => assertWorkflowBinding(root, binding, 'agent-router', 'REFINE_PROMPT'),
        errorCode('WORKFLOW_ATTEMPT_MISMATCH'),
    );
    assert.throws(
        () => assertWorkflowBinding(root, binding, 'prompt-engineer', 'CONSULT'),
        errorCode('WORKFLOW_ATTEMPT_MISMATCH'),
    );
    const id = draft(directory, binding.handoff_id);
    withWorkflowDb(root, (db) =>
        db.exec(
            "CREATE TRIGGER reject_binding BEFORE INSERT ON workflow_preparations BEGIN SELECT RAISE(ABORT,'synthetic failure'); END",
        ),
    );
    assert.throws(() => prepareConsultation(directory, id, rootAgent, binding.handoff_id, policy, undefined, binding));
    withWorkflowDb(root, (db) => {
        assert.equal(db.prepare('SELECT count(*) AS n FROM preparations WHERE request_id=?').get(id)?.n, 0);
        assert.equal(db.prepare('SELECT count(*) AS n FROM workflow_preparations WHERE request_id=?').get(id)?.n, 0);
        db.exec('DROP TRIGGER reject_binding');
    });
    const ready = prepareConsultation(directory, id, rootAgent, binding.handoff_id, policy, undefined, binding);
    assert.equal(ready.prepared_ref.request_id, id);
    assert.throws(
        () => prepareConsultation(directory, id, rootAgent, binding.handoff_id, policy),
        errorCode('WORKFLOW_BINDING_REQUIRED'),
    );
});

test('a linked preparation requires its owner and current consultant attempt before any provider call', async (t) => {
    const { root, directory, workflowId, binding: former, ref } = prepared(t);
    const binding = consultBinding(root, workflowId, ref);
    const other = reserve(root, randomUUID(), 'T01-03-01', 'notebooklm-consultant', 'CONSULT', { prepared_ref: ref });
    const never = async () => assert.fail('provider must not run');
    for (const [workflow, code] of [
        [undefined, 'WORKFLOW_BINDING_REQUIRED'],
        [former, 'WORKFLOW_ATTEMPT_STALE'],
        [other, 'WORKFLOW_PREPARATION_MISMATCH'],
    ] as const)
        await assert.rejects(
            runPreparedConsultation(directory, ref, rootAgent, never, {
                targetPolicy: () => policy,
                ...(workflow ? { workflow } : {}),
            }),
            errorCode(code),
        );
    const changed = { ...ref, sha256: 'a'.repeat(64) };
    await assert.rejects(
        runPreparedConsultation(directory, changed, rootAgent, never, {
            targetPolicy: () => policy,
            workflow: binding,
        }),
        errorCode('WORKFLOW_PREPARATION_MISMATCH'),
    );
    assert.equal(readReservedConsultation(directory, ref.request_id, ref.sha256), null);
    let calls = 0;
    const result = await runPreparedConsultation(
        directory,
        ref,
        rootAgent,
        async () => {
            calls++;
            return reply;
        },
        { targetPolicy: () => policy, workflow: binding },
    );
    assert.equal(result.result.status, 'OK');
    assert.equal(calls, 1);
    assert.deepEqual(
        (
            await runPreparedConsultation(directory, ref, rootAgent, never, {
                targetPolicy: () => policy,
                workflow: binding,
            })
        ).result,
        reply,
    );
});

test('recovery of a preparation preserves the original source receipt and cannot reassign ownership', (t) => {
    const { root, directory, workflowId, ref } = prepared(t);
    const recover = reserve(root, workflowId, 'T01-02-02', 'prompt-engineer', 'RECOVER_PREPARATION', {
        prepared_ref: ref,
    });
    const ready = inspectPreparedConsultation(directory, ref, rootAgent, recover);
    assert.deepEqual(ready.prepared_ref, ref);
    assert.notEqual(ref.source_receipt_id, recover.handoff_id);
    assert.throws(() => inspectPreparedConsultation(directory, ref, rootAgent), errorCode('WORKFLOW_BINDING_REQUIRED'));
    const other = reserve(root, randomUUID(), 'T01-02-02', 'prompt-engineer', 'RECOVER_PREPARATION', {
        prepared_ref: ref,
    });
    assert.throws(
        () => inspectPreparedConsultation(directory, ref, rootAgent, other),
        errorCode('WORKFLOW_PREPARATION_MISMATCH'),
    );
});

test('the preparation must preserve earlier answers, its selected source groups and the pinned destination', () => {
    const answer = { handoff_id: 'T1-2-2', channel: 'root_chat', question: 'Which flow?', answer: 'Login' };
    const pinned = {
        clarification_history: [answer],
        notebook_id: notebook,
        source_selection: { catalog_sha256: 'a'.repeat(64), groups: [2] },
    };
    const extended = {
        ...pinned,
        clarification_history: [answer, { ...answer, handoff_id: 'T1-2-3', question: 'Environment?', answer: 'Test' }],
    };
    assert(preparationInScope(pinned, extended));
    for (const change of [
        { clarification_history: null },
        { clarification_history: [{ ...answer, answer: 'Logout' }] },
        { notebook_id: randomUUID() },
        { source_selection: null },
        { source_selection: { ...pinned.source_selection, groups: [1, 2] } },
    ]) {
        assert.equal(preparationInScope(pinned, { ...extended, ...change }), false);
    }
    assert.equal(preparationInScope({ scope: 'invalid' }, { scope: {} }), false);
});

test('unavailable local contract blocks a bound attempt while preserving its read-only reference', (t) => {
    const { root, binding, ref } = prepared(t);
    const catalog = path.join(projectRoot, '.github/agents/catalog.yaml');
    const read = fs.readFileSync;
    t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
        if (args[0] === catalog) throw new Error('synthetic local read failure');
        return read(...args);
    });
    assert.throws(
        () => assertWorkflowBinding(root, binding, 'prompt-engineer', 'REFINE_PROMPT', true),
        errorCode('WORKFLOW_CONTRACT_CHANGED'),
    );
    assert.doesNotThrow(() => assertWorkflowRead(root, binding, ref));
});

test('a disabled consultant retains correlated local inspection but cannot execute or recover', async (t) => {
    const { root, directory, workflowId, ref } = prepared(t);
    const binding = consultBinding(root, workflowId, ref);
    const id = 'notebooklm-consultant';
    const profile = registry.agents[id]!;
    const live = tasks[id]!;
    profile.enabled = false;
    delete tasks[id];
    t.after(() => {
        tasks[id] = live;
        profile.enabled = true;
    });
    withWorkflowDb(root, (db) =>
        db.prepare('UPDATE investigations SET contract_sha256=? WHERE id=?').run('0'.repeat(64), workflowId),
    );
    assert.doesNotThrow(() => assertWorkflowRead(root, binding, ref));
    assert.throws(
        () => assertWorkflowRead(root, binding, { ...ref, sha256: 'f'.repeat(64) }),
        errorCode('WORKFLOW_PREPARATION_MISMATCH'),
    );
    assert.throws(
        () => assertWorkflowBinding(root, binding, id, 'CONSULT', true),
        errorCode('WORKFLOW_CONTRACT_CHANGED'),
    );
    await assert.rejects(
        runPreparedConsultation(
            directory,
            ref,
            rootAgent,
            async () => assert.fail('disabled consultant must not run'),
            {
                targetPolicy: () => policy,
                workflow: binding,
            },
        ),
        errorCode('WORKFLOW_CONTRACT_CHANGED'),
    );
    assert.equal(readReservedConsultation(directory, ref.request_id, ref.sha256), null);
});

test('a changed workflow contract blocks a prepared effect without discarding the original reference', async (t) => {
    const { root, directory, workflowId, ref } = prepared(t);
    const binding = consultBinding(root, workflowId, ref);
    withWorkflowDb(root, (db) =>
        db.prepare('UPDATE investigations SET contract_sha256=? WHERE id=?').run('0'.repeat(64), workflowId),
    );
    await assert.rejects(
        runPreparedConsultation(
            directory,
            ref,
            rootAgent,
            async () => assert.fail('changed contract must not execute'),
            {
                targetPolicy: () => policy,
                workflow: binding,
            },
        ),
        errorCode('WORKFLOW_CONTRACT_CHANGED'),
    );
    assert.equal(readReservedConsultation(directory, ref.request_id, ref.sha256), null);
    assert.doesNotThrow(() => assertWorkflowRead(root, binding, ref));
});

test('a bound retry must match a newly reserved retry handoff instead of reusing the initial consultation attempt', async (t) => {
    const { root, directory, workflowId, ref } = prepared(t);
    const binding = consultBinding(root, workflowId, ref);
    const options = { targetPolicy: () => policy, sanitizeReportQuestion: (s: string) => s };
    let calls = 0;
    const first = await runPreparedConsultation(
        directory,
        ref,
        rootAgent,
        async () => {
            calls++;
            return blocked('BROWSER_SOURCES', 'Falha sintética anterior ao envio.', {
                phase: 'query',
                submission: 'not_sent',
            });
        },
        { ...options, workflow: binding },
    );
    assert.equal(first.result.status, 'BLOQUEADO');
    const never = async () => assert.fail('retry needs its own matching reservation');
    await assert.rejects(
        runPreparedConsultation(directory, ref, rootAgent, never, {
            ...options,
            workflow: binding,
            retryNotSent: true,
        }),
        errorCode('WORKFLOW_RETRY_MISMATCH'),
    );
    assert.equal(calls, 1);
    assert.deepEqual(
        (
            await runPreparedConsultation(directory, ref, rootAgent, never, {
                ...options,
                workflow: binding,
                recoverOnly: true,
            })
        ).result,
        first.result,
    );
    const retry = reserve(root, workflowId, 'T01-03-02', 'notebooklm-consultant', 'CONSULT', {
        prepared_ref: ref,
        retry_not_sent: true,
    });
    await assert.rejects(
        runPreparedConsultation(directory, ref, rootAgent, never, { ...options, workflow: retry }),
        errorCode('WORKFLOW_RETRY_MISMATCH'),
    );
    // Recovery of the retry handoff is still a local read and does not need an execution flag.
    assert.deepEqual(
        (
            await runPreparedConsultation(directory, ref, rootAgent, never, {
                ...options,
                workflow: retry,
                recoverOnly: true,
            })
        ).result,
        first.result,
    );
    const second = await runPreparedConsultation(
        directory,
        ref,
        rootAgent,
        async () => {
            calls++;
            return reply;
        },
        {
            ...options,
            workflow: retry,
            retryNotSent: true,
        },
    );
    assert.equal(second.result.status, 'OK');
    assert.equal(calls, 2);
    assert.equal(
        (
            await runPreparedConsultation(directory, ref, rootAgent, never, {
                ...options,
                workflow: retry,
                retryNotSent: true,
            })
        ).result.status,
        'OK',
    );
    assert.equal(calls, 2);
});

test('an uncertain or returned consultation can only recover its journal and never sends again', async (t) => {
    const { root, directory, workflowId, ref } = prepared(t);
    const binding = consultBinding(root, workflowId, ref);
    const failed = await runPreparedConsultation(
        directory,
        ref,
        rootAgent,
        async () => {
            throw new Error('provider interrupted');
        },
        { targetPolicy: () => policy, workflow: binding },
    );
    assert.equal(failed.result.status, 'BLOQUEADO');
    assert.equal(readReservedConsultation(directory, ref.request_id, ref.sha256)?.status, 'BLOQUEADO');
    const never = async () => assert.fail('uncertain effect must not repeat');
    for (const status of ['UNCERTAIN', 'RESULT_READY']) {
        withWorkflowDb(root, (db) =>
            db
                .prepare('UPDATE workflow_attempts SET status=? WHERE workflow_id=? AND handoff_id=?')
                .run(status, workflowId, binding.handoff_id),
        );
        await assert.rejects(
            runPreparedConsultation(directory, ref, rootAgent, never, {
                targetPolicy: () => policy,
                workflow: binding,
            }),
            errorCode('WORKFLOW_ATTEMPT_STALE'),
        );
        const recovered = await runPreparedConsultation(directory, ref, rootAgent, never, {
            targetPolicy: () => policy,
            workflow: binding,
            recoverOnly: true,
        });
        assert.deepEqual(recovered.result, failed.result);
    }
});

test('a change during awaited source validation blocks the callback and leaves no reservation', async (t) => {
    const { root, directory, workflowId, ref } = prepared(t, true);
    const binding = consultBinding(root, workflowId, ref);
    await assert.rejects(
        runPreparedConsultation(directory, ref, rootAgent, async () => assert.fail('stale attempt must not run'), {
            targetPolicy: () => policy,
            workflow: binding,
            sanitizeReportQuestion: (s) => s,
            evidenceRemote: {
                add: async () => assert.fail('not used'),
                delete: async () => assert.fail('not used'),
                get: async () => assert.fail('not used'),
                list: async () => {
                    withWorkflowDb(root, (db) =>
                        db.prepare('UPDATE investigations SET revision=revision+1 WHERE id=?').run(workflowId),
                    );
                    return [{ id: 'source-1', title: 'demo.md', status: 2 }];
                },
            },
        }),
        errorCode('WORKFLOW_ATTEMPT_STALE'),
    );
    assert.equal(readReservedConsultation(directory, ref.request_id, ref.sha256), null);
});

test('local readers can correlate completed attempts while unbound manual preparations still work', async (t) => {
    const { root, directory, workflowId, ref } = prepared(t);
    const binding = consultBinding(root, workflowId, ref);
    withWorkflowDb(root, (db) => {
        db.prepare("UPDATE workflow_attempts SET status='COMPLETED' WHERE workflow_id=?").run(workflowId);
        db.prepare("UPDATE investigations SET revision=revision+1,status='END' WHERE id=?").run(workflowId);
    });
    assert.doesNotThrow(() => assertWorkflowRead(root, binding, ref));
    assert.throws(
        () => assertWorkflowRead(root, { ...binding, workflow_id: randomUUID() }, ref),
        errorCode('WORKFLOW_ATTEMPT_NOT_FOUND'),
    );
    const id = draft(directory, 'T02-02-01');
    const manual = prepareConsultation(directory, id, rootAgent, 'T02-02-01', policy).prepared_ref;
    assert.equal(
        (await runPreparedConsultation(directory, manual, rootAgent, async () => reply, { targetPolicy: () => policy }))
            .result.status,
        'OK',
    );
});
