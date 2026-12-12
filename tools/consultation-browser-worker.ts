import { createInterface } from 'node:readline/promises';
import { evidenceClient } from './evidence-sources.ts';
import { fingerprint } from './consultation-selection.ts';
import { createHash } from 'node:crypto';
import { readLocalBytes } from './consultation-journal.ts';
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
import { parsePreparedArguments } from './consultation-arguments.ts';
import {
    consultationTargetPolicy,
    consultationsDirectory,
    isPreparedId,
    loadPreparedConsultation,
    readPreparedResult,
    validatePreparedReference,
} from './consultation-preparation.ts';

function record(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function reply(result: object): void {
    const line = JSON.stringify(result);
    if (Buffer.byteLength(line) >= CONSULTATION_MAX_TRANSPORT_BYTES - 4096) {
        throw new BrowserFailure('browser_limit');
    }
    process.stdout.write(line + '\n');
}

/** Read a single request from the terminal helper and reply after closing Chrome. */
async function serve(): Promise<void> {
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    try {
        for await (const line of lines) {
            if (Buffer.byteLength(line) > 1024 * 1024) throw new BrowserFailure('browser_ui');
            const request = parseRequest(JSON.parse(line));
            let context: Awaited<ReturnType<typeof openBrowser>> | undefined;
            let restoration: string | undefined;
            let attempted = false;
            try {
                context = await openBrowser(parseBrowserHeadless(process.env.CONSULT_BROWSER_HEADLESS));
                const page = await browserPage(context);
                const history = parseBrowserHistory(process.env.CONSULT_BROWSER_HISTORY);
                const chat = browserChat(page, request, history);
                let result;
                try {
                    result = await queryBrowserChat(chat, request.timeoutSeconds * 1000, undefined, () => {
                        attempted = true;
                    });
                } finally {
                    restoration = await chat.restoreSources?.();
                }
                if (request.sourcePlan && restoration) {
                    const plan = request.sourcePlan;
                    Object.assign(result.browser_capture, {
                        source_selection: {
                            verified: true,
                            selected_sha256: fingerprint(
                                plan.selected.filter((id) => !plan.temporary.includes(id)).sort(),
                            ),
                            temporary_count: plan.temporary.length,
                            temporary_sha256: fingerprint([...plan.temporary].sort()),
                            restoration,
                        },
                    });
                }
                // The parent owns cancellation and terminates the process tree on uncertainty.
                await context.close();
                context = undefined;
                reply(result);
            } catch (error) {
                if (context) await context.close().catch(() => undefined);
                reply({
                    status: 'error',
                    ...(attempted ? {} : { before_submit: true }),
                    category: error instanceof BrowserFailure ? error.category : 'browser_ui',
                    ...(restoration === 'CHECK_REQUIRED' ? { check_sources: true } : {}),
                });
            }
            return;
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
    const requested = process.argv[3]?.toLowerCase();
    const notebookId = requested ?? process.env.NOTEBOOK_ID;
    if (!isConsultationNotebookId(notebookId)) throw new BrowserFailure('browser_target');
    if (requested && !consultationTargetPolicy(process.env).allowedNotebookIds.includes(requested))
        throw new BrowserFailure('browser_target');
    const ids = requested ? (await evidenceClient().list(requested, 30000)).map((s) => s.id) : undefined;
    const headless = parseBrowserHeadless(process.env.CONSULT_BROWSER_HEADLESS);
    const history = parseBrowserHistory(process.env.CONSULT_BROWSER_HISTORY);
    const context = await openBrowser(headless);
    try {
        const result = await checkBrowserNotebook(await browserPage(context), notebookId, history, undefined, ids);
        console.log(JSON.stringify({ headless, ...result }, null, 2));
        const historyReady =
            history === 'continue' ||
            (result.prior_user_turns === 0 && result.prior_answers === 0) ||
            result.fresh_chat_control ||
            result.history_control;
        if (
            !result.composer_idle ||
            (requested ? !result.source_identity?.matched || history !== 'fresh' : !result.selected_sources) ||
            !result.history_stable ||
            !result.chat_layout_known ||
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

/** Operator-only, read-only diagnosis of an existing failed browser consultation. */
async function inspectTurn(): Promise<void> {
    const directory = consultationsDirectory(projectRoot, false);
    let args = process.argv.slice(3);
    // Operator shorthand: resolve only the explicitly named artifact, then validate
    // its computed digest against the existing reservation through readPreparedResult.
    if (args.length === 1) {
        const id = args[0];
        if (!id || !isPreparedId(id)) throw new BrowserFailure('browser_ui');
        const bytes = readLocalBytes(path.join(directory, id + '.prepared.json'), 32 * 1024);
        const artifact = record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
        const receipt = record(artifact?.receipt);
        if (typeof receipt?.id !== 'string' || typeof receipt.return_to !== 'string') {
            throw new BrowserFailure('browser_ui');
        }
        args = [
            id,
            createHash('sha256').update(bytes).digest('hex'),
            '--root-agent',
            receipt.return_to,
            '--source-receipt-id',
            receipt.id,
        ];
    }
    const parsed = parsePreparedArguments('inspect-prepared', args);
    if (parsed.command !== 'inspect-prepared') throw new BrowserFailure('browser_ui');
    const { ref, rootAgent } = parsed;
    validatePreparedReference(ref, rootAgent);
    const { result } = readPreparedResult(projectRoot, ref, rootAgent);
    if (
        result.status !== 'BLOQUEADO' ||
        result.provider !== 'browser' ||
        ![
            'BROWSER_TURN_CORRELATION',
            'BROWSER_TURN_QUESTION',
            'BROWSER_TURN_ORDER',
            'BROWSER_TURN_NEWNESS',
            'BROWSER_TIMEOUT',
        ].includes(result.code)
    ) {
        throw new BrowserFailure('browser_turn_correlation');
    }
    const { request, summary } = loadPreparedConsultation(directory, ref, rootAgent);
    loadEnvFile(path.join(projectRoot, '.env'));
    const target = summary.resolved_notebook_id;
    if (!target || !consultationTargetPolicy(process.env).allowedNotebookIds.includes(target)) {
        throw new BrowserFailure('browser_target');
    }
    const headless = parseBrowserHeadless(process.env.CONSULT_BROWSER_HEADLESS);
    const history = parseBrowserHistory(process.env.CONSULT_BROWSER_HISTORY);
    const context = await openBrowser(headless);
    try {
        const observed = await checkBrowserNotebook(await browserPage(context), target, history, request.question);
        console.log(JSON.stringify({ headless, original_code: result.code, ...observed }, null, 2));
    } finally {
        await context.close();
    }
}

const command = process.argv[2];
const operation =
    command === 'serve'
        ? serve
        : command === 'login'
          ? login
          : command === 'check'
            ? check
            : command === 'inspect-turn'
              ? inspectTurn
              : undefined;
if (
    !operation ||
    (command !== 'inspect-turn' && process.argv.length !== 3 && !(command === 'check' && process.argv.length === 4))
) {
    process.stderr.write('Use login/check/inspect-turn (operador) ou serve (helper interno).\n');
    process.exitCode = 1;
} else {
    operation().catch((error: unknown) => {
        const code = error instanceof BrowserFailure ? error.category : 'browser_ui';
        process.stderr.write('Falha no adaptador local NotebookLM Browser: ' + code + '. Confira o guia.\n');
        process.exitCode = 1;
    });
}
