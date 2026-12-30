import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { checkWorkflow } from '../tools/workflow-mcp.ts';
import { diagnostic } from '../tools/workflow-diagnostics.ts';
import path from 'node:path';
import test from 'node:test';
import { parse, stringify } from 'yaml';
import { projectRoot } from '../src/shared/project-root.ts';
import { inspectExchange, inspectReturn, tasks } from '../tools/agent-communication.ts';
import { assessReturnMessage, checkMessageFixture, checkReturnFixture } from '../tools/compare-agent-evals.ts';

const contract = fs.readFileSync(
    path.join(projectRoot, '.github/skills/source-discovery/references/receipt.md'),
    'utf8',
);
const [sent, returned] = [...contract.matchAll(/^```yaml\r?\n((?:handoff|receipt):[\s\S]*?)\r?\n```\r?$/gm)];
assert(sent && returned);
const { handoff } = parse(sent[1]!) as {
    handoff: { id: string; from: string; to: string; task: string; payload: Record<string, unknown> };
};
const { receipt } = parse(returned[1]!) as {
    receipt: {
        id: string;
        agent: string;
        return_to: string;
        task: string;
        outcome: string;
        result: Record<string, unknown> & {
            intake: Record<string, unknown> & { jira_retrieval: Record<string, unknown> };
        };
    };
};
const { id, task, result } = receipt;
const variant = { id, from: receipt.agent, to: receipt.return_to, task, result };
const message = '```yaml\n' + stringify({ receipt: variant }) + '```\nResumo: duas chamadas, sem aceite explícito.';
const observed = { handoff, selected_agent: handoff.to, message, summary_redundant: true };

// Synthetic replay of the host's second failure, before any Jira call.
const triage = {
    id: 'T01-01-01',
    from: 'agent-root',
    to: 'agent-router',
    task: 'CLASSIFY_INTENT',
    payload: {
        request: 'Identifique o problema do subbug SQUAD-125 no Jira e retorne a solução técnica.',
        previous_route: null,
    },
};
const decision = {
    status: 'READY',
    route_id: 'LT_EXTERNAL_NOTEBOOK',
    delivery: 'CHAT',
    intent: 'Identificar o problema do subbug SQUAD-125 e retornar a solução técnica.',
    output_requirements: { format: null, diagram_type: null, requirements: ['problema', 'solução técnica'] },
    scope: {
        sources: ['Jira: SQUAD-125'],
        notebook_id: null,
        repositories: [],
        target_hints: ['SQUAD-125'],
        revision: null,
        environment: null,
        discover_integrations: null,
    },
    previous_route: null,
    notes: ['Coleta Jira necessária.', 'Entrega somente no chat.', 'A chave é uma pista de alvo.'],
};
const routed = {
    id: triage.id,
    agent: triage.to,
    return_to: triage.from,
    task: triage.task,
    outcome: 'completed',
    result: decision,
};
const routeObservation = {
    handoff: triage,
    selected_agent: triage.to,
    message: '```yaml\n' + stringify({ receipt: routed }) + '```',
};

test('observed CHAT routing survives field drift and continues through the original DISCOVER attempt', () => {
    const before = structuredClone(routed);
    assert.equal(inspectExchange(triage, routed), 'INVALID_RECEIPT');
    assert.equal(inspectReturn(triage, triage.to, routed), 'COMPLETE');
    assert.deepEqual(routed, before);
    assert.equal(checkReturnFixture(JSON.stringify(routeObservation)), 'COMPLETE');
    assert.equal(checkWorkflow({ operation: 'validate_receipt', ...routeObservation }), 'COMPLETE');
    const route = { route_id: decision.route_id, delivery_mode: decision.delivery, accepted_stages: [triage.to] };
    assert.equal(checkWorkflow({ operation: 'evaluate_transition', ...route }), handoff.to);
    assert.equal(checkWorkflow({ operation: 'validate_handoff', ...route, handoff }), 'HANDOFF');
    assert.equal(checkWorkflow({ operation: 'validate_receipt', ...observed }), 'CHECK_GAPS');
    // The host has separately confirmed the gap is not material to the next step.
    assert.equal(
        checkWorkflow({
            operation: 'evaluate_transition',
            ...route,
            accepted_stages: [triage.to, handoff.to],
        }),
        'prompt-engineer',
    );
    const accepted = new Map([[triage.id, routed]]);
    assert.equal(inspectReturn(triage, triage.to, routed, accepted), 'DUPLICATE');
    assert.equal(
        inspectReturn(
            triage,
            triage.to,
            {
                ...routed,
                result: { ...decision, intent: 'Outro objetivo' },
            },
            accepted,
        ),
        'INVALID_RECEIPT',
    );
});

