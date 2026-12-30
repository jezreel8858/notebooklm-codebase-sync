import { recommendSources } from './consultation-discovery.ts';
import path from 'node:path';
import { workflowSession } from '../src/infrastructure/persistence/workflow-db.ts';
import { catalogCommand, catalogCommands, prepareContext, suggestNotebookPolicy } from './consultation-catalog.ts';
import { consultationNlm, isolated } from './evidence-sources.ts';
import { hasSourceOwner } from './evidence-storage.ts';
import { resolveProjectNlmExecutable } from '../src/application/setup/nlm.ts';
import { commandEnvironment } from '../src/infrastructure/runtime/runtime.ts';
import { prepareNlmStorage, resolveNlmStorage } from '../src/infrastructure/runtime/nlm-storage.ts';
import { loadEnvFile } from '../src/infrastructure/config/environment.ts';
import { createDiagnosticSanitizer } from '../src/infrastructure/runtime/process-diagnostics.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import {
    blocked,
    consultNotebook,
    preparedNlm,
    type NlmLauncher,
    consultationOutput,
    parseRequest,
    type ConsultationResult,
} from './consultation-client.ts';
import { readLocalJson, runConsultationOnce } from './consultation-journal.ts';
import {
    allocatePreparation,
    checkReview,
    reviewHistory,
    consultationsDirectory,
    consultationTargetPolicy,
    inspectPreparedConsultation,
    isPreparedId,
    prepareConsultation,
    PreparationError,
    readPreparedResult,
    runPreparedConsultation,
} from './consultation-preparation.ts';
import { asciiJson, consultationPage } from './consultation-output.ts';
import { isPreparedCommand, parsePreparedArguments } from './consultation-arguments.ts';
import { projectPreparedResult } from './consultation-projection.ts';
import { blockedConsultationReceipt, preparationReceipt } from './preparation-receipt.ts';
import { recordDuration } from './consultation-storage.ts';
import {
    assertWorkflowBinding,
    assertWorkflowRead,
    validateWorkflowBinding,
    type WorkflowBinding,
} from './workflow-binding.ts';

function emit(value: object, code = 0): void {
    process.stdout.write(asciiJson(value) + '\n');
    process.exitCode = code;
}

function output(result: ConsultationResult, receiptOnly = false, preparation?: object, review?: object): void {
    const value = consultationOutput(result, receiptOnly);
    emit(
        preparation ? { ...value, preparation, review } : value,
        result.status === 'OK' || result.status === 'PARCIAL' ? 0 : 1,
    );
}

/** Only trusted helper code reads local configuration; no configuration contents are emitted. */
function targetPolicy() {
    loadEnvFile(path.join(projectRoot, '.env'));
    return consultationTargetPolicy(process.env);
}

function sanitizeReportQuestion(text: string) {
    const env = loadEnvFile(path.join(projectRoot, '.env'));
    return createDiagnosticSanitizer(env.secrets)(text);
}

/** Only the reserved execution path can send a question to nlm. */
async function execute(
    input: () => unknown,
    launcher?: NlmLauncher,
    manual?: { directory: string; name: string },
): Promise<ConsultationResult> {
    const prepared = !!launcher;
    const envResult = loadEnvFile(path.join(projectRoot, '.env'));
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    process.on('SIGINT', abort);
    process.on('SIGTERM', abort);
    let transportInvoked = false;
    try {
        let request;
        try {
            request = parseRequest(input(), process.env.NOTEBOOK_ID);
            if (request.sourcePlan && !prepared) throw new Error('Seleção exige uma preparação vinculada.');
        } catch {
            return blocked('INVALID_REQUEST', 'Pedido local inválido. Confira os parâmetros sem alterar a reserva.', {
                phase: 'preparation',
                submission: 'not_sent',
            });
        }
        if (!prepared) {
            const notebook = request.notebookId.toLowerCase();
            if (!consultationTargetPolicy(process.env).allowedNotebookIds.includes(notebook))
                throw new PreparationError(
                    'NOTEBOOK_NOT_ALLOWED',
                    'Confira NOTEBOOK_ID e CONSULT_ALLOWED_NOTEBOOK_IDS.',
                );
            if (!manual || isolated(notebook, process.env) || hasSourceOwner(manual.directory, notebook))
                throw new PreparationError('EVIDENCE_SESSION', 'Destino reservado para fontes de investigação.');
            const { bindManualQuestion } = await import('./mcp-review.ts');
            request.notebookId = notebook;
            bindManualQuestion(manual.directory, manual.name, request);
        }
        const command = launcher ?? { executable: await resolveProjectNlmExecutable(), args: [] };
        prepareNlmStorage(resolveNlmStorage({ projectRoot }));
        const env = commandEnvironment('nlm');
        transportInvoked = true;
        const result = await consultNotebook(request, {
            ...command,
            prepared,
            cwd: projectRoot,
            env,
            signal: controller.signal,
            sanitize: createDiagnosticSanitizer(envResult.secrets, env),
        });
        return { ...result, provider: 'nlm' };
    } catch (error) {
        if (!transportInvoked && error instanceof PreparationError)
            return blocked(error.code, error.message, error.diagnostic);
        if (!transportInvoked)
            return blocked('NLM_START', 'Confira a instalação e o perfil do nlm.', {
                phase: 'initialize',
                submission: 'not_sent',
            });
        return blocked('LOCAL_FAILURE', 'Falha local na consulta. Confira ambiente e preserve a reserva.', {
            phase: 'local',
            submission: 'unknown',
        });
    } finally {
        process.removeListener('SIGINT', abort);
        process.removeListener('SIGTERM', abort);
    }
}

