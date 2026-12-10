import fs from 'node:fs';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import type { CliOptions, ToolName } from '../../domain/config.ts';
import type { LogLevel, TaskSummary } from '../../domain/pipeline.ts';
import { loadEnvFile, maskSecrets, parseBool } from '../../infrastructure/config/environment.ts';
import { loadPipelineConfig } from '../../infrastructure/config/config.ts';
import { acquireLock, resolvePipelineExecutable } from '../../infrastructure/runtime/runtime.ts';
import { createCommandRunner } from '../../infrastructure/runtime/command-runner.ts';
import { generatorFingerprint } from '../../infrastructure/runtime/generator-fingerprint.ts';
import { notebookClient } from '../../infrastructure/notebooklm/client.ts';
import { createStateRepository } from '../../infrastructure/persistence/state-repository.ts';
import { createKeyedMutex, createSemaphore } from '../../shared/concurrency.ts';
import { errorMessage } from '../../shared/validation.ts';
import { nowFileStamp, nowLogStamp, fmtDuration, isProcessAlive } from '../../shared/time.ts';
import { createProfileReader } from '../generation/profiles.ts';
import { createProjectProcessor } from './project.ts';
import { formatSummaryTotals, formatTaskResult, writeTerminalLine } from '../../presentation/cli/logging.ts';

/** Application facade: build the execution context once and isolate each repository worker. */
export async function runPipeline(cli: CliOptions): Promise<void> {
    // 1. Carrega .env antes de ler o pipeline.config.ts para permitir process.env e ${VAR}
    const envInfo = loadEnvFile(cli.envPath);
    if (!cli.force && parseBool(process.env.FORCE_BUILD, false)) {
        cli.force = true;
    }

    // 2. Carrega e valida pipeline.config.ts
    const { config, tasks, warnings } = await loadPipelineConfig(cli.configPath, cli);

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

    const executables: Record<ToolName, string | null> = {
        git: resolvePipelineExecutable('git', config.runtime.binaries.git, config.baseDir),
        nlm: resolvePipelineExecutable('nlm', config.runtime.binaries.nlm, config.baseDir),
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
    });
    const repository = createStateRepository(config.runtime.stateFile);
    const client = notebookClient((args) =>
        runCmd('nlm', args, {
            quiet: true,
            timeout: args[1] === 'add' ? 600_000 : 30_000,
        }),
    );
    const processTask = createProjectProcessor({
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
        repository.load();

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
        log(
            `Flags: force=${cli.force}, dryRun=${cli.dryRun}, verbose=${cli.verbose}, concurrency=${config.runtime.concurrency}, uploadConcurrency=${config.runtime.uploadConcurrency}, groups=${cli.onlyGroups.join(',') || 'todos'}, repos=${cli.onlyRepos.join(',') || 'todos'}`,
        );
        log(`Log completo: ${logFile}`);

        for (const w of warnings) {
            log(w, 'AVISO');
        }

        if (tasks.length === 0) {
            throw new Error('Nenhum repositorio habilitado corresponde aos filtros informados.');
        }

        // Verifica scripts auxiliares e binarios necessarios para as tasks filtradas
        const needsCodegraph = tasks.some((t) => t.enableCodegraph);
        const needsRepomix = tasks.some((t) => t.enableRepomix);
        const needsUpload = tasks.some((t) => t.enableUpload);

        const requiredTools: ToolName[] = [];
        if (!cli.skipGit) requiredTools.push('git');
        if (needsCodegraph) requiredTools.push('codegraph');
        if (needsRepomix) requiredTools.push('repomix');
        if (needsUpload && !cli.dryRun) requiredTools.push('nlm');

        for (const tool of requiredTools) {
            if (!executables[tool]) {
                throw new Error(`Comando obrigatorio '${config.runtime.binaries[tool]}' nao encontrado.`);
            }
        }

        const results = new Array<TaskSummary | undefined>(tasks.length);
        let cursor = 0;
        const workerCount = Math.min(config.runtime.concurrency, tasks.length);

        const workers = Array.from({ length: workerCount }, async () => {
            while (!interrupted) {
                const idx = cursor++;
                if (idx >= tasks.length) break;
                const task = tasks[idx];
                if (!task) break;
                const start = Date.now();
                try {
                    results[idx] = await processTask(task, idx + 1, tasks.length);
                } catch (err) {
                    log(`[${idx + 1}/${tasks.length} ${task.groupId}/${task.repoSlug}] ${errorMessage(err)}`, 'ERRO');
                    results[idx] = {
                        group: task.groupId,
                        repo: task.sourceName,
                        branch: task.branch,
                        status: 'ERRO_TAREFA',
                        removed: 0,
                        uploaded: 0,
                        files: 0,
                        errors: 1,
                        duration: fmtDuration(Date.now() - start),
                    };
                }
                const result = results[idx];
                if (result) log(formatTaskResult(result, idx + 1, tasks.length));
            }
        });

        const workerResults = await Promise.allSettled(workers);
        for (const result of workerResults) {
            if (result.status === 'rejected') throw result.reason;
        }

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
        try {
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
