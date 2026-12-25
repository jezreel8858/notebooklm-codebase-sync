import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import { verifyLocalReview } from '../tools/local-review.ts';
import type { Fields } from '../tools/workflow-history.ts';
import { flow, obj, ref, request, workspace } from './helpers/workflow-local.ts';
import { generateLocalFixture } from './helpers/local-pipeline.ts';

const finding = 'Limite mínimo confirmado no clone sintético.';
const focus = 'Conferir a condição de aprovação no método approve.';
const location = 'orders.ts:3';
const route = {
    router: 'agent-router',
    status: 'READY',
    route_id: 'SUPPORT_NOTEBOOK',
    delivery_mode: 'CHAT',
    objective: request,
    scope: { sources: [] },
    output_requirements: {},
};
async function supportHistory(t: TestContext) {
    const w = workspace(t);
    const { root, call, start, configure, run, next, make, complete } = w;
    const { scope, commit } = await generateLocalFixture(root);
    configure('local', scope);
    const router = start();
    const prompt = next(complete(router, make(router, route)));
    const terms = ['orders'];
    const options = run('resolve_local_context', prompt, { terms });
    const selected = run('resolve_local_context', prompt, { terms, projects: options.recommended, method: 'single' });
    assert.equal(selected.status, 'CATALOG_READY', JSON.stringify(selected));
    const prepared = run('prepare_local_consultation', prompt, {
        question: request,
        mode: 'business',
        requirements: ['Verificar limite mínimo'],
        diagram_required: false,
    });
    const consultant = next(complete(prompt, prepared.receipt));
    const search = run('search_local_evidence', consultant, { terms: ['MINIMUM_ORDER'] });
    assert(Array.isArray(search.hits), JSON.stringify(search));
    const { evidence_ref } = obj(search.hits.find((hit) => obj(hit).kind === 'code'));
    assert.match(String(run('read_local_evidence', consultant, { evidence_ref }).text), /MINIMUM_ORDER/);
    const opinion = run('finalize_local_report', consultant, {
        result: {
            status: 'OK',
            conclusion: 'O total mínimo é 10.',
            evidence: [evidence_ref],
            limitations: [],
            findings: [{ text: 'Aprovação exige total mínimo.', support: 'supported', refs: [evidence_ref] }],
        },
    });
    const result = obj(obj(opinion.receipt).result);
    const gate = complete(consultant, opinion.receipt);
    assert.equal(gate.next_action, 'PRESENT_REPORT');
    const checkpoint = String(obj(gate.history).checkpoint);
    const decided = call('record_workflow', { ...flow(gate), checkpoint, review_decision: 'DELIVER' });
    assert.equal(obj(decided.history).status, 'END', JSON.stringify(decided));
    const validation = { decision: 'VALIDATE', checkpoint, projects: selected.projects, focus };
    function reserve() {
        const args = { parent_workflow_id: flow(decided).workflow_id, start_key: randomUUID() };
        const triage = start(args);
        const child = complete(triage, make(triage, { ...route, route_id: 'LT_REVIEW' }));
        const step = next(child, { validation });
        assert.equal(step.can_dispatch, true, JSON.stringify(step));
        const receipt = make(step, {
            request_id: result.request_id,
            validation_status: 'COMPLETE',
            readiness: 'READY_FOR_LT_REVIEW',
            baseline: commit,
            findings: [finding],
            local_evidence: [location],
            limitations: [],
        });
        const id = String(flow(step).workflow_id);
        const read = (agent = 'agent-root', extra: Fields = {}) =>
            call('read_workflow_context', { ...ref(step), agent, ...extra });
        const uncertain = () =>
            call('prepare_workflow', { operation: 'reconcile', ...flow(step), ...ref(step), disposition: 'unknown' });
        const submit = () => run('submit_workflow_result', step, { receipt, summary: finding });
        const accept = (saved: Fields, state = step) =>
            call('record_workflow', {
                ...flow(state),
                selected_agent: 'lt-code-validator',
                result_ref: saved.result_ref,
            });
        const resume = () => call('resume_workflow', { workflow_id: id });
        return { step, receipt, id, read, uncertain, submit, accept, resume, replay: () => start(args) };
    }
    assert(Array.isArray(selected.projects));
    const sensitive = [
        focus,
        finding,
        location,
        commit,
        selected.projects[0],
        evidence_ref,
        'MINIMUM_ORDER',
        'orders',
        'O total mínimo é 10.',
    ];
    function redacted(reply: Fields) {
        assert.equal(reply.can_dispatch, false);
        const text = JSON.stringify(reply);
        for (const value of sensitive) assert(!text.includes(String(value)), 'disclosed protected field');
    }
    function denied(reply: Fields) {
        assert.equal(reply.workflow_error, 'LOCAL_SCOPE_DENIED', String(reply.decision));
        redacted(reply);
    }
    return {
        ...w,
        reserve,
        scope,
        commit,
        checkpoint,
        prompt,
        consultant,
        redacted,
        denied,
        validation,
    };
}

