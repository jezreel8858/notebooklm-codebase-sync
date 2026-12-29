import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parse, stringify } from 'yaml';
import { projectRoot } from '../src/shared/project-root.ts';
import { assessReturn, consultationProblem, tasks, validReceipt } from '../tools/agent-communication.ts';
import { registry } from '../tools/agent-registry.ts';
import { taskContracts } from '../tools/task-contracts.ts';
import { validDiscovery } from '../tools/discovery-receipt.ts';
import { previewProblem, publicationProblem } from '../tools/workflow-rules.ts';
import { diagnostic, workflowProblems, type Problem } from '../tools/workflow-diagnostics.ts';
import { workflowResult, checkWorkflow } from '../tools/workflow-mcp.ts';

// Every case must reach the intended rejection through the public boundary. Keep expectations
// independent of the production catalog so a change of field, owner or action requires review.
const owners = {
    CORRECT_INPUT: 'agent-root',
    REQUEST_CORRECTION: 'producer',
    VERIFY_BINDING: 'agent-root',
    REQUEST_DECISION: 'developer',
    RECOVER_PREPARATION: 'producer',
    RECONCILE: 'agent-root',
    STOP: 'agent-root',
} as const;
type Action = keyof typeof owners;
type Fault = { decision: string; field: string; action: Action; input: object };
const fault = (decision: string, field: string, action: Action, input: object): Fault => ({
    decision,
    field,
    action,
    input,
});
const badInput = (field: string, input: object) => fault('INVALID_INPUT', field, 'CORRECT_INPUT', input);
const badRoute = (field: string, input: object) => fault('INVALID_ROUTE', field, 'CORRECT_INPUT', input);
const transition = (input: object, action: Action = 'CORRECT_INPUT', field = 'accepted_stages') =>
    fault('INVALID_TRANSITION', field, action, input);
const dispatch = (field: string, input: object, action: Action = 'CORRECT_INPUT') =>
    fault('INVALID_HANDOFF', 'handoff.' + field, action, input);
const binding = (field: string, input: object) => dispatch('payload.' + field, input, 'VERIFY_BINDING');
const rejected = (field: string, input: object, action: Action = 'REQUEST_CORRECTION') =>
    fault('INVALID_RECEIPT', field, action, input);
const correct = (field: string, input: object) => rejected('receipt.result.' + field, input);
const verify = (field: string, input: object) => rejected('receipt.result.' + field, input, 'VERIFY_BINDING');
const reconcile = (field: string, input: object) => rejected('receipt.result.' + field, input, 'RECONCILE');
const stop = (field: string, input: object) => fault('STOP', field, 'STOP', input);
const secret = 'DO_NOT_ECHO_7392';
const route = { route_id: 'LT_EXTERNAL_NOTEBOOK', delivery_mode: 'CHAT' };
const id = 'T01-02-01',
    hash = 'a'.repeat(64),
    other = 'b'.repeat(64);
const notebook_id = '00000000-0000-4000-8000-000000000001';
const request_id = 'prep-' + notebook_id;
const prepared_ref = { request_id, sha256: hash, source_receipt_id: id };
const key = 'TEAM-1',
    workflow = 'TECHNICAL_LEAD';
function jiraTriage(request: string, route_id: string, alias = false) {
    const objective = route_id === 'LT_EXTERNAL_NOTEBOOK' ? request : 'Ler o chamado';
    return received(
        'CLASSIFY_INTENT',
        { request },
        {
            status: 'READY',
            route_id,
            ...(alias
                ? { delivery: 'CHAT', intent: objective }
                : { router: 'agent-router', delivery_mode: 'CHAT', objective }),
            scope: { sources: ['Jira: SQUAD-125'] },
            output_requirements: {},
        },
    );
}
const discovery = {
    workflow,
    issue_key: key,
    attachment_inventory: true,
    sources: [{ type: 'JIRA', reference: key }],
};
function handoff(task: string, payload: object) {
    const to = Object.entries(tasks).find(([, group]) => group.includes(task))?.[0];
    assert(to, task);
    return { id, from: 'agent-root', to, task, payload };
}
function received(task: string, payload: object, result: unknown, patch: object = {}) {
    const h = handoff(task, payload);
    const receipt = { id, agent: h.to, return_to: h.from, task, outcome: 'completed', result, ...patch };
    return {
        operation: 'validate_receipt',
        handoff: h,
        selected_agent: h.to,
        message: stringify({ receipt }, { lineWidth: 0, aliasDuplicateObjects: false }),
    };
}
function trailing(req: ReturnType<typeof received>) {
    return { ...req, message: '```yaml\n' + req.message + '```\nResumo: ' + secret };
}

const plan = { plan_sha256: hash, revision_sha256: hash };
const repo = {
    repository: 'https://example.invalid/repo',
    branch: 'topic',
    base: 'main',
    head: hash,
    baseline: other,
    paths: ['file'],
};
const tested = {
    ...plan,
    repositories: [repo],
    tests_passed: true,
    test_runs: [{ command: 'test', repository: repo.repository, head: hash, exit_code: 0 }],
};
const approved = { ...plan, implementation_authorized: true, unchanged: true };
const preview = {
    operation: 'UPDATE',
    target: key,
    fields: { summary: secret },
    baseline: { key, updated: 'now', fields: { summary: 'old' } },
};
const apply = { ...preview, preview, authorized: true };

function dispatchFaults() {
    const op = { operation: 'validate_route', ...route };
    const req = { operation: 'validate_handoff', ...route, accepted_stages: ['agent-router'] };
    const step = { ...op, operation: 'evaluate_transition' };
    const after = {
        ...step,
        accepted_stages: ['agent-router', 'source-discovery', 'prompt-engineer', 'notebooklm-consultant'],
    };
    const send = (patch: object) => ({ ...req, handoff: { ...handoff('DISCOVER', discovery), ...patch } });
    const collect = (patch: object) => send({ payload: { ...discovery, ...patch } });
    const consult = (payload: object) => ({
        ...req,
        accepted_stages: after.accepted_stages.slice(0, -1),
        handoff: handoff('CONSULT', payload),
    });
    const ref = (patch: object) => consult({ prepared_ref: { ...prepared_ref, ...patch } });
    const implement = (patch: object) => ({
        ...req,
        route_id: 'IMPLEMENTATION_FIX',
        handoff: handoff('FIX_IMPLEMENTATION', { ...approved, ...patch }),
    });
    const review = (patch: object) => ({
        ...req,
        route_id: 'IMPLEMENTATION_REVIEW',
        handoff: handoff('REVIEW_IMPLEMENTATION', { ...tested, ...patch }),
    });
    const publish = (patch: object) => ({
        ...req,
        route_id: 'PULL_REQUEST',
        handoff: handoff('PUBLISH_PR', { ...tested, pr_authorized: true, reviewed_revision: hash, ...patch }),
    });
    const jira = (patch: object) => ({
        ...req,
        route_id: 'DIRECT',
        delivery_mode: 'JIRA_UPDATE',
        accepted_stages: ['agent-router', 'docs-engineer'],
        handoff: handoff('APPLY', { ...apply, ...patch }),
    });
    return {
        INPUT_SHAPE: badInput('input', { ...op, [secret]: true }),
        OPERATION_UNKNOWN: badInput('operation', { ...op, operation: secret }),
        SUMMARY_REDUNDANT: badInput('summary_redundant', { ...op, summary_redundant: 'true' }),
        ROUTE_UNKNOWN: badRoute('route_id', { ...op, route_id: secret }),
        DELIVERY_UNKNOWN: badRoute('delivery_mode', { ...op, delivery_mode: secret }),
        DELIVERY_INCOMPATIBLE: badRoute('delivery_mode', { ...op, route_id: 'CLARIFY', delivery_mode: 'JIRA_CREATE' }),
        STAGES_REQUIRED: transition(step),
        STAGES_BEFORE_ROUTER: transition({ ...req, handoff: handoff('CLASSIFY_INTENT', { request: secret }) }),
        STAGES_ORDER: transition({ ...step, accepted_stages: ['agent-router', secret] }),
        STAGES_FINISHED: dispatch('to', { ...send({}), route_id: 'DIRECT' }),
        REVIEW_PREREQUISITE: transition({ ...after, review_decision: 'DELIVER' }, 'VERIFY_BINDING'),
        REVIEW_DECISION: transition({ ...after, review_decision: secret }, 'REQUEST_DECISION', 'review_decision'),
        HANDOFF_SHAPE: fault('INVALID_HANDOFF', 'handoff', 'CORRECT_INPUT', send({ extra: secret })),
        HANDOFF_ID: dispatch('id', send({ id: secret })),
        HANDOFF_ROOT: dispatch('from', send({ from: secret })),
        HANDOFF_AGENT: dispatch('to', send({ to: secret })),
        HANDOFF_STAGE: dispatch('to', { ...send({}), route_id: 'LT_NOTEBOOK' }),
        HANDOFF_TASK: dispatch('task', send({ task: secret })),
        HANDOFF_PAYLOAD: dispatch('payload', send({ payload: {} })),
        HANDOFF_WORKFLOW: dispatch('payload.workflow', collect({ workflow: secret })),
        HANDOFF_ROUTE: dispatch('payload.route_id', collect({ route_id: secret })),
        HANDOFF_DELIVERY: dispatch('payload.delivery_mode', collect({ delivery_mode: secret })),
        HANDOFF_INVENTORY: dispatch('payload.attachment_inventory', collect({ attachment_inventory: false })),
        HANDOFF_KEY: dispatch(
            'payload.issue_key',
            collect({ issue_key: '', sources: [{ type: 'JIRA', reference: '' }] }),
        ),
        HANDOFF_SOURCES: dispatch('payload.sources', collect({ sources: [] })),
        HANDOFF_OPERATION: dispatch('payload.operation', jira({ operation: 'CREATE' })),
        HANDOFF_INTENT: dispatch('payload.intent', {
            ...req,
            route_id: 'LT_REVIEW',
            handoff: handoff('VALIDATE_CODE', { intent: 'IMPLEMENT' }),
        }),
        HANDOFF_RETRY: dispatch('payload.retry_not_sent', consult({ prepared_ref, retry_not_sent: false })),
        HANDOFF_REF_ONLY: dispatch('payload', consult({ prepared_ref, extra: secret })),
        HANDOFF_REF: binding('prepared_ref', consult({ prepared_ref: null })),
        HANDOFF_REQUEST: binding('prepared_ref.request_id', ref({ request_id: secret })),
        HANDOFF_HASH: binding('prepared_ref.sha256', ref({ sha256: secret })),
        HANDOFF_SOURCE: binding('prepared_ref.source_receipt_id', ref({ source_receipt_id: secret })),
        HANDOFF_PLAN: binding('plan_sha256', implement({ plan_sha256: secret })),
        HANDOFF_REVISION: binding('revision_sha256', implement({ revision_sha256: secret })),
        HANDOFF_REPOS: binding('repositories', review({ repositories: [repo, repo] })),
        HANDOFF_TESTS: binding('test_runs', review({ test_runs: [] })),
        HANDOFF_PASSED: binding('tests_passed', review({ tests_passed: false })),
        HANDOFF_PREVIEW: binding('preview', jira({ preview: null })),
        HANDOFF_BASELINE: binding('baseline', jira({ baseline: {} })),
        HANDOFF_FIELDS: binding('fields', jira({ fields: {} })),
        HANDOFF_TARGET: binding('target', jira({ target: secret })),
        HANDOFF_REVIEWED: binding('reviewed_revision', publish({ reviewed_revision: other })),
        HANDOFF_UNCHANGED: binding('unchanged', implement({ unchanged: false })),
        JIRA_AUTHORIZATION: dispatch('payload.authorized', jira({ authorized: false }), 'REQUEST_DECISION'),
        PR_AUTHORIZATION: dispatch('payload.pr_authorized', publish({ pr_authorized: false }), 'REQUEST_DECISION'),
        IMPLEMENT_AUTHORIZATION: dispatch(
            'payload.implementation_authorized',
            implement({ implementation_authorized: false }),
            'REQUEST_DECISION',
        ),
        BASELINE_STALE: stop(
            'handoff.payload.baseline_status',
            implement({ baseline_status: 'REVALIDATION_REQUIRED' }),
        ),
    };
}

