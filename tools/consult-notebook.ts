import fs from 'node:fs';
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

function output(result: ConsultationResult, receiptOnly = false): void {
    process.stdout.write(JSON.stringify(consultationOutput(result, receiptOnly), null, 2) + '\n');
    process.exitCode = result.status === 'OK' || result.status === 'PARCIAL' ? 0 : 1;
}

async function main(): Promise<void> {
    const [name, flag, ...extra] = process.argv.slice(2);
    if (name === '--help' && flag === undefined) {
        console.log('npm run --silent consult -- <pedido> [--receipt-only]; leia docs/copilot-notebook-support.md.');
        return;
    }
    if (
        !name ||
        !/^[a-z0-9][a-z0-9-]{0,79}$/.test(name) ||
        extra.length ||
        (flag !== undefined && flag !== '--receipt-only')
    ) {
        throw new Error('Informe o identificador ASCII do pedido, sem caminho, e opcionalmente --receipt-only.');
    }
    const directory = path.join(projectRoot, '.pipeline-runtime', 'consultations');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (fs.realpathSync(directory) !== path.join(fs.realpathSync(projectRoot), '.pipeline-runtime', 'consultations')) {
        throw new Error('Diretório de consultas redirecionado; operação recusada.');
    }
    const result = await runConsultationOnce(directory, name, async () => {
        const envResult = loadEnvFile(path.join(projectRoot, '.env'));
        const sanitize = createDiagnosticSanitizer(envResult.secrets);
        const controller = new AbortController();
        const abort = (): void => controller.abort();
        process.on('SIGINT', abort);
        process.on('SIGTERM', abort);
        try {
            const request = parseRequest(
                readLocalJson(path.join(directory, name + '.json'), 32 * 1024),
                process.env.NOTEBOOK_ID,
            );
            const storage = resolveNlmStorage({ projectRoot });
            prepareNlmStorage(storage);
            const executable = resolvePipelineExecutable('notebooklm-mcp', 'notebooklm-mcp', projectRoot);
            if (!executable) {
                return blocked(
                    'MCP_START',
                    'MCP indisponível. O usuário deve verificar npm run doctor ou npm run update.',
                );
            }
            const env = commandEnvironment('nlm');
            return await consultNotebook(request, {
                executable,
                args: ['--transport', 'stdio'],
                cwd: projectRoot,
                env,
                signal: controller.signal,
                sanitize: createDiagnosticSanitizer(envResult.secrets, env),
            });
        } catch (error) {
            return blocked(
                'LOCAL_FAILURE',
                error instanceof Error ? sanitize(error.message).slice(0, 500) : 'Falha local na consulta.',
            );
        } finally {
            process.removeListener('SIGINT', abort);
            process.removeListener('SIGTERM', abort);
        }
    });
    output(result, flag === '--receipt-only');
}

main().catch(() => {
    output(
        blocked(
            'LOCAL_FAILURE',
            'Falha local no identificador ou no registro da consulta. Confira o guia e preserve a reserva.',
        ),
    );
});
