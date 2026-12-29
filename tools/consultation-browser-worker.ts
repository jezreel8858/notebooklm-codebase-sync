import { createInterface } from 'node:readline/promises';
import { createDiagnosticSanitizer } from '../src/infrastructure/runtime/process-diagnostics.ts';
import { canRecoverTurn, recoverableTurn, saveRecoveredTurn } from './consultation-journal.ts';
import { evidenceClient } from './evidence-sources.ts';
import { BrowserFailure, browserApi, browserSession, failureCode } from './consultation-browser-adapter.ts';
import { browserSettings } from './consultation-browser-settings.ts';
import { inspectBrowser } from './consultation-browser-preflight.ts';
import { checkManualMcp } from './consultation-mcp.ts';
import { PreparationError } from './consultation-paths.ts';
import { isConsultationNotebookId, normalizeReply, parseRequest } from './consultation-client.ts';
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
            let api;
            let settings;
            try {
                api = await browserApi();
                settings = browserSettings(process.env, 'prepared');
            } catch (error) {
                reply({ status: 'error', category: failureCode(error), before_submit: true });
                return;
            }
            const current = process.env.CONSULT_CLEAR_REQUEST;
            const clear =
                request.sourcePlan &&
                settings.history === 'fresh' &&
                current &&
                process.env.CONSULT_CLEAR_NOTEBOOK === request.notebookId
                    ? () =>
                          canClearNotebookHistory(
                              consultationsDirectory(projectRoot, false),
                              request.notebookId,
                              current,
                          )
                    : undefined;
            // After entering the external package, a thrown exception is an uncertain outcome. No replay.
            try {
                reply(await api.query(request, browserSession(settings), clear));
            } catch (error) {
                reply({ status: 'error', category: failureCode(error) });
            }
            return;
        }
    } finally {
        lines.close();
    }
}

async function login(): Promise<void> {
    if (!process.stdin.isTTY) throw new BrowserFailure('browser_start');
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
        await (
            await browserApi()
        ).login(
            async () => {
                await terminal.question(
                    'Entre na conta Google autorizada no Chrome. Pressione Enter aqui para fechar. ',
                );
            },
            browserSession({ history: 'fresh', headless: false }),
        );
    } finally {
        terminal.close();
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
    const api = await browserApi();
    const session = browserSession({ headless, history });
    if (recover) {
        const terminal = createInterface({ input: process.stdin, output: process.stdout });
        try {
            const locate = async () => {
                await terminal.question(
                    'Abra a conversa original no Chrome sem enviar mensagens. Pressione Enter para conferir o último par. ',
                );
            };
            const token = ref.sha256.slice(0, 12);
            const confirm = async () =>
                (await terminal.question(
                    'Confira no Chrome a pergunta e a resposta da tentativa ' +
                        ref.request_id +
                        '. A origem e a seleção de fontes não são comprovadas pelo histórico. Só se reconhecer o par original, digite ' +
                        token +
                        ' para salvá-lo como PARCIAL. Enter cancela. ',
                )) === token;
            const raw = await api.recover(target, request.question, result.code, locate, confirm, session);
            if (!raw) return;
            const observation = normalizeReply(raw, target, createDiagnosticSanitizer(env.secrets));
            if (observation.status !== 'PARCIAL') throw new BrowserFailure('browser_ui');
            saveRecoveredTurn(directory, ref.request_id, ref.sha256, result, { ...observation, provider: 'browser' });
            console.log(
                'Histórico salvo como PARCIAL. Retome RECOVER_CONSULTATION com a mesma preparação. Nenhuma pergunta enviada.',
            );
            return;
        } finally {
            terminal.close();
        }
    }
    const observed = await api.inspect(target, session, undefined, request.question);
    console.log(JSON.stringify({ headless, original_code: result.code, ...observed }, null, 2));
}

async function checkPackage() {
    const api = await browserApi();
    console.log(JSON.stringify({ apiVersion: api.apiVersion, verified: true, query_submitted: false }));
}

const command = process.argv[2];
const operation =
    command === 'check-package'
        ? checkPackage
        : command === 'serve'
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
    process.stderr.write(
        'Use check-package/login/check/inspect-turn/recover-turn (operador) ou serve (helper interno).\n',
    );
    process.exitCode = 1;
} else {
    operation().catch((error: unknown) => {
        const code = error instanceof PreparationError ? error.code : failureCode(error);
        process.stderr.write('Falha no adaptador local NotebookLM Browser: ' + code + '. Confira o guia.\n');
        process.exitCode = 1;
    });
}
