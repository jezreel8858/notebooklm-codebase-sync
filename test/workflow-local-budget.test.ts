import assert from 'node:assert/strict';
import { StatementSync } from 'node:sqlite';
import test from 'node:test';
import { activeTimeLimitMs, usage } from '../src/application/local/retrieval.ts';
import { withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import { generateLocalFixture } from './helpers/local-pipeline.ts';
import { flow, obj, request, workspace } from './helpers/workflow-local.ts';

test('local time covers resolution and preserves grounded finalization, recovery and closure after exhaustion', async (t) => {
    const { root, call, start, configure, run, next, make, complete } = workspace(t);
    const { scope } = await generateLocalFixture(root);
    configure('local', scope);
    const router = start();
    const prompt = next(
        complete(
            router,
            make(router, {
                router: 'agent-router',
                status: 'READY',
                route_id: 'SUPPORT_NOTEBOOK',
                delivery_mode: 'CHAT',
                objective: request,
                scope: { sources: [] },
                output_requirements: {},
            }),
        ),
    );
    const lineage = String(flow(prompt).workflow_id);
    const used = () => {
        const metrics = withWorkflowDb(root, (db) => usage(db, lineage));
        assert(metrics);
        return metrics;
    };
    let now = 0;
    const batches = t.mock.method(StatementSync.prototype, 'all').mock;
    let interrupt = false;
    t.mock.method(performance, 'now', () => {
        if (
            interrupt &&
            batches.calls.some(
                ({ this: statement }) =>
                    statement instanceof StatementSync && statement.sourceSQL.includes('FROM local_blocks b'),
            )
        ) {
            now += activeTimeLimitMs;
            interrupt = false;
        }
        return ++now;
    });
    const terms = ['orders'];
    const choices = run('resolve_local_context', prompt, { terms });
    assert.equal(choices.status, 'NEEDS_SELECTION');
    const first = used().active_ms;
    assert(first > 0);
    now += 86_400_000;
    const selected = run('resolve_local_context', prompt, {
        terms,
        catalog_id: choices.catalog_id,
        projects: choices.recommended,
        method: 'single',
    });
    assert.equal(selected.status, 'CATALOG_READY', JSON.stringify(selected));
    const resolved = used().active_ms;
    assert(resolved > first && resolved < activeTimeLimitMs);
    assert.equal(run('resolve_local_context', prompt, { terms }).status, 'CATALOG_READY');
    const prepared = run('prepare_local_consultation', prompt, {
        question: request,
        mode: 'business',
        requirements: ['Verificar mínimo'],
        diagram_required: false,
    });
    assert.equal(obj(prepared.usage).active_ms, resolved);
    const consultant = next(complete(prompt, prepared.receipt));
    const lookup = (term: string) => run('search_local_evidence', consultant, { terms: [term] });
    const matches = lookup('MINIMUM_ORDER');
    assert(Array.isArray(matches.hits), JSON.stringify(matches));
    const evidence_ref = obj(matches.hits.find((hit) => obj(hit).kind === 'code')).evidence_ref;
    const read = run('read_local_evidence', consultant, { evidence_ref });
    assert.match(String(read.text), /MINIMUM_ORDER/);
    assert.equal(run('search_local_evidence', consultant, { terms, active_ms: 0 }).decision, 'INVALID_WORKFLOW');
    batches.resetCalls();
    interrupt = true;
    const refused = lookup('approve');
    assert.equal(refused.workflow_error, 'LOCAL_TIME_BUDGET', JSON.stringify(refused));
    assert.equal(refused.coverage, 'incomplete');
    assert.deepEqual(refused.gaps, ['LOCAL_TIME_BUDGET']);
    assert.match(String(refused.next_step), /parcial.*bloqueado/);
    const exhausted = used();
    assert(exhausted.active_ms >= activeTimeLimitMs);
    assert.equal(exhausted.searches, 1);
    assert.equal(lookup('orders.ts').workflow_error, 'LOCAL_TIME_BUDGET');
    assert.deepEqual(lookup('MINIMUM_ORDER').hits, matches.hits);
    assert.deepEqual(run('prepare_local_consultation', consultant).prepared_ref, prepared.prepared_ref);
    const result = {
        status: 'PARCIAL',
        conclusion: 'O pedido exige total mínimo de 10.',
        flow: 'O método approve verifica o total.',
        evidence: [evidence_ref],
        limitations: ['Busca interrompida pelo limite de tempo. A cobertura ficou incompleta.'],
        findings: [{ text: 'O método rejeita totais abaixo de 10.', support: 'supported', refs: [evidence_ref] }],
    };
    const saved = run('finalize_local_report', consultant, { result });
    assert(saved.receipt, JSON.stringify(saved));
    const recovered = run('recover_local_report', consultant);
    assert.deepEqual(recovered.receipt, saved.receipt);
    assert.match(String(recovered.markdown), /cobertura ficou incompleta/);
    const gate = complete(consultant, recovered.receipt);
    assert.equal(obj(gate.history).status, 'AWAITING_USER_DECISION');
    const closed = call('record_workflow', {
        ...flow(gate),
        checkpoint: obj(gate.history).checkpoint,
        review_decision: 'CLOSE',
    });
    assert.equal(obj(closed.history).status, 'END', JSON.stringify(closed));
    assert.deepEqual(used(), exhausted);
});
