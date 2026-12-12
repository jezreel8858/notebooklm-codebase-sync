import { createInterface } from 'node:readline/promises';
import { BrowserFailure, queryBrowserChat } from './consultation-browser-core.ts';
import { browserChat, browserPage, openBrowser } from './consultation-browser-ui.ts';
import { parseRequest } from './consultation-client.ts';
import { CONSULTATION_MAX_TRANSPORT_BYTES } from './consultation-output.ts';

function record(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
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
                    context = await openBrowser();
                    const page = await browserPage(context);
                    const result = await queryBrowserChat(browserChat(page, request), request.timeoutSeconds * 1000);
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
    const context = await openBrowser();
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

const command = process.argv[2];
const operation = command === 'serve' ? serve : command === 'login' ? login : undefined;
if (!operation || process.argv.length !== 3) {
    process.stderr.write('Use login (operador) ou serve (helper interno).\n');
    process.exitCode = 1;
} else {
    operation().catch(() => {
        process.stderr.write('Falha no adaptador local NotebookLM Browser. Confira o guia; não reenvie.\n');
        process.exitCode = 1;
    });
}