test('T01–09, T12–13, T15–16 policy protects each historical state for the validator and root', async (t) => {
    const w = await supportHistory(t);
    const agents = ['agent-root', 'lt-code-validator'];
    const reserved = w.reserve();
    const ready = w.reserve();
    const uncertain = w.reserve();
    const completed = w.reserve();
    assert.equal(ready.submit().decision, 'RESULT_STORED');
    assert.equal(uncertain.uncertain().decision, 'RECONCILE_REQUIRED');
    const done = completed.accept(completed.submit());
    assert.equal(obj(done.history).status, 'END', JSON.stringify(done));
    assert.equal(
        withWorkflowDb(
            w.root,
            (db) => db.prepare('SELECT count(*) n FROM local_pins WHERE workflow=?').get(completed.id)?.n,
        ),
        0,
    );
    for (const agent of agents) {
        const active = reserved.read(agent);
        assert.equal(active.decision, 'CONTEXT');
        assert(JSON.stringify(active).includes(focus));
    }
    w.configure('local');
    for (const [status, child] of [
        ['RESERVED', reserved],
        ['RESULT_READY', ready],
        ['UNCERTAIN', uncertain],
        ['COMPLETED', completed],
    ] as const) {
        await t.test(status, () => {
            for (const agent of agents) w.denied(child.read(agent));
            w.redacted(child.resume());
            w.redacted(child.replay());
        });
    }
    w.restart();
    w.denied(completed.read());
    w.denied(w.run('recover_local_report', w.consultant));
    w.denied(w.call('read_workflow_context', { ...ref(w.prompt), agent: 'agent-root' }));
    w.configure('local', w.scope);
    for (const agent of agents) {
        const restored = completed.read(agent);
        assert.equal(restored.decision, 'CONTEXT', String(restored.workflow_error));
        assert.equal(restored.can_dispatch, false);
        assert.deepEqual(obj(restored.context).result, completed.receipt);
    }
    for (const child of [completed, uncertain]) {
        assert.equal(w.next(child.resume()).can_dispatch, false);
        assert.throws(() => verifyLocalReview(w.root, w.checkpoint, child.id), /LOCAL_REVIEW_REQUIRED/);
    }
    assert.equal(obj(obj(uncertain.resume().history).pending_attempt).status, 'UNCERTAIN');
    assert.equal(obj(completed.resume().history).status, 'END');
    withWorkflowDb(w.root, (db) => db.exec("UPDATE local_generations SET status='retired'"));
    const unavailable = completed.read();
    assert.equal(unavailable.workflow_error, 'LOCAL_GENERATION_UNAVAILABLE');
    w.redacted(unavailable);
});

