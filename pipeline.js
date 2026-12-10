'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { finished } = require('node:stream/promises');
const { loadEnvFile, maskSecrets, parseBool } = require('./src/_lib_env');
const { loadPipelineConfig, hashIdentity } = require('./src/_lib_config');
const { captureSnapshot, resolveGitSnapshot, sha256, withRepomixBoundary } = require('./src/_lib_snapshot');
const { evidenceProfile, generateArtifacts, generationMetadata, readManifest, cleanupArtifacts, selectCode } = require('./src/_lib_artifacts');
const { readGraph } = require('./src/_dump_codegraph_db');
const { STATE_VERSION, isPublished, notebookClient, publish, validId } = require('./src/_lib_notebook');
const { acquireLock, commandEnvironment, commandInvocation, gitAuthEnvironment, resolvePipelineExecutable, writeJsonAtomic } = require('./src/_lib_runtime');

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
            case '--no-pause':
                // The Windows launcher handles this option.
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
        const tail = prev.then(() => next);
        chains.set(key, tail);
        await prev;
        try {
            return await fn();
        } finally {
            release();
            if (chains.get(key) === tail) {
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
        if (queue.length > 0) {
            const next = queue.shift();
            next();
        } else {
            active--;
        }
    };

    return async function runLimited(fn) {
        if (active >= limit) {
            await new Promise((resolve) => queue.push(resolve));
        } else {
            active++;
        }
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
    const artifactsDir = path.join(reposDir, '.artifacts');

    const resolveProfileFile = (filename) => {
        if (path.isAbsolute(filename)) return filename;
        const inConfigs = path.join(configsDir, filename);
        if (fs.existsSync(inConfigs)) return inConfigs;
        const inBase = path.join(config.baseDir, filename);
        if (fs.existsSync(inBase)) return inBase;
        return path.join(__dirname, 'configs', filename);
    };

    function readProfile(task) {
        const profile = config.profiles[task.profile] || {};
        const data = {};
        for (const [tool, enabled] of [['codegraph', task.enableCodegraph], ['repomix', task.enableRepomix]]) {
            if (!enabled) continue;
            const filename = typeof profile[tool] === 'string' && profile[tool].trim()
                ? resolveProfileFile(profile[tool])
                : null;
            try {
                if (!filename || !fs.statSync(filename).isFile()) throw new Error('arquivo ausente');
                const contents = JSON.parse(fs.readFileSync(filename, 'utf8').replace(/^\uFEFF/, ''));
                if (!contents || typeof contents !== 'object' || Array.isArray(contents)) {
                    throw new Error('esperado um objeto JSON');
                }
                data[tool] = tool === 'repomix' ? evidenceProfile(contents) : contents;
            } catch (err) {
                throw new Error(`Perfil ${task.profile} (${tool}, ${filename || 'caminho ausente'}): ${err.message}`);
            }
        }
        return data;
    }

    // Modo --validate-only: imprime plano e encerra sem tocar em git/logs/lock
    if (cli.validateOnly) {
        console.log(`[VALIDACAO] Projeto: ${config.projectName}`);
        console.log(`[VALIDACAO] .env: ${envInfo.loadedPath || '(nao encontrado, usando apenas ambiente do sistema)'}`);
        console.log(`[VALIDACAO] Config: ${config.configPath}`);
        console.log(`[VALIDACAO] BaseDir: ${config.baseDir}`);
        console.log(`[VALIDACAO] Concorrencia Repos: ${config.runtime.concurrency} | Concorrencia Uploads: ${config.runtime.uploadConcurrency}`);
        for (const w of warnings) console.warn(`[AVISO] ${w}`);
        console.log(`[VALIDACAO] Tasks planejadas (${tasks.length}):`);
        if (tasks.length === 0) {
            console.error('[ERRO] Nenhum repositorio habilitado corresponde aos filtros informados.');
            process.exitCode = 1;
        }
        for (const t of tasks) {
            let profileStatus = 'OK';
            try {
                readProfile(t);
            } catch (err) {
                profileStatus = 'INVALIDO';
                console.error(`[ERRO] [${t.groupId}/${t.repoSlug}] ${err.message}`);
                process.exitCode = 1;
            }
            console.log(
                `  - [${t.groupId}] ${t.repoSlug} | branch=${t.branch} | profile=${t.profile} | source=${t.sourceName} | nb=${t.notebookId || '-'} | cfg=${profileStatus}`
            );
        }
        return;
    }

    const executables = Object.fromEntries(Object.entries(config.runtime.binaries).map(([tool, bin]) =>
        [tool, resolvePipelineExecutable(tool, bin, config.baseDir)]
    ));
    fs.mkdirSync(reposDir, { recursive: true });
    fs.mkdirSync(logsDir, { recursive: true });
    const logFile = path.join(logsDir, `pipeline_${nowFileStamp()}.log`);
    let logStream;
    let logDone;
    let releaseLock;
    let interrupted = false;
    const abort = new AbortController();
    const onSignal = () => {
        interrupted = true;
        abort.abort();
    };

    const logSecrets = [
        ...envInfo.secrets,
        process.env.GIT_TOKEN,
        ...Object.entries(process.env).filter(([key]) => /^(?:NLM|NOTEBOOKLM)_.*(?:TOKEN|SECRET|PASSWORD|COOKIE|KEY)/i.test(key)).map(([, value]) => value),
    ];
    const sanitizeLog = (text) => maskSecrets(text, logSecrets);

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

    function runCmd(tool, cmdArgs, { cwd = config.baseDir, env = {}, binary = false, quiet = false, timeout } = {}) {
        if (interrupted) return Promise.resolve({ code: 130, stdout: '', notStarted: true });
        const cmd = tool === 'node' ? process.execPath : executables[tool];
        if (!cmd) return Promise.resolve({ code: 1, stdout: '', notStarted: true });
        const invocation = commandInvocation(cmd, cmdArgs);
        return new Promise((resolve) => {
            const start = Date.now();
            logRawToFile(`\n>>> CMD (${cwd}): ${cmd} ${quiet ? cmdArgs.slice(0, 2).join(' ') : cmdArgs.join(' ')}\n`);

            const child = spawn(invocation.executable, invocation.args, {
                cwd,
                shell: false,
                env: { ...commandEnvironment(tool), ...env },
                windowsHide: true,
                signal: timeout ? AbortSignal.any([abort.signal, AbortSignal.timeout(timeout)]) : abort.signal,
                ...invocation.options,
            });

            const chunks = [];
            let notStarted = false;

            child.stdout.on('data', (data) => {
                chunks.push(data);
                if (!quiet && !binary) {
                    const text = data.toString('utf8');
                    logRawToFile(text);
                    if (cli.verbose) process.stdout.write(sanitizeLog(text));
                }
            });

            child.stderr.on('data', (data) => {
                if (!quiet && !binary) {
                    const text = data.toString('utf8');
                    logRawToFile(text);
                    if (cli.verbose) process.stderr.write(sanitizeLog(text));
                }
            });

            child.on('error', (err) => {
                notStarted = err.name !== 'AbortError' && !child.pid;
                logRawToFile(`[SPAWN ERROR] ${err.message}\n`);
            });

            child.on('close', (code) => {
                const output = Buffer.concat(chunks);
                resolve({ code: code ?? 1, stdout: binary ? output : output.toString('utf8'), notStarted, ms: Date.now() - start });
            });
        });
    }

    // Estado persistente (.pipeline-state.json)
    function loadState() {
        try {
            if (fs.existsSync(config.runtime.stateFile)) {
                const state = JSON.parse(fs.readFileSync(config.runtime.stateFile, 'utf8'));
                if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('estado invalido');
                return state;
            }
        } catch (err) {
            throw new Error(`Falha ao ler o estado de publicação: ${err instanceof SyntaxError ? 'JSON inválido' : err.message}`);
        }
        return {};
    }

    const stateMutex = createKeyedMutex();
    const stateData = Object.create(null);

    async function saveTaskState(stateKey, record) {
        await stateMutex('state-file', async () => {
            const updated = { ...stateData, [stateKey]: record };
            fs.mkdirSync(path.dirname(config.runtime.stateFile), { recursive: true });
            writeJsonAtomic(config.runtime.stateFile, updated);
            stateData[stateKey] = record;
        });
    }

    function validatePendingState(state, notebookId) {
        const { pending } = state;
        const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
        const isIdList = (value) => Array.isArray(value) && value.every(validId);
        if (state.state_version !== STATE_VERSION || state.status !== 'PARCIAL' || state.notebookId !== notebookId ||
            !isRecord(pending) || !isRecord(state.active) ||
            !Object.values(state.active).every((source) => validId(source?.sourceId))) {
            throw new Error('Estado de publicação pendente inválido. Fontes anteriores e estado preservados.');
        }
        if (typeof pending.generationId !== 'string' || !/^[a-f0-9]{64}$/.test(pending.generationId) ||
            pending.generationId !== state.generationId) {
            throw new Error('Identidade pendente inválida. Fontes anteriores e estado preservados.');
        }
        if (!isRecord(pending.intents) || !Object.values(pending.intents).every((intent) =>
            isRecord(intent) && (!Object.hasOwn(intent, 'sourceId') || validId(intent.sourceId))) ||
            !isIdList(pending.baselineSourceIds) || !isIdList(pending.legacyOwnedIds) ||
            (Object.hasOwn(pending, 'cleanupIds') && !isIdList(pending.cleanupIds))) {
            throw new Error(`Estado de publicação pendente inválido para a geração ${pending.generationId}. Fontes anteriores e estado preservados.`);
        }
    }

    const notebookPublishMutex = createKeyedMutex();
    const globalUploadSemaphore = createSemaphore(config.runtime.uploadConcurrency);
    const client = notebookClient((args) => runCmd('nlm', args, {
        quiet: true, timeout: args[1] === 'add' ? 600_000 : 30_000,
    }));
    const generators = [
        __filename, require.resolve('./src/_lib_snapshot'), require.resolve('./src/_lib_artifacts'),
        require.resolve('./src/_dump_codegraph_db'), require.resolve('./src/_lib_limits'),
        require.resolve('./src/_lib_config'), require.resolve('./src/_lib_notebook'),
        require.resolve('./src/_lib_runtime'),
    ];
    const generator = hashIdentity(generators.map((file) => sha256(fs.readFileSync(file))));
    const versionProbes = new Map();
    async function toolVersions(task) {
        const names = [
            ...(!cli.skipGit ? ['git'] : []), ...(task.enableRepomix ? ['repomix'] : []),
            ...(task.enableCodegraph ? ['codegraph'] : []), ...(task.enableUpload && !cli.dryRun ? ['nlm'] : []),
        ];
        const versions = await Promise.all(names.map((tool) => {
            if (!versionProbes.has(tool)) {
                versionProbes.set(tool, runCmd(tool, ['--version'], { quiet: true, timeout: 20_000 }).then((res) => {
                    const version = res.stdout.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').trim().split(/\r?\n/)[0];
                    if (res.code || !version) throw new Error(`Versão efetiva de ${tool} indisponível.`);
                    return [tool, version];
                }));
            }
            return versionProbes.get(tool);
        }));
        return { node: process.version, ...Object.fromEntries(versions) };
    }

    async function analyzeGraph(work, snapshot, profile) {
        const configPath = path.join(work, 'codegraph-profile.json');
        const graphPath = path.join(work, 'graph.db');
        writeJsonAtomic(configPath, profile);
        // Project configs have precedence over --user-config. Keep tracked originals
        // available to Repomix and citations, while running CodeGraph with the task profile.
        const hidden = [];
        try {
            for (const name of ['.codegraphrc.json', '.codegraphrc', 'codegraph.config.json']) {
                if (snapshot.inventory.get(name)?.reason !== null) continue;
                fs.renameSync(path.join(snapshot.root, name), path.join(work, name));
                hidden.push(name);
            }
            const result = await runCmd('codegraph', ['--user-config', configPath, 'build', snapshot.root, '--db', graphPath], {
                cwd: snapshot.root, quiet: true, env: { CODEGRAPH_REGISTRY_PATH: path.join(work, 'codegraph-registry.json') },
            });
            if (result.code || !fs.existsSync(graphPath)) throw new Error(`Falha ao gerar graph.db (exit ${result.code}).`);
        } finally {
            for (const name of hidden) fs.renameSync(path.join(work, name), path.join(snapshot.root, name));
        }
        return graphPath;
    }

    function checkTitles(task, artifacts) {
        const titles = new Set(artifacts.map(({ displayTitle }) => displayTitle.normalize('NFC').toLowerCase()));
        for (const [key, other] of Object.entries(stateData)) {
            if (key === task.stateKey || other.notebookId !== task.notebookId || other.state_version !== STATE_VERSION) continue;
            const managed = [...Object.values(other.active ?? {}), ...Object.values(other.pending?.intents ?? {})];
            const collision = managed.find(({ displayTitle }) => titles.has(displayTitle.normalize('NFC').toLowerCase()));
            if (collision) throw new Error(`Colisão de configuração no notebook: ${collision.displayTitle} pertence a outra tarefa.`);
        }
    }

    // ===================== PROCESSAMENTO POR TASK =====================
    async function processTask(task, index, total) {
        const tag = `[${index}/${total} ${task.groupId}/${task.repoSlug}]`;
        let repoPath = path.join(reposDir, task.localDirName);
        const startTime = Date.now();
        const gitAuthEnv = gitAuthEnvironment(task.url, task.gitAuthFromEnv);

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
        const finish = (status) => {
            summary.status = status;
            summary.duration = fmtDuration(Date.now() - startTime);
            return summary;
        };
        let profiles;
        try {
            profiles = readProfile(task);
        } catch (err) {
            log(`${tag} [2/6 CONFIG] ${err.message}`, 'ERRO');
            return finish('ERRO_CONFIG');
        }

        const readOrigin = (directory) => runCmd('git', ['-C', directory, 'config', '--local', '--get', 'remote.origin.url'], { quiet: true });
        const sameOrigin = (configured, actual) => {
            const normalize = (url) => {
                if (/^(?:[a-z][a-z0-9+.-]*:\/\/|[^/\\]+@[^/\\]+:)/i.test(url)) return url;
                const absolute = path.resolve(config.baseDir, url);
                return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
            };
            return normalize(configured) === normalize(actual);
        };

        if (!fs.existsSync(repoPath) && task.legacyDirName) {
            const legacy = path.join(reposDir, task.legacyDirName);
            if (fs.existsSync(path.join(legacy, '.git')) && fs.lstatSync(legacy).isDirectory()) {
                const origin = await readOrigin(legacy);
                if (origin.code === 0 && sameOrigin(task.url, origin.stdout.trim())) {
                    if (cli.skipGit) {
                        repoPath = legacy;
                    } else {
                        const resolvedRepos = fs.realpathSync(reposDir);
                        if (path.dirname(fs.realpathSync(legacy)) !== resolvedRepos ||
                            path.dirname(repoPath) !== reposDir) {
                            throw new Error('Pasta de migracao fora do diretorio de repositorios.');
                        }
                        fs.renameSync(legacy, repoPath);
                        log(`${tag} Clone local migrado para ${task.localDirName}.`);
                    }
                }
            } else if (cli.skipGit && fs.existsSync(legacy) && fs.lstatSync(legacy).isDirectory()) {
                repoPath = legacy;
            }
        }
        if (fs.existsSync(repoPath) && !fs.lstatSync(repoPath).isDirectory()) {
            log(`${tag} [1/6 GIT] Esperado um diretorio local regular: ${repoPath}`, 'ERRO');
            return finish('ERRO_GIT');
        }

        // ETAPA 1/6: GIT
        if (cli.skipGit) {
            if (!fs.existsSync(repoPath)) {
                log(`${tag} [1/6 GIT] --skip-git ativo, mas pasta nao existe: ${repoPath}`, 'ERRO');
                return finish('ERRO_GIT');
            }
            log(`${tag} [1/6 GIT] --skip-git ativo. Usando a copia local.`);
        } else if (!fs.existsSync(path.join(repoPath, '.git'))) {
            log(`${tag} [1/6 GIT] Clonando o repositorio configurado (branch ${task.branch})...`);
            const cloneArgs = ['clone', '-q', '-b', task.branch];
            if (task.gitShallowClone) cloneArgs.push('--depth', '1');
            cloneArgs.push('--', task.url, repoPath);

            const res = await runCmd('git', cloneArgs, { env: gitAuthEnv, quiet: true });
            if (res.code !== 0) {
                log(`${tag} [1/6 GIT] Falha ao clonar (exit ${res.code}). Pulando.`, 'ERRO');
                return finish('ERRO_GIT');
            }
        } else {
            const origin = await readOrigin(repoPath);
            if (origin.code !== 0 || !sameOrigin(task.url, origin.stdout.trim())) {
                log(`${tag} [1/6 GIT] O origin da copia local difere do repositorio configurado: ${repoPath}`, 'ERRO');
                return finish('ERRO_GIT');
            }
            log(`${tag} [1/6 GIT] Atualizando branch ${task.branch}...`);
            const trackingRef = `refs/remotes/origin/${task.branch}`;
            const fetchArgs = ['-C', repoPath, 'fetch', '-q', '--', 'origin', `+refs/heads/${task.branch}:${trackingRef}`];
            const fetchRes = await runCmd('git', fetchArgs, { env: gitAuthEnv, quiet: true });
            if (fetchRes.code !== 0) {
                log(`${tag} [1/6 GIT] Falha no git fetch (exit ${fetchRes.code}). Pulando.`, 'ERRO');
                return finish('ERRO_GIT');
            }

            const checkoutRes = await runCmd('git', ['-C', repoPath, 'checkout', '-q', '-B', task.branch, trackingRef]);
            if (checkoutRes.code !== 0) {
                log(`${tag} [1/6 GIT] Falha no git checkout -B ${task.branch} (exit ${checkoutRes.code}).`, 'ERRO');
                return finish('ERRO_GIT');
            }

            const resetRes = await runCmd('git', ['-C', repoPath, 'reset', '-q', '--hard', trackingRef]);
            if (resetRes.code !== 0) {
                log(`${tag} [1/6 GIT] Falha no git reset (exit ${resetRes.code}).`, 'ERRO');
                return finish('ERRO_GIT');
            }
        }

        if (!task.enableRepomix && !task.enableCodegraph) return finish('SEM_ARQUIVOS');
        const versions = await toolVersions(task);
        const git = (args, options) => runCmd('git', args, { ...options, quiet: true });
        const gitMetadata = cli.skipGit ? null : await resolveGitSnapshot({ task, baseDir: config.baseDir, repoPath, run: git });
        const effective = { ...profiles,
            ...(task.enableCodegraph ? { codegraph_environment: commandEnvironment('codegraph').CODEGRAPH_ENGINE ?? 'auto' } : {}),
            ...(task.enableRepomix ? { repomix_memory_mb: task.repomixMaxOldSpaceMb } : {}),
        };
        const metadata = (snapshot) => generationMetadata(snapshot, task, effective, versions, generator);
        const fingerprint = (meta) => hashIdentity([meta.generation_id, task.notebookId]);
        const previous = stateData[task.stateKey];
        const canSkip = (meta) => !cli.force && !cli.dryRun && task.enableUpload && isPublished(previous, fingerprint(meta));
        const skip = () => {
            log(`${tag} Snapshot, ferramentas e configuração iguais à publicação concluída.`);
            return finish('PULADO');
        };
        const gitGeneration = gitMetadata && metadata({ meta: gitMetadata });
        if (gitGeneration && canSkip(gitGeneration)) return skip();
        const territory = path.join(artifactsDir, hashIdentity(task.stateKey).slice(0, 16));
        for (const dir of [reposDir, artifactsDir, territory]) {
            fs.mkdirSync(dir, { recursive: true });
            if (!fs.lstatSync(dir).isDirectory()) throw new Error(`Diretório gerenciado inválido: ${dir}`);
        }
        const work = fs.mkdtempSync(path.join(territory, '.work-'));
        try {
            const root = path.join(work, 'snapshot');
            fs.mkdirSync(root, { mode: 0o700 });
            const snapshot = await captureSnapshot({
                task, baseDir: config.baseDir, repoPath, root, local: cli.skipGit, git: executables.git,
                run: git, signal: abort.signal, gitMetadata,
            });
            log(`${tag} Snapshot: ${snapshot.inventory.size} entrada(s) inventariada(s).`);
            const meta = gitGeneration ?? metadata(snapshot);
            if (!gitGeneration && canSkip(meta)) return skip();
            const record = {
                generationId: meta.generation_id, snapshotId: meta.snapshot_id, commit: meta.commit,
                branch: task.branch, profile: task.profile, notebookId: task.notebookId,
                fingerprint: fingerprint(meta),
            };

            let selected = new Map();
            if (task.enableRepomix) {
                const selection = path.join(work, 'repomix-selection.json');
                const profilePath = path.join(work, 'repomix-profile.json');
                writeJsonAtomic(profilePath, { ...profiles.repomix, output: { ...profiles.repomix.output, filePath: selection } });
                const result = await withRepomixBoundary(root, () => runCmd('repomix', [root, '--config', profilePath], {
                    cwd: root, quiet: true, env: { NODE_OPTIONS: `--max-old-space-size=${task.repomixMaxOldSpaceMb}` },
                }));
                if (result.code || !fs.existsSync(selection)) throw new Error(`Falha ao gerar seleção do Repomix (exit ${result.code}).`);
                let json;
                try { json = JSON.parse(fs.readFileSync(selection, 'utf8')); }
                catch { throw new Error('JSON intermediário do Repomix inválido.'); }
                try {
                    selected = selectCode(snapshot, json);
                } catch (err) {
                    if (err.code === 'EMPTY_CODE_COVERAGE') {
                        log(`${tag} 0 arquivo(s) selecionado(s). Publicação interrompida. Fontes anteriores preservadas.`, 'ERRO');
                    }
                    throw err;
                }
            }
            log(`${tag} ${selected.size} arquivo(s) selecionado(s).`);
            const graph = task.enableCodegraph
                ? readGraph(await analyzeGraph(work, snapshot, profiles.codegraph), snapshot, task.enableRepomix ? selected : null)
                : null;

            const draft = path.join(work, 'output');
            fs.mkdirSync(draft);
            const generated = generateArtifacts({ task, directory: draft, meta, snapshot, selected, graph });
            const directory = path.join(territory, meta.generation_id);
            if (!fs.existsSync(directory)) fs.renameSync(draft, directory);
            log(`${tag} Artefatos canônicos em ${directory} | manifesto=${path.join(directory, 'manifest.json')}.`);
            const manifest = readManifest(directory);
            if (hashIdentity(manifest.artifacts) !== hashIdentity(generated.artifacts)) {
                throw new Error('Artefatos divergentes para a mesma identidade de geração.');
            }
            summary.files = manifest.artifacts.length;
            const { maxWords, maxBytes } = manifest.packaging;
            log(`${tag} ${summary.files} documento(s) publicável(is) | limites efetivos: ${maxWords} palavras, ${maxBytes} bytes.`);
            for (const { displayTitle, uploadWords, uploadBytes } of manifest.artifacts) {
                log(`${tag} ${displayTitle} | ${uploadWords} palavras, ${uploadBytes} bytes com transporte.`);
            }
            if (!task.enableUpload || cli.dryRun) {
                return finish(cli.dryRun ? 'SIMULADO' : 'LOCAL_OK');
            }

            await notebookPublishMutex(task.notebookId, async () => {
                const staging = path.join(work, 'upload');
                fs.mkdirSync(staging);
                const send = (publicationRecord, payload, from) => publish({
                    task, record: publicationRecord, manifest: payload, directory: from, staging,
                    previous: stateData[task.stateKey], client, save: (state) => saveTaskState(task.stateKey, state),
                    transmit: globalUploadSemaphore, signal: abort.signal,
                    checkTitles: (artifacts) => checkTitles(task, artifacts),
                    log: (message) => log(`${tag} ${message}`, 'AVISO'),
                });
                const state = stateData[task.stateKey];
                if (state?.pending !== undefined) validatePendingState(state, task.notebookId);
                const pendingId = state?.pending?.generationId;
                if (pendingId && pendingId !== meta.generation_id) {
                    const { pending, ...stateWithoutPending } = state;
                    const intents = Object.values(pending.intents);
                    const hasCleanup = Object.hasOwn(pending, 'cleanupIds');
                    if (intents.length === 0 && !hasCleanup) {
                        await saveTaskState(task.stateKey, stateWithoutPending);
                        log(`${tag} Pendência anterior sem efeitos remotos substituída pela nova geração. Anterior=${pendingId}, nova=${meta.generation_id}.`);
                    } else {
                        const pendingDirectory = path.join(territory, pendingId);
                        const knownIds = new Set(intents.map(({ sourceId }) => sourceId).filter(Boolean));
                        const cleanupCount = pending.cleanupIds?.length ?? 0;
                        const effects = `intenções=${intents.length}, IDs de upload conhecidos=${knownIds.size}, ` +
                            `limpezas pendentes=${cleanupCount}, registro de limpeza=${hasCleanup ? 'presente' : 'ausente'}`;
                        let pendingManifest;
                        try {
                            pendingManifest = readManifest(pendingDirectory);
                        } catch (err) {
                            const manifestPath = path.join(pendingDirectory, 'manifest.json');
                            throw new Error(`Publicação interrompida. Geração pendente ${pendingId}, manifesto ${manifestPath}: ${err.message} (${effects}). Fontes anteriores e estado preservados.`, { cause: err });
                        }
                        if (hasCleanup && pendingManifest.artifacts.some(({ artifactKey }) => !pending.intents[artifactKey]?.sourceId)) {
                            throw new Error(`Limpeza registrada sem IDs de upload para todos os artefatos da geração ${pendingId} (${effects}). Fontes anteriores e estado preservados.`);
                        }
                        const { active, status, state_version, ...pendingRecord } = stateWithoutPending;
                        const recovered = await send(pendingRecord, pendingManifest, pendingDirectory);
                        if (recovered.status !== 'OK') {
                            summary.errors++;
                            return;
                        }
                        summary.removed += recovered.removed;
                    }
                }
                const result = await send(record, manifest, directory);
                Object.assign(summary, { uploaded: result.uploaded, removed: summary.removed + result.removed });
                if (result.status !== 'OK') summary.errors++;
                else cleanupArtifacts(territory, meta.generation_id, (message) => log(`${tag} ${message}`, 'AVISO'));
            });
            return finish(summary.errors || interrupted ? 'PARCIAL' : 'OK');
        } finally {
            // Work is a fresh child created by this task, never part of the checkout.
            if (path.dirname(fs.realpathSync(work)) !== fs.realpathSync(territory)) {
                throw new Error('Diretório de trabalho fora do território gerenciado.');
            }
            fs.rmSync(work, { recursive: true, force: true });
        }
    }

    // ===================== EXECUCAO COM POOL DE CONCORRENCIA =====================
    const globalStart = Date.now();
    try {
        releaseLock = acquireLock(lockFile, isProcessAlive);
        process.on('SIGINT', onSignal);
        process.on('SIGTERM', onSignal);
        logStream = fs.createWriteStream(logFile, { fd: fs.openSync(logFile, 'a'), encoding: 'utf8' });
        logDone = finished(logStream).catch((err) => {
            console.error(`[ERRO] Falha ao gravar log: ${err.message}`);
            process.exitCode = 1;
        });
        Object.assign(stateData, loadState());

        try {
            const otherLogs = fs.readdirSync(logsDir)
                .filter((name) => /^pipeline_\d{8}_\d{6}\.log$/.test(name) && name !== path.basename(logFile))
                .sort();
            const excess = Math.max(0, otherLogs.length - config.runtime.maxLogFiles + 1);
            for (const name of otherLogs.slice(0, excess)) fs.rmSync(path.join(logsDir, name), { force: true });
        } catch (err) {
            log(`Falha na rotacao dos logs: ${err.message}`, 'AVISO');
        }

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

        const requiredTools = [];
        if (!cli.skipGit) requiredTools.push('git');
        if (needsCodegraph) requiredTools.push('codegraph');
        if (needsRepomix) requiredTools.push('repomix');
        if (needsUpload && !cli.dryRun) requiredTools.push('nlm');

        for (const tool of requiredTools) {
            if (!executables[tool]) {
                throw new Error(`Comando obrigatorio '${config.runtime.binaries[tool]}' nao encontrado.`);
            }
        }

        const results = new Array(tasks.length);
        let cursor = 0;
        const workerCount = Math.min(config.runtime.concurrency, tasks.length);

        const workers = Array.from({ length: workerCount }, async () => {
            while (!interrupted) {
                const idx = cursor++;
                if (idx >= tasks.length) break;
                const task = tasks[idx];
                const start = Date.now();
                try {
                    results[idx] = await processTask(task, idx + 1, tasks.length);
                } catch (err) {
                    log(`[${idx + 1}/${tasks.length} ${task.groupId}/${task.repoSlug}] ${err.message}`, 'ERRO');
                    results[idx] = {
                        group: task.groupId, repo: task.sourceName, branch: task.branch, status: 'ERRO_TAREFA',
                        removed: 0, uploaded: 0, files: 0, errors: 1, duration: fmtDuration(Date.now() - start),
                    };
                }
            }
        });

        const workerResults = await Promise.allSettled(workers);
        for (const result of workerResults) {
            if (result.status === 'rejected') throw result.reason;
        }

        log('========================================================');
        log(`=== RESUMO FINAL (Tempo total: ${fmtDuration(Date.now() - globalStart)}) ===`);
        for (const r of results.filter(Boolean)) {
            log(
                `  - [${r.group.padEnd(20)}] ${r.repo.padEnd(36)} | ${r.branch.padEnd(14)} | ${r.status.padEnd(14)} | rem: ${String(r.removed).padStart(2)} | env: ${r.uploaded}/${r.files} | err: ${r.errors} | ${r.duration}`
            );
        }
        log(`Log salvo em: ${logFile}`);

        const hasHardFailure = results.some((r) => r.status.startsWith('ERRO_') || r.status === 'PARCIAL');
        if (interrupted) {
            log('Execucao interrompida. Workers encerrados.', 'AVISO');
            process.exitCode = 130;
        } else if (hasHardFailure) {
            process.exitCode = 1;
        }
    } catch (err) {
        if (!logStream) throw err;
        log(`Erro fatal na pipeline: ${err.message}`, 'ERRO');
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

main().catch((err) => {
    console.error(`[ERRO] ${maskSecrets(err.message, [process.env.GIT_TOKEN])}`);
    process.exitCode = 1;
});