const catalog = { status: 'CATALOG_READY', catalog_sha256: hash };
const selection = (patch: object) => received('SELECT_CONTEXT', { objective: secret }, catalog, patch);
const cause = { code: secret, observed: secret, next_step: secret };
function envelopeFaults() {
    const valid = selection({});
    const message = (message: unknown) => ({ ...valid, message });
    const address = (field: string, patch: object) => rejected(field, selection(patch), 'VERIFY_BINDING');
    const halted = (outcome: string) => received('DISCOVER', discovery, null, { outcome, diagnostic: cause });
    const triage = (patch: object) =>
        received(
            'CLASSIFY_INTENT',
            { request: secret },
            {
                status: 'READY',
                route_id: 'DIRECT',
                delivery_mode: 'CHAT',
                scope: {},
                objective: secret,
                output_requirements: {},
                ...patch,
            },
        );
    return {
        MESSAGE_REQUIRED: rejected('message', message(null), 'CORRECT_INPUT'),
        MESSAGE_FENCE: rejected('message.envelope', message(secret + '\n' + valid.message), 'CORRECT_INPUT'),
        MESSAGE_YAML: rejected('message.yaml', message('receipt:\n  a: [' + secret)),
        MESSAGE_TRAILING: rejected('message.trailing_text', trailing(valid)),
        SELECTED_AGENT: rejected('selected_agent', { ...valid, selected_agent: secret }, 'VERIFY_BINDING'),
        RECEIPT_ID: address('receipt.id', { id: secret }),
        RECEIPT_AGENT: address('receipt.agent', { agent: secret }),
        RECEIPT_ROOT: address('receipt.return_to', { return_to: secret }),
        RECEIPT_ADDRESS: address('receipt', { from: valid.selected_agent, to: 'agent-root' }),
        RECEIPT_TASK: address('receipt.task', { task: secret }),
        RECEIPT_SHAPE: rejected('receipt', selection({ extra: secret })),
        RECEIPT_OUTCOME: rejected('receipt.outcome', selection({ outcome: secret })),
        RECEIPT_RESULT: rejected('receipt.result', selection({ result: null })),
        RECEIPT_DIAGNOSTIC: rejected(
            'receipt.diagnostic',
            selection({ outcome: 'blocked', diagnostic: { ...cause, observed: '' } }),
        ),
        STAGE_BLOCKED: stop('receipt.diagnostic', halted('blocked')),
        STAGE_FAILED: stop('receipt.diagnostic', halted('failed')),
        ROUTER_STATUS: correct('status', triage({ status: secret })),
        ROUTER_PROFILE: correct('router', triage({ router: secret })),
        ROUTER_FIELDS: rejected('receipt.result', triage({ delivery: 'CHAT' })),
        ROUTER_OUTPUT: correct('output_requirements', triage({ output_requirements: null })),
        ROUTER_NOTES: correct('notes', triage({ notes: [null] })),
        ROUTER_MISSING: correct('missing', triage({ missing: secret })),
        RESULT_SCOPE: verify('scope', triage({ scope: null })),
        RESULT_ROUTE: verify('route_id', triage({ route_id: secret })),
        ROUTE_DELIVERABLE: correct(
            'route_id',
            jiraTriage(
                'Identifique o problema do subbug SQUAD-125 no Jira e me retorne a solução técnica.',
                'SUPPORT_EXTERNAL',
            ),
        ),
        RESULT_MODE: verify('delivery_mode', triage({ delivery_mode: secret })),
        RESULT_TARGET: verify('delivery_target', triage({ delivery_target: secret })),
        RESULT_PREVIOUS: verify('previous_route', triage({ previous_route: secret })),
        RESULT_QUESTION: correct('question', triage({ route_id: 'CLARIFY' })),
    };
}

