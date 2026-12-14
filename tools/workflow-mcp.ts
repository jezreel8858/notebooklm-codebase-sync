import { pathToFileURL } from 'node:url';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import { historyTools } from './workflow-history.ts';
import { lifecycleAction, lifecycleTools } from './workflow-lifecycle.ts';
import { workflowContractRevision } from './workflow-contract-version.ts';
import { isRecord } from '../src/shared/validation.ts';
import { diagnostic, problem, type Problem } from './workflow-diagnostics.ts';
import { consultationProblem, handoffProblem, validHandoff, digestPattern } from './agent-communication.ts';
import { assessReturnMessage } from './compare-agent-evals.ts';
import { jiraKey } from './evidence-jira.ts';
import { workflow, routeProblem, previewProblem, validRepositories, verifiedTests } from './workflow-rules.ts';

const operations = ['validate_route', 'validate_handoff', 'validate_receipt', 'evaluate_transition'];
const reviewDecisions = ['VALIDATE', 'DELIVER'];
const tool = {
    name: 'check_workflow',
    description:
        'Confere rota, despacho, transição ou recibo sanitizado. Em rejeição, leia o diagnóstico v1 (code, field, expected, owner, action, next_step). Não concede autorização.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
        type: 'object',
        required: ['operation'],
        additionalProperties: false,
        properties: {
            operation: { type: 'string', enum: operations },
            route_id: { type: 'string' },
            delivery_mode: { type: 'string' },
            handoff: {
                type: 'object',
                description:
                    'Obrigatório em validate_handoff e validate_receipt. Objeto original com id, from, to, task e payload, sem outro nível handoff.',
            },
            message: { type: 'string' },
            selected_agent: { type: 'string' },
            summary_redundant: { type: 'boolean' },
            accepted_stages: { type: 'array', items: { type: 'string' } },
            review_decision: { type: 'string', enum: reviewDecisions },
        },
    },
};

function taskMatches(agent: unknown, task: unknown, route: unknown) {
    switch (agent) {
        case 'prompt-engineer':
            return route === 'NOTEBOOK_CATALOG' ? task === 'SELECT_CONTEXT' : task !== 'SELECT_CONTEXT';
        case 'code-implementer':
            return route === 'PULL_REQUEST'
                ? task === 'PUBLISH_PR' || task === 'RECONCILE_PR'
                : route === 'IMPLEMENTATION_FIX'
                  ? task === 'FIX_IMPLEMENTATION'
                  : task === 'IMPLEMENT';
        default:
            return true;
    }
}

// The accepted prefix is supplied by the host, never by a receipt. No state is persisted here.
export function checkWorkflow(input: unknown) {
    return workflowResult(input).decision;
}

export function workflowResult(input: unknown, onChecked?: (receipt: Record<string, unknown>) => void) {
    const result = evaluate(input, onChecked);
    if (typeof result === 'string') return { decision: result };
    if ('code' in result && result.code) return { ...result, ...diagnostic(result.code) };
    return result;
}

const invalidHandoff = (code: Problem) => problem('INVALID_HANDOFF', code);
const transition = (code: Problem) => problem('INVALID_TRANSITION', code);

