'use strict';

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { createHash } = require('node:crypto');
const { interpolateDeep, parseBool, parseIntSafe } = require('./_lib_env');
const { getSafeLimits, HARD_MAX_BYTES, HARD_MAX_WORDS } = require('./_lib_limits');

function sanitizeSegment(str) {
    return String(str || '')
        .trim()
        .replace(/[^A-Za-z0-9._-]+/g, '-')
        .replace(/^[.-]+|[.-]+$/g, '') || 'default';
}

function hashIdentity(value) {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function isFullGitUrl(url) {
    return /^(https?:\/\/|ssh:\/\/|file:\/\/|git@)/i.test(url);
}

function resolveRepoUrl(rawUrl, groupBaseUrl) {
    const cleaned = String(rawUrl || '').trim();
    if (!cleaned) return '';
    if (isFullGitUrl(cleaned) || path.isAbsolute(cleaned)) {
        return cleaned;
    }
    if (!groupBaseUrl) {
        return cleaned;
    }
    return `${String(groupBaseUrl).replace(/\/+$/, '')}/${cleaned.replace(/^\/+/, '')}`;
}

function extractRepoSlug(repoUrl) {
    const clean = String(repoUrl || '').replace(/\/+$/, '');
    const lastSegment = clean.split(/[/:]/).pop() || clean;
    return lastSegment.replace(/\.git$/i, '');
}

function normalizeLimits(rawLimits, fallbackLimits) {
    const base = fallbackLimits || getSafeLimits();
    return {
        dbMaxBytes: Math.max(1, Math.min(
            parseIntSafe(rawLimits?.dbMaxBytes, base.dbMaxBytes ?? base.maxBytes),
            HARD_MAX_BYTES
        )),
        dbMaxWords: Math.max(1, Math.min(
            parseIntSafe(rawLimits?.dbMaxWords, base.dbMaxWords ?? base.maxWords),
            HARD_MAX_WORDS
        )),
        rmMaxBytes: Math.max(1, Math.min(
            parseIntSafe(rawLimits?.rmMaxBytes, base.rmMaxBytes ?? base.maxBytes),
            HARD_MAX_BYTES
        )),
        rmMaxWords: Math.max(1, Math.min(
            parseIntSafe(rawLimits?.rmMaxWords, base.rmMaxWords ?? base.maxWords),
            HARD_MAX_WORDS
        )),
    };
}

/**
 * Carrega dinamicamente o arquivo de configuracao (.ts, .js ou .json).
 */
async function readRawConfigModule(resolvedConfigPath) {
    const ext = path.extname(resolvedConfigPath).toLowerCase();

    if (ext === '.json') {
        return JSON.parse(fs.readFileSync(resolvedConfigPath, 'utf8'));
    }

    let mod;
    try {
        delete require.cache[resolvedConfigPath];
        mod = require(resolvedConfigPath);
    } catch (err) {
        if (err.code === 'ERR_REQUIRE_ESM' || err instanceof SyntaxError) {
            const fileUrl = `${pathToFileURL(resolvedConfigPath).href}?t=${Date.now()}`;
            mod = await import(fileUrl);
        } else {
            throw err;
        }
    }

    const exported =
        mod && typeof mod === 'object' && 'default' in mod && mod.default !== undefined
            ? mod.default
            : mod;

    const resolved = typeof exported === 'function' ? await exported(process.env) : exported;

    if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) {
        throw new Error(
            `O arquivo "${path.basename(resolvedConfigPath)}" deve exportar um objeto de configuracao valido (ex: export default config).`
        );
    }

    return resolved;
}

/**
 * Carrega, interpola, valida e expande pipeline.config.ts (ou .json/.js) em uma lista de tasks prontas.
 */