function discoverySamples() {
    const fact = { id: 'F01', kind: 'REPORTED', origin_ref: key + ':description', statement: secret };
    const item = {
        id: 'ATT01',
        issue: key,
        attachment_id: '1',
        status: 'OMITTED',
        materiality: 'OPTIONAL',
        reason: secret,
    };
    const attachments = { discovered: 1, analyzed: 0, omitted: 1, items: [item] };
    const jira = { status: 'COMPLETE_FOR_SCOPE', calls: 1, items_read: [key], missing_or_omitted: [] };
    const intake = {
        workflow,
        work_item: { source: 'JIRA', key },
        objective: secret,
        requirements: [],
        acceptance: [],
        jira_retrieval: jira,
    };
    const result = {
        workflow,
        objective: secret,
        status: 'COMPLETE_FOR_SCOPE',
        sources: discovery.sources,
        limitations: [],
        findings: [fact],
        attachments,
        intake,
    };
    const discover = (patch: object) => received('DISCOVER', discovery, { ...result, ...patch });
    const work = (patch: object) => discover({ intake: { ...intake, ...patch } });
    const inventory = (patch: object) => discover({ attachments: { ...attachments, ...patch } });
    const media = (patch: object) => inventory({ items: [{ ...item, ...patch }] });
    const required = { ...attachments, items: [{ ...item, materiality: 'REQUIRED' }] };
    return { result, discover, work, inventory, media, required, fact, item, jira };
}
function discoveryFaults() {
    const { result, discover, work, inventory, media, required, fact, item, jira } = discoverySamples();
    const partial = received(
        'DISCOVER',
        discovery,
        { ...result, attachments: required, status: 'PARTIAL', limitations: [secret] },
        { outcome: 'partial' },
    );
    const support = received(
        'DISCOVER',
        { ...discovery, workflow: 'SUPPORT' },
        { ...result, workflow: 'SUPPORT', coverage: [] },
    );
    return {
        RECEIPT_OBJECTIVE: correct('objective', discover({ objective: '' })),
        RECEIPT_WORKFLOW: correct('workflow', discover({ workflow: 'SUPPORT' })),
        RECEIPT_LIMITS: correct('limitations', discover({ limitations: null })),
        RECEIPT_STATUS: correct('status', work({ jira_retrieval: { ...jira, status: 'PARTIAL' } })),
        DISCOVERY_STATUS: correct('status', discover({ status: secret })),
        DISCOVERY_SOURCES: verify('sources', discover({ sources: [{ type: 'JIRA', reference: 'TEAM-2' }] })),
        DISCOVERY_FINDINGS: correct('findings', discover({ findings: [null] })),
        FINDING_ID: verify('findings[].id', discover({ findings: [fact, fact] })),
        FINDING_KIND: correct('findings[].kind', discover({ findings: [{ ...fact, kind: secret }] })),
        FINDING_STATEMENT: correct('findings[].statement', discover({ findings: [{ ...fact, statement: '' }] })),
        FINDING_ORIGIN: verify(
            'findings[].origin_ref',
            discover({ findings: [{ ...fact, origin_ref: 'TEAM-2:description' }] }),
        ),
        DISCOVERY_ATTACHMENTS: correct('attachments', discover({ attachments: null })),
        ATTACHMENT_COUNT: correct('attachments.discovered', inventory({ discovered: 0 })),
        ATTACHMENT_ANALYZED: correct('attachments.analyzed', inventory({ analyzed: 1 })),
        ATTACHMENT_OMITTED: correct('attachments.omitted', inventory({ omitted: 0 })),
        ATTACHMENT_ID: verify('attachments.items[].id', media({ id: secret })),
        ATTACHMENT_ISSUE: verify('attachments.items[].issue', media({ issue: 'TEAM-2' })),
        ATTACHMENT_SOURCE: verify('attachments.items[].attachment_id', media({ attachment_id: '' })),
        ATTACHMENT_MATERIALITY: correct('attachments.items[].materiality', media({ materiality: secret })),
        ATTACHMENT_STATUS: correct('attachments.items[].status', media({ status: secret })),
        ATTACHMENT_IMAGE: correct(
            'attachments.items[].image',
            media({ image: { download: 'FAILED', visual: 'VERIFIED' } }),
        ),
        ATTACHMENT_REASON: correct('attachments.items[].reason', media({ reason: '' })),
        ATTACHMENT_OBSERVATION: correct(
            'attachments.items[].observation',
            inventory({ analyzed: 1, omitted: 0, items: [{ ...item, status: 'ANALYZED' }] }),
        ),
        ATTACHMENT_LINK: verify(
            'findings[].attachment_ref',
            discover({ findings: [{ ...fact, attachment_ref: item.id }] }),
        ),
        REQUIRED_ATTACHMENT: stop('receipt.result.attachments', partial),
        DISCOVERY_COVERAGE: correct('coverage', support),
        DISCOVERY_INTAKE: correct('intake', discover({ intake: null })),
        DISCOVERY_WORK: verify('intake.work_item', work({ work_item: { source: 'JIRA', key: 'TEAM-2' } })),
        DISCOVERY_OBJECTIVE: correct('intake.objective', work({ objective: '' })),
        DISCOVERY_REQUIREMENTS: correct('intake.requirements', work({ requirements: [{}] })),
        DISCOVERY_ACCEPTANCE: correct('intake.acceptance', work({ acceptance: [{}] })),
        DISCOVERY_JIRA: correct('intake.jira_retrieval', work({ jira_retrieval: { ...jira, calls: -1 } })),
        DISCOVERY_JIRA_STATUS: correct(
            'intake.jira_retrieval.status',
            work({ jira_retrieval: { ...jira, status: 'NOT_NEEDED' } }),
        ),
    };
}

const checkpoint = [request_id, id, hash, hash].join(':');
function notebookSamples() {
    const select = (patch: object) =>
        received(
            'SELECT_CONTEXT',
            { objective: secret },
            {
                status: 'NEEDS_SELECTION',
                question: secret,
                selection_type: 'sources',
                options: [secret],
                catalog_sha256: hash,
                ...patch,
            },
            { outcome: 'pending' },
        );
    const source_selection = { catalog_sha256: hash, selected_sha256: hash, available: 2, selected: 2, groups: 'all' };
    const ready = (patch: object) =>
        received(
            'REFINE_PROMPT',
            { route_id: route.route_id, workflow },
            {
                status: 'READY',
                source_selection,
                notebook_id,
                resolved_notebook_id: notebook_id,
                route_id: route.route_id,
                workflow,
                scope: { issue_key: key },
                prepared_ref,
                ...patch,
            },
        );
    const sources = (patch: object) => ready({ source_selection: { ...source_selection, ...patch } });
    const prepared = (patch: object) => ready({ prepared_ref: { ...prepared_ref, ...patch } });
    const report = {
        format: 'markdown',
        self_contained: true,
        bytes: 10,
        sha256: hash,
        path: '.pipeline-runtime/consultations/reports/' + request_id + '.md',
    };
    const review = {
        status: 'AWAITING_USER_DECISION',
        return_to: 'agent-root',
        released_stages: [],
        investigation: { id: request_id, round: 1, parent_request_id: null },
        request_id,
        report,
        checkpoint,
    };
    const consult = (patch: object) =>
        received('CONSULT', { prepared_ref }, { request_id, status: 'OK', transport_status: 'OK', review, ...patch });
    const reviewed = (patch: object) => consult({ review: { ...review, ...patch } });
    return { select, ready, sources, prepared, consult, reviewed, report };
}
function notebookFaults() {
    const { select, ready, sources, prepared, consult, reviewed, report } = notebookSamples();
    return {
        CATALOG_STATUS: correct('status', selection({ result: { ...catalog, status: secret } })),
        CATALOG_DIGEST: verify('catalog_sha256', select({ catalog_sha256: secret })),
        SELECTION_OPTIONS: correct('options', select({ options: [] })),
        SELECTION_TYPE: correct('selection_type', select({ selection_type: secret })),
        CLARIFICATION: correct(
            'clarification',
            received(
                'REFINE_PROMPT',
                { objective: secret },
                { status: 'NEEDS_CLARIFICATION', question: null, clarification: {} },
                { outcome: 'pending' },
            ),
        ),
        PREPARATION_STATUS: correct('status', ready({ status: secret })),
        SELECTION_REQUIRED: verify('source_selection', ready({ source_selection: null })),
        SELECTION_CATALOG: verify('source_selection.catalog_sha256', sources({ catalog_sha256: secret })),
        SELECTION_DIGEST: verify('source_selection.selected_sha256', sources({ selected_sha256: secret })),
        SELECTION_AVAILABLE: verify('source_selection.available', sources({ available: 0 })),
        SELECTION_COUNT: verify('source_selection.selected', sources({ selected: 3 })),
        SELECTION_GROUPS: verify('source_selection.groups', sources({ groups: [1, 1] })),
        NOTEBOOK_ID: verify('notebook_id', ready({ notebook_id: secret })),
        NOTEBOOK_RESOLVED: verify('resolved_notebook_id', ready({ resolved_notebook_id: secret })),
        SCOPE_ISSUE: verify('scope.issue_key', ready({ scope: {} })),
        RESULT_ROOT: verify('root_agent', ready({ root_agent: secret })),
        PREPARED_REF: verify('prepared_ref', ready({ prepared_ref: null })),
        PREPARED_REQUEST: verify('prepared_ref.request_id', prepared({ request_id: secret })),
        PREPARED_HASH: verify('prepared_ref.sha256', prepared({ sha256: secret })),
        PREPARED_SOURCE: verify('prepared_ref.source_receipt_id', prepared({ source_receipt_id: 'T01-03-02' })),
        READY_TRAILING: rejected('message.trailing_text', trailing(ready({})), 'RECOVER_PREPARATION'),
        RESULT_REQUEST: reconcile('request_id', consult({ request_id: secret })),
        CONSULT_STATUS: reconcile('status', consult({ status: secret })),
        CONSULT_TRANSPORT: reconcile('transport_status', consult({ transport_status: secret })),
        CONSULT_REVIEW: reconcile('review', consult({ review: null })),
        REVIEW_STATUS: reconcile('review.status', reviewed({ status: secret })),
        REVIEW_ROOT: reconcile('review.return_to', reviewed({ return_to: secret })),
        REVIEW_STAGES: reconcile('review.released_stages', reviewed({ released_stages: [secret] })),
        REVIEW_INVESTIGATION: reconcile('review.investigation', reviewed({ investigation: {} })),
        REVIEW_REQUEST: reconcile('review.request_id', reviewed({ request_id: secret })),
        REVIEW_REPORT: reconcile('review.report', reviewed({ report: { ...report, bytes: 0 } })),
        REVIEW_PATH: reconcile('review.report.path', reviewed({ report: { ...report, path: secret } })),
        REVIEW_HASH: reconcile('review.report.sha256', reviewed({ report: { ...report, sha256: secret } })),
        REVIEW_CHECKPOINT: reconcile('review.checkpoint', reviewed({ checkpoint: secret })),
    };
}
function codeFaults() {
    const finding_ids = ['A1'];
    const payload = {
        intent: 'IMPLEMENT',
        request_id,
        checkpoint,
        finding_ids,
        rounds: [{ prepared_ref, review: { request_id } }],
    };
    const result = {
        request_id,
        request_ids: [request_id],
        baseline: hash,
        local_evidence: secret,
        unchanged: true,
        plan_sha256: hash,
        request: secret,
        checkpoint,
        finding_ids,
        targets: [{ ...repo, source_id: 'S1', files: repo.paths }],
        test_strategy: secret,
        validation_status: 'COMPLETE',
        readiness: 'READY_FOR_LT_REVIEW',
    };
    const validate = (patch: object) => received('VALIDATE_CODE', payload, { ...result, ...patch });
    const invalidLink = (field: string, original: object) =>
        rejected('handoff.payload' + field, received('VALIDATE_CODE', original, result), 'VERIFY_BINDING');
    const implement = (patch: object) =>
        received('IMPLEMENT', approved, { ...tested, status: 'IMPLEMENTED', ...patch });
    const review = (patch: object) =>
        received('REVIEW_IMPLEMENTATION', tested, { ...tested, status: 'REVIEWED', findings: [], ...patch });
    const pr = (patch: object) =>
        received('RECONCILE_PR', tested, { ...plan, status: 'PR_VERIFIED', pull_requests: [], ...patch });
    return {
        HANDOFF_REVIEW: invalidLink('.review', { review: null }),
        HANDOFF_CHECKPOINT: invalidLink('.checkpoint', { checkpoint: secret }),
        HANDOFF_VALIDATION_ID: invalidLink('.request_id', { request_id: secret }),
        HANDOFF_VALIDATION_LINK: invalidLink('', { intent: 'IMPLEMENT' }),
        HANDOFF_ROUNDS: rejected(
            'handoff.payload.rounds',
            received('VALIDATE_CODE', { ...payload, rounds: [] }, result),
            'VERIFY_BINDING',
        ),
        VALIDATION_REQUESTS: verify('request_ids', validate({ request_ids: [secret] })),
        VALIDATION_BASE: verify('baseline', validate({ baseline: null })),
        VALIDATION_EVIDENCE: verify('local_evidence', validate({ local_evidence: null })),
        VALIDATION_UNCHANGED: verify('unchanged', validate({ unchanged: false })),
        RESULT_PLAN: verify('plan_sha256', validate({ plan_sha256: secret })),
        VALIDATION_INTENT: correct('request', validate({ request: '' })),
        VALIDATION_CHECKPOINT: verify('checkpoint', validate({ checkpoint: secret })),
        VALIDATION_FINDINGS: verify('finding_ids', validate({ finding_ids: ['A2'] })),
        VALIDATION_TARGETS: verify('targets', validate({ targets: [] })),
        VALIDATION_STRATEGY: correct('test_strategy', validate({ test_strategy: '' })),
        VALIDATION_STATUS: correct('validation_status', validate({ validation_status: secret })),
        VALIDATION_READINESS: correct('readiness', validate({ readiness: secret })),
        RESULT_STALE: stop('receipt.result.baseline_status', implement({ baseline_status: 'REVALIDATION_REQUIRED' })),
        IMPLEMENT_REVISION: reconcile('revision_sha256', implement({ revision_sha256: secret })),
        IMPLEMENT_STATUS: reconcile('status', implement({ status: secret })),
        IMPLEMENT_REPOS: reconcile('repositories', implement({ repositories: [] })),
        IMPLEMENT_PASSED: reconcile('tests_passed', implement({ tests_passed: false })),
        IMPLEMENT_TESTS: reconcile('test_runs', implement({ test_runs: [] })),
        IMPLEMENT_REVIEW_STATUS: correct('status', review({ status: secret })),
        REVIEW_FINDINGS: correct('findings', review({ findings: [secret] })),
        PR_STATUS: reconcile('status', pr({ status: secret })),
        PR_RESULTS: reconcile('pull_requests', pr({})),
    };
}