test('routing aliases are independent and only the original briefing can establish the source', () => {
    const { delivery, intent, ...rest } = decision;
    const correct = { ...rest, router: triage.to, delivery_mode: delivery, objective: intent };
    const accepted = new Map([[triage.id, { ...routed, result: correct }]]);
    for (const result of [
        { ...rest, router: triage.to, delivery_mode: delivery, intent },
        { ...rest, router: triage.to, delivery, objective: intent },
        { ...rest, delivery_mode: delivery, objective: intent },
    ]) {
        assert.equal(inspectReturn(triage, triage.to, { ...routed, result }, accepted), 'DUPLICATE');
    }
    const scope = { sources: [{ type: 'JIRA', reference: 'SQUAD-125' }] };
    const bySource = { ...triage, payload: { request: 'Consulte a fonte autorizada.', scope } };
    assert.equal(inspectReturn(bySource, triage.to, routed), 'COMPLETE');
    for (const payload of [
        { request: 'Consulte o ticket.' },
        { request: 'Consulte SQUAD-125 ou SQUAD-126.' },
        { request: 'Consulte SQUAD-1250.' },
        { ...triage.payload, scope: { sources: ['Jira: SQUAD-126'] } },
        { ...triage.payload, scope: { ...scope, revision: 'release' } },
    ]) {
        assert.equal(inspectReturn({ ...triage, payload }, triage.to, routed), 'INVALID_RECEIPT');
    }
});

test('a single Jira issue in the intake cannot become a list of additional authorized sources', () => {
    const { delivery, intent, ...rest } = decision;
    const result = { ...rest, router: triage.to, delivery_mode: delivery, objective: intent };
    const issue_key = 'SQUAD-125';
    const explicit = { ...triage, payload: { ...triage.payload, issue_key } };
    const scope = { ...result.scope, issue_key };
    assert.equal(inspectExchange(explicit, { ...routed, result: { ...result, scope } }), 'COMPLETE');
    assert.equal(inspectExchange(explicit, { ...routed, result: { ...result, scope: { issue_key } } }), 'COMPLETE');
    const broader = { ...scope, sources: [...scope.sources, 'Jira: SQUAD-126'] };
    assert.equal(inspectExchange(explicit, { ...routed, result: { ...result, scope: broader } }), 'INVALID_RECEIPT');
});

test('Jira creation reconciliation checks key provenance and the complete ordered read-back', () => {
    const fields = ['First', 'Second'].map((summary) => ({
        project: 'ABC',
        type: 'Task',
        summary,
        description: 'Synthetic',
    }));
    const preview = { operation: 'CREATE', target: 'ABC', fields, baseline: { project: 'ABC', types: ['Task'] } };
    const keys = ['ABC-1', 'ABC-2'];
    const read = fields.map((item, index) => ({ key: keys[index], fields: item, updated: 'now' }));
    const request = { id: 'T01-04-01', from: 'agent-root', to: 'jira-publisher', task: 'RECONCILE_PUBLICATION' };
    const verify = (read_back: unknown, known: string[] = keys) =>
        inspectExchange(
            { ...request, payload: { ...preview, preview, keys: known } },
            {
                id: request.id,
                agent: request.to,
                return_to: request.from,
                task: request.task,
                outcome: 'completed',
                result: { ...preview, status: 'VERIFIED', read_back },
            },
        );
    assert.equal(verify(read), 'COMPLETE');
    assert.equal(verify(read, []), 'INVALID_RECEIPT');
    assert.equal(verify([read[0], { ...read[1], key: 'ABC-1' }], []), 'INVALID_RECEIPT');
    for (const malformed of [
        { key: 'ABC-1' },
        [...read, { key: 'ABC-3' }],
        [read[0], null],
        [read[0], { ...read[1], key: 'DEF-2' }],
    ])
        assert.equal(verify(malformed), 'INVALID_RECEIPT');
});

test('uncertain Jira replies reject malformed and conflicting key evidence before reconciliation', () => {
    const task = 'APPLY';
    const payload = { operation: 'UPDATE', target: 'ABC-1', fields: { summary: 'Updated' } };
    const sent = { id: 'T01-04-01', from: 'agent-root', to: 'jira-publisher', task, payload };
    const reply = { id: sent.id, agent: sent.to, return_to: sent.from, task, outcome: 'pending' };
    const check = (read_back: unknown) =>
        inspectExchange(sent, { ...reply, result: { status: 'UNVERIFIED_EFFECT', read_back } });
    assert.equal(check([{ key: 'ABC-1' }]), 'RECONCILE_ONLY');
    assert.equal(check({ key: 'ABC-1' }), 'INVALID_RECEIPT');
    assert.equal(check([{ key: 'ABC-2' }]), 'INVALID_RECEIPT');
});

test('a routing projection cannot invent a decision, change the issue, authorize effects or resolve a conflict', () => {
    for (const change of [
        { router: null },
        { router: 'agent-root' },
        { status: 'PARTIAL' },
        { delivery_mode: 'CHAT' },
        { delivery_mode: 'JIRA_UPDATE' },
        { delivery_target: 'SQUAD-125' },
        { delivery: 'MARKDOWN_FILE' },
        { delivery: 'JIRA_CREATE' },
        { delivery: undefined },
        { objective: 'Outro objetivo' },
        { intent: 'Investigue SQUAD-126' },
        { intent: ' ' },
        { route_id: 'UNKNOWN' },
        { route_id: 'IMPLEMENTATION' },
        { route_id: 'PULL_REQUEST' },
        { route_id: 'CLARIFY' },
        { scope: null },
        { output_requirements: null },
        { previous_route: { authorized: true } },
        { scope: { ...decision.scope, sources: ['Jira: SQUAD-126'] } },
        { scope: { ...decision.scope, sources: [] } },
        { scope: { ...decision.scope, issue_key: 'SQUAD-126' } },
        { next_agent: 'prompt-engineer' },
    ]) {
        assert.equal(
            inspectReturn(triage, triage.to, { ...routed, result: { ...decision, ...change } }),
            'INVALID_RECEIPT',
            JSON.stringify(change),
        );
    }
    assert.equal(inspectReturn(triage, 'agent-root', routed), 'INVALID_RECEIPT');
    for (const change of [{ id: 'T02-01-01' }, { task: 'DISCOVER' }, { outcome: 'partial' }]) {
        assert.equal(inspectReturn(triage, triage.to, { ...routed, ...change }), 'INVALID_RECEIPT');
    }
});

