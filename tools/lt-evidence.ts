import fs from 'node:fs';
import path from 'node:path';
import { loadPipelineConfig } from '../src/infrastructure/config/config.ts';
import { loadEnvFile } from '../src/infrastructure/config/environment.ts';
import { createDiagnosticSanitizer } from '../src/infrastructure/runtime/process-diagnostics.ts';
import { resolvePipelineExecutable } from '../src/infrastructure/runtime/runtime.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import { isRecord } from '../src/shared/validation.ts';
import { repoIdentity } from '../src/domain/paths.ts';
import { readLocalJson } from './consultation-journal.ts';
import {
    createGitReader,
    inspectRepository,
    inventoryEntry,
    loadLocalState,
    parseEvidenceCheck,
    verifyEvidence,
    summarizeEvidenceChecks,
} from './lt-evidence-core.ts';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function requestFile(name: string): unknown {
    if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(name)) throw new Error('Identificador de pedido inválido.');
    const directory = path.join(projectRoot, '.pipeline-runtime', 'lt');
    const expected = path.join(fs.realpathSync.native(projectRoot), '.pipeline-runtime', 'lt');
    if (fs.realpathSync.native(directory) !== expected) throw new Error('Diretório LT redirecionado.');
    return readLocalJson(path.join(directory, name + '.json'), 256 * 1024);
}

function output(value: unknown, success = true, sanitize = (text: string) => text): void {
    console.log(JSON.stringify(value, (_key, item: unknown) => (typeof item === 'string' ? sanitize(item) : item), 2));
    if (!success) process.exitCode = 1;
}

async function main(): Promise<void> {
    const [operation, argument, ...extra] = process.argv.slice(2);
    if (operation === '--help' && argument === undefined) {
        console.log('lt:evidence -- inventory [notebookId] | verify <pedido>');
        return;
    }
    if (
        extra.length ||
        (operation !== 'inventory' && operation !== 'verify') ||
        (operation === 'verify' && !argument)
    ) {
        throw new Error('Use inventory [notebookId] ou verify <pedido>.');
    }
    const env = loadEnvFile(path.join(projectRoot, '.env'));
    const sanitize = createDiagnosticSanitizer(env.secrets);
    const request = operation === 'verify' && argument ? requestFile(argument) : null;
    if (operation === 'verify' && (!isRecord(request) || !Array.isArray(request.checks))) {
        throw new Error('Pedido deve conter checks.');
    }
    const notebookId =
        (operation === 'inventory' ? argument : isRecord(request) ? request.notebookId : undefined) ??
        process.env.NOTEBOOK_ID;
    if (typeof notebookId !== 'string' || !uuid.test(notebookId) || /^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(notebookId)) {
        throw new Error('Notebook autorizado não identificado; configure NOTEBOOK_ID ou informe UUID.');
    }
    const { config, tasks } = await loadPipelineConfig(path.join(projectRoot, 'pipeline.config.ts'), {
        dryRun: true,
        skipUpload: true,
    });
    const scoped = tasks.filter((task) => task.notebookId === notebookId);
    if (!scoped.length || scoped.length > 100) throw new Error('Escopo de notebook ausente ou acima de 100 tarefas.');
    const executable = resolvePipelineExecutable('git', config.runtime.binaries.git, config.baseDir);
    const git = executable ? createGitReader(executable) : () => null;
    if (operation === 'inventory') {
        const state = loadLocalState(config.runtime.stateFile);
        const entries = scoped.map((task) => inventoryEntry(inspectRepository(config.baseDir, task, git), state));
        output({ status: 'OK', repositories: entries, stateAvailable: state !== null }, true, sanitize);
        return;
    }
    const rawChecks = isRecord(request) && Array.isArray(request.checks) ? request.checks : [];
    if (!rawChecks.length || rawChecks.length > 24) throw new Error('Informe de 1 a 24 checks.');
    const checks = rawChecks.map(parseEvidenceCheck);
    if (new Set(checks.map(({ id }) => id)).size !== checks.length) throw new Error('IDs de evidência duplicados.');
    // Resolve only requested projects; never scan an entire clone to verify a citation.
    const repositories = scoped
        .filter((task) =>
            checks.some(
                (check) =>
                    check.branch === task.branch &&
                    check.repository === repoIdentity(task.url, config.baseDir) &&
                    (!check.sourceName || task.sourceName === check.sourceName),
            ),
        )
        .map((task) => inspectRepository(config.baseDir, task, git));
    const results = checks.map((check) => verifyEvidence(repositories, check, git, sanitize));
    const complete = results.every((result) => result.status === 'MATCHED');
    output(
        { status: complete ? 'OK' : 'PARCIAL', coordinate_checks: summarizeEvidenceChecks(results), results },
        complete,
        sanitize,
    );
}

main().catch(() => {
    // Config parsing and Git errors can contain private URLs/paths. Never dump raw exceptions.
    output(
        { status: 'BLOQUEADO', message: 'Não foi possível conferir o escopo ou pedido. Consulte o guia LT.' },
        false,
    );
});
