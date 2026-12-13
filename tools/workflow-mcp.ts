import { pathToFileURL } from 'node:url';
import { isRecord } from '../src/shared/validation.ts';
import { consultationInput, validHandoff, digestPattern } from './agent-communication.ts';
import { assessReturnMessage } from './compare-agent-evals.ts';
import { workflow, authorizedPreview, validRepositories, verifiedTests } from './workflow-rules.ts';

const operations = ['validate_route', 'validate_handoff', 'validate_receipt', 'evaluate_transition'];
const tool = {
    name: 'check_workflow',
    description:
        'Confere rota, próximo despacho ou retorno de uma etapa. Não concede autorização. Use somente projeções sanitizadas.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: {
        type: 'object',
        required: ['operation'],
        additionalProperties: false,
        properties: {
            operation: { type: 'string', enum: operations },
            route_id: { type: 'string' },
            delivery_mode: { type: 'string' },
            handoff: { type: 'object' },
            message: { type: 'string' },
            selected_agent: { type: 'string' },
            summary_redundant: { type: 'boolean' },
            accepted_stages: { type: 'array', items: { type: 'string' } },
            review_decision: { type: 'string', enum: ['VALIDATE', 'DELIVER'] },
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

function workflowResult(input: unknown) {
    if (isRecord(input) && input.operation === 'validate_receipt') return assessReturnMessage(input);
    return { decision: checkStep(input) };
}

function checkStep(input: unknown) {
    if (!isRecord(input)) return 'INVALID_INPUT';
    const { operation, route_id, delivery_mode, handoff: h, accepted_stages: done } = input;
    if (operation === 'validate_handoff' && validHandoff(h) && h.to === 'agent-router')
        return done === undefined || (Array.isArray(done) && !done.length) ? 'HANDOFF' : 'INVALID_TRANSITION';
    const choice = workflow(route_id, delivery_mode);
    if (!choice) return 'INVALID_ROUTE';
    if (operation === 'validate_route') return 'ROUTE';
    if (operation !== 'evaluate_transition' && operation !== 'validate_handoff') return 'INVALID_INPUT';
    if (!Array.isArray(done) || !done.length) return 'INVALID_TRANSITION';
    const stages = choice.stages;
    const consult = stages.includes('notebooklm-consultant');
    if (consult && done.length >= stages.length) {
        if (!stages.every((agent, i) => agent === done[i])) return 'INVALID_TRANSITION';
        if (!input.review_decision)
            return done.length === stages.length ? 'AWAITING_USER_DECISION' : 'INVALID_TRANSITION';
        if (input.review_decision === 'VALIDATE' && choice.after_review.includes('lt-code-validator'))
            stages.push('lt-code-validator');
        else if (
            input.review_decision === 'DELIVER' &&
            (!choice.after_review.includes('lt-code-validator') || done[stages.length] === 'lt-code-validator')
        )
            stages.push(...choice.after_review);
        else return 'INVALID_TRANSITION';
    }
    if (done.length > stages.length || !done.every((agent: unknown, i: number) => agent === stages[i]))
        return 'INVALID_TRANSITION';
    const next = stages[done.length];
    if (operation === 'evaluate_transition') return next ?? 'END';
    if (!validHandoff(h) || h.to !== next || !taskMatches(h.to, h.task, route_id)) return 'INVALID_HANDOFF';
    const p = h.payload;
    if (
        (h.to === 'code-implementer' || h.to === 'code-reviewer') &&
        h.task !== 'RECONCILE_PR' &&
        p.baseline_status === 'REVALIDATION_REQUIRED'
    )
        return 'STOP';
    if (
        ('workflow' in p && p.workflow !== choice.workflow) ||
        ('route_id' in p && p.route_id !== route_id) ||
        ('delivery_mode' in p && p.delivery_mode !== delivery_mode)
    )
        return 'INVALID_HANDOFF';
    if (
        h.task === 'DISCOVER' &&
        (p.attachment_inventory !== true ||
            p.workflow !== choice.workflow ||
            typeof p.issue_key !== 'string' ||
            !Array.isArray(p.sources) ||
            !p.sources.some((e: unknown) => isRecord(e) && e.type === 'JIRA' && e.reference === p.issue_key))
    )
        return 'INVALID_HANDOFF';
    if (h.to === 'jira-publisher' && delivery_mode !== 'JIRA_' + String(p.operation)) return 'INVALID_HANDOFF';
    if (h.task === 'VALIDATE_CODE' && (route_id === 'IMPLEMENTATION') !== (p.intent === 'IMPLEMENT'))
        return 'INVALID_HANDOFF';
    if (
        (h.to === 'code-reviewer' || h.to === 'code-implementer') &&
        (typeof p.plan_sha256 !== 'string' ||
            !digestPattern.test(p.plan_sha256) ||
            (h.task !== 'IMPLEMENT' &&
                (typeof p.revision_sha256 !== 'string' || !digestPattern.test(p.revision_sha256))))
    )
        return 'INVALID_HANDOFF';
    if ((h.task === 'PUBLISH_PR' || h.task === 'RECONCILE_PR') && !validRepositories(p.repositories))
        return 'INVALID_HANDOFF';
    if (h.task === 'REVIEW_IMPLEMENTATION' && !verifiedTests(p, true)) return 'INVALID_HANDOFF';
    if (h.to === 'notebooklm-consultant' && !consultationInput(h)) return 'INVALID_HANDOFF';
    if (h.task === 'APPLY' && !authorizedPreview(p)) return 'INVALID_HANDOFF';
    if (
        h.task === 'PUBLISH_PR' &&
        (p.pr_authorized !== true || !p.revision_sha256 || p.revision_sha256 !== p.reviewed_revision)
    )
        return 'INVALID_HANDOFF';
    if (
        (h.task === 'IMPLEMENT' || h.task === 'FIX_IMPLEMENTATION') &&
        (p.implementation_authorized !== true || p.unchanged !== true)
    )
        return 'INVALID_HANDOFF';
    return 'HANDOFF';
}

const protocolVersion = '2025-06-18';
function respond(line: string) {
    let id: unknown = null;
    const error = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
    try {
        const req: unknown = JSON.parse(line);
        if (!isRecord(req) || req.jsonrpc !== '2.0' || typeof req.method !== 'string')
            return error(-32600, 'Invalid Request');
        if (!('id' in req)) return;
        if (typeof req.id !== 'string' && !Number.isSafeInteger(req.id)) return error(-32600, 'Invalid Request');
        id = req.id;
        const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result });
        switch (req.method) {
            case 'initialize':
                return ok({
                    protocolVersion,
                    capabilities: { tools: {} },
                    serverInfo: { name: 'workflow-contract', version: '1.0.0' },
                });
            case 'ping':
                return ok({});
            case 'tools/list':
                return ok({ tools: [tool] });
            case 'tools/call': {
                if (!isRecord(req.params) || req.params.name !== tool.name || !isRecord(req.params.arguments))
                    return error(-32602, 'Invalid params');
                const result = workflowResult(req.params.arguments);
                const content = [{ type: 'text', text: result.decision }];
                if ('route' in result && result.route)
                    content.push({ type: 'text', text: JSON.stringify(result.route) });
                if ('projection' in result && result.projection)
                    content.push({ type: 'text', text: JSON.stringify({ projection: result.projection }) });
                if ('field' in result && result.field)
                    content.push({
                        type: 'text',
                        text: JSON.stringify({
                            field: result.field,
                            ...('next_task' in result ? { next_task: result.next_task } : {}),
                        }),
                    });
                return ok({ content, isError: result.decision.startsWith('INVALID_') });
            }
            default:
                return error(-32601, 'Method not found');
        }
    } catch {
        return error(id === null ? -32700 : -32603, id === null ? 'Parse error' : 'Internal error');
    }
}

async function serve() {
    let line = '',
        oversized = false;
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin as AsyncIterable<string>) {
        const parts = chunk.split('\n');
        for (const [i, part] of parts.entries()) {
            if (!oversized) line += part;
            if (Buffer.byteLength(line) > 256 * 1024) oversized = true;
            if (i === parts.length - 1) break;
            const answer = respond(oversized ? '' : line);
            if (answer) process.stdout.write(JSON.stringify(answer) + '\n');
            oversized = false;
            line = '';
        }
    }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await serve();