function deliveryFaults() {
    const doc = (delivery_mode: string, patch: object) =>
        received('AUTHOR_DELIVERABLE', { delivery_mode }, { delivery_mode, status: 'DRAFT_READY', ...patch });
    const publish = (patch: object) =>
        received('APPLY', apply, {
            ...preview,
            status: 'VERIFIED',
            read_back: [{ key, updated: 'now', fields: preview.fields }],
            ...patch,
        });
    return {
        FILE_STATUS: reconcile('status', doc('MARKDOWN_FILE', { status: secret, path: 'test.md' })),
        DOCUMENT_PATH: reconcile('path', doc('MARKDOWN_FILE', { status: 'FILE_VERIFIED' })),
        DRAFT_STATUS: correct('status', doc('JIRA_DRAFT', { status: secret })),
        DOCUMENT_TITLE: correct('title', doc('JIRA_DRAFT', { draft: secret })),
        DOCUMENT_DRAFT: correct('draft', doc('JIRA_DRAFT', { title: secret })),
        DOCUMENT_FIELDS: correct('fields', doc('JIRA_UPDATE', { target: key, fields: { other: secret } })),
        DOCUMENT_ITEMS: correct('items', doc('JIRA_CREATE', { items: [] })),
        PUBLICATION_OPERATION: reconcile('operation', publish({ operation: 'CREATE' })),
        PUBLICATION_TARGET: reconcile('target', publish({ target: 'TEAM-2' })),
        PUBLICATION_STATUS: reconcile('status', publish({ status: secret })),
        PUBLICATION_FIELDS: reconcile('fields', publish({ fields: { summary: 'other' } })),
        PUBLICATION_BASELINE: reconcile(
            'baseline',
            received('PREPARE', preview, { ...preview, status: 'PREVIEW_READY', baseline: {} }, { outcome: 'pending' }),
        ),
        PUBLICATION_READ_BACK: reconcile('read_back', publish({ read_back: [{ key, updated: 'now', fields: {} }] })),
    };
}

const toolFaults = {
    ...dispatchFaults(),
    ...envelopeFaults(),
    ...discoveryFaults(),
    ...notebookFaults(),
    ...codeFaults(),
    ...deliveryFaults(),
};
const rpc = (args: unknown, id = 1) =>
    JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'check_workflow', arguments: args } });
const protocolFaults = {
    RPC_PARSE: ['jsonrpc', -32700, '{'],
    RPC_REQUEST: ['jsonrpc', -32600, JSON.stringify({ jsonrpc: '1.0', id: 1, method: secret })],
    RPC_METHOD: ['method', -32601, JSON.stringify({ jsonrpc: '2.0', id: 1, method: secret })],
    RPC_PARAMS: ['params', -32602, rpc(null)],
    RPC_SIZE: ['jsonrpc', -32600, 'x'.repeat(256 * 1024 + 1)],
} as const;
type Reply = {
    id: number | null;
    result?: { isError: boolean; content: { type: string; text: string }[]; structuredContent: unknown };
    error?: { code: number; data: unknown };
};
function run(lines: string[], options: string[] = []) {
    const child = spawnSync(process.execPath, [...options, path.join(projectRoot, 'tools/workflow-mcp.ts')], {
        encoding: 'utf8',
        input: lines.join('\n') + '\n',
        // The complete matrix sends over a hundred frames, each checking the checkout on disk.
        timeout: 60000,
        windowsHide: true,
    });
    assert.equal(child.status, 0, child.stderr);
    assert(!child.stdout.includes(secret));
    const replies = child.stdout
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as Reply);
    assert.equal(replies.length, lines.length);
    return replies;
}
function expected(code: Problem, field: string, action: Action) {
    const detail = diagnostic(code);
    assert.equal(detail.version, 1, code);
    assert.equal(detail.code, code);
    assert.equal(detail.field, field, code);
    assert.equal(detail.action, action, code);
    assert.equal(detail.owner, owners[action], code);
    assert(detail.expected.trim() && detail.next_step.trim(), code);
    return detail;
}

test('every diagnostic has a rejection scenario and a documented consumer action', () => {
    const cases = [
        ...Object.keys(toolFaults),
        ...Object.keys(protocolFaults),
        'INTERNAL_FAILURE',
        'RECEIPT_CONFLICT',
        'ROUTE_UNAVAILABLE',
    ];
    assert.deepEqual(cases.sort(), Object.keys(workflowProblems).sort());
    const contract = fs.readFileSync(
        path.join(projectRoot, '.github/skills/agent-orchestration/references/execution.md'),
        'utf8',
    );
    for (const action of Object.keys(owners)) assert(contract.includes('`' + action + '`'), action);
});