function reviewMode(args: string[]) {
    if (args.at(-1) === '--with-mai-graph') {
        args.pop();
        return 'graph' as const;
    }
    if (args.at(-1) === '--with-mai-git') {
        args.pop();
        return 'git' as const;
    }
    if (args.at(-1) !== '--with-mai') return false;
    args.pop();
    return true;
}

async function main(): Promise<void> {
    const [name, ...args] = process.argv.slice(2);
    if (name === '--help' && !args.length) {
        console.log(
            [
                'Contexto comum sem destino indicado: prepare-context [--build <id> agent-root] inclui preflight se houver um único notebook.',
                'Antes do draft: prepare-context --resume <id> agent-root <sha256-do-build> valida a alocação local. Acrescente --list-notebooks apenas para retomar a listagem comum pendente.',
                'Descoberta local: resolve-context <hash-fontes> com sinais JSON via stdin. Em REFINE_PROMPT durável acrescente --workflow-id <uuid> --handoff-id <id> ao lote, list-sources e descoberta.',
                'Catálogo: list-notebooks [--isolated] | list-sources <hash-notebooks> <uuid> [--preflight] | catalog-page <hash> <offset> [filtro] [--projects]',
                'Operador: suggest-notebook-policy monta a lista local. describe-notebook <uuid> atualiza a prévia em cache.',
                'Manual via nlm (conversa padrão): npm run --silent consult -- <pedido> [--receipt-only] [--with-mai|--with-mai-git|--with-mai-graph]',
                'Revisão sem consultar o notebook: consult -- review-mcp <pedido> [--scope <lote>] [--with-mai|--with-mai-git|--with-mai-graph]',
                'Preparação: consult -- allocate; consult -- prepare <id> --root-agent <agent> --source-receipt-id <receipt>',
                'Consulta: consult -- prepared <id> <sha256> --root-agent <agent> --source-receipt-id <receipt> --receipt-only --report',
                'Recuperação: recover-prepared não reenvia. --report gera ou confere o Markdown local. inspect-prepared apenas projeta.',
                'Para prepare e inspect-prepared, --receipt-yaml <id-handoff-atual> emite o recibo pronto.',
                'Fluxo durável: informe juntos --workflow-id <uuid> --handoff-id <tentativa-reservada>. Preparações vinculadas exigem esse par para preparar, recuperar ou consultar.',
                'Em prepared e recover-prepared com --receipt-only --report, a mesma opção emite YAML para bloqueio vinculado.',
                'Leitura: read-prepared <id> <sha256> --root-agent <agent> --source-receipt-id <receipt> --field <answer|evidence> --offset <n>',
                'Conferência local: consult -- check-review <root-agent> <checkpoint>',
                'Rodadas verificadas: consult -- review-history agent-root <checkpoint>',
                'Projeção: project-prepared <id> <sha256> --root-agent <agent> --source-receipt-id <receipt> [--unit <index|answer|evidence|mermaid-N|section-N>] [--offset <n>]',
                'Use agent-root (handoff.from). lt-root somente em leitura, conferência e recuperação locais de consultas antigas.',
                'Sintaxe posicional anterior continua aceita para operadores.',
                'Leia docs/prompt-refinement.md e docs/copilot-notebook-support.md.',
            ].join('\n'),
        );
        return;
    }
    if (name === 'review-mcp') {
        const [id, ...flags] = args;
        const withMai = reviewMode(flags);
        if (!id || (flags.length && !(flags.length === 2 && flags[0] === '--scope' && flags[1])))
            throw Error('INVALID_FLAGS');
        const { reviewArchived, reviewFailure } = await import('./mcp-review.ts');
        const review = await reviewArchived(consultationsDirectory(projectRoot, false), id, {
            withMai,
            ...(flags[1] ? { scope: flags[1] } : {}),
        }).catch(reviewFailure);
        emit(review, (withMai ? ['REVIEWED', 'REVIEW_REUSED'] : ['CITATIONS_READY']).includes(review.status) ? 0 : 1);
        return;
    }
    if (name === 'suggest-notebook-policy') {
        if (args.length || !process.stdin.isTTY || !process.stdout.isTTY)
            throw new PreparationError('OPERATOR_ONLY', 'Use somente no terminal interativo privado, sem argumentos.');
        const env = loadEnvFile(path.join(projectRoot, '.env'));
        const sanitize = createDiagnosticSanitizer(env.secrets);
        return suggestNotebookPolicy(consultationNlm(sanitize), sanitize);
    }
    if (name && (name === 'prepare-context' || name === 'resolve-context' || catalogCommands.includes(name))) {
        const env = loadEnvFile(path.join(projectRoot, '.env'));
        // Keep masked stderr for internal failure classification. Only the category reaches the catalog message.
        const sanitize = createDiagnosticSanitizer(env.secrets);
        let workflow: WorkflowBinding | undefined;
        if (args.at(-4) === '--workflow-id' && args.at(-2) === '--handoff-id') {
            const candidate = { workflow_id: args.at(-3), handoff_id: args.at(-1) };
            validateWorkflowBinding(candidate);
            workflow = candidate;
            args.splice(-4);
        }
        const options = {
            env: process.env,
            ...(workflow && { workflow }),
            directory: consultationsDirectory(
                projectRoot,
                name !== 'catalog-page' && (name !== 'prepare-context' || !args.length),
            ),
            policy: consultationTargetPolicy(process.env),
            run: consultationNlm(sanitize),
            sanitize,
            stateFile: path.resolve(projectRoot, process.env.CONSULT_STATE_FILE || '.pipeline-state.json'),
            descriptions: process.env.CONSULT_NOTEBOOK_DESCRIPTIONS,
        };
        if (name === 'resolve-context') {
            if (args.length !== 1)
                throw new PreparationError(
                    'INVALID_PREPARATION',
                    'Informe somente o hash do catálogo e sinais JSON via stdin.',
                );
            let text = '';
            for await (const chunk of process.stdin.setEncoding('utf8')) {
                text += chunk;
                if (text.length > 8192) throw new PreparationError('INVALID_PREPARATION', 'Sinais acima do limite.');
            }
            emit(
                recommendSources(
                    options.directory,
                    options.stateFile,
                    options.policy,
                    args[0]!,
                    JSON.parse(text),
                    workflow,
                ),
            );
            return;
        }
        const result =
            name === 'prepare-context'
                ? await prepareContext(args, options)
                : await catalogCommand(name, args, options);
        emit(result, 'status' in result && result.status === 'BLOQUEADO' ? 1 : 0);
        return;
    }
    if (name === 'check-review' || name === 'review-history') {
        if (args.length !== 2)
            throw new PreparationError('INVALID_CHECKPOINT', 'Informe a raiz e a referência de avaliação.');
        const inspect = name === 'check-review' ? checkReview : reviewHistory;
        emit(inspect(consultationsDirectory(projectRoot, false), args[0] ?? '', args[1] ?? '', sanitizeReportQuestion));
        return;
    }
    if (name === 'allocate' && args.length === 0) {
        emit(allocatePreparation(consultationsDirectory(projectRoot)));
        return;
    }
    if (isPreparedCommand(name)) {
        // Reject malformed input before resolving the local directory, policy or provider.
        const parsed = parsePreparedArguments(name, args);
        if (parsed.workflow && (parsed.command === 'project-prepared' || parsed.command === 'read-prepared'))
            assertWorkflowRead(projectRoot, parsed.workflow, parsed.ref);
        if (parsed.command === 'project-prepared') {
            const projection = await projectPreparedResult(
                projectRoot,
                parsed.ref,
                parsed.rootAgent,
                parsed.unit,
                parsed.offset,
            );
            emit(projection, projection.status === 'OK' || projection.status === 'PARCIAL' ? 0 : 1);
            return;
        }
        const directory = consultationsDirectory(projectRoot, false);
        const actor = (task: string) =>
            parsed.workflow ? assertWorkflowBinding(projectRoot, parsed.workflow, undefined, task, true).to : undefined;
        if (parsed.command === 'prepare') {
            const start = performance.now();
            try {
                const ready = prepareConsultation(
                    directory,
                    parsed.requestId,
                    parsed.rootAgent,
                    parsed.sourceReceiptId,
                    targetPolicy(),
                    sanitizeReportQuestion,
                    parsed.workflow,
                );
                if (parsed.yamlId)
                    process.stdout.write(
                        preparationReceipt(ready, parsed.yamlId, 'REFINE_PROMPT', actor('REFINE_PROMPT')),
                    );
                else emit(ready);
                recordDuration(directory, 'preparation', true, start);
            } catch (error) {
                recordDuration(directory, 'preparation', false, start);
                throw error;
            }
            return;
        }
        const { ref, rootAgent } = parsed;
        if (parsed.command === 'inspect-prepared') {
            const ready = inspectPreparedConsultation(directory, ref, rootAgent, parsed.workflow);
            if (parsed.yamlId)
                process.stdout.write(
                    preparationReceipt(ready, parsed.yamlId, 'RECOVER_PREPARATION', actor('RECOVER_PREPARATION')),
                );
            else emit(ready);
            return;
        }
        if (parsed.command === 'read-prepared') {
            const { result } = readPreparedResult(projectRoot, ref, rootAgent);
            if (!('answer' in result)) {
                output(result, true);
                return;
            }
            let page;
            try {
                page = consultationPage(result[parsed.field], parsed.offset);
            } catch {
                throw new PreparationError(
                    'INVALID_RESULT_RANGE',
                    'Offset fora do resultado ou em caractere dividido.',
                );
            }
            emit({
                status: result.status,
                ...(result.provider ? { provider: result.provider } : {}),
                truncated: result.truncated,
                ...(result.terminationUnconfirmed ? { terminationUnconfirmed: true } : {}),
                request_id: ref.request_id,
                sha256: ref.sha256,
                notebookId: result.notebookId,
                field: parsed.field,
                ...page,
            });
            return;
        }
        const consultation = await runPreparedConsultation(
            directory,
            ref,
            rootAgent,
            (request, launcher) => execute(() => request, launcher),
            {
                preflight: preparedNlm(async () => ({ executable: await resolveProjectNlmExecutable(), args: [] })),
                targetPolicy,
                recoverOnly: parsed.command === 'recover-prepared',
                retryNotSent: parsed.retryNotSent === true,
                ...(parsed.report ? { sanitizeReportQuestion } : {}),
                ...(parsed.workflow ? { workflow: parsed.workflow } : {}),
            },
        );
        if (parsed.yamlId && consultation.result.status === 'BLOQUEADO') {
            const task = parsed.command === 'prepared' ? 'CONSULT' : 'RECOVER_CONSULTATION';
            process.stdout.write(blockedConsultationReceipt(consultation, parsed.yamlId, task, actor(task)));
            process.exitCode = 1;
            return;
        }
        output(consultation.result, parsed.receiptOnly, consultation.preparation, consultation.review);
        return;
    }
    const withMai = reviewMode(args);
    const [flag] = args;
    if (
        !name ||
        !/^[a-z0-9][a-z0-9-]{0,79}$/.test(name) ||
        isPreparedId(name) ||
        name === 'allocate' ||
        args.length > 1 ||
        (flag !== undefined && flag !== '--receipt-only')
    ) {
        throw new Error('Informe um identificador manual válido ou use a referência preparada.');
    }
    const directory = consultationsDirectory(projectRoot);
    const result = await runConsultationOnce(directory, name, () =>
        execute(() => readLocalJson(path.join(directory, name + '.json'), 32 * 1024), undefined, { directory, name }),
    );
    if ('answer' in result && (result.provider === 'nlm' || result.provider === 'mcp')) {
        const { reviewMcp, reviewFailure } = await import('./mcp-review.ts');
        const review = await reviewMcp(directory, name, result, { withMai }).catch(reviewFailure);
        emit(
            { ...consultationOutput(result, flag === '--receipt-only'), review },
            withMai && !['REVIEWED', 'REVIEW_REUSED'].includes(review?.status ?? '') ? 1 : 0,
        );
        return;
    }
    output(result, flag === '--receipt-only');
}

(process.argv[2] === '--help' ? main() : workflowSession(projectRoot, main)).catch((error: unknown) => {
    output(
        error instanceof PreparationError
            ? blocked(error.code, error.message, error.diagnostic)
            : blocked(
                  'LOCAL_FAILURE',
                  'Falha local na preparação, consulta ou registro. Confira o guia e preserve a reserva.',
                  { phase: 'local', submission: 'unknown' },
              ),
    );
});
