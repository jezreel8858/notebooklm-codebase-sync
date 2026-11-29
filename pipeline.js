'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { loadEnvFile, maskSecrets, parseBool } = require('./src/_lib_env');
const { loadPipelineConfig } = require('./src/_lib_config');
const { formatMB, validateFileForNotebookLM } = require('./src/_lib_limits');

// ===================== PARSER DE ARGUMENTOS CLI =====================
function parseCliArgs(argv) {
    const opts = {
        configPath: path.join(__dirname, 'pipeline.config.ts'),
        envPath: path.join(__dirname, '.env'),
        force: false,
        dryRun: false,
        verbose: false,
        validateOnly: false,
        includeDisabled: false,
        skipGit: false,
        skipCodegraph: false,
        skipRepomix: false,
        skipUpload: false,
        branchOverride: null,
        concurrency: null,
        uploadConcurrency: null,
        onlyGroups: [],
        onlyRepos: [],
        help: false,
    };

    const splitCsv = (val) =>
        String(val || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const next = () => {
            if (i + 1 >= argv.length) throw new Error(`Argumento ausente apos ${arg}`);
            return argv[++i];
        };

        switch (arg) {
            case '-h':
            case '--help':
                opts.help = true;
                break;
            case '-c':
            case '--config':
                opts.configPath = next();
                break;
            case '-e':
            case '--env':
                opts.envPath = next();
                break;
            case '-g':
            case '--group':
                opts.onlyGroups.push(...splitCsv(next()));
                break;
            case '-r':
            case '--repo':
                opts.onlyRepos.push(...splitCsv(next()));
                break;
            case '-b':
            case '--branch':
                opts.branchOverride = next();
                break;
            case '--concurrency':
                opts.concurrency = Number(next());
                break;
            case '--upload-concurrency':
                opts.uploadConcurrency = Number(next());
                break;
            case '--force':
                opts.force = true;
                break;
            case '--dry-run':
                opts.dryRun = true;
                break;
            case '--verbose':
                opts.verbose = true;
                break;
            case '--validate-only':
                opts.validateOnly = true;
                break;
            case '--include-disabled':
                opts.includeDisabled = true;
                break;
            case '--skip-git':
                opts.skipGit = true;
                break;
            case '--skip-codegraph':
                opts.skipCodegraph = true;
                break;
            case '--skip-repomix':
                opts.skipRepomix = true;
                break;
            case '--skip-upload':
                opts.skipUpload = true;
                break;
            default:
                throw new Error(`Opcao desconhecida: ${arg} (use --help para ver as opcoes)`);
        }
    }

    return opts;
}

function printHelp() {
    console.log(`
Uso: node pipeline.js [opcoes]

Opcoes:
  -c, --config <path>           Caminho do arquivo de configuracao .ts/.js/.json (padrao: ./pipeline.config.ts)
  -e, --env <path>              Caminho do arquivo .env (padrao: ./.env)
  -g, --group <ids>             Executa apenas os grupos informados (aceita virgula ou repeticao)
  -r, --repo <nomes>            Executa apenas os repositorios informados (aceita virgula ou repeticao)
  -b, --branch <branch>         Sobrescreve temporariamente a branch de todos os repos filtrados
      --concurrency <n>         Numero de repositorios processados em paralelo
      --upload-concurrency <n>  Numero maximo global de uploads simultaneos no NotebookLM
      --force                   Forca rebuild/upload mesmo sem novos commits
      --dry-run                 Executa geracao local mas simula remocao e upload no NotebookLM
      --validate-only           Apenas valida .env, pipeline.config.ts, perfis e plano de execucao
      --include-disabled        Inclui grupos/repos marcados com "enabled": false
      --skip-git                Pula clone/fetch/reset (usa o diretorio local como esta)
      --skip-codegraph          Pula build e dump do Codegraph
      --skip-repomix            Pula geracao e split do Repomix
      --skip-upload             Gera apenas os arquivos locais sem enviar ao NotebookLM
      --verbose                 Exibe saida completa dos comandos externos no console
  -h, --help                    Exibe esta ajuda
`);
}

// ===================== UTILITARIOS =====================
function nowFileStamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function nowLogStamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function fmtDuration(ms) {
    return `${(ms / 1000).toFixed(1)}s`;
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isProcessAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err.code === 'EPERM';
    }
}

/**
 * Mutex simples por chave para serializar operacoes criticas (ex: listagem/remocao por notebookId).
 */
function createKeyedMutex() {
    const chains = new Map();
    return async function runExclusive(key, fn) {
        const prev = chains.get(key) || Promise.resolve();
        let release;
        const next = new Promise((resolve) => {
            release = resolve;
        });
        chains.set(key, prev.then(() => next));
        await prev;
        try {
            return await fn();
        } finally {
            release();
            if (chains.get(key) === next) {
                chains.delete(key);
            }
        }
    };
}

