/** Run this unchanged in both source trees. No external services or operator state. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isRecord } from '../src/shared/validation.ts';
import { initializeWorkflowDb } from '../tools/workflow-storage.ts';
import { lifecycleAction } from '../tools/workflow-lifecycle.ts';
import { workflowResult } from '../tools/workflow-mcp.ts';

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
    assert(isRecord(value));
    return value;
}
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const ref = (reservation: Fields) => fields(fields(reservation.dispatch).context_ref);

function run(extra: number) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-workflow-'));
    const timings: number[] = [];
    function call(name: string, args: Fields, expected: string) {
        const before = performance.now();
        const response = lifecycleAction(root, name, args, workflowResult);
        timings.push(performance.now() - before);
        assert.equal(response.decision, expected, name + ' ' + String(response.workflow_error ?? response.decision));
        return response;
    }
    try {
        initializeWorkflowDb(root);
        const request = 'Redija uma referência Markdown curta para a equipe com os fatos fornecidos.';
        const payload = {
            request,
            origin: 'chat',
            audience: 'equipe',
            facts: ['A leitura é local.'],
            limitations: ['Cenário sintético.'],
            ...(extra && { notebook_candidates: ['x'.repeat(extra)] }),
        };
        const start = call('prepare_workflow', { operation: 'start', start_key: randomUUID(), payload }, 'PREPARED');
        const routeRef = ref(start);
        const router = call('read_workflow_context', routeRef, 'CONTEXT');
        const saved = call(
            'submit_workflow_result',
            {
                workflow_id: routeRef.workflow_id,
                handoff_id: routeRef.handoff_id,
                receipt: {
                    id: routeRef.handoff_id,
                    agent: routeRef.agent,
                    return_to: 'agent-root',
                    task: 'CLASSIFY_INTENT',
                    outcome: 'completed',
                    result: {
                        router: routeRef.agent,
                        status: 'READY',
                        route_id: 'DIRECT',
                        delivery_mode: 'MARKDOWN_FILE',
                        objective: request,
                        scope: { sources: [] },
                        output_requirements: { format: 'markdown' },
                    },
                },
            },
            'RESULT_STORED',
        );
        const routed = call(
            'record_workflow',
            {
                workflow_id: routeRef.workflow_id,
                revision: fields(start.history).revision,
                selected_agent: routeRef.agent,
                result_ref: saved.result_ref,
            },
            'COMPLETE',
        );
        const docs = call(
            'prepare_workflow',
            {
                operation: 'next',
                workflow_id: routeRef.workflow_id,
                revision: fields(routed.history).revision,
                input_refs: [routeRef.handoff_id],
                payload: {},
            },
            'PREPARED',
        );
        assert.equal(fields(docs.dispatch).task, 'AUTHOR_DELIVERABLE');
        const response = call('read_workflow_context', ref(docs), 'CONTEXT');
        const context = fields(response.context);
        const intake = fields(context.intake);
        assert.equal(intake.request, request);
        assert.deepEqual(intake.facts, payload.facts);
        assert(Array.isArray(context.inputs) && context.inputs.length === 1);
        assert.equal(fields(context.inputs[0]).handoff_id, routeRef.handoff_id);
        return {
            timings,
            calls: timings.length,
            intake_bytes: bytes(payload),
            router_bytes: bytes(router.context),
            docs_bytes: bytes(context),
            docs_received_candidates: Object.hasOwn(intake, 'notebook_candidates'),
        };
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

for (const extra of [0, 4096]) {
    run(extra);
    const samples = Array.from({ length: 3 }, () => run(extra));
    const { timings, ...counts } = samples[0]!;
    for (const { timings: _, ...sample } of samples) assert.deepEqual(sample, counts);
    const median = (numbers: number[]) => Number(numbers.sort((a, b) => a - b)[1]!.toFixed(2));
    console.log(
        JSON.stringify({
            node: process.version,
            extra,
            ...counts,
            median_ms: median(samples.map((sample) => sample.timings.reduce((sum, n) => sum + n, 0))),
            by_call_ms: timings.map((_, i) => median(samples.map((sample) => sample.timings[i]!))),
        }),
    );
}
