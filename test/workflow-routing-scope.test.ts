import assert from 'node:assert/strict';
import test from 'node:test';
import { stringify } from 'yaml';
import { workflowResult } from '../tools/workflow-mcp.ts';
import { discoveryInputs } from '../tools/workflow-rules.ts';

const request = 'Investigue o subbug SQUAD-125 no Jira e me retorne a solução técnica.';
const source = (reference: string) => ({ type: 'JIRA', reference });
const primary = source('SQUAD-125');
const other = source('SQUAD-126');

test('DISCOVER requires a bound source and preserves source order when a primary must be selected', () => {
    const sources = [primary, other];
    const base = { scope: { sources }, objective: 'Comparar chamados.' };
    assert.equal(discoveryInputs({}, { sources }), 'scope');
    assert.equal(discoveryInputs(base, {}), 'issue_key');
    assert.equal(discoveryInputs(base, { issue_key: 'SQUAD-999' }), 'issue_key');
    const issue_key = other.reference;
    assert.equal(discoveryInputs(base, { issue_key, sources: [other, primary] }), 'sources');
    for (const entry of ['reference', { type: 'OTHER' }, { type: 'JIRA' }, source('invalid')]) {
        const partial = { scope: { sources: [primary, entry] } };
        assert.equal(discoveryInputs(partial, { sources }), 'sources');
    }
    assert.deepEqual(discoveryInputs(base, { issue_key, objective: 'Comparar SQUAD-125 e SQUAD-126' }), {
        ...base,
        sources,
        issue_key,
        attachment_inventory: true,
    });
});

function route(payload: Record<string, unknown>, scope: Record<string, unknown>) {
    const handoff = { id: 'T1-1-1', from: 'agent-root', to: 'agent-router', task: 'CLASSIFY_INTENT', payload };
    const receipt = {
        id: handoff.id,
        agent: handoff.to,
        return_to: handoff.from,
        task: handoff.task,
        outcome: 'completed',
        result: {
            router: handoff.to,
            status: 'READY',
            route_id: 'LT_EXTERNAL_NOTEBOOK',
            delivery_mode: 'CHAT',
            objective: 'Investigar o subbug e retornar a solução técnica.',
            output_requirements: { format: 'chat' },
            scope,
        },
    };
    return workflowResult({
        operation: 'validate_receipt',
        handoff,
        selected_agent: handoff.to,
        message: stringify({ receipt }),
    });
}

test('request-only Jira triage cannot replace a named key or add an unmentioned issue', () => {
    for (const text of [request, request.toLowerCase()]) {
        const intake = { request: text };
        for (const scope of [
            { sources: ['Jira: SQUAD-1250'] },
            { issue_key: other.reference },
            { sources: [other] },
            { issue_key: primary.reference, sources: [primary, other] },
            { sources: ['Jira SQUAD-125', 'Jira: SQUAD-126'] },
        ]) {
            const rejection = route(intake, scope);
            assert.equal(rejection.decision, 'INVALID_RECEIPT');
            assert.equal('code' in rejection && rejection.code, 'RESULT_SCOPE');
        }
        assert.equal(route(intake, { sources: ['Jira: SQUAD-125'] }).decision, 'COMPLETE');
        assert.deepEqual(intake, { request: text });
    }
});

test('an explicit source list remains authoritative and valid multi-issue requests keep their sources', () => {
    const sources = [primary, other];
    const scope = { issue_key: primary.reference, sources };
    assert.equal(route({ request, scope }, scope).decision, 'COMPLETE');
    assert.equal(route({ request, sources }, scope).decision, 'COMPLETE');
    assert.equal(route({ request: 'Compare SQUAD-125 com SQUAD-126.' }, scope).decision, 'COMPLETE');
    assert.equal(route({ request, scope: { sources: [] } }, scope).decision, 'INVALID_RECEIPT');
});