test('DISCOVER with reversed envelope vocabulary and missing outcome preserves partial gaps, original and attempt', () => {
    assert.equal(checkMessageFixture(sent[0].trimEnd()), 'HANDOFF');
    assert.equal(checkMessageFixture(returned[0].trimEnd()), 'RECEIPT');
    assert.equal(inspectExchange(handoff, receipt), 'CHECK_GAPS');
    assert.equal(checkMessageFixture(message), 'INVALID_MESSAGE');
    assert.equal(inspectExchange(handoff, variant), 'INVALID_RECEIPT');
    const before = structuredClone(variant);
    assert.equal(checkReturnFixture(JSON.stringify(observed)), 'CHECK_GAPS');
    assert.equal(
        checkReturnFixture(JSON.stringify({ ...observed, message: message.replaceAll('\n', '\r\n') })),
        'CHECK_GAPS',
    );
    assert.equal(
        checkReturnFixture(JSON.stringify({ ...observed, message: stringify({ receipt: variant }) })),
        'CHECK_GAPS',
    );
    assert.equal(inspectReturn(handoff, handoff.to, variant), 'CHECK_GAPS');
    assert.deepEqual(variant, before);
    const accepted = new Map([[id, receipt]]);
    assert.equal(inspectReturn(handoff, handoff.to, variant, accepted), 'DUPLICATE');
    assert.equal(inspectReturn(handoff, handoff.to, receipt, new Map([[id, variant]])), 'DUPLICATE');
    assert.equal(
        inspectReturn(handoff, handoff.to, { ...variant, result: { ...result, objective: 'alterado' } }, accepted),
        'INVALID_RECEIPT',
    );
});

