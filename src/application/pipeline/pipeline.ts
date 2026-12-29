import fs from 'node:fs';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import type { CliOptions, ToolName } from '../../domain/config.ts';
import type { LogLevel, TaskSummary } from '../../domain/pipeline.ts';
import { loadEnvFile, maskSecrets, parseBool } from '../../infrastructure/config/environment.ts';
import { loadPipelineConfig } from '../../infrastructure/config/config.ts';
import {
    acquireLock,
    gitBrowserAuthRequested,
    gitCommandTimeout,
    resolvePipelineExecutable,
    writeJsonAtomic,
} from '../../infrastructure/runtime/runtime.ts';
import { createCommandRunner } from '../../infrastructure/runtime/command-runner.ts';
import { generatorFingerprint } from '../../infrastructure/runtime/generator-fingerprint.ts';
import { notebookClient } from '../../infrastructure/notebooklm/client.ts';
import { createNlmCommandRunner } from '../../infrastructure/notebooklm/resilient-runner.ts';
import { createStateRepository } from '../../infrastructure/persistence/state-repository.ts';
import { createKeyedMutex, createSemaphore } from '../../shared/concurrency.ts';
import { errorMessage, isRecord } from '../../shared/validation.ts';
import { nowFileStamp, nowLogStamp, fmtDuration, isProcessAlive } from '../../shared/time.ts';
import { createProfileReader } from '../generation/profiles.ts';
import { createProjectProcessor } from './project.ts';
import type { PreparedProject, PreparedRepository } from './project.ts';
import type { UnavailableIntegrationProject } from '../../domain/integration.ts';
import { reconcileIntegrations } from '../integration/reconcile.ts';
import { hashIdentity } from '../../shared/identity.ts';
import { formatSummaryTotals, formatTaskResult, writeTerminalLine } from '../../presentation/cli/logging.ts';
import { prepareNlmStorage, resolveNlmStorage } from '../../infrastructure/runtime/nlm-storage.ts';
import { projectRoot } from '../../shared/project-root.ts';

import { openWorkflowDb } from '../../infrastructure/persistence/workflow-db.ts';
import { registerLocalCatalog, type LocalGeneration } from '../local/catalog.ts';
import { isPublished } from '../publication/publisher.ts';
import { integrationScope, localScope } from '../../domain/integration.ts';
import type { ResolvedTask } from '../../domain/config.ts';

/** Adoption has no generation barrier. Never join projects from unrelated historical runs. */
function adoption(root: string, task: ResolvedTask, state: unknown): LocalGeneration {
    if (
        !isRecord(state) ||
        typeof state.generationId !== 'string' ||
        !/^[a-f0-9]{64}$/.test(state.generationId) ||
        typeof state.snapshotId !== 'string' ||
        !/^[a-f0-9]{64}$/.test(state.snapshotId) ||
        typeof state.manifestSha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(state.manifestSha256) ||
        state.notebookId !== task.notebookId ||
        state.branch !== task.branch ||
        state.profile !== task.profile ||
        !isPublished(state, hashIdentity([state.generationId, task.notebookId]))
    )
        throw new Error('Geração sem âncora verificável no estado de publicação. Gere novamente com --skip-upload.');
    return {
        task,
        directory: path.join(root, 'repos', '.artifacts', hashIdentity(task.stateKey).slice(0, 16), state.generationId),
        manifestSha256: state.manifestSha256,
        adoptedSnapshot: state.snapshotId,
    };
}