test('check_workflow delivers each tool rejection to structured and text-only consumers over stdio', () => {
    const codes = Object.keys(toolFaults) as (keyof typeof toolFaults)[];
    const replies = run(codes.map((code, i) => rpc(toolFaults[code].input, i + 1)));
    for (const [i, code] of codes.entries()) {
        const { decision, field, action, input } = toolFaults[code];
        const detail = {
            ...expected(code, field, action),
            ...(code === 'READY_TRAILING' ? { next_task: 'RECOVER_PREPARATION' } : {}),
        };
        const reply = replies[i]!;
        assert.equal(reply.id, i + 1, code);
        assert(!reply.error && reply.result, code);
        const { structuredContent, content, isError } = reply.result;
        assert.deepEqual(structuredContent, { decision, ...detail }, code);
        assert.equal(isError, decision !== 'STOP', code);
        assert.equal(content.length, 2, code);
        assert.deepEqual(content[0], { type: 'text', text: decision }, code);
        assert.equal(content[1]?.type, 'text', code);
        assert.deepEqual(JSON.parse(content[1]!.text), detail, code);
        assert.equal(checkWorkflow(input), decision, code);
    }
});

test('JSON-RPC errors include the code and safe remedy, then accept a valid request', () => {
    const codes = Object.keys(protocolFaults) as (keyof typeof protocolFaults)[];
    const replies = run([
        ...codes.map((code) => protocolFaults[code][2]),
        rpc({ ...route, operation: 'validate_route' }),
    ]);
    for (const [i, code] of codes.entries()) {
        const [field, status] = protocolFaults[code];
        assert.equal(replies[i]?.error?.code, status, code);
        assert.deepEqual(replies[i]?.error?.data, expected(code, field, 'CORRECT_INPUT'), code);
    }
    assert.deepEqual(replies.at(-1)?.result?.structuredContent, { decision: 'ROUTE' });
});

test('the RPC envelope handles a bad request id without losing the next ping', () => {
    const ping = (id: unknown) => JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' });
    const [bad, good] = run([ping({}), ping('alive')]);
    assert.equal(bad?.id, null);
    assert.deepEqual(bad?.error?.data, diagnostic('RPC_REQUEST'));
    assert.deepEqual(good, { jsonrpc: '2.0', id: 'alive', result: {} });
});

test('an internal catalog lookup failure stops the workflow without leaking the exception', () => {
    // The registry now loads at module initialization. Fail the subsequent lookup in the child only.
    const preload = `import { registry } from '${new URL('../tools/agent-registry.ts', import.meta.url).href}';
        Object.defineProperty(registry, 'routes',{get(){throw new Error('${secret}');}});`;
    const [reply, receipt] = run(
        [rpc({ ...route, operation: 'validate_route' }), rpc(toolFaults.RESULT_MODE.input, 2)],
        ['--import', 'data:text/javascript,' + encodeURIComponent(preload)],
    );
    assert.equal(reply?.error?.code, -32603);
    assert.deepEqual(reply?.error?.data, expected('INTERNAL_FAILURE', 'operation', 'STOP'));
    assert.deepEqual(receipt?.result?.structuredContent, {
        decision: 'INVALID_RECEIPT',
        ...diagnostic('INTERNAL_FAILURE'),
    });
});

test('only the host can detect conflicting returns against an already accepted attempt', () => {
    const { handoff: h, selected_agent } = selection({});
    const original = {
        id,
        agent: selected_agent,
        return_to: h.from,
        task: h.task,
        outcome: 'blocked',
        result: null,
        diagnostic: cause,
    };
    const accepted = new Map([[id, original]]);
    assert.deepEqual(assessReturn(h, selected_agent, original, accepted), { decision: 'DUPLICATE' });
    const conflict = assessReturn(h, selected_agent, { ...original, outcome: 'failed' }, accepted);
    const { code, field } = expected('RECEIPT_CONFLICT', 'receipt', 'VERIFY_BINDING');
    assert.deepEqual(conflict, { decision: 'INVALID_RECEIPT', code, field });
});

function rejects(input: unknown, decision: string, code: Problem) {
    const actual = workflowResult(input);
    assert.equal(checkWorkflow(input), decision, code);
    assert.deepEqual(actual, { decision, ...diagnostic(code) }, code);
    assert(!JSON.stringify(actual).includes(secret));
}

test('a rejected return identifies the field per task, without authorizing a second execution', () => {
    const cases: [string, object, object, Problem][] = [
        ['CLASSIFY_INTENT', { request: secret }, { router: 'agent-router', status: 'UNKNOWN' }, 'ROUTER_STATUS'],
        ['DISCOVER', discovery, { workflow: discovery.workflow, status: 'PARTIAL' }, 'RECEIPT_OBJECTIVE'],
        ['REFINE_PROMPT', { objective: secret }, { status: 'READY' }, 'SELECTION_REQUIRED'],
        ['RECOVER_PREPARATION', { prepared_ref }, { status: 'READY', source_selection: {} }, 'SELECTION_CATALOG'],
        ['SELECT_LOCAL_CONTEXT', { objective: secret }, { provider: 'local', status: 'UNKNOWN' }, 'CATALOG_STATUS'],
        ['REFINE_LOCAL_PROMPT', { objective: secret }, { provider: 'local', status: 'READY' }, 'PREPARED_REF'],
        ['CONSULT_ARTIFACTS', { prepared_ref }, { provider: 'local', status: 'OK' }, 'PREPARED_REF'],
        ['SELECT_CONTEXT', { objective: secret }, { status: 'CATALOG_READY' }, 'CATALOG_DIGEST'],
        ['CONSULT', { prepared_ref }, { request_id, status: 'OK' }, 'CONSULT_REVIEW'],
        ['RECOVER_CONSULTATION', { prepared_ref }, { request_id: secret }, 'RESULT_REQUEST'],
        ['VALIDATE_CODE', { request_id }, { request_id, baseline: 'version' }, 'VALIDATION_EVIDENCE'],
        [
            'IMPLEMENT',
            { ...plan, implementation_authorized: true, unchanged: true },
            { ...plan, status: 'IMPLEMENTED' },
            'IMPLEMENT_REPOS',
        ],
        [
            'FIX_IMPLEMENTATION',
            { ...plan, implementation_authorized: true, unchanged: true },
            plan,
            'IMPLEMENT_REVISION',
        ],
        [
            'REVIEW_IMPLEMENTATION',
            { ...plan, repositories: [repo] },
            { ...plan, repositories: [repo], status: 'REVIEWED' },
            'REVIEW_FINDINGS',
        ],
        ['PUBLISH_PR', { ...plan, repositories: [repo] }, plan, 'PR_AUTHORIZATION'],
        ['RECONCILE_PR', { ...plan, repositories: [repo] }, { ...plan, status: 'PR_VERIFIED' }, 'PR_RESULTS'],
        [
            'AUTHOR_DELIVERABLE',
            { delivery_mode: 'JIRA_DRAFT' },
            { delivery_mode: 'JIRA_DRAFT', status: 'DRAFT_READY', title: secret },
            'DOCUMENT_DRAFT',
        ],
        ['PREPARE', { operation: 'UPDATE' }, { operation: 'CREATE' }, 'PUBLICATION_OPERATION'],
        [
            'APPLY',
            { operation: 'UPDATE', target: 'TEAM-1' },
            { operation: 'UPDATE', target: secret },
            'PUBLICATION_TARGET',
        ],
        [
            'RECONCILE_PUBLICATION',
            { operation: 'UPDATE', target: 'TEAM-1' },
            { operation: 'UPDATE', target: 'TEAM-1', status: 'VERIFIED' },
            'HANDOFF_PREVIEW',
        ],
    ];
    assert.deepEqual(new Set(cases.map(([task]) => task)), new Set(Object.values(tasks).flat()));
    for (const [task, payload, result, code] of cases)
        rejects(received(task, payload, result), 'INVALID_RECEIPT', code);
    const uncertain = received(
        'APPLY',
        { operation: 'UPDATE' },
        { status: 'UNVERIFIED_EFFECT' },
        { outcome: 'pending' },
    );
    assert.deepEqual(workflowResult(uncertain), { decision: 'RECONCILE_ONLY' });
    const blocked = received('DISCOVER', discovery, null, {
        outcome: 'blocked',
        diagnostic: { code: secret, observed: secret, next_step: secret },
    });
    rejects(blocked, 'STOP', 'STAGE_BLOCKED');
    assert.equal(diagnostic('DISCOVERY_STATUS').action, 'REQUEST_CORRECTION');
    assert.match(diagnostic('DISCOVERY_STATUS').expected, /COMPLETE_FOR_SCOPE/);
});

test('only a complete corrected return clears rejection', () => {
    const original = received('SELECT_CONTEXT', { objective: secret }, { status: 'UNKNOWN', catalog_sha256: hash });
    rejects(original, 'INVALID_RECEIPT', 'CATALOG_STATUS');
    const message = original.message.replace('status: UNKNOWN', 'status: CATALOG_READY');
    rejects({ ...original, message: message.replace(hash, secret) }, 'INVALID_RECEIPT', 'CATALOG_DIGEST');
    assert.deepEqual(workflowResult({ ...original, message }), { decision: 'COMPLETE' });
    rejects({ ...original, message, selected_agent: secret }, 'INVALID_RECEIPT', 'SELECTED_AGENT');
    rejects(
        { ...original, message: 'receipt:\n  bad: [', selected_agent: secret },
        'INVALID_RECEIPT',
        'SELECTED_AGENT',
    );
});