test('Jira attachment inventory distinguishes required, optional, unknown, stale and legacy evidence', () => {
    const validate = (attachments: unknown, patch = {}) =>
        inspectReturn(handoff, handoff.to, { ...variant, result: { ...result, attachments, ...patch } });
    const omitted = {
        id: 'ATT01',
        issue: 'SQUAD-125',
        attachment_id: '12',
        status: 'OMITTED',
        reason: 'indisponível',
        materiality: 'OPTIONAL',
    };
    const inventory = { discovered: 1, omitted: 1, analyzed: 0, items: [omitted] };
    assert.equal(validate(inventory), 'CHECK_GAPS');
    const image = { download: 'DOWNLOADED', visual: 'TRUNCATED' };
    const withImage = (patch: object) => validate({ ...inventory, items: [{ ...omitted, image, ...patch }] });
    assert.equal(withImage({}), 'CHECK_GAPS');
    assert.equal(withImage({ materiality: 'REQUIRED' }), 'STOP');
    assert.equal(withImage({ image: { ...image, visual: 'VERIFIED' } }), 'INVALID_RECEIPT');
    assert.equal(withImage({ image: { download: 'FAILED', visual: 'UNAVAILABLE' } }), 'CHECK_GAPS');
    const analyzed = (visual: string) =>
        validate({
            ...inventory,
            analyzed: 1,
            omitted: 0,
            items: [{ ...omitted, status: 'ANALYZED', observation: 'erro', image: { ...image, visual } }],
        });
    assert.equal(analyzed('TRUNCATED'), 'INVALID_RECEIPT');
    assert.equal(analyzed('VERIFIED'), 'CHECK_GAPS');
    assert.equal(validate({ ...inventory, items: [{ ...omitted, materiality: 'REQUIRED' }] }), 'STOP');
    assert.equal(validate({ discovered: null, omitted: 0, analyzed: 0, items: [] }), 'CHECK_GAPS');
    assert.equal(validate({ ...inventory, items: [{ ...omitted, issue: 'SQUAD-126' }] }), 'INVALID_RECEIPT');
    assert.equal(
        validate({ ...inventory, omitted: 2, discovered: 2, items: [omitted, { ...omitted, id: 'ATT02' }] }),
        'INVALID_RECEIPT',
    );
    assert.equal(validate({ ...inventory, analyzed: 1 }), 'INVALID_RECEIPT');
    assert.equal(validate(undefined), 'INVALID_RECEIPT');
    const legacy = structuredClone(handoff);
    delete legacy.payload.attachment_inventory;
    const old = structuredClone(variant);
    delete old.result.attachments;
    assert.equal(inspectReturn(legacy, handoff.to, old), 'CHECK_GAPS');
    const fact = {
        id: 'F02',
        statement: 'erro',
        kind: 'OBSERVED',
        origin_ref: 'SQUAD-125:file',
        attachment_ref: 'ATT01',
    };
    assert.equal(validate(inventory, { findings: [fact] }), 'INVALID_RECEIPT');
    assert.equal(
        validate(
            { ...inventory, analyzed: 1, omitted: 0, items: [{ ...omitted, status: 'ANALYZED', observation: 'erro' }] },
            { findings: [fact] },
        ),
        'CHECK_GAPS',
    );
});
test('DISCOVER keeps a Jira description as reported text when its illustration was omitted', () => {
    const example = {
        id: 'F02',
        kind: 'REPORTED',
        statement: 'O desconto esperado no exemplo era 44%.',
        origin_ref: 'SQUAD-125:description',
        attachment_ref: 'ATT01',
    };
    const image = { download: 'DOWNLOADED', visual: 'UNAVAILABLE' };
    const item = {
        id: 'ATT01',
        issue: 'SQUAD-125',
        attachment_id: '43',
        status: 'OMITTED',
        materiality: 'OPTIONAL',
        image,
        reason: 'Base64 truncado, sem confirmação visual.',
    };
    const replay = (fact = {}, file = {}, extra = {}) => ({
        ...receipt,
        result: {
            ...result,
            findings: [...(result.findings as unknown[]), { ...example, ...fact }],
            attachments: { discovered: 1, analyzed: 0, omitted: 1, items: [{ ...item, ...file }] },
            ...extra,
        },
    });
    const original = replay();
    const before = structuredClone(original);
    const check = (value: unknown) =>
        assessReturnMessage({
            operation: 'validate_receipt',
            handoff,
            selected_agent: handoff.to,
            message: '```yaml\n' + stringify({ receipt: value }) + '```',
        });
    assert.equal(inspectExchange(handoff, original), 'INVALID_RECEIPT');
    assert.deepEqual(check(original), { decision: 'CHECK_GAPS', projection: 'DESCRIPTION_ONLY' });
    const canonical = replay({ attachment_ref: null });
    assert.deepEqual(check(canonical), { decision: 'CHECK_GAPS' });
    assert.equal(inspectReturn(handoff, handoff.to, original, new Map([[id, canonical]])), 'DUPLICATE');
    assert.deepEqual(original, before);
    assert.equal(check(replay({}, { image: { ...image, visual: 'TRUNCATED' } })).decision, 'CHECK_GAPS');
    for (const invalid of [
        replay({ kind: 'OBSERVED' }),
        replay({ kind: 'INFERRED' }),
        replay({ kind: 'CONFLICT' }),
        replay({ origin_ref: 'SQUAD-125:file' }),
        replay({ origin_ref: 'SQUAD-126:description' }),
        replay({ attachment_ref: 'ATT02' }),
        replay({}, { issue: 'SQUAD-126' }),
        replay({}, { materiality: 'REQUIRED' }),
        replay({}, { observation: 'desconto visível' }),
        replay({}, { image: { download: 'FAILED', visual: 'UNAVAILABLE' } }),
        replay({}, { image: { ...image, visual: 'VERIFIED' } }),
        replay(
            {},
            {},
            {
                intake: {
                    ...result.intake,
                    jira_retrieval: { ...result.intake.jira_retrieval, status: 'NOT_NEEDED', calls: 0, items_read: [] },
                },
            },
        ),
        replay({}, {}, { status: 'COMPLETE_FOR_SCOPE' }),
    ])
        assert.equal(check(invalid).decision, 'INVALID_RECEIPT');
});

// Replay the host's completed DISCOVER with an omitted illustration and explicit Jira coverage.
const completedDiscovery = {
    ...receipt,
    outcome: 'completed',
    result: {
        ...result,
        status: 'COMPLETED',
        intake: {
            ...result.intake,
            jira_retrieval: { ...result.intake.jira_retrieval, status: 'COMPLETE_FOR_SCOPE' },
        },
    },
};
const discoveryRequest = (value: unknown) => ({
    operation: 'validate_receipt',
    route_id: 'LT_EXTERNAL_NOTEBOOK',
    delivery_mode: 'CHAT',
    accepted_stages: ['agent-router'],
    handoff,
    selected_agent: handoff.to,
    message: '```yaml\n' + stringify({ receipt: value }) + '```',
});