/** Application facade: build the execution context once and isolate each repository worker. */
export async function runPipeline(cli: CliOptions): Promise<void> {
    // 1. Carrega .env antes de ler o pipeline.config.ts para permitir process.env e ${VAR}
    const envInfo = loadEnvFile(cli.envPath);
    if (!cli.force && parseBool(process.env.FORCE_BUILD, false)) {
        cli.force = true;
    }

    // 2. Carrega e valida pipeline.config.ts
    const { config, tasks, allTasks, warnings } = await loadPipelineConfig(cli.configPath, cli);
    const gitTimeoutMs = gitCommandTimeout();

    const reposDir = path.join(config.baseDir, 'repos');
    const logsDir = path.join(config.baseDir, 'logs');
    const lockFile = path.join(config.baseDir, 'pipeline.lock');

    const readProfile = createProfileReader(config);

    // Modo --validate-only: imprime plano e encerra sem tocar em git/logs/lock
    if (cli.validateOnly) {
        writeTerminalLine(`[VALIDACAO] Projeto: ${config.projectName}`);
        writeTerminalLine(
            `[VALIDACAO] .env: ${envInfo.loadedPath || '(nao encontrado, usando apenas ambiente do sistema)'}`,
        );
        writeTerminalLine(`[VALIDACAO] Config: ${config.configPath}`);
        writeTerminalLine(`[VALIDACAO] BaseDir: ${config.baseDir}`);
        writeTerminalLine(
            `[VALIDACAO] Concorrencia Repos: ${config.runtime.concurrency} | Concorrencia Uploads: ${config.runtime.uploadConcurrency}`,
        );
        for (const w of warnings) writeTerminalLine(`[AVISO] ${w}`, 'AVISO');
        writeTerminalLine(`[VALIDACAO] Tasks planejadas (${tasks.length}):`);
        if (tasks.length === 0) {
            writeTerminalLine('[ERRO] Nenhum repositorio habilitado corresponde aos filtros informados.', 'ERRO');
            process.exitCode = 1;
        }
        for (const t of tasks) {
            let profileStatus = 'OK';
            try {
                readProfile(t);
            } catch (err) {
                profileStatus = 'INVALIDO';
                writeTerminalLine(`[ERRO] [${t.groupId}/${t.repoSlug}] ${errorMessage(err)}`, 'ERRO');
                process.exitCode = 1;
            }
            writeTerminalLine(
                `  - [${t.groupId}] ${t.repoSlug} | branch=${t.branch} | profile=${t.profile} | source=${t.sourceName} | nb=${t.notebookId || '-'} | cfg=${profileStatus}`,
            );
        }
        return;
    }

    const needsUpload = tasks.some((t) => t.enableUpload) && !cli.dryRun;
    const executables: Record<ToolName, string | null> = {
        git: resolvePipelineExecutable('git', config.runtime.binaries.git, config.baseDir),
        nlm: needsUpload ? resolvePipelineExecutable('nlm', config.runtime.binaries.nlm, config.baseDir) : null,
        codegraph: resolvePipelineExecutable('codegraph', config.runtime.binaries.codegraph, config.baseDir),
        repomix: resolvePipelineExecutable('repomix', config.runtime.binaries.repomix, config.baseDir),
    };
    fs.mkdirSync(reposDir, { recursive: true });
    fs.mkdirSync(logsDir, { recursive: true });
    const logFile = path.join(logsDir, `pipeline_${nowFileStamp()}.log`);
    let logStream: fs.WriteStream | undefined;
    let logDone: Promise<void> | undefined;
    let releaseLock: (() => void) | undefined;
    let interrupted = false;
    const abort = new AbortController();
    const onSignal = () => {
        interrupted = true;
        abort.abort();
    };

    const logSecrets = [
        ...envInfo.secrets,
        process.env.GIT_TOKEN,
        ...Object.entries(process.env)
            .filter(([key]) => /^(?:NLM|NOTEBOOKLM)_.*(?:TOKEN|SECRET|PASSWORD|COOKIE|KEY)/i.test(key))
            .map(([, value]) => value),
    ];
    const sanitizeLog = (text: string) => maskSecrets(text, logSecrets);

    function log(msg: string, level: LogLevel = 'INFO'): void {
        const safeMsg = sanitizeLog(msg);
        const line = `[${nowLogStamp()}] [${level}] ${safeMsg}`;
        writeTerminalLine(line, level);
        logStream?.write(line + '\n');
    }

    function logRawToFile(chunk: string): void {
        logStream?.write(sanitizeLog(chunk));
    }

    const runCmd = createCommandRunner({
        baseDir: config.baseDir,
        executables,
        signal: abort.signal,
        isInterrupted: () => interrupted,
        logRaw: logRawToFile,
        sanitizeLog,
        verbose: cli.verbose,
        gitTimeoutMs,
    });
    const repository = createStateRepository(config.runtime.stateFile);
    const client = notebookClient(
        createNlmCommandRunner({
            run: (args, timeoutMs) => runCmd('nlm', args, { quiet: true, timeout: timeoutMs }),
            policy: config.runtime.nlm,
            signal: abort.signal,
            log: (message) => log(message, 'AVISO'),
        }),
    );
    const generations: LocalGeneration[] = [];
    let localDb: ReturnType<typeof openWorkflowDb>;
    const processTask = createProjectProcessor({
        onLocalGeneration: (generation) => generations.push(generation),
        config,
        cli,
        runCmd,
        log,
        readProfile,
        repository,
        client,
        notebookPublishMutex: createKeyedMutex(),
        uploadLimiter: createSemaphore(config.runtime.uploadConcurrency),
        signal: abort.signal,
        isInterrupted: () => interrupted,
        executables,
        generator: generatorFingerprint(),
    });
    const repositories = new Map<number, PreparedRepository>();
    const prepared = new Map<number, PreparedProject>();

    // ===================== EXECUCAO COM POOL DE CONCORRENCIA =====================
    const globalStart = Date.now();
    try {
        releaseLock = acquireLock(lockFile, isProcessAlive);
        process.on('SIGINT', onSignal);
        process.on('SIGTERM', onSignal);
        logStream = fs.createWriteStream(logFile, { fd: fs.openSync(logFile, 'a'), encoding: 'utf8' });
        logDone = finished(logStream).catch((err) => {
            writeTerminalLine(`[ERRO] Falha ao gravar log: ${errorMessage(err)}`, 'ERRO');
            process.exitCode = 1;
        });
        if (!cli.skipUpload || cli.adoptLocal) repository.load();
        if (cli.skipUpload && !cli.dryRun) {
            localDb = openWorkflowDb(config.baseDir);
            if (!localDb) {
                if (cli.localPackaging || cli.adoptLocal)
                    throw new Error(
                        'Ative o SQLite com node tools/workflow-storage.ts migrate antes do registro local.',
                    );
                log('SQLite inativo. Os arquivos gerados não serão registrados para consulta local.', 'AVISO');
            }
        }
        const register = () => {
            if (!localDb || interrupted || !generations.length) return;
            const partial = !!(cli.onlyGroups.length || cli.onlyRepos.length || generations.length !== tasks.length);
            const catalogs = registerLocalCatalog(localDb, config.baseDir, allTasks, generations, partial);
            for (const scope of new Set(generations.map(({ task }) => localScope(task))))
                log(`[LOCAL] escopo=${scope}`);
            for (const id of catalogs) log(`[LOCAL] catálogo=${id}${partial ? ' | cobertura parcial' : ''}`);
        };
        if (cli.adoptLocal) {
            if (
                tasks.length !== 1 ||
                !localDb ||
                repository.location() !== path.join(config.baseDir, '.pipeline-runtime', 'workflow.db')
            )
                throw new Error('--adopt-local exige uma tarefa do estado SQLite padrão. Selecione com --repo.');
            const task = tasks[0]!;
            generations.push(adoption(config.baseDir, task, repository.get(task.stateKey)));
            register();
            return;
        }
        if (cli.recoverMissingIds?.length) {
            // Reject a stale or ambiguous authorization before cloning, generating or mutating anything.
            const selected = new Set(tasks.filter((task) => task.enableUpload).map(({ stateKey }) => stateKey));
            for (const id of cli.recoverMissingIds) {
                const owners = repository.entries().filter(([, state]) => {
                    return (
                        isRecord(state) &&
                        isRecord(state.pending) &&
                        isRecord(state.pending.intents) &&
                        Object.values(state.pending.intents).some(
                            (intent) => isRecord(intent) && intent.sourceId === id,
                        )
                    );
                });
                const owner = owners[0];
                const activeElsewhere = repository
                    .entries()
                    .some(
                        ([, state]) =>
                            isRecord(state) &&
                            isRecord(state.active) &&
                            Object.values(state.active).some((source) => isRecord(source) && source.sourceId === id),
                    );
                if (!owner || owners.length !== 1 || !selected.has(owner[0]) || activeElsewhere) {
                    throw new Error(
                        `--recover-missing: ID ${id} não identifica uma única pendência não ativa no filtro selecionado.`,
                    );
                }
            }
            log(
                `Recuperação explicitamente autorizada para ${cli.recoverMissingIds.length} ID(s) pendente(s).`,
                'AVISO',
            );
        }

        try {
            const otherLogs = fs
                .readdirSync(logsDir)
                .filter((name) => /^pipeline_\d{8}_\d{6}\.log$/.test(name) && name !== path.basename(logFile))
                .sort();
            const excess = Math.max(0, otherLogs.length - config.runtime.maxLogFiles + 1);
            for (const name of otherLogs.slice(0, excess)) fs.rmSync(path.join(logsDir, name), { force: true });
        } catch (err) {
            log(`Falha na rotacao dos logs: ${errorMessage(err)}`, 'AVISO');
        }

        log(`=== INICIO DA PIPELINE: ${config.projectName} ===`);
        log(`.env: ${envInfo.loadedPath || '(nao encontrado, usando variaveis de ambiente)'}`);
        log(`Config: ${config.configPath}`);
        log(`BaseDir: ${config.baseDir}`);
        if (!cli.skipUpload)
            log(
                `Estado incremental: ${repository.location()} | ${repository.entries().length} tarefa(s) registrada(s).`,
            );
        log(
            `Flags: force=${cli.force}, dryRun=${cli.dryRun}, verbose=${cli.verbose}, concurrency=${config.runtime.concurrency}, uploadConcurrency=${config.runtime.uploadConcurrency}, groups=${cli.onlyGroups.join(',') || 'todos'}, repos=${cli.onlyRepos.join(',') || 'todos'}`,
        );
        log(`Log completo: ${logFile}`);
        log(`Git: timeout por comando=${gitTimeoutMs} ms | modo GCM browser explícito=${gitBrowserAuthRequested()}.`);
        const reads = config.runtime.nlm;
        if (needsUpload)
            log(
                `NLM leituras: timeout por tentativa=${reads.readTimeoutMs} ms | tentativas=${reads.readMaxAttempts} | ` +
                    `orçamento total=${reads.readTotalTimeoutMs} ms | espera inicial=${reads.readRetryDelayMs} ms | teto de espera=${reads.readRetryMaxDelayMs} ms.`,
            );

        for (const w of warnings) {
            log(w, 'AVISO');
        }

        if (tasks.length === 0) {
            throw new Error('Nenhum repositorio habilitado corresponde aos filtros informados.');
        }

        // Verifica scripts auxiliares e binarios necessarios para as tasks filtradas
        const needsCodegraph = tasks.some((t) => t.enableCodegraph);
        const needsRepomix = tasks.some((t) => t.enableRepomix);

        const requiredTools: ToolName[] = [];
        if (!cli.skipGit) requiredTools.push('git');
        if (needsCodegraph) requiredTools.push('codegraph');
        if (needsRepomix) requiredTools.push('repomix');
        if (needsUpload) requiredTools.push('nlm');

        for (const tool of requiredTools) {
            if (!executables[tool]) {
                throw new Error(`Comando obrigatorio '${config.runtime.binaries[tool]}' nao encontrado.`);
            }
        }
        if (needsUpload) {
            const storage = resolveNlmStorage({ projectRoot });
            prepareNlmStorage(storage);
            for (const warning of storage.warnings) log(warning, 'AVISO');
            log(`NLM: diretório de dados ${storage.dataDir}`);
        }

        const results = new Array<TaskSummary | undefined>(tasks.length);
        const starts = new Map<number, number>();
        const workerCount = Math.min(config.runtime.concurrency, tasks.length);
        const report = (idx: number) => {
            const result = results[idx];
            if (result) log(formatTaskResult(result, idx + 1, tasks.length));
        };
        const fail = (idx: number, error: unknown) => {
            const task = tasks[idx]!;
            log(`[${idx + 1}/${tasks.length} ${task.groupId}/${task.repoSlug}] ${errorMessage(error)}`, 'ERRO');
            results[idx] = {
                group: task.groupId,
                repo: task.sourceName,
                branch: task.branch,
                status: 'ERRO_TAREFA',
                removed: 0,
                uploaded: 0,
                files: 0,
                errors: 1,
                duration: fmtDuration(Date.now() - (starts.get(idx) ?? Date.now())),
            };
            report(idx);
        };
        const phase = async (action: (idx: number) => Promise<void>) => {
            let cursor = 0;
            const workers = Array.from({ length: workerCount }, async () => {
                while (!interrupted) {
                    const idx = cursor++;
                    if (idx >= tasks.length) break;
                    try {
                        await action(idx);
                    } catch (error) {
                        fail(idx, error);
                    }
                }
            });
            const settled = await Promise.allSettled(workers);
            for (const result of settled) if (result.status === 'rejected') throw result.reason;
        };
        log(
            `[FASE 1/4 REPOSITÓRIOS] Iniciando sincronização de ${tasks.length} repositório(s); concorrência=${workerCount}.`,
        );
        await phase(async (idx) => {
            starts.set(idx, Date.now());
            const result = await processTask(tasks[idx]!, idx + 1, tasks.length);
            if ('collect' in result) repositories.set(idx, result);
            else {
                results[idx] = result;
                report(idx);
            }
        });
        log(
            `[FASE 1/4 REPOSITÓRIOS] Concluída: ${repositories.size}/${tasks.length} pronto(s) para coleta; ` +
                `${results.filter(Boolean).length} tarefa(s) encerrada(s).`,
        );
        log(
            `[FASE 2/4 FATOS LOCAIS] Iniciando preparação de ${repositories.size} repositório(s); concorrência=${workerCount}.`,
        );
        await phase(async (idx) => {
            const repository = repositories.get(idx);
            if (!repository) return;
            const result = await repository.collect();
            if ('finish' in result) prepared.set(idx, result);
            else {
                results[idx] = result;
                report(idx);
            }
        });
        const facts = [...prepared.values()].flatMap((project) => (project.integrations ? [project.integrations] : []));
        log(
            `[FASE 2/4 FATOS LOCAIS] Concluída: ${prepared.size}/${repositories.size} preparado(s); ` +
                `${facts.length} projeto(s) com fatos de integração coletados.`,
        );
        const analyzed = new Set(facts.map((project) => project.projectKey));
        const selected = new Set(tasks.map((task) => task.stateKey));
        const selectedScopes = new Set(tasks.map(localScope));
        const integrationScopes = new Set(
            allTasks
                .filter((task) => task.integrations.enabled && selectedScopes.has(localScope(task)))
                .map(localScope),
        );
        const unavailable: UnavailableIntegrationProject[] = allTasks
            .filter((task) => !analyzed.has(task.stateKey) && integrationScopes.has(localScope(task)))
            .map((task) => ({
                projectKey: task.stateKey,
                ...(!task.notebookId ? { localGroupId: task.groupId } : {}),
                sourceName: task.sourceName,
                notebookId: task.notebookId,
                environment: task.integrations.environment,
                reason: !selected.has(task.stateKey)
                    ? 'not_selected'
                    : !task.integrations.enabled
                      ? 'integrations_disabled'
                      : !task.enableRepomix
                        ? 'code_disabled'
                        : 'preparation_failed_or_interrupted',
            }));
        log(
            `[FASE 3/4 RECONCILIAÇÃO GLOBAL] Iniciando resolução de ${facts.length} projeto(s) em ` +
                `${integrationScopes.size} escopo(s) selecionado(s) de integração.`,
        );
        const reconciled = reconcileIntegrations(facts, unavailable);
        // Local-only execution must not demote a previously confirmed publication.
        const publishing = new Set(tasks.filter((task) => task.enableUpload && !cli.dryRun).map(localScope));
        const remoteCatalogs = reconciled.catalogs.filter(
            (catalog) =>
                !!catalog.notebookId && publishing.has(integrationScope(catalog.notebookId, catalog.environment)),
        );
        const catalogDirectories = new Map<string, string>();
        for (const catalog of remoteCatalogs) {
            const parent = path.join(reposDir, '.integrations');
            const directory = path.join(parent, hashIdentity([catalog.notebookId, catalog.environment]).slice(0, 20));
            for (const dir of [parent, directory]) {
                fs.mkdirSync(dir, { recursive: true });
                if (!fs.lstatSync(dir).isDirectory()) throw new Error('Diretório do catálogo de integrações inválido.');
            }
            writeJsonAtomic(path.join(directory, 'catalog.json'), catalog);
            // Clear any previous success before publication starts; a crash cannot leave a false receipt.
            writeJsonAtomic(path.join(directory, 'publication.json'), {
                fingerprint: catalog.fingerprint,
                complete: false,
                status: 'pending',
            });
            catalogDirectories.set(catalog.fingerprint, directory);
            log(
                `[INTEGRAÇÕES] ambiente=${catalog.environment} | ${catalog.projects.length} projeto(s) | ${catalog.relations.length} relação(ões) | ${catalog.unavailableProjects.length} indisponível(is).`,
            );
        }
        log(
            `[FASE 3/4 RECONCILIAÇÃO GLOBAL] Concluída: ${reconciled.catalogs.length} catálogo(s), ` +
                `${reconciled.catalogs.reduce((total, catalog) => total + catalog.relations.length, 0)} relação(ões).`,
        );
        log(
            `[FASE 4/4 ARTEFATOS E PUBLICAÇÃO] Iniciando conclusão de ${prepared.size} projeto(s); concorrência=${workerCount}.`,
        );
        await phase(async (idx) => {
            const project = prepared.get(idx);
            if (!project) return;
            results[idx] = await project.finish(reconciled.projections.get(project.task.stateKey));
            report(idx);
        });
        register();
        for (const catalog of remoteCatalogs) {
            const projects = catalog.projects.map((project) => {
                const index = tasks.findIndex((task) => task.stateKey === project.projectKey);
                const result = results[index];
                const stored = repository.get(project.projectKey);
                const state = isRecord(stored) ? stored : undefined;
                const confirmed =
                    (result?.status === 'OK' || result?.status === 'PULADO') &&
                    state?.snapshotId === project.snapshotId &&
                    state.status === 'OK';
                return {
                    ...project,
                    status: result?.status ?? 'not_started',
                    confirmed,
                    ...(confirmed ? { generationId: state.generationId } : {}),
                };
            });
            const complete =
                !interrupted &&
                catalog.unavailableProjects.length === 0 &&
                projects.length > 0 &&
                projects.every((project) => project.confirmed);
            const directory = catalogDirectories.get(catalog.fingerprint)!;
            writeJsonAtomic(path.join(directory, 'publication.json'), {
                fingerprint: catalog.fingerprint,
                complete,
                status: complete ? 'confirmed' : 'partial_or_local',
                projects,
            });
            log(
                `[INTEGRAÇÕES] Catálogo local: ${path.join(directory, 'catalog.json')} | publicação conjunta: ${complete ? 'confirmada' : 'parcial ou somente local'}.`,
                complete ? 'INFO' : 'AVISO',
            );
        }
        log(
            `[FASE 4/4 ARTEFATOS E PUBLICAÇÃO] Concluída: ` +
                `${[...prepared.keys()].filter((idx) => results[idx]).length}/${prepared.size} projeto(s) processado(s).`,
        );

        log('========================================================');
        log(`=== RESUMO FINAL (Tempo total: ${fmtDuration(Date.now() - globalStart)}) ===`);
        const completed = results.filter((result): result is TaskSummary => result !== undefined);
        log(formatSummaryTotals(completed, tasks.length));
        for (const r of completed) {
            log(
                `  - [${r.group.padEnd(20)}] ${r.repo.padEnd(36)} | ${r.branch.padEnd(14)} | ${r.status.padEnd(14)} | rem: ${String(r.removed).padStart(2)} | env: ${r.uploaded}/${r.files} | err: ${r.errors} | ${r.duration}`,
            );
        }
        log(`Log salvo em: ${logFile}`);

        const hasHardFailure = results.some(
            (r) => r !== undefined && (r.status.startsWith('ERRO_') || r.status === 'PARCIAL'),
        );
        if (interrupted) {
            log('Execucao interrompida. Workers encerrados.', 'AVISO');
            process.exitCode = 130;
        } else if (hasHardFailure) {
            process.exitCode = 1;
        }
    } catch (err) {
        if (!logStream) throw err;
        log(`Erro fatal na pipeline: ${errorMessage(err)}`, 'ERRO');
        process.exitCode = 1;
    } finally {
        for (const project of prepared.values()) {
            try {
                project.dispose();
            } catch (error) {
                log(`Falha na limpeza de preparação: ${errorMessage(error)}`, 'AVISO');
            }
        }
        try {
            localDb?.close();
            repository.close();
            if (logStream) {
                logStream.end();
                await logDone;
            }
        } finally {
            process.removeListener('SIGINT', onSignal);
            process.removeListener('SIGTERM', onSignal);
            releaseLock?.();
        }
    }
}