async function loadPipelineConfig(configPath, cli = {}) {
    const { relativePath } = require('./_lib_snapshot');
    const resolvedConfigPath = path.resolve(configPath);
    if (!fs.existsSync(resolvedConfigPath)) {
        throw new Error(
            `Arquivo de configuracao nao encontrado: ${resolvedConfigPath}\n` +
            `Dica: copie "pipeline.config.example.ts" para "pipeline.config.ts" e ajuste conforme seu ambiente.`
        );
    }

    const rawConfig = await readRawConfigModule(resolvedConfigPath);
    if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
        throw new Error('A configuracao deve ser um objeto.');
    }
    const cfg = interpolateDeep(rawConfig, process.env);

    const configDir = path.dirname(resolvedConfigPath);
    const baseDir = path.resolve(configDir, cfg.baseDir || '.');
    const safeDefaults = getSafeLimits();

    const defaults = {
        branch: (cfg.defaults?.branch || 'develop').trim(),
        notebookId: (cfg.defaults?.notebookId || '').trim(),
        profile: (cfg.defaults?.profile || 'springboot').trim(),
        enableCodegraph: parseBool(cfg.defaults?.enableCodegraph, true),
        enableRepomix: parseBool(cfg.defaults?.enableRepomix, true),
        enableUpload: parseBool(cfg.defaults?.enableUpload, true),
        gitAuthFromEnv: parseBool(cfg.defaults?.gitAuthFromEnv, true),
        gitShallowClone: parseBool(cfg.defaults?.gitShallowClone, false),
        includeBranchInSourceName: parseBool(cfg.defaults?.includeBranchInSourceName, false),
        sourcePrefix: String(cfg.defaults?.sourcePrefix || ''),
        repomixMaxOldSpaceMb: parseIntSafe(cfg.defaults?.repomixMaxOldSpaceMb, 4096),
        uploadRetries: Math.max(0, parseIntSafe(cfg.defaults?.uploadRetries, 2)),
        uploadRetryDelayMs: Math.max(0, parseIntSafe(cfg.defaults?.uploadRetryDelayMs, 3000)),
        notebookSourceLimit: cfg.defaults?.notebookSourceLimit ?? 50,
        moduleRoots: cfg.defaults?.moduleRoots ?? [],
        limits: normalizeLimits(cfg.defaults?.limits, {
            dbMaxBytes: safeDefaults.maxBytes,
            dbMaxWords: safeDefaults.maxWords,
            rmMaxBytes: safeDefaults.maxBytes,
            rmMaxWords: safeDefaults.maxWords,
        }),
    };

    const runtime = {
        concurrency: Math.max(
            1,
            parseIntSafe(cli.concurrency ?? cfg.runtime?.concurrency, 1)
        ),
        uploadConcurrency: Math.max(
            1,
            parseIntSafe(cli.uploadConcurrency ?? cfg.runtime?.uploadConcurrency, 3)
        ),
        maxLogFiles: Math.max(1, parseIntSafe(cfg.runtime?.maxLogFiles, 30)),
        stateFile: path.resolve(baseDir, cfg.runtime?.stateFile || '.pipeline-state.json'),
        binaries: {
            git: cfg.runtime?.binaries?.git || 'git',
            nlm: cfg.runtime?.binaries?.nlm || 'nlm',
            codegraph: cfg.runtime?.binaries?.codegraph || 'codegraph',
            repomix: cfg.runtime?.binaries?.repomix || 'repomix',
        },
    };

    const profiles = cfg.profiles || {};
    const groups = Array.isArray(cfg.groups) ? cfg.groups : [];
    if (groups.length === 0) {
        throw new Error('Nenhum grupo definido em "groups" no arquivo de configuracao.');
    }

    const warnings = [];
    const hasLegacyWordTarget = (scope) => Object.hasOwn(scope ?? {}, 'targetSourceWords');
    if (hasLegacyWordTarget(cfg.defaults) || groups.some((group) =>
        hasLegacyWordTarget(group) || (Array.isArray(group?.repos) && group.repos.some(hasLegacyWordTarget)))) {
        warnings.push('targetSourceWords é legado e foi ignorado. Os campos limits controlam a divisão das fontes.');
    }
    const expanded = [];

    for (let gIdx = 0; gIdx < groups.length; gIdx++) {
        const group = groups[gIdx];
        const groupId = sanitizeSegment(group.id || group.name || `group-${gIdx + 1}`);
        const groupEnabled = parseBool(group.enabled, true);

        if (!groupEnabled && !cli.includeDisabled) {
            continue;
        }

        const groupBranch = (group.branch || defaults.branch).trim();
        const groupNotebookId = (group.notebookId || defaults.notebookId).trim();
        const groupProfile = (group.defaultProfile || group.profile || defaults.profile).trim();
        const groupBaseUrl = (group.baseUrl || '').trim();
        const groupEnableCg = parseBool(group.enableCodegraph, defaults.enableCodegraph);
        const groupEnableRm = parseBool(group.enableRepomix, defaults.enableRepomix);
        const groupEnableUp = parseBool(group.enableUpload, defaults.enableUpload);
        const groupIncludeBranch = parseBool(
            group.includeBranchInSourceName,
            defaults.includeBranchInSourceName
        );
        const groupSourcePrefix = group.sourcePrefix !== undefined
            ? String(group.sourcePrefix)
            : defaults.sourcePrefix;
        const groupLimits = normalizeLimits(group.limits, defaults.limits);

        const groupRepos = Array.isArray(group.repos) ? group.repos : [];
        for (const repoEntry of groupRepos) {
            const entry = typeof repoEntry === 'string' ? { url: repoEntry } : (repoEntry || {});
            const repoEnabled = parseBool(entry.enabled, true);
            if (!repoEnabled && !cli.includeDisabled) {
                continue;
            }

            const url = resolveRepoUrl(entry.url, groupBaseUrl);
            if (!url) {
                warnings.push(`Grupo "${groupId}" contem entrada de repositorio sem URL valida (ignorada).`);
                continue;
            }

            const repoSlug = sanitizeSegment(entry.name || extractRepoSlug(url));
            const branch = (cli.branchOverride || entry.branch || groupBranch).trim();
            const profile = (entry.profile || groupProfile).trim();
            const notebookId = (entry.notebookId || groupNotebookId).trim();
            const enableCodegraph = cli.skipCodegraph
                ? false
                : parseBool(entry.enableCodegraph, groupEnableCg);
            const enableRepomix = cli.skipRepomix
                ? false
                : parseBool(entry.enableRepomix, groupEnableRm);
            const enableUpload = cli.skipUpload
                ? false
                : parseBool(entry.enableUpload, groupEnableUp);
            const includeBranch = parseBool(entry.includeBranchInSourceName, groupIncludeBranch);
            const sourcePrefix = entry.sourcePrefix !== undefined
                ? String(entry.sourcePrefix)
                : groupSourcePrefix;

            expanded.push({
                groupId,
                groupDescription: group.description || '',
                repoSlug,
                url,
                branch,
                profile,
                notebookId,
                enableCodegraph,
                enableRepomix,
                enableUpload,
                includeBranchInSourceName: includeBranch,
                sourcePrefix,
                gitAuthFromEnv: parseBool(entry.gitAuthFromEnv ?? group.gitAuthFromEnv, defaults.gitAuthFromEnv),
                gitShallowClone: parseBool(entry.gitShallowClone ?? group.gitShallowClone, defaults.gitShallowClone),
                repomixMaxOldSpaceMb: parseIntSafe(
                    entry.repomixMaxOldSpaceMb ?? group.repomixMaxOldSpaceMb,
                    defaults.repomixMaxOldSpaceMb
                ),
                uploadRetries: Math.max(0, parseIntSafe(entry.uploadRetries ?? group.uploadRetries, defaults.uploadRetries)),
                uploadRetryDelayMs: Math.max(
                    0,
                    parseIntSafe(entry.uploadRetryDelayMs ?? group.uploadRetryDelayMs, defaults.uploadRetryDelayMs)
                ),
                limits: normalizeLimits(entry.limits, groupLimits),
                notebookSourceLimit: entry.notebookSourceLimit ?? group.notebookSourceLimit ?? defaults.notebookSourceLimit,
                moduleRoots: entry.moduleRoots ?? group.moduleRoots ?? defaults.moduleRoots,
            });
        }
    }

    // Detecta repositorios que aparecem multiplas vezes (ex: mesmo repo em branches diferentes)
    const slugCount = new Map();
    for (const task of expanded) {
        slugCount.set(task.repoSlug.toLowerCase(), (slugCount.get(task.repoSlug.toLowerCase()) || 0) + 1);
    }

    // Mantém a pasta estável, independentemente de quais outras tarefas estejam habilitadas.
    const notebookSourceCollision = new Map();
    const notebookLimits = new Map();
    const localDirectories = new Set();
    const legacyDirectories = new Map();
    for (const task of expanded) {
        const limit = task.notebookSourceLimit;
        if (typeof limit === 'string' && /^\d+$/.test(limit)) task.notebookSourceLimit = Number(limit);
        if (!Number.isSafeInteger(task.notebookSourceLimit) || task.notebookSourceLimit < 1) {
            throw new Error(`${task.groupId}/${task.repoSlug}: notebookSourceLimit deve ser um inteiro positivo.`);
        }
        if (!Array.isArray(task.moduleRoots)) throw new Error('moduleRoots deve ser uma lista de diretórios relativos.');
        task.moduleRoots = [...new Set(task.moduleRoots.map(relativePath))].sort((a, b) =>
            b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
        if (task.notebookId) {
            const existingLimit = notebookLimits.get(task.notebookId);
            if (existingLimit !== undefined && existingLimit !== task.notebookSourceLimit) {
                throw new Error(`Capacidades notebookSourceLimit conflitantes para o notebook ${task.notebookId}.`);
            }
            notebookLimits.set(task.notebookId, task.notebookSourceLimit);
        }
        const isRepeatedSlug = slugCount.get(task.repoSlug.toLowerCase()) > 1;
        const safeBranch = sanitizeSegment(task.branch);

        task.legacyDirName = isRepeatedSlug
            ? `${task.repoSlug}__${safeBranch}__${task.groupId}`
            : task.repoSlug;
        const legacyKey = task.legacyDirName.toLowerCase();
        legacyDirectories.set(legacyKey, (legacyDirectories.get(legacyKey) || 0) + 1);
        const identity = hashIdentity([task.groupId.toLowerCase(), task.repoSlug.toLowerCase(), task.url, task.branch]);
        task.localDirName = `repo-${task.repoSlug.slice(0, 60)}__${identity.slice(0, 20)}`;
        if (localDirectories.has(task.localDirName.toLowerCase())) {
            throw new Error(`Repositorio duplicado: ${task.groupId}/${task.repoSlug} (${task.branch}). Configure um nome distinto.`);
        }
        localDirectories.add(task.localDirName.toLowerCase());

        const shouldAppendBranch = task.includeBranchInSourceName || isRepeatedSlug;
        task.sourceName = shouldAppendBranch
            ? `${task.sourcePrefix}${task.repoSlug}-${safeBranch}`
            : `${task.sourcePrefix}${task.repoSlug}`;

        if (Buffer.byteLength(task.sourceName, 'utf8') > 180 || /[<>:"/\\|?*\x00-\x1F]|[. ]$/.test(task.sourceName) ||
            /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(task.sourceName)) {
            throw new Error(`Nome de fonte invalido para ${task.groupId}/${task.repoSlug}: ${task.sourceName}`);
        }
        task.stateKey = `task:${identity}:${hashIdentity(task.notebookId).slice(0, 16)}`;

        if (task.enableUpload && task.notebookId) {
            const nbKey = `${task.notebookId}::${task.sourceName.toLowerCase()}`;
            if (notebookSourceCollision.has(nbKey)) {
                throw new Error(
                    `Colisao de sourceName "${task.sourceName}" no notebook "${task.notebookId}". ` +
                    `Use "sourcePrefix" ou "includeBranchInSourceName": true para diferenciar os grupos.`
                );
            }
            notebookSourceCollision.set(nbKey, task.stateKey);
        }
    }
    for (const task of expanded) {
        if (legacyDirectories.get(task.legacyDirName.toLowerCase()) !== 1 ||
            localDirectories.has(task.legacyDirName.toLowerCase()) ||
            /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(task.legacyDirName)) {
            task.legacyDirName = null;
        }
    }

    // Aplica filtros de CLI (--group / --repo)
    let tasks = expanded;
    if (cli.onlyGroups && cli.onlyGroups.length > 0) {
        const wanted = new Set(cli.onlyGroups.map((g) => g.toLowerCase()));
        tasks = tasks.filter((t) => wanted.has(t.groupId.toLowerCase()));
    }
    if (cli.onlyRepos && cli.onlyRepos.length > 0) {
        const wanted = new Set(cli.onlyRepos.map((r) => r.toLowerCase()));
        tasks = tasks.filter(
            (t) =>
                wanted.has(t.repoSlug.toLowerCase()) ||
                wanted.has(t.sourceName.toLowerCase())
        );
    }

    // Validacao estrutural das tasks filtradas
    for (const task of tasks) {
        if (!task.branch) {
            throw new Error(`Repositorio "${task.repoSlug}" (grupo "${task.groupId}") esta sem branch definida.`);
        }
        if ((task.enableCodegraph || task.enableRepomix) && !profiles[task.profile]) {
            throw new Error(
                `Perfil "${task.profile}" nao encontrado em "profiles" (repo "${task.repoSlug}", grupo "${task.groupId}").`
            );
        }
        if (task.enableUpload && !cli.dryRun && !task.notebookId) {
            throw new Error(
                `Repositorio "${task.repoSlug}" (grupo "${task.groupId}") esta com upload ativo mas sem "notebookId" (configure no .env ou no pipeline.config.ts).`
            );
        }
    }

    return {
        config: {
            projectName: cfg.projectName || 'generic-rag-pipeline',
            configPath: resolvedConfigPath,
            baseDir,
            defaults,
            runtime,
            profiles,
        },
        tasks,
        allTasks: expanded,
        warnings,
    };
}

module.exports = {
    loadPipelineConfig,
    sanitizeSegment,
    hashIdentity,
};
