import { createInterface } from 'node:readline/promises';
import { createDiagnosticSanitizer } from '../src/infrastructure/runtime/process-diagnostics.ts';
import { canRecoverTurn, recoverableTurn, saveRecoveredTurn } from './consultation-journal.ts';
import { evidenceClient } from './evidence-sources.ts';
import { fingerprint } from './consultation-selection.ts';
import {
    BrowserFailure,
    parseBrowserHeadless,
    parseBrowserHistory,
    queryBrowserChat,
} from './consultation-browser-core.ts';
import {
    browserChat,
    browserPage,
    checkBrowserNotebook,
    recoverBrowserTurn,
    openBrowser,
} from './consultation-browser-ui.ts';
import { browserSettings } from './consultation-browser-settings.ts';
import { inspectBrowser } from './consultation-browser-preflight.ts';
import { checkManualMcp } from './consultation-mcp.ts';
import { PreparationError } from './consultation-paths.ts';
import { isConsultationNotebookId, parseRequest } from './consultation-client.ts';
import path from 'node:path';
import { loadEnvFile } from '../src/infrastructure/config/environment.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import { CONSULTATION_MAX_TRANSPORT_BYTES } from './consultation-output.ts';
import { parsePreparedArguments } from './consultation-arguments.ts';
import {
    canClearNotebookHistory,
    consultationTargetPolicy,
    consultationsDirectory,
    loadPreparedConsultation,
    readPreparedResult,
    resolveTurnReference,
    validatePreparedReference,
} from './consultation-preparation.ts';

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
                const current = process.env.CONSULT_CLEAR_REQUEST;
                const clear =
                    current && process.env.CONSULT_CLEAR_NOTEBOOK === request.notebookId
                        ? () =>
                              canClearNotebookHistory(
                                  consultationsDirectory(projectRoot, false),
                                  request.notebookId,
                                  current,
                              )
                        : undefined;
                const chat = browserChat(page, request, history, clear);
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
    const policy = consultationTargetPolicy(process.env);
    if (requested === undefined) {
        if (!policy.defaultNotebookId) throw new BrowserFailure('browser_target');
        const check = await checkManualMcp(policy.defaultNotebookId);
        console.log(JSON.stringify(check, null, 2));
        if (check.failure) process.exitCode = 1;
        return;
    }
    if (!isConsultationNotebookId(requested) || !policy.allowedNotebookIds.includes(requested))
        throw new BrowserFailure('browser_target');
    const settings = browserSettings(process.env, 'prepared');
    const ids = (await evidenceClient().list(requested, 30000)).map((s) => s.id);
    const { observation, fresh, failure } = await inspectBrowser(requested, settings, ids);
    const { source_identity, source_selection, ...details } = observation;
    console.log(
        JSON.stringify(
            { failure, source_identity, source_selection, headless: settings.headless, ...details, fresh_chat: fresh },
            null,
            2,
        ),
    );
    if (failure) process.exitCode = 1;
}

/** Operator only. Inspection never writes. Recovery additionally needs interactive attribution. */
async function inspectTurn(): Promise<void> {
    const recover = command === 'recover-turn';
    if (recover && (!process.stdin.isTTY || !process.stdout.isTTY)) throw new BrowserFailure('browser_start');
    const directory = consultationsDirectory(projectRoot, false);
    const args = process.argv.slice(3);
    const parsed =
        args.length === 1
            ? resolveTurnReference(directory, args[0]!)
            : parsePreparedArguments('inspect-prepared', args);
    if (!('ref' in parsed)) throw new BrowserFailure('browser_ui');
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
    if (recover && (!recoverableTurn(result) || !canRecoverTurn(directory, ref.request_id, ref.sha256)))
        throw new BrowserFailure('browser_turn_correlation');
    const env = loadEnvFile(path.join(projectRoot, '.env'));
    const target = summary.resolved_notebook_id;
    if (!target || !consultationTargetPolicy(process.env).allowedNotebookIds.includes(target)) {
        throw new BrowserFailure('browser_target');
    }
    const { headless, history } = browserSettings(process.env, 'prepared');
    const context = await openBrowser(recover ? false : headless);
    try {
        const page = await browserPage(context);
        if (recover) {
            await page.goto('https://notebook.google.com/notebook/' + target, {
                waitUntil: 'domcontentloaded',
                timeout: 30000,
            });
            const terminal = createInterface({ input: process.stdin, output: process.stdout });
            try {
                await terminal.question(
                    'Abra a conversa original no Chrome sem enviar mensagens. Pressione Enter para conferir o último par. ',
                );
                const token = ref.sha256.slice(0, 12);
                const confirm = async () =>
                    (await terminal.question(
                        'Confira no Chrome a pergunta e a resposta da tentativa ' +
                            ref.request_id +
                            '. A origem e a seleção de fontes não são comprovadas pelo histórico. Só se reconhecer o par original, digite ' +
                            token +
                            ' para salvá-lo como PARCIAL. Enter cancela. ',
                    )) === token;
                const observation = await recoverBrowserTurn(
                    page,
                    target,
                    request.question,
                    result.code,
                    confirm,
                    createDiagnosticSanitizer(env.secrets),
                );
                if (!observation) return;
                saveRecoveredTurn(directory, ref.request_id, ref.sha256, result, observation);
                console.log(
                    'Histórico salvo como PARCIAL. Retome RECOVER_CONSULTATION com a mesma preparação. Nenhuma pergunta enviada.',
                );
                return;
            } finally {
                terminal.close();
            }
        }
        const observed = await checkBrowserNotebook(page, target, history, request.question);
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
            : command === 'inspect-turn' || command === 'recover-turn'
              ? inspectTurn
              : undefined;
if (
    !operation ||
    (operation !== inspectTurn && process.argv.length !== 3 && !(command === 'check' && process.argv.length === 4))
) {
    process.stderr.write('Use login/check/inspect-turn/recover-turn (operador) ou serve (helper interno).\n');
    process.exitCode = 1;
} else {
    operation().catch((error: unknown) => {
        const code =
            error instanceof BrowserFailure
                ? error.category
                : error instanceof PreparationError
                  ? error.code
                  : 'browser_ui';
        process.stderr.write('Falha no adaptador local NotebookLM Browser: ' + code + '. Confira o guia.\n');
        process.exitCode = 1;
    });
}
