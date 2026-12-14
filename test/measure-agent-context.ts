/** Run this unchanged in both source trees. No external services or operator state. */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isRecord } from '../src/shared/validation.ts';
import { initializeWorkflowDb } from '../tools/workflow-storage.ts';
import { lifecycleAction } from '../tools/workflow-lifecycle.ts';
import { workflowResult, workflowServer } from '../tools/workflow-mcp.ts';

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
    assert(isRecord(value));
    return value;
}
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const ref = (reservation: Fields) => fields(fields(reservation.dispatch).context_ref);

const serverMode = process.argv.includes('--server');

function run(extra: number) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-workflow-'));
    const timings: number[] = [];
    let server: ReturnType<typeof workflowServer> | undefined;
    function call(name: string, args: Fields, expected: string) {
        const before = performance.now();
        let response: Fields;
        if (server) {
            const frame = { jsonrpc: '2.0', method: 'tools/call', id: 1, params: { name, arguments: args } };
            const reply = fields(server(JSON.stringify(frame)));
            response = fields(fields(reply.result).structuredContent);
        } else response = lifecycleAction(root, name, args, workflowResult);
        timings.push(performance.now() - before);
        assert.equal(response.decision, expected, name + ' ' + String(response.workflow_error ?? response.decision));
        return response;
    }
    try {
        initializeWorkflowDb(root);
        if (serverMode) server = workflowServer(root);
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
        assert.deepEqual(intake.limitations, payload.limitations);
        assert.deepEqual(fields(router.context).intake, payload);
        if (serverMode) {
            const resumed = call('resume_workflow', { workflow_id: routeRef.workflow_id }, 'RESUMED');
            assert.equal(resumed.can_dispatch, false);
            assert.deepEqual(resumed.history, docs.history);
        }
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

// Return individual observations so runs can be paired across revisions without rounding.
const count = Number(process.argv.find((arg) => arg.startsWith('--samples='))?.split('=')[1] ?? 3);
assert(Number.isSafeInteger(count) && count > 0);
function measure(action: () => unknown) {
    action();
    return Array.from({ length: count }, () => {
        const start = performance.now();
        action();
        return performance.now() - start;
    });
}
if (process.argv.includes('--opinion')) {
    const { projectReceipt } = await import('../tools/workflow-packet.ts');
    const facts: Fields = {
        conclusion: 'Preservar D01.',
        findings: ['A01'],
        claims: [{ id: 'V01', verdict: 'CONFIRMED' }],
        local_evidence: ['V01 src/file.ts:2'],
        decisions: [{ id: 'D01', rationale: 'V01' }],
        diagrams: ['sequenceDiagram\nA->>B: pedido'],
        requirements: ['R01'],
        acceptance_trace: ['R01 → D01'],
        limitations: ['Fixture local.'],
    };
    const receipt = {
        task: 'VALIDATE_CODE',
        result: { ...facts, implementation_diff: 'x'.repeat(4096), journal: 'excluded' },
    };
    const projected = fields(fields(projectReceipt('AUTHOR_DELIVERABLE', receipt)).result);
    for (const [key, value] of Object.entries(projected)) {
        assert(Object.hasOwn(facts, key));
        assert.deepEqual(value, facts[key]);
    }
    console.log(
        JSON.stringify({
            bytes: bytes(projected),
            retained: Object.keys(projected).length,
            missing: Object.keys(facts).filter((key) => !Object.hasOwn(projected, key)),
        }),
    );
} else if (process.argv.includes('--phases')) {
    const { agentContext } = await import('../tools/agent-context.ts');
    const { registry, loadRegistry, prefetchPlan } = await import('../tools/agent-registry.ts');
    const { workflowContractHash } = await import('../tools/workflow-contract-version.ts');
    const cases = [
        ['agent-root', 'PFinicio'],
        ['agent-router', 'PFcatalogo'],
        ['prompt-engineer', 'PFpublicar'],
        ['notebooklm-consultant', 'PFconsulta'],
        ['code-reviewer', 'PFcomum'],
        ['docs-engineer', 'PFarquivo'],
        ['agent-root', 'PFrota'],
    ] as const;
    const phases = cases.map(([agent, phase]) => {
        const get = () => agentContext(agent, phase);
        return { agent, phase, bytes: Buffer.byteLength(get()), ms: measure(get) };
    });
    const digest = createHash('sha256');
    let pairs = 0;
    for (const id of Object.keys(registry.agents)) {
        const plan = prefetchPlan(id);
        for (const phase of new Set(Object.values(plan).flatMap(Object.values).filter(Boolean))) {
            digest.update(agentContext(id, phase)).update('\0');
            pairs++;
        }
    }
    console.log(
        JSON.stringify({
            node: process.version,
            phases,
            pairs,
            digest: digest.digest('hex'),
            registry_ms: measure(() => loadRegistry(process.cwd())),
            fingerprint_ms: measure(workflowContractHash),
        }),
    );
} else
    for (const extra of [0, 4096]) {
        run(extra);
        const samples = Array.from({ length: count }, () => run(extra));
        const { timings, ...counts } = samples[0]!;
        for (const { timings: _, ...sample } of samples) assert.deepEqual(sample, counts);
        const totals = samples.map((s) => s.timings.reduce((sum, n) => sum + n, 0));
        function median(numbers: number[]) {
            const sorted = numbers.slice().sort((a, b) => a - b);
            const i = Math.floor(sorted.length / 2);
            return Number(((sorted[i]! + sorted[sorted.length - 1 - i]!) / 2).toFixed(2));
        }
        console.log(
            JSON.stringify({
                node: process.version,
                extra,
                serverMode,
                ...counts,
                median_ms: median(totals),
                by_call_ms: timings.map((_, i) => median(samples.map((s) => s.timings[i]!))),
                samples_ms: samples.map((s) => s.timings),
            }),
        );
    }