/**
 * Semaforo global para limitar a quantidade de uploads simultaneos em toda a pipeline.
 */
function createSemaphore(maxConcurrency) {
    const limit = Math.max(1, Number(maxConcurrency) || 1);
    let active = 0;
    const queue = [];

    const release = () => {
        active--;
        if (queue.length > 0) {
            const next = queue.shift();
            next();
        }
    };

    return async function runLimited(fn) {
        if (active >= limit) {
            await new Promise((resolve) => queue.push(resolve));
        }
        active++;
        try {
            return await fn();
        } finally {
            release();
        }
    };
}

// ===================== EXECUCAO PRINCIPAL =====================
async function main() {
    let cli;
    try {
        cli = parseCliArgs(process.argv.slice(2));
    } catch (err) {
        console.error(`[ERRO] ${err.message}`);
        process.exit(1);
    }

    if (cli.help) {
        printHelp();
        return;
    }

    // 1. Carrega .env antes de ler o pipeline.config.ts para permitir process.env e ${VAR}
    const envInfo = loadEnvFile(cli.envPath);
    if (!cli.force && parseBool(process.env.FORCE_BUILD, false)) {
        cli.force = true;
    }

    // 2. Carrega e valida pipeline.config.ts
    const { config, tasks, warnings } = await loadPipelineConfig(cli.configPath, cli);

    const reposDir = path.join(config.baseDir, 'repos');
    const configsDir = path.join(config.baseDir, 'configs');
    const logsDir = path.join(config.baseDir, 'logs');
    const lockFile = path.join(config.baseDir, 'pipeline.lock');
    const jsDumpScript = path.join(__dirname, './src/_dump_codegraph_db.js');
    const jsSplitScript = path.join(__dirname, './src/_split_repomix_md.js');

    const resolveProfileFile = (filename) => {
        if (path.isAbsolute(filename)) return filename;
        const inConfigs = path.join(configsDir, filename);
        if (fs.existsSync(inConfigs)) return inConfigs;
        const inBase = path.join(config.baseDir, filename);
        if (fs.existsSync(inBase)) return inBase;
        return path.join(__dirname, 'configs', filename);
    };

    // Modo --validate-only: imprime plano e encerra sem tocar em git/logs/lock
    if (cli.validateOnly) {
        console.log(`[VALIDACAO] Projeto: ${config.projectName}`);
        console.log(`[VALIDACAO] .env: ${envInfo.loadedPath || '(nao encontrado, usando apenas ambiente do sistema)'}`);
        console.log(`[VALIDACAO] Config: ${config.configPath}`);
        console.log(`[VALIDACAO] BaseDir: ${config.baseDir}`);
        console.log(`[VALIDACAO] Concorrencia Repos: ${config.runtime.concurrency} | Concorrencia Uploads: ${config.runtime.uploadConcurrency}`);
        for (const w of warnings) console.warn(`[AVISO] ${w}`);
        console.log(`[VALIDACAO] Tasks planejadas (${tasks.length}):`);
        for (const t of tasks) {
            const prof = config.profiles[t.profile];
            const cgOk = !t.enableCodegraph || (prof?.codegraph && fs.existsSync(resolveProfileFile(prof.codegraph)));
            const rmOk = !t.enableRepomix || (prof?.repomix && fs.existsSync(resolveProfileFile(prof.repomix)));
            console.log(
                `  - [${t.groupId}] ${t.repoSlug} | branch=${t.branch} | profile=${t.profile} | source=${t.sourceName} | nb=${t.notebookId || '-'} | cfg=${cgOk && rmOk ? 'OK' : 'AUSENTE'}`
            );
        }
        return;
    }

    fs.mkdirSync(reposDir, { recursive: true });
    fs.mkdirSync(logsDir, { recursive: true });

    // Rotacao de logs antigos
    try {
        const existingLogs = fs
            .readdirSync(logsDir)
            .filter((f) => /^pipeline_\d{8}_\d{6}\.log$/.test(f))
            .sort();
        const excess = existingLogs.length - (config.runtime.maxLogFiles - 1);
        for (let i = 0; i < excess; i++) {
            fs.rmSync(path.join(logsDir, existingLogs[i]), { force: true });
        }
    } catch (_) {}

    const logFile = path.join(logsDir, `pipeline_${nowFileStamp()}.log`);
    const logStream = fs.createWriteStream(logFile, { flags: 'a', encoding: 'utf8' });

    const sanitizeLog = (text) => maskSecrets(text, envInfo.secrets);

    function log(msg, level = 'INFO') {
        const safeMsg = sanitizeLog(msg);
        const line = `[${nowLogStamp()}] [${level}] ${safeMsg}`;
        if (level === 'ERRO') console.error(line);
        else if (level === 'AVISO') console.warn(line);
        else console.log(line);
        logStream.write(line + '\n');
    }

    function logRawToFile(chunk) {
        logStream.write(sanitizeLog(chunk));
    }

    function runCmd(cmd, cmdArgs, { cwd = config.baseDir, env = {}, echoToConsole = false } = {}) {
        return new Promise((resolve) => {
            const start = Date.now();
            logRawToFile(`\n>>> CMD (${cwd}): ${cmd} ${cmdArgs.join(' ')}\n`);

            const child = spawn(cmd, cmdArgs, {
                cwd,
                shell: process.platform === 'win32',
                env: { ...process.env, ...env },
                windowsHide: true,
            });

            let stdoutBuf = '';
            let stderrBuf = '';

            child.stdout.on('data', (data) => {
                const text = data.toString('utf8');
                stdoutBuf += text;
                logRawToFile(text);
                if (echoToConsole || cli.verbose) process.stdout.write(sanitizeLog(text));
            });

            child.stderr.on('data', (data) => {
                const text = data.toString('utf8');
                stderrBuf += text;
                logRawToFile(text);
                if (echoToConsole || cli.verbose) process.stderr.write(sanitizeLog(text));
            });

            child.on('error', (err) => {
                logRawToFile(`[SPAWN ERROR] ${err.message}\n`);
                resolve({ code: 1, stdout: stdoutBuf, stderr: err.message, ms: Date.now() - start });
            });

            child.on('close', (code) => {
                resolve({ code: code ?? 1, stdout: stdoutBuf, stderr: stderrBuf, ms: Date.now() - start });
            });
        });
    }

    async function commandExists(bin) {
        const checker = process.platform === 'win32' ? 'where' : 'which';
        const res = await runCmd(checker, [bin]);
        return res.code === 0;
    }

    function buildGitAuthArgs(task) {
        if (!task.gitAuthFromEnv) return [];
        if (!/^https?:\/\//i.test(task.url)) return [];
        const token = process.env.GIT_TOKEN;
        if (!token) return [];
        const user = process.env.GIT_USERNAME || 'oauth2';
        const b64 = Buffer.from(`${user}:${token}`, 'utf8').toString('base64');
        return ['-c', `http.extraHeader=Authorization: Basic ${b64}`];
    }

    // Estado persistente (.pipeline-state.json)
    function loadState() {
        try {
            if (fs.existsSync(config.runtime.stateFile)) {
                return JSON.parse(fs.readFileSync(config.runtime.stateFile, 'utf8'));
            }
        } catch (err) {
            log(`Falha ao ler state file (${err.message}); iniciando estado limpo.`, 'AVISO');
        }
        return {};
    }

    const stateMutex = createKeyedMutex();
    const stateData = loadState();

    async function saveTaskState(stateKey, record) {
        await stateMutex('state-file', async () => {
            stateData[stateKey] = record;
            fs.writeFileSync(config.runtime.stateFile, JSON.stringify(stateData, null, 2), 'utf8');
        });
    }

    // Lock com verificacao de PID ativo
    if (fs.existsSync(lockFile)) {
        const rawLock = fs.readFileSync(lockFile, 'utf8');
        const pidMatch = rawLock.match(/PID=(\d+)/);
        const existingPid = pidMatch ? Number(pidMatch[1]) : null;
        if (existingPid && isProcessAlive(existingPid)) {
            log(`Outra instancia da pipeline ja esta em execucao (PID=${existingPid}). Abortando.`, 'ERRO');
            logStream.end();
            process.exit(1);
        }
        log('Removendo pipeline.lock residual de execucao encerrada.', 'AVISO');
        fs.rmSync(lockFile, { force: true });
    }
    fs.writeFileSync(lockFile, `${nowLogStamp()} PID=${process.pid}\n`);

    const cleanupLock = () => {
        try { fs.rmSync(lockFile, { force: true }); } catch (_) {}
    };

    const onSignal = (sig) => {
        log(`Execucao interrompida (${sig}).`, 'AVISO');
        cleanupLock();
        logStream.end();
        process.exit(130);
    };
    process.on('SIGINT', () => onSignal('SIGINT'));
    process.on('SIGTERM', () => onSignal('SIGTERM'));

    // ===================== HELPERS DE ARTEFATOS E NOTEBOOKLM =====================
    function cleanupOldArtifacts(repoPath, sourceName) {
        const esc = escapeRegex(sourceName);
        const files = fs.readdirSync(repoPath);
        const patterns = [
            /^_repomix-full\.md$/i,
            new RegExp(`^${esc}(\\.\\d+)?\\.md$`, 'i'),
            new RegExp(`^${esc}-graph(-\\d+)?\\.txt$`, 'i'),
            new RegExp(`^${esc}-codegraph-part\\d+\\.txt$`, 'i'),
            new RegExp(`^${esc}.*\\.dot$`, 'i'),
        ];

        for (const f of files) {
            if (patterns.some((rx) => rx.test(f))) {
                fs.rmSync(path.join(repoPath, f), { force: true });
            }
        }
        fs.rmSync(path.join(repoPath, '.codegraph'), { recursive: true, force: true });
    }

    function collectUploadFiles(repoPath, sourceName) {
        const esc = escapeRegex(sourceName);
        const files = fs.readdirSync(repoPath);
        const mdSingle = new RegExp(`^${esc}\\.md$`, 'i');
        const mdPart = new RegExp(`^${esc}\\.(\\d+)\\.md$`, 'i');
        const graphSingle = new RegExp(`^${esc}-graph\\.txt$`, 'i');
        const graphPart = new RegExp(`^${esc}-graph-(\\d+)\\.txt$`, 'i');

        const matched = files.filter(
            (f) => mdSingle.test(f) || mdPart.test(f) || graphSingle.test(f) || graphPart.test(f)
        );
        matched.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
        return matched.map((f) => path.join(repoPath, f));
    }

    function isSourceFromRepo(sourceTitle, sourceName) {
        if (!sourceTitle) return false;
        const title = sourceTitle.trim();
        const esc = escapeRegex(sourceName);
        const patterns = [
            new RegExp(`^${esc}(?:\\.\\d+)?(?:\\.md)?$`, 'i'),
            new RegExp(`^${esc}-graph(?:-\\d+)?(?:\\.txt)?$`, 'i'),
            new RegExp(`^${esc}-codegraph-part\\d+(?:\\.txt)?$`, 'i'),
        ];
        return patterns.some((rx) => rx.test(title));
    }

    function parseSourcesJson(rawOutput) {
        const trimmed = (rawOutput || '').trim();
        if (!trimmed) return [];

        let parsed = null;
        try {
            parsed = JSON.parse(trimmed);
        } catch (_) {
            const firstBracket = trimmed.indexOf('[');
            const firstBrace = trimmed.indexOf('{');
            let start = -1;
            let end = -1;
            if (firstBracket !== -1 && (firstBrace === -1 || firstBracket < firstBrace)) {
                start = firstBracket;
                end = trimmed.lastIndexOf(']');
            } else if (firstBrace !== -1) {
                start = firstBrace;
                end = trimmed.lastIndexOf('}');
            }
            if (start !== -1 && end > start) {
                parsed = JSON.parse(trimmed.slice(start, end + 1));
            }
        }

        const list = Array.isArray(parsed)
            ? parsed
            : Array.isArray(parsed?.sources)
                ? parsed.sources
                : Array.isArray(parsed?.data)
                    ? parsed.data
                    : [];

        return list
            .map((item) => ({
                id: item.id || item.source_id || item.sourceId || '',
                title: item.title || item.name || item.display_name || item.displayName || '',
            }))
            .filter((s) => s.id);
    }

    async function listNotebookSources(notebookId, tag) {
        const res = await runCmd(config.runtime.binaries.nlm, ['source', 'list', notebookId, '--json']);
        if (res.code !== 0) {
            log(`${tag} [6/6 UPLOAD] Falha ao listar fontes do NotebookLM (exit ${res.code}).`, 'AVISO');
            return null;
        }
        try {
            return parseSourcesJson(res.stdout);
        } catch (err) {
            log(`${tag} [6/6 UPLOAD] Falha ao interpretar JSON de 'nlm source list': ${err.message}`, 'AVISO');
            return null;
        }
    }

    async function removeOldRepoSources(notebookId, sourceName, tag) {
        log(`${tag} [6/6 UPLOAD] Buscando fontes antigas de "${sourceName}" em ${notebookId}...`);
        const allSources = await listNotebookSources(notebookId, tag);
        if (!allSources) {
            return { removed: 0, deleteErrors: 0 };
        }

        const oldSources = allSources.filter((s) => isSourceFromRepo(s.title, sourceName));
        if (oldSources.length === 0) {
            log(`${tag} [6/6 UPLOAD] Nenhuma fonte antiga encontrada para "${sourceName}".`);
            return { removed: 0, deleteErrors: 0 };
        }

        log(`${tag} [6/6 UPLOAD] Encontrada(s) ${oldSources.length} fonte(s) antiga(s) para remover.`);
        let removed = 0;
        let deleteErrors = 0;

        for (const src of oldSources) {
            if (cli.dryRun) {
                log(`${tag} [6/6 UPLOAD] [DRY-RUN] Removeria fonte antiga: "${src.title}" (${src.id})`);
                removed++;
                continue;
            }

            const delRes = await runCmd(config.runtime.binaries.nlm, ['source', 'delete', src.id, '--confirm']);
            if (delRes.code === 0) {
                log(`${tag} [6/6 UPLOAD] [REMOVIDO] "${src.title}" (${src.id}) em ${fmtDuration(delRes.ms)}`);
                removed++;
            } else {
                log(
                    `${tag} [6/6 UPLOAD] [AVISO] Falha ao remover "${src.title}" (${src.id}) - exit ${delRes.code}.`,
                    'AVISO'
                );
                deleteErrors++;
            }
        }

        return { removed, deleteErrors };
    }

    const notebookCleanupMutex = createKeyedMutex();
    const globalUploadSemaphore = createSemaphore(config.runtime.uploadConcurrency);

    async function uploadSingleFile(task, filePath, tag) {
        const fileName = path.basename(filePath);

        if (cli.dryRun) {
            log(`${tag} [6/6 UPLOAD] [DRY-RUN] Upload simulado com sucesso: ${fileName}`);
            return true;
        }

        for (let attempt = 1; attempt <= task.uploadRetries + 1; attempt++) {
            const upRes = await runCmd(config.runtime.binaries.nlm, [
                'source',
                'add',
                task.notebookId,
                '--file',
                filePath,
                '--wait',
            ]);

            if (upRes.code === 0) {
                log(`${tag} [6/6 UPLOAD] [OK] Enviado: ${fileName} (${fmtDuration(upRes.ms)})`);
                return true;
            }

            log(
                `${tag} [6/6 UPLOAD] [AVISO] Tentativa ${attempt} falhou para ${fileName} (exit ${upRes.code}).`,
                'AVISO'
            );
            if (attempt <= task.uploadRetries) {
                await sleep(task.uploadRetryDelayMs);
            }
        }

        log(`${tag} [6/6 UPLOAD] [ERRO] Falha definitiva ao enviar ${fileName}.`, 'ERRO');
        return false;
    }

    // ===================== PROCESSAMENTO POR TASK =====================
    async function processTask(task, index, total) {
        const tag = `[${index}/${total} ${task.groupId}/${task.repoSlug}]`;
        const repoPath = path.join(reposDir, task.localDirName);
        const startTime = Date.now();
        const gitBin = config.runtime.binaries.git;
        const gitAuthArgs = buildGitAuthArgs(task);

        const summary = {
            group: task.groupId,
            repo: task.sourceName,
            branch: task.branch,
            profile: task.profile,
            status: 'OK',
            files: 0,
            removed: 0,
            uploaded: 0,
            errors: 0,
            duration: '',
        };

        log('========================================================');
        log(`${tag} Iniciando | branch=${task.branch} | profile=${task.profile} | source=${task.sourceName}`);

        // ETAPA 1/6: GIT
        let currentCommit = 'local';
        const prevState = stateData[task.stateKey];

        if (cli.skipGit) {
            if (!fs.existsSync(repoPath)) {
                log(`${tag} [1/6 GIT] --skip-git ativo, mas pasta nao existe: ${repoPath}`, 'ERRO');
                summary.status = 'ERRO_GIT';
                summary.duration = fmtDuration(Date.now() - startTime);
                return summary;
            }
            const rev = await runCmd(gitBin, ['-C', repoPath, 'rev-parse', 'HEAD']);
            if (rev.code === 0) currentCommit = rev.stdout.trim();
            log(`${tag} [1/6 GIT] --skip-git ativo. Usando estado local (${currentCommit.slice(0, 7)}).`);
        } else if (!fs.existsSync(path.join(repoPath, '.git'))) {
            log(`${tag} [1/6 GIT] Clonando ${task.url} (branch ${task.branch})...`);
            const cloneArgs = [...gitAuthArgs, 'clone', '-q', '-b', task.branch];
            if (task.gitShallowClone) cloneArgs.push('--depth', '1');
            cloneArgs.push(task.url, repoPath);

            const res = await runCmd(gitBin, cloneArgs);
            if (res.code !== 0) {
                log(`${tag} [1/6 GIT] Falha ao clonar (exit ${res.code}). Pulando.`, 'ERRO');
                summary.status = 'ERRO_GIT';
                summary.duration = fmtDuration(Date.now() - startTime);
                return summary;
            }
            currentCommit = (await runCmd(gitBin, ['-C', repoPath, 'rev-parse', 'HEAD'])).stdout.trim();
        } else {
            log(`${tag} [1/6 GIT] Atualizando branch ${task.branch}...`);
            const oldHash = (await runCmd(gitBin, ['-C', repoPath, 'rev-parse', 'HEAD'])).stdout.trim();

            const fetchArgs = [...gitAuthArgs, '-C', repoPath, 'fetch', '-q', 'origin', task.branch];
            const fetchRes = await runCmd(gitBin, fetchArgs);
            if (fetchRes.code !== 0) {
                log(`${tag} [1/6 GIT] Falha no git fetch (exit ${fetchRes.code}). Pulando.`, 'ERRO');
                summary.status = 'ERRO_GIT';
                summary.duration = fmtDuration(Date.now() - startTime);
                return summary;
            }

            // Garante checkout local acompanhando a branch configurada
            const checkoutRes = await runCmd(gitBin, ['-C', repoPath, 'checkout', '-q', '-B', task.branch, `origin/${task.branch}`]);
            if (checkoutRes.code !== 0) {
                log(`${tag} [1/6 GIT] Falha no git checkout -B ${task.branch} (exit ${checkoutRes.code}).`, 'ERRO');
                summary.status = 'ERRO_GIT';
                summary.duration = fmtDuration(Date.now() - startTime);
                return summary;
            }

            await runCmd(gitBin, ['-C', repoPath, 'reset', '-q', '--hard', `origin/${task.branch}`]);
            currentCommit = (await runCmd(gitBin, ['-C', repoPath, 'rev-parse', 'HEAD'])).stdout.trim();

            const sameCommitAsPrevRun =
                prevState &&
                prevState.status === 'OK' &&
                prevState.commit === currentCommit &&
                prevState.branch === task.branch &&
                prevState.profile === task.profile &&
                prevState.notebookId === (task.enableUpload ? task.notebookId : '');

            if (oldHash !== currentCommit) {
                log(`${tag} [1/6 GIT] Novos commits detectados: ${oldHash.slice(0, 7)} -> ${currentCommit.slice(0, 7)}`);
            } else if (cli.force) {
                log(`${tag} [1/6 GIT] Sem novos commits, mas --force ativo.`);
            } else if (!sameCommitAsPrevRun) {
                log(`${tag} [1/6 GIT] Commit igual ao local, mas estado anterior divergente/pendente. Reprocessando.`);
            } else {
                log(`${tag} [1/6 GIT] Sem alteracoes desde o ultimo envio OK (${currentCommit.slice(0, 7)}). Pulando.`);
                summary.status = 'PULADO';
                summary.duration = fmtDuration(Date.now() - startTime);
                return summary;
            }
        }

        // ETAPA 2/6: PERFIL E LIMPEZA
        const profile = config.profiles[task.profile] || {};
        const cgFile = task.enableCodegraph && profile.codegraph ? resolveProfileFile(profile.codegraph) : null;
        const rmFile = task.enableRepomix && profile.repomix ? resolveProfileFile(profile.repomix) : null;

        if (task.enableCodegraph && (!cgFile || !fs.existsSync(cgFile))) {
            log(`${tag} [2/6 CONFIG] Config do Codegraph ausente: ${cgFile}`, 'ERRO');
            summary.status = 'ERRO_CONFIG';
            summary.duration = fmtDuration(Date.now() - startTime);
            return summary;
        }
        if (task.enableRepomix && (!rmFile || !fs.existsSync(rmFile))) {
            log(`${tag} [2/6 CONFIG] Config do Repomix ausente: ${rmFile}`, 'ERRO');
            summary.status = 'ERRO_CONFIG';
            summary.duration = fmtDuration(Date.now() - startTime);
            return summary;
        }

        log(`${tag} [2/6 CONFIG] Aplicando perfil "${task.profile}" e limpando artefatos antigos...`);
        cleanupOldArtifacts(repoPath, task.sourceName);

        if (task.enableCodegraph) {
            fs.copyFileSync(cgFile, path.join(repoPath, '.codegraphrc.json'));
        }

        if (task.enableRepomix) {
            const rmConfig = JSON.parse(fs.readFileSync(rmFile, 'utf8'));
            rmConfig.output = rmConfig.output || {};
            rmConfig.output.filePath = '_repomix-full.md';
            delete rmConfig.output.splitOutput;
            rmConfig.output.git = rmConfig.output.git || {};
            rmConfig.output.git.sortByChanges = false;

            rmConfig.ignore = rmConfig.ignore || {};
            rmConfig.ignore.customPatterns = Array.from(
                new Set([
                    ...(rmConfig.ignore.customPatterns || []),
                    '*-graph.txt',
                    '*-graph-*.txt',
                    '*-codegraph-part*.txt',
                    `${task.sourceName}.md`,
                    `${task.sourceName}.*.md`,
                ])
            );

            fs.writeFileSync(path.join(repoPath, 'repomix.config.json'), JSON.stringify(rmConfig, null, 2));
        }

        // ETAPA 3/6 & 4/6: CODEGRAPH + DB DUMP
        if (task.enableCodegraph) {
            log(`${tag} [3/6 CODEGRAPH] Executando codegraph build...`);
            const cgRes = await runCmd(config.runtime.binaries.codegraph, ['build', '.'], { cwd: repoPath });
            if (cgRes.code !== 0) {
                log(`${tag} [3/6 CODEGRAPH] Falha no codegraph build (exit ${cgRes.code}, ${fmtDuration(cgRes.ms)}).`, 'ERRO');
                summary.status = 'ERRO_CODEGRAPH';
                summary.duration = fmtDuration(Date.now() - startTime);
                return summary;
            }
            log(`${tag} [3/6 CODEGRAPH] Concluido em ${fmtDuration(cgRes.ms)}.`);

            const graphDbPath = path.join(repoPath, '.codegraph', 'graph.db');
            if (fs.existsSync(graphDbPath)) {
                log(`${tag} [4/6 DBDUMP] Exportando graph.db...`);
                const dumpRes = await runCmd(
                    process.execPath,
                    [
                        jsDumpScript,
                        path.join('.codegraph', 'graph.db'),
                        `${task.sourceName}-graph`,
                        String(task.limits.dbMaxBytes),
                        task.sourceName,
                        String(task.limits.dbMaxWords),
                        task.branch,
                    ],
                    { cwd: repoPath, echoToConsole: true }
                );
                if (dumpRes.code !== 0) {
                    log(`${tag} [4/6 DBDUMP] Falha no dump do graph.db (exit ${dumpRes.code}).`, 'AVISO');
                }
            } else {
                log(`${tag} [4/6 DBDUMP] Arquivo .codegraph/graph.db nao encontrado; seguindo sem grafo.`, 'AVISO');
            }
        } else {
            log(`${tag} [3-4/6 CODEGRAPH] Desabilitado para este repositorio.`);
        }

        // ETAPA 5/6: REPOMIX + SPLIT
        if (task.enableRepomix) {
            log(`${tag} [5/6 REPOMIX] Gerando _repomix-full.md...`);
            const rmRes = await runCmd(config.runtime.binaries.repomix, [], {
                cwd: repoPath,
                env: { NODE_OPTIONS: `--max-old-space-size=${task.repomixMaxOldSpaceMb}` },
            });
            const fullMdPath = path.join(repoPath, '_repomix-full.md');
            if (rmRes.code !== 0 || !fs.existsSync(fullMdPath)) {
                log(`${tag} [5/6 REPOMIX] Falha ao gerar _repomix-full.md (exit ${rmRes.code}, ${fmtDuration(rmRes.ms)}).`, 'ERRO');
                summary.status = 'ERRO_REPOMIX';
                summary.duration = fmtDuration(Date.now() - startTime);
                return summary;
            }
            log(`${tag} [5/6 REPOMIX] Concluido em ${fmtDuration(rmRes.ms)}. Iniciando split...`);

            const splitRes = await runCmd(
                process.execPath,
                [
                    jsSplitScript,
                    '_repomix-full.md',
                    task.sourceName,
                    String(task.limits.rmMaxBytes),
                    task.sourceName,
                    String(task.limits.rmMaxWords),
                    task.branch,
                ],
                { cwd: repoPath, echoToConsole: true }
            );

            if (splitRes.code !== 0) {
                log(`${tag} [5/6 SPLIT] Falha ao dividir _repomix-full.md (exit ${splitRes.code}).`, 'ERRO');
                summary.status = 'ERRO_SPLIT';
                summary.duration = fmtDuration(Date.now() - startTime);
                return summary;
            }
            fs.rmSync(fullMdPath, { force: true });
        } else {
            log(`${tag} [5/6 REPOMIX] Desabilitado para este repositorio.`);
        }

        // ETAPA 6/6: VALIDACAO PRE-UPLOAD + LIMPEZA REMOTA + UPLOAD PARALELO NOTEBOOKLM
        const uploadFiles = collectUploadFiles(repoPath, task.sourceName);
        summary.files = uploadFiles.length;

        if (uploadFiles.length === 0) {
            log(`${tag} [6/6 UPLOAD] Nenhum artefato gerado.`, 'AVISO');
            summary.status = 'SEM_ARQUIVOS';
            summary.duration = fmtDuration(Date.now() - startTime);
            return summary;
        }

        const validFiles = [];
        for (const filePath of uploadFiles) {
            const fileName = path.basename(filePath);
            const check = validateFileForNotebookLM(filePath);
            if (!check.ok) {
                log(`${tag} [6/6 UPLOAD] [BLOQUEADO] ${fileName}: ${check.reason}`, 'ERRO');
                summary.errors++;
            } else {
                log(
                    `${tag} [6/6 UPLOAD] Validado: ${fileName} (${formatMB(check.bytes)} MB | ${check.words.toLocaleString('pt-BR')} palavras)`
                );
                validFiles.push(filePath);
            }
        }

        if (validFiles.length === 0) {
            log(`${tag} [6/6 UPLOAD] Nenhum arquivo valido para envio. Fontes antigas preservadas.`, 'ERRO');
            summary.status = 'ERRO_VALIDACAO';
            summary.duration = fmtDuration(Date.now() - startTime);
            return summary;
        }

        if (!task.enableUpload) {
            log(`${tag} [6/6 UPLOAD] Upload desabilitado (--skip-upload ou configuracao). Artefatos mantidos em ${repoPath}.`);
            summary.status = summary.errors > 0 ? 'PARCIAL' : 'LOCAL_OK';
            summary.duration = fmtDuration(Date.now() - startTime);
            return summary;
        }

        // 6.2 Limpeza de fontes antigas serializada por notebookId para evitar race condition na listagem
        const { removed } = await notebookCleanupMutex(task.notebookId || 'dry-run', () =>
            removeOldRepoSources(task.notebookId, task.sourceName, tag)
        );
        summary.removed = removed;

        // 6.3 Uploads em paralelo controlados pelo semaforo global (uploadConcurrency)
        log(
            `${tag} [6/6 UPLOAD] Enviando ${validFiles.length} arquivo(s) para ${task.notebookId} (concorrencia global de upload: ${config.runtime.uploadConcurrency})...`
        );

        const uploadResults = await Promise.all(
            validFiles.map((filePath) =>
                globalUploadSemaphore(() => uploadSingleFile(task, filePath, tag))
            )
        );

        for (const ok of uploadResults) {
            if (ok) summary.uploaded++;
            else summary.errors++;
        }

        summary.status = summary.errors > 0 ? 'PARCIAL' : 'OK';
        summary.duration = fmtDuration(Date.now() - startTime);

        if (!cli.dryRun) {
            await saveTaskState(task.stateKey, {
                commit: currentCommit,
                branch: task.branch,
                profile: task.profile,
                notebookId: task.notebookId,
                status: summary.status,
                updatedAt: new Date().toISOString(),
            });
        }

        return summary;
    }

    // ===================== EXECUCAO COM POOL DE CONCORRENCIA =====================
    const globalStart = Date.now();
    try {
        log(`=== INICIO DA PIPELINE: ${config.projectName} ===`);
        log(`.env: ${envInfo.loadedPath || '(nao encontrado, usando variaveis de ambiente)'}`);
        log(`Config: ${config.configPath}`);
        log(`BaseDir: ${config.baseDir}`);
        log(
            `Flags: force=${cli.force}, dryRun=${cli.dryRun}, verbose=${cli.verbose}, concurrency=${config.runtime.concurrency}, uploadConcurrency=${config.runtime.uploadConcurrency}, groups=${cli.onlyGroups.join(',') || 'todos'}, repos=${cli.onlyRepos.join(',') || 'todos'}`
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

        if (needsCodegraph && !fs.existsSync(jsDumpScript)) {
            throw new Error(`Script obrigatorio nao encontrado: ${jsDumpScript}`);
        }
        if (needsRepomix && !fs.existsSync(jsSplitScript)) {
            throw new Error(`Script obrigatorio nao encontrado: ${jsSplitScript}`);
        }

        const requiredBins = [];
        if (!cli.skipGit) requiredBins.push(config.runtime.binaries.git);
        if (needsCodegraph) requiredBins.push(config.runtime.binaries.codegraph);
        if (needsRepomix) requiredBins.push(config.runtime.binaries.repomix);
        if (needsUpload) requiredBins.push(config.runtime.binaries.nlm);

        for (const bin of requiredBins) {
            const exists = await commandExists(bin);
            if (!exists) {
                if (bin === config.runtime.binaries.nlm && cli.dryRun) {
                    log(`Comando '${bin}' nao encontrado no PATH (prosseguindo por ser --dry-run).`, 'AVISO');
                } else {
                    throw new Error(`Comando obrigatorio '${bin}' nao encontrado no PATH.`);
                }
            }
        }

        const results = new Array(tasks.length);
        let cursor = 0;
        const workerCount = Math.min(config.runtime.concurrency, tasks.length);

        const workers = Array.from({ length: workerCount }, async () => {
            while (true) {
                const idx = cursor++;
                if (idx >= tasks.length) break;
                results[idx] = await processTask(tasks[idx], idx + 1, tasks.length);
            }
        });

        await Promise.all(workers);

        log('========================================================');
        log(`=== RESUMO FINAL (Tempo total: ${fmtDuration(Date.now() - globalStart)}) ===`);
        for (const r of results) {
            log(
                `  - [${r.group.padEnd(20)}] ${r.repo.padEnd(36)} | ${r.branch.padEnd(14)} | ${r.status.padEnd(14)} | rem: ${String(r.removed).padStart(2)} | env: ${r.uploaded}/${r.files} | err: ${r.errors} | ${r.duration}`
            );
        }
        log(`Log salvo em: ${logFile}`);

        const hasHardFailure = results.some((r) => r.status.startsWith('ERRO_') || r.status === 'PARCIAL');
        if (hasHardFailure) {
            process.exitCode = 1;
        }
    } catch (err) {
        log(`Erro fatal na pipeline: ${err.message}`, 'ERRO');
        process.exitCode = 1;
    } finally {
        cleanupLock();
        logStream.end();
    }
}

main();
