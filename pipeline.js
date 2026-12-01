'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { createHash, randomUUID } = require('node:crypto');
const { finished } = require('node:stream/promises');
const { loadEnvFile, maskSecrets, parseBool } = require('./src/_lib_env');
const { loadPipelineConfig, hashIdentity } = require('./src/_lib_config');
const { formatMB, validateFileForNotebookLM } = require('./src/_lib_limits');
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
    const { config, tasks, allTasks, warnings } = await loadPipelineConfig(cli.configPath, cli);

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
                data[tool] = contents;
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
    const onSignal = () => { interrupted = true; };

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

    function runCmd(tool, cmdArgs, { cwd = config.baseDir, env = {}, echoToConsole = false } = {}) {
        if (interrupted) return Promise.resolve({ code: 130, stdout: '', stderr: 'Execucao interrompida.', ms: 0 });
        const cmd = tool === 'node' ? process.execPath : executables[tool];
        if (!cmd) return Promise.resolve({ code: 1, stdout: '', stderr: 'Executavel nao encontrado.', ms: 0 });
        const invocation = commandInvocation(cmd, cmdArgs);
        return new Promise((resolve) => {
            const start = Date.now();
            logRawToFile(`\n>>> CMD (${cwd}): ${cmd} ${cmdArgs.join(' ')}\n`);

            const child = spawn(invocation.executable, invocation.args, {
                cwd,
                shell: false,
                env: { ...commandEnvironment(tool), ...env },
                windowsHide: true,
                ...invocation.options,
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

    // Estado persistente (.pipeline-state.json)
    function loadState() {
        try {
            if (fs.existsSync(config.runtime.stateFile)) {
                const state = JSON.parse(fs.readFileSync(config.runtime.stateFile, 'utf8'));
                if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('estado invalido');
                return state;
            }
        } catch (err) {
            log(`Falha ao ler state file (${err.message}); iniciando estado limpo.`, 'AVISO');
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
        if (!trimmed) throw new Error('resposta vazia');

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
                    : null;
        if (!list) throw new Error('formato de lista desconhecido');
        return list.map((item) => {
            const id = item?.id || item?.source_id || item?.sourceId;
            const title = item?.title || item?.name || item?.display_name || item?.displayName;
            if (typeof id !== 'string' || !id || typeof title !== 'string' || !title.trim()) {
                throw new Error('fonte sem ID ou titulo valido');
            }
            return { id, title: title.trim() };
        });
    }

    async function listNotebookSources(notebookId, tag) {
        const res = await runCmd('nlm', ['source', 'list', notebookId, '--json']);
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

    const notebookPublishMutex = createKeyedMutex();
    const globalUploadSemaphore = createSemaphore(config.runtime.uploadConcurrency);

    function matchingReceipt(source, receipt) {
        if (!receipt) return false;
        const title = source.title.toLowerCase();
        return title === receipt.toLowerCase() || title === receipt.slice(0, -path.extname(receipt).length).toLowerCase();
    }

    async function uploadSingleFile(task, filePath, stagingDir, owner, tag) {
        const file = path.parse(filePath);
        for (let attempt = 1; attempt <= task.uploadRetries + 1; attempt++) {
            if (interrupted) break;
            const receipt = `${file.name}--sync-${owner}-${randomUUID().replaceAll('-', '')}${file.ext}`;
            const stagedFile = path.join(stagingDir, receipt);
            fs.copyFileSync(filePath, stagedFile);
            const upRes = await runCmd('nlm', [
                'source',
                'add',
                task.notebookId,
                '--file',
                stagedFile,
                '--wait',
            ]);

            if (upRes.code === 0) {
                log(`${tag} [6/6 UPLOAD] [OK] Enviado: ${file.base} (${fmtDuration(upRes.ms)})`);
                return receipt;
            }

            log(
                `${tag} [6/6 UPLOAD] [AVISO] Tentativa ${attempt} falhou para ${file.base} (exit ${upRes.code}).`,
                'AVISO'
            );
            if (attempt <= task.uploadRetries) {
                await sleep(task.uploadRetryDelayMs);
            }
        }

        log(`${tag} [6/6 UPLOAD] [ERRO] Falha definitiva ao enviar ${file.base}.`, 'ERRO');
        return null;
    }

    async function publish(task, files, record, tag, summary) {
        const owner = hashIdentity(task.stateKey).slice(0, 16);
        const ownedTitle = new RegExp(`--sync-${owner}-[a-f0-9]{32}(?:\\.(?:md|txt))?$`, 'i');
        const previous = stateData[task.stateKey];
        const canResume = previous?.status === 'PARCIAL' &&
            previous.fingerprint === record.fingerprint && previous.manifest === record.manifest;
        let legacyIds = previous?.legacyIds;
        const receipts = new Map();
        const savePending = () => saveTaskState(task.stateKey, {
            ...record, status: 'PARCIAL', legacyIds, receipts: Object.fromEntries(receipts),
        });
        const before = await listNotebookSources(task.notebookId, tag);
        if (!before) {
            summary.errors++;
            await saveTaskState(task.stateKey, {
                ...record, status: 'PARCIAL', legacyIds, receipts: canResume ? previous.receipts : {},
            });
            return;
        }

        if (!Array.isArray(legacyIds)) {
            legacyIds = before.filter(({ title }) =>
                isSourceFromRepo(title, task.sourceName) &&
                !allTasks.some((other) => other !== task && other.enableUpload &&
                    other.notebookId === task.notebookId && isSourceFromRepo(title, other.sourceName))
            ).map(({ id }) => id);
        }
        if (canResume) {
            for (const [name, receipt] of Object.entries(previous.receipts || {})) {
                if (typeof receipt === 'string' && ownedTitle.test(receipt) &&
                    before.filter((source) => matchingReceipt(source, receipt)).length === 1) {
                    receipts.set(name, receipt);
                }
            }
        }
        await savePending();

        const pendingFiles = files.filter((file) => !receipts.has(path.basename(file)));
        if (pendingFiles.length > 0) {
            const stagingDir = fs.mkdtempSync(path.join(reposDir, '.upload-'));
            try {
                const results = await Promise.allSettled(pendingFiles.map((file) =>
                    globalUploadSemaphore(() => uploadSingleFile(task, file, stagingDir, owner, tag))
                ));
                for (const [index, result] of results.entries()) {
                    if (result.status === 'fulfilled' && result.value) {
                        receipts.set(path.basename(pendingFiles[index]), result.value);
                    } else {
                        summary.errors++;
                        if (result.status === 'rejected') log(`${tag} Falha ao preparar upload: ${result.reason.message}`, 'ERRO');
                    }
                }
                await savePending();
            } finally {
                for (const name of fs.readdirSync(stagingDir)) fs.unlinkSync(path.join(stagingDir, name));
                fs.rmdirSync(stagingDir);
            }
        }
        if (summary.errors || interrupted) return;

        const after = pendingFiles.length ? await listNotebookSources(task.notebookId, tag) : before;
        if (!after) {
            summary.errors++;
            return;
        }
        const confirmedIds = new Set();
        for (const file of files) {
            const name = path.basename(file);
            const matches = after.filter((source) => matchingReceipt(source, receipts.get(name)));
            if (matches.length !== 1 || confirmedIds.has(matches[0].id)) {
                log(`${tag} [6/6 UPLOAD] Nao foi possivel confirmar a fonte ${name}. Fontes anteriores preservadas.`, 'ERRO');
                summary.errors++;
                continue;
            }
            confirmedIds.add(matches[0].id);
        }
        summary.uploaded = confirmedIds.size;
        if (summary.errors || interrupted) return;

        const previousIds = new Set(legacyIds);
        for (const source of after.filter((item) => !confirmedIds.has(item.id) &&
            (previousIds.has(item.id) || ownedTitle.test(item.title)))) {
            const result = await runCmd('nlm', ['source', 'delete', source.id, '--confirm']);
            if (result.code === 0) {
                summary.removed++;
                log(`${tag} [6/6 UPLOAD] Removida fonte anterior: ${source.title}`);
            } else {
                summary.errors++;
                log(`${tag} [6/6 UPLOAD] Falha ao remover ${source.title} (exit ${result.code}).`, 'ERRO');
            }
        }
        if (!summary.errors && !interrupted) {
            await saveTaskState(task.stateKey, { ...record, status: 'OK', legacyIds: [] });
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

        const readOrigin = (directory) => runCmd('git', ['-C', directory, 'config', '--local', '--get', 'remote.origin.url']);
        const readCommit = () => runCmd('git', ['-C', repoPath, 'rev-parse', '--verify', 'HEAD']);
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

            const res = await runCmd('git', cloneArgs, { env: gitAuthEnv });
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
            const fetchRes = await runCmd('git', fetchArgs, { env: gitAuthEnv });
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

        const revision = await readCommit();
        const validRevision = revision.code === 0 && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(revision.stdout.trim());
        if (!cli.skipGit && !validRevision) {
            log(`${tag} [1/6 GIT] Nao foi possivel identificar o commit local.`, 'ERRO');
            return finish('ERRO_GIT');
        }
        const currentCommit = validRevision ? revision.stdout.trim() : 'local';
        const record = {
            commit: currentCommit,
            branch: task.branch,
            profile: task.profile,
            notebookId: task.notebookId,
            fingerprint: hashIdentity([
                currentCommit, task.sourceName, task.branch, task.profile, task.notebookId, profiles,
                task.enableCodegraph, task.enableRepomix, task.enableUpload, task.limits, task.repomixMaxOldSpaceMb,
            ]),
        };
        const prevState = stateData[task.stateKey];
        if (!cli.skipGit && !cli.force && !cli.dryRun && task.enableUpload &&
            prevState?.status === 'OK' && prevState.fingerprint === record.fingerprint) {
            log(`${tag} [1/6 GIT] Commit e configuracao iguais aos do ultimo envio concluido.`);
            return finish('PULADO');
        }

        // ETAPA 2/6: PERFIL E LIMPEZA
        log(`${tag} [2/6 CONFIG] Aplicando perfil "${task.profile}" e limpando artefatos antigos...`);
        cleanupOldArtifacts(repoPath, task.sourceName);

        if (task.enableCodegraph) {
            fs.writeFileSync(path.join(repoPath, '.codegraphrc.json'), JSON.stringify(profiles.codegraph, null, 2));
        }

        if (task.enableRepomix) {
            const rmConfig = profiles.repomix;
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
            const cgRes = await runCmd('codegraph', ['build', '.'], { cwd: repoPath });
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
                     'node',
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
                    log(`${tag} [4/6 DBDUMP] Falha no dump do graph.db (exit ${dumpRes.code}).`, 'ERRO');
                    return finish('ERRO_DBDUMP');
                }
            } else {
                log(`${tag} [4/6 DBDUMP] Arquivo .codegraph/graph.db nao encontrado.`, 'ERRO');
                return finish('ERRO_DBDUMP');
            }
        } else {
            log(`${tag} [3-4/6 CODEGRAPH] Desabilitado para este repositorio.`);
        }

        // ETAPA 5/6: REPOMIX + SPLIT
        if (task.enableRepomix) {
            log(`${tag} [5/6 REPOMIX] Gerando _repomix-full.md...`);
            const rmRes = await runCmd('repomix', [], {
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
                'node',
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
            return finish(task.enableRepomix || task.enableCodegraph ? 'ERRO_ARTEFATOS' : 'SEM_ARQUIVOS');
        }

        const checksums = [];
        for (const filePath of uploadFiles) {
            const fileName = path.basename(filePath);
            const isDump = path.extname(filePath).toLowerCase() === '.txt';
            const check = await validateFileForNotebookLM(filePath, {
                maxBytes: isDump ? task.limits.dbMaxBytes : task.limits.rmMaxBytes,
                maxWords: isDump ? task.limits.dbMaxWords : task.limits.rmMaxWords,
                checksum: task.enableUpload && !cli.dryRun,
            });
            if (!check.ok) {
                log(`${tag} [6/6 UPLOAD] [BLOQUEADO] ${fileName}: ${check.reason}`, 'ERRO');
                summary.errors++;
            } else {
                log(
                    `${tag} [6/6 UPLOAD] Validado: ${fileName} (${formatMB(check.bytes)} MB | ${check.words.toLocaleString('pt-BR')} palavras)`
                );
                checksums.push([fileName, check.checksum]);
            }
        }

        if (summary.errors > 0) {
            log(`${tag} [6/6 UPLOAD] Lote invalido. Fontes antigas preservadas.`, 'ERRO');
            return finish('ERRO_VALIDACAO');
        }

        if (!task.enableUpload) {
            log(`${tag} [6/6 UPLOAD] Upload desabilitado (--skip-upload ou configuracao). Artefatos mantidos em ${repoPath}.`);
            return finish('LOCAL_OK');
        }

        if (cli.dryRun) {
            for (const file of uploadFiles) log(`${tag} [6/6 UPLOAD] [DRY-RUN] Enviaria ${path.basename(file)} antes de remover fontes antigas.`);
            return finish('SIMULADO');
        }

        record.manifest = hashIdentity(checksums);
        record.updatedAt = new Date().toISOString();
        await notebookPublishMutex(task.notebookId, () => publish(task, uploadFiles, record, tag, summary));
        return finish(summary.errors || interrupted ? 'PARCIAL' : 'OK');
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

        if (needsCodegraph && !fs.existsSync(jsDumpScript)) {
            throw new Error(`Script obrigatorio nao encontrado: ${jsDumpScript}`);
        }
        if (needsRepomix && !fs.existsSync(jsSplitScript)) {
            throw new Error(`Script obrigatorio nao encontrado: ${jsSplitScript}`);
        }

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
