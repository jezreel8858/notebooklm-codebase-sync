import path from 'node:path';
import { commandEnvironment } from '../src/infrastructure/runtime/runtime.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import { isRecord } from '../src/shared/validation.ts';
import { browserSettings } from './consultation-browser-settings.ts';
import {
    blocked,
    browserErrors,
    normalizeReply,
    type ConsultationRequest,
    type ConsultationResult,
} from './consultation-client.ts';
import { CONSULTATION_MAX_TRANSPORT_BYTES } from './consultation-output.ts';
import { PreparationError, runtimeDirectory } from './consultation-paths.ts';
import { consultationTargetPolicy } from './consultation-preparation.ts';
import { isolated } from './evidence-sources.ts';
import { hasSourceOwner } from './evidence-storage.ts';

const server = 'notebooklm-browser-mcp-cli';
const version = '0.1.1';

function protocolError() {
    return new PreparationError('MCP_PROTOCOL', 'Retorno incompatível do MCP. Preserve a reserva.', {
        phase: 'normalization',
        submission: 'reply_received',
    });
}

/** One stdio server, one authorized target, one tool call. Never retry an uncertain submission. */
async function invoke(notebookId: string, signal: AbortSignal, request?: ConsultationRequest) {
    const policy = consultationTargetPolicy(process.env);
    if (!policy.allowedNotebookIds.includes(notebookId))
        throw new PreparationError('NOTEBOOK_NOT_ALLOWED', 'Confira NOTEBOOK_ID e CONSULT_ALLOWED_NOTEBOOK_IDS.');
    if (
        isolated(notebookId, process.env) ||
        (request && hasSourceOwner(path.join(projectRoot, '.pipeline-runtime', 'consultations'), notebookId))
    )
        throw new PreparationError('EVIDENCE_SESSION', 'Destino reservado para fontes de investigação.');
    if (request?.sourcePlan)
        throw new PreparationError('INVALID_REQUEST', 'Seleção de fontes exige uma preparação vinculada.');

    const { history } = browserSettings(process.env, 'manual');
    const home = runtimeDirectory(projectRoot, ['.pipeline-runtime', 'notebooklm-browser'], true);
    const env = commandEnvironment('browser', { NOTEBOOKLM_BROWSER_IDS: notebookId, NOTEBOOKLM_BROWSER_HOME: home });
    let queryDispatched = false;
    try {
        signal.throwIfAborted();
        // Keep SDK loading and process startup out of prepared consultations and the offline pipeline.
        const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
        const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
        const client = new Client({ name: 'notebooklm-codebase-sync-manual', version: '1.0.0' });
        const transport = new StdioClientTransport({
            command: process.execPath,
            args: [path.join(projectRoot, 'node_modules', server, 'dist', 'mcp.js')],
            cwd: projectRoot,
            env: env as Record<string, string>,
            stderr: 'ignore',
        });
        try {
            await client.connect(transport, { signal, timeout: 15000 });
            const info = client.getServerVersion();
            if (info?.name !== server || info.version !== version)
                throw new PreparationError(
                    'MCP_VERSION',
                    'Servidor MCP incompatível. Confira a instalação com npm ci.',
                );
            signal.throwIfAborted();
            queryDispatched = !!request;
            const response = await client.callTool(
                request
                    ? {
                          name: 'notebook_query',
                          arguments: {
                              notebookId,
                              history,
                              question: request.question,
                              timeoutSeconds: request.timeoutSeconds,
                              webSearch: false,
                              googleDrive: false,
                          },
                      }
                    : { name: 'notebook_check', arguments: { notebookId, history } },
                undefined,
                { signal, timeout: request ? request.timeoutSeconds * 1000 + 30000 : 90000 },
            );
            const body = response.structuredContent;
            if (
                !isRecord(body) ||
                (body.status === 'error') !== !!response.isError ||
                (body.notebookId !== notebookId && !(response.isError && body.notebookId === undefined))
            )
                throw protocolError();
            if (Buffer.byteLength(JSON.stringify(body)) > CONSULTATION_MAX_TRANSPORT_BYTES)
                throw new PreparationError('OUTPUT_LIMIT', 'Retorno do MCP acima de 8 MiB.', {
                    phase: 'normalization',
                    submission: 'reply_received',
                });
            return body;
        } finally {
            await client.close();
        }
    } catch (error) {
        if (error instanceof PreparationError) throw error;
        const code = signal.aborted ? 'CANCELLED' : queryDispatched ? 'MCP_TRANSPORT' : 'MCP_START';
        throw new PreparationError(
            code,
            queryDispatched
                ? 'Consulta MCP interrompida. Confira o histórico e preserve a reserva.'
                : 'MCP indisponível. Confira npm ci, o perfil do Chrome e o servidor local.',
            {
                phase: queryDispatched ? 'query' : 'initialize',
                submission: queryDispatched ? 'unknown' : 'not_sent',
            },
        );
    }
}

export async function queryManualMcp(
    request: ConsultationRequest,
    signal: AbortSignal,
    sanitize: (text: string) => string,
): Promise<ConsultationResult> {
    try {
        const notebookId = request.notebookId.toLowerCase();
        const body = await invoke(notebookId, signal, request);
        if (body.status !== 'error') {
            const capture = body.browser_capture;
            if (
                body.status !== 'success' ||
                !isRecord(capture) ||
                !isRecord(capture.history) ||
                capture.history.policy !== 'continue' ||
                capture.history.cleared === true ||
                !isRecord(capture.external_sources) ||
                capture.external_sources.state !== 'verified' ||
                capture.external_sources.web_search !== false ||
                capture.external_sources.google_drive !== false
            )
                throw protocolError();
        }
        return normalizeReply(body, notebookId, sanitize);
    } catch (error) {
        if (error instanceof PreparationError) return blocked(error.code, error.message, error.diagnostic);
        return blocked('MCP_FAILURE', 'Falha local no MCP. Preserve a reserva.', {
            phase: 'local',
            submission: 'unknown',
        });
    }
}

/** Project only diagnostic fields. Never emit the MCP text envelope or notebook content. */
export async function checkManualMcp(notebookId: string) {
    const body = await invoke(notebookId, AbortSignal.timeout(110000));
    const failure =
        body.status === 'error'
            ? typeof body.category === 'string' && Object.hasOwn(browserErrors, body.category)
                ? body.category
                : 'browser_ui'
            : undefined;
    const base = { provider: 'mcp', headless: true, history_policy: 'continue', query_submitted: false, failure };
    const state = body.observation;
    if (failure && !state && body.before_submit === true) return base;
    if (
        (!failure && body.status !== 'ready') ||
        body.query_submitted !== false ||
        !isRecord(state) ||
        state.notebook_target_verified !== true ||
        state.history_policy !== 'continue'
    )
        throw protocolError();
    const selection = state.source_selection;
    return {
        ...base,
        notebook_target_verified: true,
        prior_user_turns: state.prior_user_turns,
        prior_answers: state.prior_answers,
        history_stable: state.history_stable,
        draft_present: state.draft_present,
        chat_layout_known: state.chat_layout_known,
        composer_idle: state.composer_idle,
        selected_sources: state.selected_sources,
        source_selection: isRecord(selection) ? { reason: selection.reason } : null,
    };
}