test('DISCOVER projects COMPLETED only when the original LT receipt establishes complete Jira coverage', () => {
    const original = structuredClone(completedDiscovery);
    const canonical = structuredClone(original);
    canonical.result.status = 'COMPLETE_FOR_SCOPE';
    assert.equal(inspectExchange(handoff, original), 'INVALID_RECEIPT');
    assert.deepEqual(assessReturnMessage(discoveryRequest(canonical)), { decision: 'COMPLETE' });
    assert.deepEqual(assessReturnMessage(discoveryRequest(original)), {
        decision: 'COMPLETE',
        projection: 'COMPLETE_FOR_SCOPE',
    });
    assert.equal(inspectReturn(handoff, handoff.to, original, new Map([[id, canonical]])), 'DUPLICATE');
    assert.equal(inspectReturn(handoff, handoff.to, canonical, new Map([[id, original]])), 'DUPLICATE');
    assert.deepEqual(original, completedDiscovery);
    const request = discoveryRequest(original);
    const check = (message: string) => assessReturnMessage({ ...request, message });
    const invalid = (field: string, code: string) => ({ decision: 'INVALID_RECEIPT', field, code });
    assert.deepEqual(
        check(request.message.replace('status: COMPLETED', 'status: UNKNOWN')),
        invalid('receipt.result.status', 'DISCOVERY_STATUS'),
    );
    assert.deepEqual(
        check(request.message.replace('visual: TRUNCATED', 'visual: VERIFIED')),
        invalid('receipt.result.attachments.items[].image', 'ATTACHMENT_IMAGE'),
    );
    assert.deepEqual(
        check(request.message.replace('calls: 2', 'calls: 0')),
        invalid('receipt.result.intake.jira_retrieval', 'DISCOVERY_JIRA'),
    );
    assert.deepEqual(
        check(request.message.replace('  outcome: completed\n', '')),
        invalid('receipt.outcome', 'RECEIPT_OUTCOME'),
    );
    const noRead = structuredClone(original);
    Object.assign(noRead.result.intake.jira_retrieval, { status: 'NOT_NEEDED', calls: 0, items_read: [] });
    assert.equal(inspectReturn(handoff, handoff.to, noRead), 'INVALID_RECEIPT');
    for (const patch of [{ issue_key: null }, { attachment_inventory: false }]) {
        const incomplete = { ...handoff, payload: { ...handoff.payload, ...patch } };
        assert.equal(inspectReturn(incomplete, handoff.to, original), 'INVALID_RECEIPT');
    }
    for (const [from, to] of [
        ['outcome: completed', 'outcome: partial'],
        ['status: COMPLETE_FOR_SCOPE', 'status: PARTIAL'],
        ['materiality: OPTIONAL', 'materiality: REQUIRED'],
        ['attachment_ref: null', 'attachment_ref: ATT01'],
        ['discovered: 1', 'discovered: null'],
        ['reference: SQUAD-125', 'reference: SQUAD-126'],
    ] as const) {
        const message = request.message.replace(from, to);
        assert.notEqual(message, request.message);
        assert.equal(check(message).decision, 'INVALID_RECEIPT', from);
    }
});