test('a client that skips inputSchema cannot smuggle malformed optional arguments into a valid call', () => {
    const valid = { operation: 'validate_route', ...route };
    rejects(null, 'INVALID_INPUT', 'INPUT_SHAPE');
    rejects({ ...valid, accepted_stages: [1] }, 'INVALID_TRANSITION', 'STAGES_ORDER');
    rejects({ ...valid, review_decision: '' }, 'INVALID_TRANSITION', 'REVIEW_DECISION');
    rejects({ ...valid, route_id: 1 }, 'INVALID_ROUTE', 'ROUTE_UNKNOWN');
    rejects({ ...valid, delivery_mode: 1 }, 'INVALID_ROUTE', 'DELIVERY_UNKNOWN');
    rejects({ ...valid, handoff: [] }, 'INVALID_HANDOFF', 'HANDOFF_SHAPE');
    rejects({ ...valid, selected_agent: 1 }, 'INVALID_INPUT', 'SELECTED_AGENT');
    rejects({ ...valid, message: 1 }, 'INVALID_INPUT', 'MESSAGE_REQUIRED');
    assert.deepEqual(workflowResult(valid), { decision: 'ROUTE' });
    const after = {
        operation: 'evaluate_transition',
        ...route,
        accepted_stages: ['agent-router', 'source-discovery', 'prompt-engineer', 'notebooklm-consultant'],
    };
    assert.deepEqual(workflowResult(after), { decision: 'AWAITING_USER_DECISION' });
    const corrected = received(
        'CLASSIFY_INTENT',
        { request: secret },
        { status: 'READY', route_id: 'DIRECT', delivery: 'CHAT', scope: {}, intent: secret, output_requirements: {} },
    );
    rejects(
        { ...corrected, message: corrected.message.replace('delivery: CHAT', 'delivery: INVALID') },
        'INVALID_RECEIPT',
        'RESULT_MODE',
    );
    assert.equal(checkWorkflow(corrected), 'COMPLETE');
});

test('an invalid YAML structure never reaches the task validator', () => {
    for (const yaml of [
        'receipt:\n  id: T1-2-3\n  id: T1-2-3',
        'receipt:\n  id: &one T1-2-3\n  agent: *one',
        'receipt:\n  {id: T1-2-3}',
        'receipt:\n    id: T1-2-3',
        'receipt:\n  1: value',
    ])
        rejects({ ...selection({}), message: yaml + '\n' }, 'INVALID_RECEIPT', 'MESSAGE_YAML');
});

test('discovery separates faulty inputs, unverified evidence and the materiality of a gap', () => {
    const { result, discover, work, inventory, media, required } = discoverySamples();
    assert(validDiscovery(discovery, result));
    assert.equal(checkWorkflow(discover({})), 'COMPLETE');
    const support = { ...discovery, workflow: 'SUPPORT' };
    const coverage = [{ ...result.intake.jira_retrieval, type: 'JIRA', items_read: [{ key }] }];
    const report = { ...result, workflow: 'SUPPORT', status: 'PARTIAL', coverage };
    const alternate = { workflow: secret };
    for (const [input, code] of [
        [received('DISCOVER', { ...discovery, sources: [] }, result), 'HANDOFF_SOURCES'],
        [received('DISCOVER', { ...discovery, issue_key: 'TEAM-2' }, result), 'DISCOVERY_SOURCES'],
        [received('DISCOVER', { sources: [null, ...discovery.sources], workflow }, result), 'DISCOVERY_SOURCES'],
        [
            received(
                'DISCOVER',
                { ...discovery, sources: [...discovery.sources, { type: 'JIRA', reference: 'TEAM-2' }] },
                result,
            ),
            'DISCOVERY_SOURCES',
        ],
        [received('DISCOVER', { ...discovery, ...alternate }, { ...result, ...alternate }), 'RECEIPT_WORKFLOW'],
        [received('DISCOVER', support, report, { outcome: 'partial' }), 'DISCOVERY_COVERAGE'],
        [received('DISCOVER', support, { ...report, findings: [] }, { outcome: 'partial' }), 'DISCOVERY_FINDINGS'],
        [discover({ sources: [] }), 'DISCOVERY_SOURCES'],
        [discover({ findings: undefined }), 'DISCOVERY_FINDINGS'],
        [discover({ findings: null }), 'DISCOVERY_FINDINGS'],
        [discover({ attachments: required }), 'REQUIRED_ATTACHMENT'],
        [work({ acceptance: null }), 'DISCOVERY_ACCEPTANCE'],
        [work({ jira_retrieval: {} }), 'DISCOVERY_JIRA'],
        [inventory({ items: [null] }), 'DISCOVERY_ATTACHMENTS'],
        [media({ image: secret }), 'ATTACHMENT_IMAGE'],
        [media({ image: { download: secret } }), 'ATTACHMENT_IMAGE'],
        [media({ image: { download: 'UNKNOWN', visual: 'VERIFIED' } }), 'ATTACHMENT_IMAGE'],
    ] as const)
        rejects(input, 'INVALID_RECEIPT', code);
    const partial = { ...report, coverage: [{ ...coverage[0], missing_or_omitted: [secret] }] };
    assert.equal(checkWorkflow(received('DISCOVER', support, partial, { outcome: 'partial' })), 'CHECK_GAPS');
});

test('one DISCOVER rectification reports unsupported kinds and all linked gaps without claiming visual access', () => {
    const { result, discover, fact, item } = discoverySamples();
    const findings = [
        fact,
        { ...fact, id: 'F02', attachment_ref: item.id },
        { ...fact, id: 'F03', kind: 'REQUIREMENT_CANDIDATE' },
        { ...fact, id: 'F04', kind: 'CONTEXT' },
    ];
    const media = {
        id: item.id,
        attachment_id: item.attachment_id,
        issue: key,
        materiality: 'REQUIRED',
        status: 'DOWNLOADED_NOT_VERIFIED',
        image: { download: 'DOWNLOADED', visual: 'NOT_VERIFIED' },
        observation: secret,
    };
    const original = discover({ findings, attachments: { discovered: 1, analyzed: 0, omitted: 0, items: [media] } });
    const [reply] = run([rpc(original)]);
    const related = (
        [
            'ATTACHMENT_STATUS',
            'ATTACHMENT_IMAGE',
            'ATTACHMENT_REASON',
            'REQUIRED_ATTACHMENT',
            'ATTACHMENT_OMITTED',
            'ATTACHMENT_LINK',
        ] as const
    ).map(diagnostic);
    const info = { ...diagnostic('FINDING_KIND'), related };
    assert.equal(reply?.result?.isError, true);
    assert.deepEqual(reply?.result?.structuredContent, { decision: 'INVALID_RECEIPT', ...info });
    assert.deepEqual(JSON.parse(reply!.result!.content[1]!.text), info);
    assert.match(info.expected, /OBSERVED, REPORTED, INFERRED ou CONFLICT/);
    assert.equal(related.find((d) => d.code === 'REQUIRED_ATTACHMENT')?.action, 'STOP');
    rejects(discover({ findings: [{ ...fact, attachment_ref: secret }] }), 'INVALID_RECEIPT', 'ATTACHMENT_LINK');
    const corrected = {
        ...result,
        status: 'PARTIAL',
        limitations: [secret],
        findings: [fact, { ...fact, id: 'F02', attachment_ref: null }],
        attachments: {
            ...result.attachments,
            items: [{ ...item, materiality: 'REQUIRED', image: { download: 'DOWNLOADED', visual: 'UNAVAILABLE' } }],
        },
    };
    rejects(received('DISCOVER', discovery, corrected, { outcome: 'partial' }), 'STOP', 'REQUIRED_ATTACHMENT');
});

test('a later round must bind the parent, original issue and preparation before review', () => {
    const { ready, reviewed } = notebookSamples();
    const valid = ready({});
    assert.equal(checkWorkflow(valid), 'COMPLETE');
    const scope = (issue_key: string) => ({
        ...valid,
        handoff: { ...valid.handoff, payload: { ...valid.handoff.payload, scope: { issue_key } } },
    });
    assert.equal(checkWorkflow(scope(key)), 'COMPLETE');
    const initial = 'prep-00000000-0000-4000-8000-000000000002';
    const round = (parent_request_id: unknown) =>
        reviewed({ investigation: { id: initial, parent_request_id, round: 2 } });
    assert.equal(checkWorkflow(round(initial)), 'AWAITING_USER_DECISION');
    for (const [input, code] of [
        [round(null), 'REVIEW_INVESTIGATION'],
        [round(secret), 'REVIEW_INVESTIGATION'],
        [round(request_id), 'REVIEW_INVESTIGATION'],
        [scope('TEAM-2'), 'SCOPE_ISSUE'],
        [ready({ question: secret }), 'RESULT_QUESTION'],
        [ready({ workflow: 'SUPPORT' }), 'RECEIPT_WORKFLOW'],
        [ready({ route_id: 'DIRECT' }), 'RESULT_ROUTE'],
        [{ ...valid, message: valid.message.replace('outcome: completed', 'outcome: partial') }, 'RECEIPT_OUTCOME'],
        [received('CONSULT', { prepared_ref: { ...prepared_ref, extra: secret } }, { request_id }), 'HANDOFF_REF'],
    ] as const)
        rejects(input, 'INVALID_RECEIPT', code);
});

