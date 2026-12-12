import { createInterface } from 'node:readline/promises';
import {
    BrowserFailure,
    parseBrowserHeadless,
    parseBrowserHistory,
    queryBrowserChat,
} from './consultation-browser-core.ts';
import { browserChat, browserPage, checkBrowserNotebook, openBrowser } from './consultation-browser-ui.ts';
import { isConsultationNotebookId, parseRequest } from './consultation-client.ts';
import path from 'node:path';
import { loadEnvFile } from '../src/infrastructure/config/environment.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import { CONSULTATION_MAX_TRANSPORT_BYTES } from './consultation-output.ts';

function record(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function reply(id: number, result: object): void {
    const line = JSON.stringify({ jsonrpc: '2.0', id, result });
    if (Buffer.byteLength(line) >= CONSULTATION_MAX_TRANSPORT_BYTES - 4096) {
        throw new BrowserFailure('browser_limit');
    }
    process.stdout.write(line + '\n');
}

/** A local stdio adapter only, not a public MCP server. The existing client owns cancellation and output bounds. */
async function serve(): Promise<void> {
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    let state: 'initialize' | 'notification' | 'query' = 'initialize';
    try {
        for await (const line of lines) {
            if (Buffer.byteLength(line) > 32768) throw new BrowserFailure('browser_ui');
            const message = record(JSON.parse(line));
            if (message?.jsonrpc !== '2.0') throw new BrowserFailure('browser_ui');
            if (state === 'initialize' && message.id === 1 && message.method === 'initialize') {
                reply(1, {
                    protocolVersion: '2025-11-25',
                    capabilities: { tools: {} },
                    serverInfo: { name: 'notebooklm-browser-local', version: '1.0.0' },
                });
                state = 'notification';
            } else if (state === 'notification' && message.method === 'notifications/initialized') {
                state = 'query';
            } else if (state === 'query' && message.id === 2 && message.method === 'tools/call') {
                const params = record(message.params);
                const args = record(params?.arguments);
                if (params?.name !== 'notebook_query' || args?.new_conversation !== true) {
                    throw new BrowserFailure('browser_ui');
                }
                const request = parseRequest({
                    notebookId: args.notebook_id,
                    question: args.query,
                    timeoutSeconds: args.timeout,
                });
                let context: Awaited<ReturnType<typeof openBrowser>> | undefined;
                try {
                    context = await openBrowser(parseBrowserHeadless(process.env.CONSULT_BROWSER_HEADLESS));
                    const page = await browserPage(context);
                    const history = parseBrowserHistory(process.env.CONSULT_BROWSER_HISTORY);
                    const result = await queryBrowserChat(
                        browserChat(page, request, history),
                        request.timeoutSeconds * 1000,
                    );
                    // Reply only after normal browser closure. The parent kills the process tree on uncertainty.
                    await context.close();
                    context = undefined;
                    reply(2, { structuredContent: result });
                } catch (error) {
                    if (context) await context.close().catch(() => undefined);
                    reply(2, {
                        structuredContent: {
                            status: 'error',
                            error_details: {
                                category: error instanceof BrowserFailure ? error.category : 'browser_ui',
                            },
                        },
                    });
                }
                return;
            } else {
                throw new BrowserFailure('browser_ui');
            }
        }
    } finally {
        lines.close();
    }
}

async function login(): Promise<void> {
    if (!process.stdin.isTTY) throw new BrowserFailure('browser_start');
    const context = await openBrowser(false);
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
        const page = await browserPage(context);
        await page.goto('https://notebook.google.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
        await terminal.question('Entre na conta Google autorizada no Chrome. Pressione Enter aqui para fechar. ');
    } finally {
        terminal.close();
        await context.close();
    }
}

async function check(): Promise<void> {
    loadEnvFile(path.join(projectRoot, '.env'));
    const notebookId = process.env.NOTEBOOK_ID;
    if (!isConsultationNotebookId(notebookId)) throw new BrowserFailure('browser_target');
    const headless = parseBrowserHeadless(process.env.CONSULT_BROWSER_HEADLESS);
    const history = parseBrowserHistory(process.env.CONSULT_BROWSER_HISTORY);
    const context = await openBrowser(headless);
    try {
        const result = await checkBrowserNotebook(await browserPage(context), notebookId, history);
        console.log(JSON.stringify({ headless, ...result }, null, 2));
        const historyReady =
            history === 'continue' ||
            (result.prior_user_turns === 0 && result.prior_answers === 0) ||
            result.fresh_chat_control ||
            result.history_control;
        if (
            !result.composer_idle ||
            !result.selected_sources ||
            !result.history_stable ||
            result.draft_present ||
            !historyReady ||
            (result.previous_answer !== null && !result.previous_answer.complete)
        ) {
            process.exitCode = 1;
        }
    } finally {
        await context.close();
    }
}

const command = process.argv[2];
const operation = command === 'serve' ? serve : command === 'login' ? login : command === 'check' ? check : undefined;
if (!operation || process.argv.length !== 3) {
    process.stderr.write('Use login/check (operador) ou serve (helper interno).\n');
    process.exitCode = 1;
} else {
    operation().catch((error: unknown) => {
        const code = error instanceof BrowserFailure ? error.category : 'browser_ui';
        process.stderr.write('Falha no adaptador local NotebookLM Browser: ' + code + '. Confira o guia.\n');
        process.exitCode = 1;
    });
}