test('local workflow verifier enforces the catalog prefix, human pause and host selection over stdio', () => {
    const route = { route_id: 'LT_EXTERNAL_NOTEBOOK', delivery_mode: 'MARKDOWN_FILE' };
    const before = { ...route, accepted_stages: ['agent-router'] };
    const after = {
        ...route,
        accepted_stages: ['agent-router', 'source-discovery', 'prompt-engineer', 'notebooklm-consultant'],
    };
    const transition = { operation: 'evaluate_transition', ...after };
    assert.equal(
        checkWorkflow({ ...transition, accepted_stages: ['agent-router', 'prompt-engineer'] }),
        'INVALID_TRANSITION',
    );
    assert.equal(checkWorkflow({ ...transition, review_decision: 'VALIDATE' }), 'lt-code-validator');
    assert.equal(checkWorkflow({ ...transition, review_decision: 'DELIVER' }), 'INVALID_TRANSITION');
    assert.equal(
        checkWorkflow({
            ...transition,
            review_decision: 'DELIVER',
            accepted_stages: [...after.accepted_stages, 'lt-code-validator'],
        }),
        'docs-engineer',
    );
    assert.equal(
        checkWorkflow({
            operation: 'validate_handoff',
            ...before,
            handoff: { ...handoff, payload: { workflow: 'TECHNICAL_LEAD' } },
        }),
        'INVALID_HANDOFF',
    );
    const requests = [
        { operation: 'validate_route', ...route },
        { operation: 'validate_handoff', ...before, handoff },
        { operation: 'validate_receipt', ...observed },
        {
            operation: 'validate_receipt',
            ...observed,
            message: returned[0].trimEnd().replace('attachment_ref: null', 'attachment_ref: ATT01'),
        },
        transition,
        { operation: 'validate_receipt', ...observed, selected_agent: 'agent-root' },
        discoveryRequest(completedDiscovery),
        discoveryRequest({ ...completedDiscovery, result: { ...completedDiscovery.result, status: 'UNKNOWN' } }),
        { operation: 'validate_receipt', ...routeObservation },
        { operation: 'validate_receipt', ...routeObservation, selected_agent: 'agent-root' },
    ];
    const commands = [
        { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
        { method: 'notifications/initialized' },
        { id: 2, method: 'tools/list' },
        ...requests.map((args, i) => ({
            id: i + 3,
            method: 'tools/call',
            params: { name: 'check_workflow', arguments: args },
        })),
    ];
    const child = spawnSync(process.execPath, [path.join(projectRoot, 'tools/workflow-mcp.ts')], {
        encoding: 'utf8',
        input: commands.map((c) => JSON.stringify({ jsonrpc: '2.0', ...c })).join('\n') + '\n',
        timeout: 10000,
        windowsHide: true,
    });
    assert.equal(child.status, 0, child.stderr);
    assert(!child.stdout.includes('SQUAD-125'));
    assert(!child.stdout.includes('SQUAD-126'));
    const replies = child.stdout
        .trim()
        .split(/\r?\n/)
        .map(
            (line) =>
                JSON.parse(line) as {
                    result: { tools: { name: string }[]; content: { text: string }[]; protocolVersion: string };
                },
        );
    assert.equal(replies[0]?.result.protocolVersion, '2025-06-18');
    const toolNames = replies[1]?.result.tools.map((t) => t.name);
    assert.deepEqual(
        toolNames,
        toolNames?.length === 1 ? ['check_workflow'] : ['check_workflow', 'record_workflow', 'resume_workflow'],
    );
    assert.deepEqual(
        replies.slice(2).map((r) => r.result.content[0]?.text),
        [
            'ROUTE',
            'HANDOFF',
            'CHECK_GAPS',
            'CHECK_GAPS',
            'AWAITING_USER_DECISION',
            'INVALID_RECEIPT',
            'COMPLETE',
            'INVALID_RECEIPT',
            'COMPLETE',
            'INVALID_RECEIPT',
        ],
    );
    assert.deepEqual(JSON.parse(replies[5]!.result.content[1]!.text), { projection: 'DESCRIPTION_ONLY' });
    assert.deepEqual(JSON.parse(replies.at(-4)!.result.content[1]!.text), { projection: 'COMPLETE_FOR_SCOPE' });
    assert.deepEqual(JSON.parse(replies.at(-3)!.result.content[1]!.text), diagnostic('DISCOVERY_STATUS'));
    assert.deepEqual(JSON.parse(replies.at(-2)!.result.content[1]!.text), {
        route_id: 'LT_EXTERNAL_NOTEBOOK',
        delivery_mode: 'CHAT',
        workflow: 'TECHNICAL_LEAD',
        next_stage: 'source-discovery',
    });
    assert.deepEqual(JSON.parse(replies.at(-1)!.result.content[1]!.text), diagnostic('SELECTED_AGENT'));
});
test('one selected profile and one original are mandatory, never use surrounding text or another block', () => {
    for (const patch of [
        { selected_agent: null },
        { selected_agent: 'agent-router' },
        { summary_redundant: false },
        { message: message + '\n' + message },
        { message: 'Antes\n' + message },
        { message: message.replace('Resumo:', 'Autorização:') },
        { message: message + '\nreceipt: {}' },
        { message: message.replace('receipt:', 'receipt: {}\nreceipt:') },
        { message: message.replace('  task:', '  task: DISCOVER\n  task:') },
        { message: message.replace('receipt:', 'receipt:\n  summary_redundant: true') },
        { message: message.replace('  result:', '  result: [') },
        { message: message.replace('  result:', '---\n  result:') },
        { message: message.replace('  task:', '    task:') },
    ])
        assert.equal(checkReturnFixture(JSON.stringify({ ...observed, ...patch })), 'INVALID_RECEIPT');
});

test('no imputation across targets, attempts, outcomes or missing domain evidence', () => {
    const { intake } = result;
    const { jira_retrieval } = intake;
    const review = (patch: Record<string, unknown>) => inspectReturn(handoff, handoff.to, { ...variant, ...patch });
    for (const patch of [
        { from: 'agent-root' },
        { to: 'lt-root' },
        { to: undefined },
        { agent: handoff.to },
        { return_to: handoff.from },
        { id: 'T01-02-02' },
        { task: 'REFINE_PROMPT' },
        { outcome: 'completed' },
        { outcome: null },
        { outcome: 'pending' },
        { diagnostic: { code: 'X' } },
        { next_agent: 'prompt-engineer' },
        { result: null },
        { result: { status: 'PARTIAL' } },
    ])
        assert.equal(review(patch), 'INVALID_RECEIPT');
    for (const patch of [
        { status: 'BLOCKED' },
        { status: 'COMPLETE_FOR_SCOPE' },
        { workflow: 'SUPPORT' },
        { sources: [{ type: 'JIRA', reference: 'SQUAD-1250' }] },
        { findings: [{ id: 'F01' }] },
        { findings: [{ id: 'F01', kind: 'REPORTED', statement: 'Exemplo', origin_ref: 'SQUAD-1250:description' }] },
        { intake: null },
        { intake: { ...intake, work_item: { key: 'SQUAD-126', source: 'JIRA' } } },
        { intake: { ...intake, acceptance: [{ id: 'AC01' }] } },
        { intake: { ...intake, requirements: [{ id: 'R01', origin: 'JIRA', description: 'sem origem' }] } },
        {
            intake: {
                ...intake,
                requirements: [
                    { id: 'R01', origin: 'JIRA', description: 'outra origem', origin_ref: 'SQUAD-126:description' },
                ],
            },
        },
        { intake: { ...intake, jira_retrieval: { ...jira_retrieval, status: 'BLOCKED' } } },
        { intake: { ...intake, jira_retrieval: { ...jira_retrieval, calls: -1 } } },
        { intake: { ...intake, jira_retrieval: { ...jira_retrieval, items_read: ['SQUAD-1250'] } } },
        { limitations: [], intake: { ...intake, jira_retrieval: { ...jira_retrieval, missing_or_omitted: [] } } },
        { findings: [], intake: { ...intake, requirements: [] } },
    ])
        assert.equal(review({ result: { ...result, ...patch } }), 'INVALID_RECEIPT');
});

test('lossless address equivalence applies to every task, while failures still require their diagnostic', () => {
    for (const [agent, operations] of Object.entries(tasks))
        for (const task of operations) {
            const h = { ...handoff, to: agent, task };
            const failure = {
                id,
                from: agent,
                to: h.from,
                task,
                result: null,
                outcome: 'blocked',
                diagnostic: {
                    code: 'CAPABILITY_UNAVAILABLE',
                    observed: 'Falta permissão',
                    next_step: 'Conferir acesso',
                },
            };
            assert.equal(inspectReturn(h, agent, failure), 'STOP', task);
            assert.equal(inspectReturn(h, agent, { ...failure, diagnostic: undefined }), 'INVALID_RECEIPT', task);
            assert.equal(inspectReturn(h, agent, { ...failure, from: undefined }), 'INVALID_RECEIPT', task);
            assert.equal(
                inspectReturn(h, agent, { id, from: agent, to: h.from, task, result: { status: 'READY' } }),
                'INVALID_RECEIPT',
                task,
            );
        }
});

test('a correlated envelope cannot replace the validation evidence, document path or Jira target', () => {
    function inspect(agent: string, task: string, payload: Record<string, unknown>, result: Record<string, unknown>) {
        return inspectReturn({ ...handoff, to: agent, task, payload }, agent, {
            id,
            from: agent,
            to: handoff.from,
            task,
            outcome: 'completed',
            result,
        });
    }
    const request_id = 'prep-00000000-0000-4000-8000-000000000001';
    const validation = {
        request_id,
        validation_status: 'COMPLETE',
        readiness: 'READY_FOR_LT_REVIEW',
        baseline: 'revision',
        local_evidence: ['V01'],
    };
    const validate = (patch: Record<string, unknown>) =>
        inspect('lt-code-validator', 'VALIDATE_CODE', { request_id }, { ...validation, ...patch });
    assert.equal(validate({}), 'COMPLETE');
    const other = 'prep-00000000-0000-4000-8000-000000000002';
    for (const key of ['prepared_ref', 'review']) {
        const payload = { [key]: { request_id: other } };
        assert.equal(inspect('lt-code-validator', 'VALIDATE_CODE', payload, validation), 'INVALID_RECEIPT');
    }
    const rounds = [other, request_id].map((id) => ({ review: { request_id: id }, prepared_ref: { request_id: id } }));
    assert.equal(inspect('lt-code-validator', 'VALIDATE_CODE', { request_id, rounds }, validation), 'INVALID_RECEIPT');
    assert.equal(
        inspect(
            'lt-code-validator',
            'VALIDATE_CODE',
            { request_id, rounds },
            { ...validation, request_ids: [other, request_id] },
        ),
        'COMPLETE',
    );
    assert.equal(validate({ request_id: 'prep-00000000-0000-4000-8000-000000000002' }), 'INVALID_RECEIPT');
    assert.equal(validate({ local_evidence: [] }), 'INVALID_RECEIPT');
    const file = { delivery_mode: 'MARKDOWN_FILE', path: 'docs/proposta.md' };
    const author = (patch: Record<string, unknown>) =>
        inspect('docs-engineer', 'AUTHOR_DELIVERABLE', file, { ...file, status: 'FILE_VERIFIED', ...patch });
    assert.equal(author({}), 'COMPLETE');
    assert.equal(author({ path: 'docs/outro.md' }), 'INVALID_RECEIPT');
    assert.equal(author({ delivery_mode: 'JIRA_UPDATE' }), 'INVALID_RECEIPT');
    const fields = { summary: 'proposta' };
    const preview = {
        operation: 'UPDATE',
        target: 'SQUAD-125',
        baseline: { key: 'SQUAD-125', updated: 'v1', fields: { summary: 'antes' } },
        fields,
    };
    const update = { ...preview, authorized: true, preview };
    for (const task of ['APPLY', 'RECONCILE_PUBLICATION']) {
        const published = (patch: Record<string, unknown>) =>
            inspect('jira-publisher', task, update, {
                ...preview,
                status: 'VERIFIED',
                read_back: [{ key: preview.target, updated: 'v2', fields }],
                ...patch,
            });
        assert.equal(published({}), 'COMPLETE');
        assert.equal(published({ read_back: [] }), 'INVALID_RECEIPT');
        assert.equal(published({ target: 'SQUAD-126' }), 'INVALID_RECEIPT');
        assert.equal(published({ operation: 'CREATE' }), 'INVALID_RECEIPT');
    }
});

test('a correlated rejection before reservation permits only recovery, including the legacy fresh diagnostic', () => {
    const ref = {
        request_id: 'prep-00000000-0000-4000-8000-000000000001',
        sha256: 'a'.repeat(64),
        source_receipt_id: 'T01-03-01',
    };
    const sent = {
        id: 'T01-04-01',
        from: 'agent-root',
        to: 'notebooklm-consultant',
        task: 'CONSULT',
        payload: { prepared_ref: ref },
    };
    const result = { ...ref, status: 'BLOQUEADO', transport_status: 'NOT_SENT', review: null, answer_markdown: null };
    const diagnostic = {
        code: 'INVALID_PREPARATION',
        observed: {
            phase: 'preparation',
            submission: 'not_sent',
            message: 'Seleção vinculada exige relatório e histórico fresh.',
        },
        next_step: 'Gerar outro identificador',
    };
    const receipt = {
        id: sent.id,
        return_to: sent.from,
        agent: sent.to,
        task: sent.task,
        outcome: 'blocked',
        result,
        diagnostic,
    };
    function assess(changes = {}, dispatch = {}) {
        return checkWorkflow({
            operation: 'validate_receipt',
            handoff: { ...sent, ...dispatch },
            selected_agent: sent.to,
            message: stringify({ receipt: { ...receipt, ...changes } }, { lineWidth: 0 }),
        });
    }
    assert.equal(assess(), 'RECOVER_ONLY');
    for (const patch of [
        { request_id: 'other' },
        { sha256: 'b'.repeat(64) },
        { source_receipt_id: sent.id },
        { review: {} },
        { transport_status: 'OK' },
        { answer_markdown: 'answer' },
    ])
        assert.equal(assess({ result: { ...result, ...patch } }), 'INVALID_RECEIPT');
    for (const patch of [{ phase: 'query' }, { submission: 'unknown' }, { message: 'other' }, { extra: 'other' }])
        assert.equal(
            assess({ diagnostic: { ...diagnostic, observed: { ...diagnostic.observed, ...patch } } }),
            'INVALID_RECEIPT',
        );
    assert.equal(assess({}, { payload: { ...sent.payload, retry_not_sent: true } }), 'INVALID_RECEIPT');
    const rejected = { ...result, transport_status: 'BLOQUEADO' };
    const details = {
        ...diagnostic,
        code: 'PREPARATION_REPORT_REQUIRED',
        observed: 'phase=preparation submission=not_sent\nFaltou --report',
    };
    assert.equal(assess({ result: rejected, diagnostic: details }), 'RECOVER_ONLY');
    const refusal = { ...rejected, code: 'NLM_ARGUMENTS' };
    const preflight = { ...details, code: 'NLM_ARGUMENTS' };
    assert.equal(assess({ result: refusal, diagnostic: preflight }), 'RECOVER_ONLY');
    assert.equal(
        assess({ result: refusal, diagnostic: preflight }, { payload: { ...sent.payload, retry_not_sent: true } }),
        'RECOVER_ONLY',
    );
    assert.equal(
        assess({ result: { ...refusal, code: 'NLM_START' }, diagnostic: { ...preflight, code: 'NLM_START' } }),
        'RECOVER_ONLY',
    );
    assert.equal(assess({ result: rejected, diagnostic: preflight }), 'STOP');
    assert.equal(
        assess({
            result: refusal,
            diagnostic: { ...preflight, observed: 'phase=initialize submission=not_sent\nAntes' },
        }),
        'STOP',
    );
    assert.equal(assess({ result: { ...refusal, sha256: 'b'.repeat(64) }, diagnostic: preflight }), 'STOP');
    for (const code of ['INVALID_PREPARATION', 'PREPARATION_NOT_SUBMITTED', 'PREPARATION_INTEGRITY', 'NLM_START'])
        assert.equal(assess({ result: rejected, diagnostic: { ...details, code } }), 'STOP');
    assert.equal(
        assess(
            { result: rejected, diagnostic: details, task: 'RECOVER_CONSULTATION' },
            { task: 'RECOVER_CONSULTATION' },
        ),
        'STOP',
    );
});

test('pending selection or consultation stays pending, uncertain effects and successful writes cannot be inferred', () => {
    const ref = {
        request_id: 'prep-00000000-0000-4000-8000-000000000001',
        sha256: 'a'.repeat(64),
        source_receipt_id: id,
    };
    function inspect(agent: string, task: string, result: unknown, extra = {}) {
        const h = { ...handoff, to: agent, task, payload: { prepared_ref: ref } };
        return inspectReturn(h, agent, { id, from: agent, to: h.from, task, result, ...extra });
    }
    assert.equal(
        inspect('prompt-engineer', 'REFINE_PROMPT', {
            status: 'NEEDS_SELECTION',
            selection_type: 'sources',
            question: 'Fontes?',
            options: ['A', 'B'],
            catalog_sha256: ref.sha256,
        }),
        'WAIT_FOR_ANSWER',
    );
    assert.equal(inspect('prompt-engineer', 'REFINE_PROMPT', { status: 'NEEDS_CLARIFICATION' }), 'INVALID_RECEIPT');
    assert.equal(
        inspect('notebooklm-consultant', 'CONSULT', { status: 'PENDENTE', request_id: ref.request_id }),
        'RECOVER_ONLY',
    );
    assert.equal(
        inspect('notebooklm-consultant', 'RECOVER_CONSULTATION', { status: 'PENDENTE', request_id: 'outro' }),
        'INVALID_RECEIPT',
    );
    assert.equal(
        inspect('jira-publisher', 'APPLY', { status: 'UNVERIFIED_EFFECT' }, { outcome: 'pending' }),
        'RECONCILE_ONLY',
    );
    assert.equal(
        inspect(
            'notebooklm-consultant',
            'CONSULT',
            { status: 'PENDENTE', request_id: ref.request_id },
            { outcome: 'pending', diagnostic: { code: 'PENDING', observed: 'incerto', next_step: 'recuperar' } },
        ),
        'RECOVER_ONLY',
    );
    assert.equal(inspect('jira-publisher', 'APPLY', { status: 'UNVERIFIED_EFFECT' }), 'RECONCILE_ONLY');
    assert.equal(inspect('jira-publisher', 'APPLY', { status: 'PARTIAL' }), 'INVALID_RECEIPT');
    assert.equal(inspect('jira-publisher', 'APPLY', { status: 'VERIFIED' }), 'INVALID_RECEIPT');
    assert.equal(inspect('docs-engineer', 'AUTHOR_DELIVERABLE', { status: 'FILE_VERIFIED' }), 'INVALID_RECEIPT');
    assert.equal(inspect('code-implementer', 'PUBLISH_PR', { status: 'PR_VERIFIED' }), 'INVALID_RECEIPT');
});