// Some stdio clients call the tool without checking its advertised schema.
function evaluate(input: unknown, onChecked?: (receipt: Record<string, unknown>) => void) {
    if (!isRecord(input) || Object.keys(input).some((k) => !Object.hasOwn(tool.inputSchema.properties, k)))
        return problem('INVALID_INPUT', 'INPUT_SHAPE');
    const { operation, route_id, delivery_mode, handoff: h, accepted_stages: done } = input;
    if (typeof operation !== 'string' || !operations.includes(operation))
        return problem('INVALID_INPUT', 'OPERATION_UNKNOWN');
    if ('summary_redundant' in input && typeof input.summary_redundant !== 'boolean')
        return problem('INVALID_INPUT', 'SUMMARY_REDUNDANT');
    if ('accepted_stages' in input && (!Array.isArray(done) || !done.every((s) => typeof s === 'string')))
        return transition('STAGES_ORDER');
    if (
        'review_decision' in input &&
        (typeof input.review_decision !== 'string' || !reviewDecisions.includes(input.review_decision))
    )
        return transition('REVIEW_DECISION');
    if ('route_id' in input && typeof route_id !== 'string') return problem('INVALID_ROUTE', 'ROUTE_UNKNOWN');
    if ('delivery_mode' in input && typeof delivery_mode !== 'string')
        return problem('INVALID_ROUTE', 'DELIVERY_UNKNOWN');
    if (operation === 'validate_receipt') return assessReturnMessage(input, onChecked);
    if ('handoff' in input && !isRecord(h)) return invalidHandoff('HANDOFF_SHAPE');
    if ('selected_agent' in input && typeof input.selected_agent !== 'string')
        return problem('INVALID_INPUT', 'SELECTED_AGENT');
    if ('message' in input && typeof input.message !== 'string') return problem('INVALID_INPUT', 'MESSAGE_REQUIRED');
    if (operation === 'validate_handoff' && isRecord(h) && h.to === 'agent-router') {
        const issue = handoffProblem(h);
        if (issue) return invalidHandoff(issue);
        return done === undefined || (Array.isArray(done) && !done.length)
            ? 'HANDOFF'
            : transition('STAGES_BEFORE_ROUTER');
    }
    const choice = workflow(route_id, delivery_mode);
    if (!choice) return problem('INVALID_ROUTE', routeProblem(route_id, delivery_mode) ?? 'ROUTE_UNKNOWN');
    if (operation === 'validate_route') return 'ROUTE';
    if (!Array.isArray(done) || !done.length) return transition('STAGES_REQUIRED');
    const stages = choice.stages;
    if (stages.includes('notebooklm-consultant') && done.length >= stages.length) {
        if (!stages.every((agent, i) => agent === done[i])) return transition('STAGES_ORDER');
        if (!input.review_decision)
            return done.length === stages.length ? 'AWAITING_USER_DECISION' : transition('REVIEW_DECISION');
        if (input.review_decision === 'VALIDATE' && choice.after_review.includes('lt-code-validator'))
            stages.push('lt-code-validator');
        else if (input.review_decision === 'DELIVER') {
            if (choice.after_review.includes('lt-code-validator') && done[stages.length] !== 'lt-code-validator')
                return transition('REVIEW_PREREQUISITE');
            stages.push(...choice.after_review);
        } else return transition('REVIEW_DECISION');
    }
    if (done.length > stages.length || !done.every((agent: unknown, i: number) => agent === stages[i]))
        return transition('STAGES_ORDER');
    const next = stages[done.length];
    if (operation === 'evaluate_transition') return next ?? 'END';
    if (!validHandoff(h)) return invalidHandoff(handoffProblem(h) ?? 'HANDOFF_SHAPE');
    if (!next) return invalidHandoff('STAGES_FINISHED');
    if (h.to !== next) return invalidHandoff('HANDOFF_STAGE');
    if (!taskMatches(h.to, h.task, route_id)) return invalidHandoff('HANDOFF_TASK');
    const p = h.payload;
    const codeAgent = h.to === 'code-implementer' || h.to === 'code-reviewer';
    if (codeAgent && h.task !== 'RECONCILE_PR' && p.baseline_status === 'REVALIDATION_REQUIRED')
        return problem('STOP', 'BASELINE_STALE');
    if (('workflow' in p || h.task === 'DISCOVER') && p.workflow !== choice.workflow)
        return invalidHandoff('HANDOFF_WORKFLOW');
    if ('route_id' in p && p.route_id !== route_id) return invalidHandoff('HANDOFF_ROUTE');
    if ('delivery_mode' in p && p.delivery_mode !== delivery_mode) return invalidHandoff('HANDOFF_DELIVERY');
    if (h.task === 'DISCOVER') {
        if (p.attachment_inventory !== true) return invalidHandoff('HANDOFF_INVENTORY');
        if (typeof p.issue_key !== 'string' || !jiraKey.test(p.issue_key)) return invalidHandoff('HANDOFF_KEY');
        if (
            !Array.isArray(p.sources) ||
            !p.sources.some((e: unknown) => isRecord(e) && e.type === 'JIRA' && e.reference === p.issue_key)
        )
            return invalidHandoff('HANDOFF_SOURCES');
    }
    if (h.to === 'jira-publisher' && (typeof p.operation !== 'string' || delivery_mode !== 'JIRA_' + p.operation))
        return invalidHandoff('HANDOFF_OPERATION');
    if (h.task === 'VALIDATE_CODE' && (route_id === 'IMPLEMENTATION') !== (p.intent === 'IMPLEMENT'))
        return invalidHandoff('HANDOFF_INTENT');
    if (codeAgent) {
        if (typeof p.plan_sha256 !== 'string' || !digestPattern.test(p.plan_sha256))
            return invalidHandoff('HANDOFF_PLAN');
        if (h.task !== 'IMPLEMENT' && (typeof p.revision_sha256 !== 'string' || !digestPattern.test(p.revision_sha256)))
            return invalidHandoff('HANDOFF_REVISION');
    }
    if (
        (h.task === 'PUBLISH_PR' || h.task === 'RECONCILE_PR' || h.task === 'REVIEW_IMPLEMENTATION') &&
        !validRepositories(p.repositories)
    )
        return invalidHandoff('HANDOFF_REPOS');
    if (h.task === 'REVIEW_IMPLEMENTATION') {
        if (p.tests_passed !== true) return invalidHandoff('HANDOFF_PASSED');
        if (!verifiedTests(p, true)) return invalidHandoff('HANDOFF_TESTS');
    }
    const issue =
        h.to === 'notebooklm-consultant' ? consultationProblem(h) : h.task === 'APPLY' ? previewProblem(p) : undefined;
    if (issue) return invalidHandoff(issue);
    if (h.task === 'PUBLISH_PR') {
        if (p.pr_authorized !== true) return invalidHandoff('PR_AUTHORIZATION');
        if (p.revision_sha256 !== p.reviewed_revision) return invalidHandoff('HANDOFF_REVIEWED');
    }
    if (h.task === 'IMPLEMENT' || h.task === 'FIX_IMPLEMENTATION') {
        if (p.implementation_authorized !== true) return invalidHandoff('IMPLEMENT_AUTHORIZATION');
        if (p.unchanged !== true) return invalidHandoff('HANDOFF_UNCHANGED');
    }
    return 'HANDOFF';
}