test('T10–11 incomplete or mismatched historical validation cannot release protected content', async (t) => {
    const w = await supportHistory(t);
    const child = w.reserve();
    assert.equal(obj(child.accept(child.submit()).history).status, 'END');
    for (const mismatch of [{ workflow_id: randomUUID() }, { handoff_id: 'T99-99-99' }]) {
        const denied = child.read('agent-root', mismatch);
        assert.equal(denied.decision, 'INVALID_WORKFLOW');
        w.redacted(denied);
    }
    const row = withWorkflowDb(w.root, (db) =>
        db.prepare('SELECT * FROM local_validations WHERE workflow_id=?').get(child.id),
    )!;
    const active = w.reserve();
    assert.throws(() => verifyLocalReview(w.root, w.checkpoint + '0', active.id), /LOCAL_REVIEW_REQUIRED/);
    await t.test('reconciled NOT_RUN and a fresh grant keep independent bindings in the same workflow', () => {
        const paused = active.uncertain();
        const closed = w.call('prepare_workflow', {
            operation: 'reconcile',
            ...flow(paused),
            ...ref(active.step),
            disposition: 'not_run',
            evidence: 'O host rejeitou o envio antes de iniciar o agente.',
        });
        assert.equal(closed.decision, 'RECONCILED');
        assert.equal(closed.can_dispatch, false);
        assert.equal(w.next(closed).workflow_error, 'LOCAL_REVIEW_REQUIRED');
        const updated = 'Validar somente o caminho de erro de valor mínimo.';
        const retry = w.next(closed, { validation: { ...w.validation, focus: updated } });
        const fresh = ref(retry);
        assert.equal(fresh.workflow_id, active.id);
        assert.notEqual(fresh.handoff_id, ref(active.step).handoff_id);
        const read = () => w.call('read_workflow_context', { ...fresh, agent: 'lt-code-validator' });
        const previous = active.read();
        const current = read();
        for (const [packet, status, expected] of [
            [previous, 'NOT_RUN', focus],
            [current, 'RESERVED', updated],
        ] as const) {
            assert.equal(packet.can_dispatch, false);
            assert.equal(packet.attempt_status, status);
            assert.equal(obj(obj(obj(packet.context).handoff).payload).focus, expected);
        }
        assert.equal(active.submit().workflow_error, 'WORKFLOW_ATTEMPT_INACTIVE');
        withWorkflowDb(w.root, (db) =>
            db
                .prepare("UPDATE local_validations SET focus='outro' WHERE workflow_id=? AND handoff_id=?")
                .run(active.id, String(ref(active.step).handoff_id)),
        );
        const corrupt = active.read();
        assert.equal(corrupt.workflow_error, 'LOCAL_REVIEW_INTEGRITY');
        w.redacted(corrupt);
        assert.deepEqual(read(), current);
    });
    for (const key of ['binding', 'focus', 'handoff_id'] as const) {
        const update = (value: string) =>
            withWorkflowDb(w.root, (db) =>
                db.prepare('UPDATE local_validations SET ' + key + '=? WHERE workflow_id=?').run(value, child.id),
            );
        const other =
            key === 'handoff_id'
                ? withWorkflowDb(
                      w.root,
                      (db) =>
                          db
                              .prepare(
                                  "SELECT handoff_id FROM workflow_attempts WHERE workflow_id=? AND task='CLASSIFY_INTENT'",
                              )
                              .get(child.id)?.handoff_id,
                  )
                : 'substituído';
        update(String(other));
        const denied = child.read();
        assert.equal(denied.decision, 'INVALID_WORKFLOW', key);
        w.redacted(denied);
        update(String(row[key]));
    }
    withWorkflowDb(w.root, (db) => db.prepare('DELETE FROM local_validations WHERE workflow_id=?').run(child.id));
    const denied = child.read('lt-code-validator');
    assert.equal(denied.decision, 'INVALID_WORKFLOW');
    w.redacted(denied);
});

test('T09, T14–15 a late receipt is preserved without disclosing its summary or accepting the stage', async (t) => {
    const w = await supportHistory(t);
    const child = w.reserve();
    const paused = child.uncertain();
    assert.equal(paused.decision, 'RECONCILE_REQUIRED');
    w.configure('local');
    const saved = child.submit();
    assert.equal(saved.decision, 'RESULT_STORED', String(saved.workflow_error));
    w.redacted(saved);
    w.redacted(child.submit());
    w.denied(child.read());
    w.redacted(child.resume());
    w.denied(child.accept(saved, paused));
    w.restart();
    w.configure('local', w.scope);
    const ready = child.resume();
    assert.equal(ready.next_action, 'RECORD');
    assert.deepEqual(obj(ready.history).result_ref, saved.result_ref);
    assert.deepEqual(obj(child.read().context).result, child.receipt);
    assert.equal(obj(child.accept(saved, ready).history).status, 'END');
});

test('T17–18 remote and independent workflows do not require a local validation binding', (t) => {
    const w = workspace(t);
    for (const provider of ['notebooklm', 'local']) {
        w.configure(provider);
        const first = w.start();
        const mode = provider === 'local' ? 'DIRECT' : 'SUPPORT_NOTEBOOK';
        const routed = w.complete(first, w.make(first, { ...route, route_id: mode }));
        const step = provider === 'local' ? first : w.next(routed);
        const packet = w.call('read_workflow_context', { ...ref(step), agent: 'agent-root' });
        assert.equal(packet.decision, 'CONTEXT');
        assert.equal(packet.can_dispatch, false);
        if (provider === 'notebooklm') assert.equal(obj(step.dispatch).task, 'REFINE_PROMPT');
    }
});