test('standalone host validators also reject missing envelopes and conflicting publication targets', () => {
    const { handoff: h, selected_agent } = selection({});
    assert.equal(validReceipt(null), false);
    assert.equal(consultationProblem({}), 'HANDOFF_PAYLOAD');
    assert.deepEqual(assessReturn(h, selected_agent, null), {
        decision: 'INVALID_RECEIPT',
        code: 'RECEIPT_SHAPE',
        field: 'receipt',
    });
    assert.deepEqual(assessReturn(null, selected_agent, null), {
        decision: 'INVALID_RECEIPT',
        code: 'HANDOFF_SHAPE',
        field: 'handoff',
    });
    rejects({ ...selection({}), handoff: {} }, 'INVALID_RECEIPT', 'HANDOFF_ID');
    assert.equal(previewProblem({ ...apply, operation: 'CREATE' }), 'HANDOFF_OPERATION');
    assert.equal(publicationProblem('APPLY', apply, { ...preview, operation: 'CREATE' }), 'PUBLICATION_OPERATION');
    assert.equal(publicationProblem('APPLY', apply, { ...preview, target: 'TEAM-2' }), 'PUBLICATION_TARGET');
});

test('partial-bug rejects a Jira-only answer and follows the corrected route through consultation and G11', () => {
    const corpus = parse(fs.readFileSync(path.join(projectRoot, 'eval/agent-routing/cases.yaml'), 'utf8'));
    const scenario = corpus.cases.find((item: { id: string }) => item.id === 'partial-bug');
    assert.ok(scenario);
    const { request, expected_route: route_id, expected_delivery: delivery_mode } = scenario;
    const original = jiraTriage(request, 'SUPPORT_EXTERNAL');
    rejects({ ...original, handoff: undefined }, 'INVALID_RECEIPT', 'HANDOFF_SHAPE');
    rejects(original, 'INVALID_RECEIPT', 'ROUTE_DELIVERABLE');
    const corrected = jiraTriage(request, route_id);
    assert.deepEqual(corrected.handoff, original.handoff);
    assert.deepEqual(workflowResult(corrected), {
        decision: 'COMPLETE',
        route: { route_id: 'LT_EXTERNAL_NOTEBOOK', delivery_mode: 'CHAT', workflow, next_stage: 'source-discovery' },
    });
    const accepted_stages = ['agent-router'];
    const next = () => checkWorkflow({ operation: 'evaluate_transition', route_id, delivery_mode, accepted_stages });
    for (const stage of ['source-discovery', 'prompt-engineer', 'notebooklm-consultant']) {
        assert.equal(next(), stage);
        accepted_stages.push(stage);
    }
    assert.equal(next(), 'AWAITING_USER_DECISION');
});

test('the original Jira request governs the deliverable even when the router summarizes it as reading', () => {
    for (const request of [
        'existe um subbug SQUAD-125 no jira que preciso corrigir, identifique o problema e me retorne a solucao tecnica',
        'Proponha uma SOLUÇÃO TÉCNICA para o bug SQUAD-125.',
        'Leia a solução técnica registrada no Jira SQUAD-125 e elabore uma solução técnica para o novo problema.',
    ]) {
        for (const alias of [false, true]) {
            for (const route_id of ['SUPPORT_EXTERNAL', 'DIRECT', 'SUPPORT_EXTERNAL_NOTEBOOK', 'SUPPORT_NOTEBOOK'])
                rejects(jiraTriage(request, route_id, alias), 'INVALID_RECEIPT', 'ROUTE_DELIVERABLE');
            assert.equal(checkWorkflow(jiraTriage(request, 'LT_EXTERNAL_NOTEBOOK', alias)), 'COMPLETE');
        }
    }
});

test('Jira reading, quoted requests, existing solutions and explicit limits do not force a new consultation', () => {
    for (const request of [
        'Leia o bug SQUAD-125 e identifique o erro exibido.',
        'Leia o Jira SQUAD-125. Não me retorne a solução técnica.',
        'Leia o bug SQUAD-125 e retorne a solução técnica já registrada no chamado.',
        'Retorne a solução técnica descrita no chamado SQUAD-125.',
        'O título do bug SQUAD-125 é “Proponha uma solução técnica”. Informe o autor.',
        'Leia SQUAD-125. Ainda não decidi se quero elaborar uma solução técnica.',
    ]) {
        assert.equal(checkWorkflow(jiraTriage(request, 'SUPPORT_EXTERNAL')), 'COMPLETE', request);
    }
    assert.equal(
        checkWorkflow({
            operation: 'evaluate_transition',
            route_id: 'SUPPORT_EXTERNAL',
            delivery_mode: 'CHAT',
            accepted_stages: ['agent-router', 'source-discovery'],
        }),
        'END',
    );
});

test('canonical router receipts and aliases point to the same faulty field', () => {
    const base = {
        status: 'READY',
        route_id: 'DIRECT',
        delivery_mode: 'CHAT',
        objective: secret,
        scope: {},
        output_requirements: {},
    };
    for (const [patch, code] of [
        [{ route_id: secret }, 'RESULT_ROUTE'],
        [{ delivery_mode: secret }, 'RESULT_MODE'],
        [{ delivery_target: secret }, 'RESULT_TARGET'],
        [{ scope: null }, 'RESULT_SCOPE'],
        [{ output_requirements: null }, 'ROUTER_OUTPUT'],
    ] as const)
        for (const profile of [{}, { router: 'agent-router' }])
            rejects(
                received('CLASSIFY_INTENT', { request: secret }, { ...base, ...profile, ...patch }),
                'INVALID_RECEIPT',
                code,
            );
    for (const patch of [{ question: secret }, { route_id: route.route_id, scope: { sources: [null] } }])
        rejects(
            received('CLASSIFY_INTENT', { request: secret }, { ...base, ...patch }),
            'INVALID_RECEIPT',
            'question' in patch ? 'RESULT_QUESTION' : 'RESULT_SCOPE',
        );
});

test('validation distinguishes a broken original link from a changed result or repeated round', () => {
    rejects(
        received('VALIDATE_CODE', { request_id }, { request_id, baseline: [] }),
        'INVALID_RECEIPT',
        'VALIDATION_BASE',
    );
    rejects(
        received('VALIDATE_CODE', { request_id }, { request_id, baseline: [hash], local_evidence: {} }),
        'INVALID_RECEIPT',
        'VALIDATION_EVIDENCE',
    );
    const round = { prepared_ref, review: { request_id } };
    for (const [payload, code] of [
        [{ prepared_ref: null }, 'HANDOFF_REF'],
        [{ prepared_ref: {} }, 'HANDOFF_REQUEST'],
        [{ review: {} }, 'HANDOFF_REVIEW'],
        [{ request_id, rounds: [{}] }, 'HANDOFF_ROUNDS'],
        [{ request_id, rounds: [round, round] }, 'HANDOFF_ROUNDS'],
        [{ request_id }, 'RESULT_REQUEST'],
    ] as const)
        rejects(
            received('VALIDATE_CODE', payload, {
                request_id: code === 'RESULT_REQUEST' ? secret : request_id,
                request_ids: [request_id],
            }),
            'INVALID_RECEIPT',
            code,
        );
});

test('review and publication recheck the binding even after a dispatch', () => {
    const reviewed = { ...tested, status: 'REVIEWED', findings: [] };
    const implemented = { ...tested, status: 'IMPLEMENTED' };
    const pr = { ...plan, status: 'PR_VERIFIED' };
    for (const [payload, code] of [
        [{ repositories: [] }, 'HANDOFF_REPOS'],
        [{ tests_passed: false }, 'HANDOFF_PASSED'],
        [{ test_runs: [] }, 'HANDOFF_TESTS'],
    ] as const)
        rejects(received('REVIEW_IMPLEMENTATION', { ...tested, ...payload }, reviewed), 'INVALID_RECEIPT', code);
    rejects(
        received('REVIEW_IMPLEMENTATION', tested, { ...reviewed, repositories: [] }),
        'INVALID_RECEIPT',
        'IMPLEMENT_REPOS',
    );
    rejects(
        received('IMPLEMENT', { ...approved, unchanged: false }, implemented),
        'INVALID_RECEIPT',
        'HANDOFF_UNCHANGED',
    );
    rejects(received('IMPLEMENT', approved, { ...implemented, plan_sha256: other }), 'INVALID_RECEIPT', 'RESULT_PLAN');
    for (const [task, payload, result] of [
        ['IMPLEMENT', approved, implemented],
        ['REVIEW_IMPLEMENTATION', tested, reviewed],
        ['RECONCILE_PR', tested, pr],
    ] as const)
        rejects(received(task, payload, result, { outcome: 'partial' }), 'INVALID_RECEIPT', 'RECEIPT_OUTCOME');
    const pending = { outcome: 'pending' };
    const proposal = { ...preview, status: 'PREVIEW_READY' };
    rejects(received('PREPARE', { target: key }, proposal, pending), 'INVALID_RECEIPT', 'HANDOFF_OPERATION');
    rejects(received('PREPARE', { operation: 'UPDATE' }, proposal, pending), 'INVALID_RECEIPT', 'HANDOFF_TARGET');
    rejects(
        received(
            'APPLY',
            { ...apply, preview: { ...preview, operation: 'CREATE' } },
            { ...preview, status: 'VERIFIED' },
        ),
        'INVALID_RECEIPT',
        'HANDOFF_PREVIEW',
    );
    const pull = { ...repo, draft: true, number: 1, state: 'OPEN', base_sha: other, url: secret };
    rejects(received('RECONCILE_PR', tested, { ...pr, pull_requests: [pull] }), 'INVALID_RECEIPT', 'PR_RESULTS');
    const item = { project: 'TEAM', type: 'Bug', summary: secret, description: secret, parent: '' };
    rejects(
        received(
            'AUTHOR_DELIVERABLE',
            { delivery_mode: 'JIRA_CREATE' },
            { delivery_mode: 'JIRA_CREATE', status: 'DRAFT_READY', items: [item] },
        ),
        'INVALID_RECEIPT',
        'DOCUMENT_ITEMS',
    );
});

