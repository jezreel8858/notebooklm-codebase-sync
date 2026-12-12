import path from 'node:path';
import { loadEnvFile } from '../src/infrastructure/config/environment.ts';
import { prepareNlmStorage, resolveNlmStorage } from '../src/infrastructure/runtime/nlm-storage.ts';
import { createDiagnosticSanitizer } from '../src/infrastructure/runtime/process-diagnostics.ts';
import { commandEnvironment, resolvePipelineExecutable } from '../src/infrastructure/runtime/runtime.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import {
    blocked,
    consultNotebook,
    consultationOutput,
    parseRequest,
    type ConsultationResult,
} from './consultation-client.ts';
import { readLocalJson, runConsultationOnce } from './consultation-journal.ts';
import {
    allocatePreparation,
    consultationsDirectory,
    consultationTargetPolicy,
    inspectPreparedConsultation,
    isPreparedId,
    prepareConsultation,
    PreparationError,
    runPreparedConsultation,
} from './consultation-preparation.ts';
import { asciiJson, consultationPage } from './consultation-output.ts';

function emit(value: object, code = 0): void {
    process.stdout.write(asciiJson(value) + '\n');
    process.exitCode = code;
}

function output(result: ConsultationResult, receiptOnly = false, preparation?: object): void {
    const value = consultationOutput(result, receiptOnly);
    emit(
        preparation ? { ...value, preparation } : value,
        result.status === 'OK' || result.status === 'PARCIAL' ? 0 : 1,
    );
}

/** Only trusted helper code reads local configuration; no configuration contents are emitted. */
function targetPolicy() {
    loadEnvFile(path.join(projectRoot, '.env'));
    return consultationTargetPolicy(process.env);
}

/** Only the reserved execution path starts a provider process. */
async function execute(input: () => unknown): Promise<ConsultationResult> {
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
        } catch {
            return blocked('INVALID_REQUEST', 'Pedido local inválido. Confira os parâmetros sem alterar a reserva.', {
                phase: 'preparation',
                submission: 'not_sent',
            });
        }
        const storage = resolveNlmStorage({ projectRoot });
        prepareNlmStorage(storage);
        const executable = resolvePipelineExecutable('notebooklm-mcp', 'notebooklm-mcp', projectRoot);
        if (!executable) {
            return blocked(
                'MCP_START',
                'MCP indisponível. O usuário deve verificar npm run doctor ou npm run update.',
                {
                    phase: 'initialize',
                    submission: 'not_sent',
                },
            );
        }
        const env = commandEnvironment('nlm');
        transportInvoked = true;
        return await consultNotebook(request, {
            executable,
            args: ['--transport', 'stdio'],
            cwd: projectRoot,
            env,
            signal: controller.signal,
            sanitize: createDiagnosticSanitizer(envResult.secrets, env),
        });
    } catch {
        return blocked('LOCAL_FAILURE', 'Falha local na consulta. Confira ambiente e preserve a reserva.', {
            phase: 'local',
            submission: transportInvoked ? 'unknown' : 'not_sent',
        });
    } finally {
        process.removeListener('SIGINT', abort);
        process.removeListener('SIGTERM', abort);
    }
}

async function main(): Promise<void> {
    const [name, ...args] = process.argv.slice(2);
    if (name === '--help' && !args.length) {
        console.log(
            [
                'Manual: npm run --silent consult -- <pedido> [--receipt-only]',
                'Preparação: consult -- allocate; consult -- prepare <id> <root> <receipt-id>',
                'Recuperação da projeção: consult -- inspect-prepared <id> <sha256> <root> <receipt-id>',
                'Leitura local: consult -- read-prepared <id> <sha256> <root> <receipt-id> <answer|evidence> <offset>',
                'Consulta: consult -- prepared <id> <sha256> <root> <receipt-id> [--receipt-only]',
                'Recuperação sem submissão: consult -- recover-prepared <id> <sha256> <root> <receipt-id> [--receipt-only]',
                'Leia docs/prompt-refinement.md e docs/copilot-notebook-support.md.',
            ].join('\n'),
        );
        return;
    }
    if (name === 'allocate' && args.length === 0) {
        emit(allocatePreparation(consultationsDirectory(projectRoot)));
        return;
    }
    if (name === 'prepare') {
        const [id, root, receiptId] = args;
        if (args.length !== 3 || !id || !root || !receiptId) throw new Error('Argumentos de preparação inválidos.');
        emit(prepareConsultation(consultationsDirectory(projectRoot, false), id, root, receiptId, targetPolicy()));
        return;
    }
    if (name === 'inspect-prepared' || name === 'read-prepared') {
        const [id, sha256, root, receiptId, field, offset] = args;
        if (!id || !sha256 || !root || !receiptId || args.length !== (name === 'inspect-prepared' ? 4 : 6)) {
            throw new PreparationError('INVALID_PREPARATION', 'Referência ou argumentos de leitura inválidos.');
        }
        const directory = consultationsDirectory(projectRoot, false);
        const ref = { request_id: id, sha256, source_receipt_id: receiptId };
        if (name === 'inspect-prepared') {
            emit(inspectPreparedConsultation(directory, ref, root));
            return;
        }
        if ((field !== 'answer' && field !== 'evidence') || offset === undefined || !/^(0|[1-9]\d*)$/.test(offset)) {
            throw new PreparationError('INVALID_RESULT_RANGE', 'Campo ou offset de resultado inválido.');
        }
        const { result } = await runPreparedConsultation(
            directory,
            ref,
            root,
            async () => {
                throw new Error('Leitura nunca submete.');
            },
            { targetPolicy, recoverOnly: true },
        );
        if (!('answer' in result)) {
            output(result, true);
            return;
        }
        let page;
        try {
            page = consultationPage(result[field], Number(offset));
        } catch {
            throw new PreparationError('INVALID_RESULT_RANGE', 'Offset fora do resultado ou em caractere dividido.');
        }
        emit({
            status: result.status,
            truncated: result.truncated,
            ...(result.terminationUnconfirmed ? { terminationUnconfirmed: true } : {}),
            request_id: ref.request_id,
            sha256: ref.sha256,
            notebookId: result.notebookId,
            field,
            ...page,
        });
        return;
    }
    if (name === 'prepared' || name === 'recover-prepared') {
        const [id, sha256, root, receiptId, flag] = args;
        if (
            !id ||
            !sha256 ||
            !root ||
            !receiptId ||
            args.length > 5 ||
            (flag !== undefined && flag !== '--receipt-only')
        ) {
            throw new PreparationError('INVALID_PREPARATION', 'Referência ou argumentos de consulta inválidos.');
        }
        const { result, preparation } = await runPreparedConsultation(
            consultationsDirectory(projectRoot, false),
            { request_id: id, sha256, source_receipt_id: receiptId },
            root,
            (request) => execute(() => request),
            { targetPolicy, recoverOnly: name === 'recover-prepared' },
        );
        output(result, flag === '--receipt-only', preparation);
        return;
    }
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
        execute(() => readLocalJson(path.join(directory, name + '.json'), 32 * 1024)),
    );
    output(result, flag === '--receipt-only');
}

main().catch((error: unknown) => {
    output(
        error instanceof PreparationError
            ? blocked(error.code, error.message, {
                  phase: error.code === 'NOTEBOOK_RESULT_MISMATCH' ? 'normalization' : 'preparation',
                  submission: 'unknown',
              })
            : blocked(
                  'LOCAL_FAILURE',
                  'Falha local na preparação, consulta ou registro. Confira o guia e preserve a reserva.',
                  { phase: 'local', submission: 'unknown' },
              ),
    );
});