const protocolVersion = '2025-06-18';
// A new ESM graph is essential: changing the recorded hash alone would keep the
// old validators and cached catalog. Forward only an unprocessed frame, once,
// before opening a transaction. A lost reply is never a reason to run it again.
function reload(line: string, id: unknown, root: string, enabled: boolean, digest: string) {
    const child = childProcess.spawnSync(
        process.execPath,
        [import.meta.filename, '--pinned', digest, String(enabled), root],
        {
            input: line + '\n',
            encoding: 'utf8',
            windowsHide: true,
            timeout: 15000,
            maxBuffer: 2 * 1024 * 1024,
        },
    );
    if (child.status !== 0) return;
    try {
        const reply: unknown = JSON.parse(child.stdout);
        if (isRecord(reply) && reply.id === id && reply.jsonrpc === '2.0' && isRecord(reply.result))
            return { jsonrpc: '2.0', id, result: reply.result };
    } catch {
        // No stderr, parser errors or raw data from a partially updated checkout.
    }
    return undefined;
}

function respond(line: string, oversized: boolean, root: string, enabled: boolean, pin?: string) {
    let id: unknown = null;
    const error = (code: number, message: string, reason: Problem) => ({
        jsonrpc: '2.0',
        id,
        error: { code, message, data: diagnostic(reason) },
    });
    if (oversized) return error(-32600, 'Invalid Request', 'RPC_SIZE');
    let parsed = false;
    try {
        const req: unknown = JSON.parse(line);
        parsed = true;
        if (!isRecord(req) || req.jsonrpc !== '2.0' || typeof req.method !== 'string')
            return error(-32600, 'Invalid Request', 'RPC_REQUEST');
        if (!('id' in req)) return;
        if (typeof req.id !== 'string' && !Number.isSafeInteger(req.id))
            return error(-32600, 'Invalid Request', 'RPC_REQUEST');
        id = req.id;
        const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result });
        switch (req.method) {
            case 'initialize':
                return ok({
                    protocolVersion,
                    capabilities: { tools: {} },
                    serverInfo: { name: 'workflow-contract', version: '2.0.0' },
                });
            case 'ping':
                return ok({});
            case 'tools/list':
                return ok({ tools: enabled ? [tool, ...historyTools, ...lifecycleTools] : [tool] });
            case 'tools/call': {
                if (!isRecord(req.params) || !isRecord(req.params.arguments))
                    return error(-32602, 'Invalid params', 'RPC_PARAMS');
                const { name, arguments: args } = req.params;
                if (
                    typeof name !== 'string' ||
                    (name !== tool.name &&
                        !(enabled && [...historyTools, ...lifecycleTools].some((t) => t.name === name)))
                )
                    return error(-32602, 'Invalid params', 'RPC_PARAMS');
                const durableReply = (result: Record<string, unknown>) => {
                    const { decision, ...detail } = result;
                    return ok({
                        content: [
                            { type: 'text', text: String(decision) },
                            { type: 'text', text: JSON.stringify(detail) },
                        ],
                        structuredContent: result,
                        isError: String(decision).startsWith('INVALID_'),
                    });
                };
                const unavailable = (workflow_error: string) =>
                    name === tool.name
                        ? error(-32603, 'Internal error', 'INTERNAL_FAILURE')
                        : durableReply({
                              decision: 'INVALID_WORKFLOW',
                              workflow_error,
                              can_dispatch: false,
                              next_step:
                                  'Confira a atualização e reinicie workflow-contract. Para start, preserve start_key e payload. Para fluxo existente, confira resume_workflow antes de avançar.',
                          });
                const { loaded, current } = workflowContractRevision();
                if (!loaded || !current) return unavailable('WORKFLOW_CONTRACT_UNAVAILABLE');
                if (pin && (pin !== loaded || pin !== current)) return unavailable('WORKFLOW_RELOAD_FAILED');
                if (current !== loaded)
                    return (
                        reload(JSON.stringify(req), id, root, enabled, current) ?? unavailable('WORKFLOW_RELOAD_FAILED')
                    );
                if (name !== tool.name) return durableReply(lifecycleAction(root, name, args, workflowResult));
                const result = workflowResult(args);
                const content = [{ type: 'text', text: result.decision }];
                if ('route' in result && result.route)
                    content.push({ type: 'text', text: JSON.stringify(result.route) });
                if ('projection' in result && result.projection)
                    content.push({ type: 'text', text: JSON.stringify({ projection: result.projection }) });
                if ('code' in result && result.code) {
                    const { decision: _, ...detail } = result;
                    content.push({ type: 'text', text: JSON.stringify(detail) });
                }
                // Durable replies (including history errors) already returned above.
                // Only a router handoff bootstraps the legacy history envelope here.
                const history =
                    enabled &&
                    result.decision === 'HANDOFF' &&
                    isRecord(args.handoff) &&
                    args.handoff.to === 'agent-router'
                        ? { workflow_id: randomUUID(), revision: 0 }
                        : undefined;
                if (history) content.push({ type: 'text', text: JSON.stringify({ history }) });
                return ok({
                    content,
                    structuredContent: history ? { ...result, history } : result,
                    isError: result.decision.startsWith('INVALID_'),
                });
            }
            default:
                return error(-32601, 'Method not found', 'RPC_METHOD');
        }
    } catch {
        return parsed ? error(-32603, 'Internal error', 'INTERNAL_FAILURE') : error(-32700, 'Parse error', 'RPC_PARSE');
    }
}

export function workflowServer(root: string) {
    const enabled = withWorkflowDb(root, () => true) === true;
    return (line: string, oversized = false) => respond(line, oversized, root, enabled);
}

async function serve() {
    const [, , mode, pin, enabled, root] = process.argv;
    // Keep the capabilities negotiated with the host even across a storage migration.
    const handle =
        mode === '--pinned'
            ? (line: string, oversized: boolean) => respond(line, oversized, root!, enabled === 'true', pin)
            : workflowServer(projectRoot);
    let line = '',
        oversized = false;
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin as AsyncIterable<string>) {
        const parts = chunk.split('\n');
        for (const [i, part] of parts.entries()) {
            if (!oversized) line += part;
            if (Buffer.byteLength(line) > 256 * 1024) oversized = true;
            if (i === parts.length - 1) break;
            const answer = handle(line, oversized);
            if (answer) process.stdout.write(JSON.stringify(answer) + '\n');
            oversized = false;
            line = '';
        }
    }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await serve();