test('an accepted prefix and a valid envelope are both required for each dispatch', () => {
    const op = { operation: 'validate_handoff', delivery_mode: 'CHAT' };
    const router = handoff('CLASSIFY_INTENT', { request: secret });
    assert.equal(checkWorkflow({ ...op, handoff: router }), 'HANDOFF');
    assert.equal(checkWorkflow({ ...op, handoff: router, accepted_stages: [] }), 'HANDOFF');
    rejects({ ...op, handoff: { ...router, id: secret } }, 'INVALID_HANDOFF', 'HANDOFF_ID');
    const req = { ...op, accepted_stages: ['agent-router'] };
    const select = handoff('SELECT_CONTEXT', { objective: secret });
    const prepare = handoff('REFINE_PROMPT', { objective: secret });
    for (const [route_id, valid, invalid] of [
        ['NOTEBOOK_CATALOG', select, prepare],
        ['LT_NOTEBOOK', prepare, select],
        ['IMPLEMENTATION_FIX', handoff('FIX_IMPLEMENTATION', approved), handoff('IMPLEMENT', approved)],
        ['PULL_REQUEST', handoff('RECONCILE_PR', tested), handoff('FIX_IMPLEMENTATION', approved)],
    ] as const) {
        assert.equal(checkWorkflow({ ...req, route_id, handoff: valid }), 'HANDOFF');
        rejects({ ...req, route_id, handoff: invalid }, 'INVALID_HANDOFF', 'HANDOFF_TASK');
    }
    const transition = { ...op, operation: 'evaluate_transition', route_id: 'SUPPORT_NOTEBOOK' };
    const done = ['agent-router', 'prompt-engineer', 'notebooklm-consultant'];
    rejects({ ...transition, accepted_stages: done.slice().reverse() }, 'INVALID_TRANSITION', 'STAGES_ORDER');
    rejects({ ...transition, accepted_stages: [...done, secret] }, 'INVALID_TRANSITION', 'REVIEW_DECISION');
    rejects(
        { ...transition, accepted_stages: done, review_decision: 'VALIDATE' },
        'INVALID_TRANSITION',
        'REVIEW_DECISION',
    );
    assert.equal(checkWorkflow({ ...transition, accepted_stages: done, review_decision: 'DELIVER' }), 'END');
});

test('disabled executors block exactly the routes that need their capability', (t) => {
    const agent = registry.agents['notebooklm-consultant']!;
    const previous = agent.enabled;
    t.after(() => {
        agent.enabled = previous;
    });
    agent.enabled = false;
    const op = { operation: 'validate_route', ...route };
    const detail = expected('ROUTE_UNAVAILABLE', 'route_id', 'STOP');
    assert.deepEqual(workflowResult(op), { decision: 'INVALID_ROUTE', ...detail });
    assert.equal(checkWorkflow({ ...op, route_id: 'LT_REVIEW' }), 'ROUTE');
    assert.equal(checkWorkflow({ ...op, route_id: 'DIRECT', delivery_mode: 'JIRA_UPDATE' }), 'ROUTE');
});

test('stage IDs must be coherent with the attempted dispatch and may not be mixed with a legacy prefix', () => {
    const hand = { operation: 'validate_handoff', route_id: 'SUPPORT_NOTEBOOK', delivery_mode: 'CHAT' };
    const first = { ...hand, handoff: handoff('CLASSIFY_INTENT', { request: secret }), accepted_stage_ids: [] };
    const next = { ...hand, handoff: handoff('REFINE_PROMPT', { objective: secret }), accepted_stage_ids: ['routing'] };
    assert.equal(checkWorkflow({ ...first, stage_id: 'routing' }), 'HANDOFF');
    assert.equal(checkWorkflow({ ...next, stage_id: 'preparation' }), 'HANDOFF');
    function wrongStage(input: object) {
        const result = workflowResult(input);
        assert.equal(checkWorkflow(input), 'INVALID_HANDOFF');
        assert.deepEqual(result, {
            decision: 'INVALID_HANDOFF',
            ...diagnostic('HANDOFF_STAGE'),
            field: 'stage_id',
            expected: 'stage_id é o ID textual da etapa esperada, exclusivo de validate_handoff.',
            next_step:
                'Remova stage_id nas demais operações. No fluxo durável siga resume_workflow sem reconstruir etapas.',
        });
        assert(!JSON.stringify(result).includes(secret));
    }
    for (const call of [first, next]) {
        wrongStage({ ...call, stage_id: 3 });
        wrongStage({ ...call, stage_id: 'other' });
        rejects({ ...call, accepted_stages: [] }, 'INVALID_TRANSITION', 'STAGES_ORDER');
        rejects({ ...call, accepted_stage_ids: ['routing', 0] }, 'INVALID_TRANSITION', 'STAGES_ORDER');
    }
    const transition = {
        ...hand,
        operation: 'evaluate_transition',
        accepted_stage_ids: ['routing', 'preparation', 'consultation'],
    };
    wrongStage({ ...transition, stage_id: 'consultation' });
    assert.equal(checkWorkflow(transition), 'AWAITING_USER_DECISION');
    assert.equal(checkWorkflow({ ...transition, review_decision: 'DELIVER' }), 'END');
});

test('a legacy executor list cannot serve as evidence of two distinct stages of the same task', (t) => {
    const route = registry.routes.SUPPORT_EXTERNAL!;
    const old = route.stages;
    registry.stages['second-discovery'] = { ...registry.stages.discovery!, id: 'second-discovery' };
    route.stages = ['discovery', 'second-discovery'];
    t.after(() => {
        route.stages = old;
        delete registry.stages['second-discovery'];
    });
    const op = { operation: 'evaluate_transition', route_id: 'SUPPORT_EXTERNAL', delivery_mode: 'CHAT' };
    rejects({ ...op, accepted_stages: ['agent-router', 'source-discovery'] }, 'INVALID_TRANSITION', 'STAGES_ORDER');
    const accepted_stage_ids = ['routing', 'discovery'];
    assert.equal(checkWorkflow({ ...op, accepted_stage_ids }), 'source-discovery');
    assert.equal(checkWorkflow({ ...op, accepted_stage_ids: [...accepted_stage_ids, 'second-discovery'] }), 'END');
    rejects({ ...op, accepted_stage_ids: ['routing', 'second-discovery'] }, 'INVALID_TRANSITION', 'STAGES_ORDER');
});

test('a new static domain requires an actual validator, an accepted outcome and a checkpoint for review', (t) => {
    const task = 'SYNTHETIC_REVIEW';
    tasks['synthetic-only'] = [task];
    taskContracts[task] = { tasks: [task], review: true };
    t.after(() => {
        delete tasks['synthetic-only'];
        delete taskContracts[task];
    });
    taskContracts[task].validateInput = (payload) => typeof payload.objective === 'string';
    rejects(received(task, { unrelated: secret }, { report: 'text' }), 'INVALID_RECEIPT', 'HANDOFF_PAYLOAD');
    const request = received(task, { objective: secret }, { report: 'text' });
    rejects(request, 'INVALID_RECEIPT', 'RECEIPT_RESULT');
    taskContracts[task].validateResult = (_input, result) => result.report === 'text';
    rejects(request, 'INVALID_RECEIPT', 'REVIEW_CHECKPOINT');
    rejects(
        received(task, { objective: secret }, { report: 'text' }, { outcome: 'pending' }),
        'INVALID_RECEIPT',
        'RECEIPT_OUTCOME',
    );
    assert.equal(
        checkWorkflow(received(task, { objective: secret }, { report: 'text', review: { checkpoint: hash } })),
        'AWAITING_USER_DECISION',
    );
    taskContracts[task].review = false;
    assert.equal(checkWorkflow(request), 'COMPLETE');
    assert.equal(
        checkWorkflow(received(task, { objective: secret }, { report: 'text' }, { outcome: 'partial' })),
        'CHECK_GAPS',
    );
});
