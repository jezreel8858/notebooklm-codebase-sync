import { pathToFileURL } from 'node:url';
import childProcess from 'node:child_process';
import { limits as evidenceLimits } from '../src/application/local/retrieval.ts';
import { policy } from './local-contract.ts';
import { randomUUID } from 'node:crypto';
import { withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import { historyTools } from './workflow-history.ts';
import { lifecycleAction, lifecycleTools } from './workflow-lifecycle.ts';
import { workflowContractRevision } from './workflow-contract-version.ts';
import { isRecord } from '../src/shared/validation.ts';
import { diagnostic, type Problem } from './workflow-diagnostics.ts';
import { tool, workflowResult } from './workflow-check.ts';
export { checkWorkflow, workflowResult } from './workflow-check.ts';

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
                // Reserve room for the JSON-RPC envelope before recording any evidence delivery.
                const focal = name === 'read_local_evidence' || name === 'search_local_evidence';
                if (focal && Buffer.byteLength(JSON.stringify(id)) > 128) {
                    id = null;
                    return error(-32600, 'Evidence request ID exceeds 128 bytes', 'RPC_SIZE');
                }
                const durableReply = (result: Record<string, unknown>) => {
                    const { decision, ...detail } = result;
                    // Avoid duplicating large evidence in both MCP representations.
                    const duplicate =
                        !focal ||
                        Buffer.byteLength(JSON.stringify([result, JSON.stringify(detail)])) <=
                            evidenceLimits.bytes - 320;
                    return ok({
                        content: [
                            { type: 'text', text: String(decision) },
                            ...(duplicate ? [{ type: 'text', text: JSON.stringify(detail) }] : []),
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
                if (name !== tool.name) return durableReply(lifecycleAction(root, name, args, workflowResult, current));
                if (
                    !enabled &&
                    args.operation === 'validate_handoff' &&
                    isRecord(args.handoff) &&
                    args.handoff.task === 'CLASSIFY_INTENT' &&
                    policy(root).provider !== 'notebooklm'
                )
                    return durableReply({
                        decision: 'INVALID_WORKFLOW',
                        workflow_error: 'WORKFLOW_STORAGE_REQUIRED',
                        can_dispatch: false,
                    });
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
                    args.handoff.task === 'CLASSIFY_INTENT'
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
