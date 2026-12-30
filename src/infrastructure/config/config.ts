import { DEFAULT_PACKAGING, publicationTarget, type Packaging } from '../../domain/notebook.ts';
import { DEFAULT_GRAPH_FORMAT } from '../../domain/artifact.ts';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Module, { createRequire, registerHooks } from 'node:module';
import { Script } from 'node:vm';
import { interpolateDeep, parseBool, parseIntSafe } from './environment.ts';
import { getSafeLimits, HARD_MAX_BYTES, HARD_MAX_WORDS } from '../../domain/limits.ts';
import { validNotebookTarget } from '../../domain/publication.ts';
import { relativePath } from '../../domain/paths.ts';
import { hashIdentity } from '../../shared/identity.ts';
import { isRecord } from '../../shared/validation.ts';
import type {
    CliOptions,
    GraphFormat,
    LoadedPipelineConfig,
    ResolvedLimits,
    ResolvedTask,
} from '../../domain/config.ts';
import type { ProfileConfig } from '../../../pipeline.types.ts';
import { integrationSettings } from './integrations.ts';
import { sourceEncoding } from '../filesystem/source-encoding.ts';
import { nlmReadPolicy } from './nlm.ts';

export { hashIdentity } from '../../shared/identity.ts';

interface RawScope extends Record<string, unknown> {
    branch?: string | null;
    notebookId?: string | null;
    profile?: string | null;
    packaging?: Packaging;
    graphFormat?: GraphFormat;
    sourceEncoding?: string;
    limits?: Record<string, unknown> | null;
}
interface RawGroup extends RawScope {
    id?: string | null;
    name?: string | null;
    description?: string | null;
    baseUrl?: string | null;
    defaultProfile?: string | null;
    repos?: (string | RawScope)[] | null;
}
interface RawRuntime extends Record<string, unknown> {
    stateFile?: string | null;
    binaries?: Partial<Record<'git' | 'nlm' | 'codegraph' | 'repomix', string>> | null;
}
interface RawConfig {
    projectName?: string | null;
    baseDir?: string | null;
    defaults?: RawScope | null;
    runtime?: RawRuntime | null;
    profiles?: Record<string, ProfileConfig> | null;
    groups?: RawGroup[] | null;
}

function assertOptionalStrings(record: Record<string, unknown>, fields: readonly string[], location: string): void {
    for (const field of fields) {
        const value = record[field];
        if (value !== undefined && value !== null && typeof value !== 'string') {
            throw new Error(`${location}.${field} deve ser uma string.`);
        }
    }
}

function assertScope(value: unknown, location: string): asserts value is RawScope {
    if (!isRecord(value)) throw new Error(`${location} deve ser um objeto.`);
    assertOptionalStrings(value, ['branch', 'notebookId', 'profile'], location);
    if ('sourceEncoding' in value) sourceEncoding(value.sourceEncoding);
    if ('packaging' in value && value.packaging !== DEFAULT_PACKAGING) {
        throw new Error(`${location}.packaging deve ser "hybrid".`);
    }
    if ('graphFormat' in value && value.graphFormat !== DEFAULT_GRAPH_FORMAT) {
        throw new Error(`${location}.graphFormat deve ser "compact".`);
    }
    if (value.limits !== undefined && value.limits !== null && !isRecord(value.limits)) {
        throw new Error(`${location}.limits deve ser um objeto.`);
    }
}

/** Parse the untrusted configuration boundary before expanding executable tasks. */
function decodeConfig(value: unknown): RawConfig {
    if (!isRecord(value)) throw new Error('A configuracao deve ser um objeto.');
    assertOptionalStrings(value, ['projectName', 'baseDir'], 'config');
    if (value.defaults !== undefined && value.defaults !== null) assertScope(value.defaults, 'defaults');
    if (value.runtime !== undefined && value.runtime !== null) {
        if (!isRecord(value.runtime)) throw new Error('runtime deve ser um objeto.');
        assertOptionalStrings(value.runtime, ['stateFile'], 'runtime');
        if (value.runtime.binaries !== undefined && value.runtime.binaries !== null) {
            if (!isRecord(value.runtime.binaries)) throw new Error('runtime.binaries deve ser um objeto.');
            for (const [name, executable] of Object.entries(value.runtime.binaries)) {
                if (typeof executable !== 'string') throw new Error(`runtime.binaries.${name} deve ser uma string.`);
            }
        }
    }
    if (value.profiles !== undefined && value.profiles !== null) {
        if (!isRecord(value.profiles)) throw new Error('profiles deve ser um objeto.');
        for (const [name, profile] of Object.entries(value.profiles)) {
            if (!isRecord(profile)) throw new Error(`profiles.${name} deve ser um objeto.`);
            for (const field of ['repomix', 'codegraph']) {
                if (profile[field] !== undefined && typeof profile[field] !== 'string') {
                    throw new Error(`profiles.${name}.${field} deve ser uma string.`);
                }
            }
        }
    }
    if (value.groups !== undefined && value.groups !== null) {
        if (!Array.isArray(value.groups)) throw new Error('groups deve ser uma lista.');
        for (const [index, group] of value.groups.entries()) {
            assertScope(group, `groups[${index}]`);
            assertOptionalStrings(
                group,
                ['id', 'name', 'description', 'baseUrl', 'defaultProfile'],
                `groups[${index}]`,
            );
            if (group.repos !== undefined && group.repos !== null) {
                if (!Array.isArray(group.repos)) throw new Error(`groups[${index}].repos deve ser uma lista.`);
                for (const repo of group.repos)
                    if (typeof repo !== 'string') assertScope(repo, `groups[${index}].repos`);
            }
        }
    }
    // Every typed field above has been checked; extension settings remain unknown until normalized.
    return value as RawConfig;
}

function sourceLimit(value: unknown, owner: string): number {
    const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
    if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed) || parsed < 1) {
        throw new Error(`${owner}: notebookSourceLimit deve ser um inteiro positivo.`);
    }
    return parsed;
}

function moduleRoots(value: unknown): string[] {
    if (!Array.isArray(value)) throw new Error('moduleRoots deve ser uma lista de diretórios relativos.');
    return [
        ...new Set(
            value.map((item: unknown) => {
                if (typeof item !== 'string')
                    throw new Error('moduleRoots deve ser uma lista de diretórios relativos.');
                return relativePath(item);
            }),
        ),
    ].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
}
export function sanitizeSegment(str: unknown): string {
    return (
        String(str || '')
            .trim()
            .replace(/[^A-Za-z0-9._-]+/g, '-')
            .replace(/^[.-]+|[.-]+$/g, '') || 'default'
    );
}

function isFullGitUrl(url: string): boolean {
    return /^(https?:\/\/|ssh:\/\/|file:\/\/|git@)/i.test(url);
}

function resolveRepoUrl(rawUrl: unknown, groupBaseUrl: string): string {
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

function extractRepoSlug(repoUrl: string): string {
    const clean = String(repoUrl || '').replace(/\/+$/, '');
    const lastSegment = clean.split(/[/:]/).pop() || clean;
    return lastSegment.replace(/\.git$/i, '');
}

function normalizeLimits(
    rawLimits: Record<string, unknown> | null | undefined,
    fallbackLimits: ResolvedLimits,
): ResolvedLimits {
    const base = fallbackLimits;
    return {
        dbMaxBytes: Math.max(1, Math.min(parseIntSafe(rawLimits?.dbMaxBytes, base.dbMaxBytes), HARD_MAX_BYTES)),
        dbMaxWords: Math.max(1, Math.min(parseIntSafe(rawLimits?.dbMaxWords, base.dbMaxWords), HARD_MAX_WORDS)),
        rmMaxBytes: Math.max(1, Math.min(parseIntSafe(rawLimits?.rmMaxBytes, base.rmMaxBytes), HARD_MAX_BYTES)),
        rmMaxWords: Math.max(1, Math.min(parseIntSafe(rawLimits?.rmMaxWords, base.rmMaxWords), HARD_MAX_WORDS)),
    };
}

function acceptsCommonJs(file: string): boolean {
    const source = fs
        .readFileSync(file, 'utf8')
        .replace(/^\uFEFF/, '')
        .replace(/^#![^\r\n]*/, '');
    try {
        // Parse only. Native loading executes the module and supplies its cache and import() callback.
        new Script(Module.wrap(source), { filename: file });
        return true;
    } catch (error) {
        if (error instanceof SyntaxError) return false;
        throw error;
    }
}

function localModulePath(url: string | undefined): string | null {
    if (!url?.startsWith('file:')) return null;
    const file = fileURLToPath(url);
    return file.split(path.sep).includes('node_modules') ? null : file;
}

function isLocalSpecifier(specifier: string): boolean {
    return (
        specifier.startsWith('file:') ||
        path.isAbsolute(specifier) ||
        specifier === '.' ||
        specifier === '..' ||
        /^\.{1,2}[\\/]/.test(specifier)
    );
}

let configLoadSequence = 0;

/** Carrega a configuração uma vez, mantendo helpers CommonJS locais compatíveis com o pacote ESM. */
async function readRawConfigModule(resolvedConfigPath: string): Promise<unknown> {
    const ext = path.extname(resolvedConfigPath).toLowerCase();
    if (ext === '.json') {
        const parsed: unknown = JSON.parse(fs.readFileSync(resolvedConfigPath, 'utf8'));
        return parsed;
    }

    const realConfigPath = fs.realpathSync(resolvedConfigPath);
    const graph = new Set([resolvedConfigPath, realConfigPath]);
    const hooks = registerHooks({
        resolve(specifier, context, nextResolve) {
            const parent = localModulePath(context.parentURL);
            // Node 22 supplies a Set for require(), while newer runtimes also supply arrays.
            if (
                parent &&
                graph.has(parent) &&
                isLocalSpecifier(specifier) &&
                new Set(context.conditions).has('import')
            ) {
                const candidate = new URL(specifier, context.parentURL);
                const file = localModulePath(candidate.href);
                if (
                    file &&
                    path.extname(file).toLowerCase() === '.js' &&
                    fs.existsSync(file) &&
                    fs.statSync(file).isFile() &&
                    acceptsCommonJs(file)
                ) {
                    // Short-circuit before nextResolve: Node must know this is a customized CJS import.
                    // require.resolve supplies native realpath/cache identity without evaluating the module.
                    const resolvedFile = createRequire(parent).resolve(file);
                    const resolvedUrl = pathToFileURL(resolvedFile);
                    resolvedUrl.search = candidate.search;
                    resolvedUrl.hash = candidate.hash;
                    graph.add(resolvedFile);
                    return { url: resolvedUrl.href, format: 'commonjs', shortCircuit: true };
                }
            }
            const resolved = nextResolve(specifier, context);
            const dependency = localModulePath(resolved.url);
            if (parent && graph.has(parent) && dependency && isLocalSpecifier(specifier)) {
                graph.add(dependency);
            }
            if (
                dependency &&
                graph.has(dependency) &&
                path.extname(dependency).toLowerCase() === '.js' &&
                acceptsCommonJs(dependency)
            ) {
                return { ...resolved, format: 'commonjs' };
            }
            return resolved;
        },
        load(url, context, nextLoad) {
            const file = localModulePath(url);
            if (file && graph.has(file) && path.extname(file).toLowerCase() === '.js' && acceptsCommonJs(file)) {
                return { format: 'commonjs', source: fs.readFileSync(file, 'utf8'), shortCircuit: true };
            }
            return nextLoad(url, context);
        },
    });
    try {
        const require = createRequire(resolvedConfigPath);
        delete require.cache[resolvedConfigPath];
        delete require.cache[realConfigPath];
        const commonJs = ext === '.cjs' || (ext === '.js' && acceptsCommonJs(resolvedConfigPath));
        const mod: unknown = commonJs
            ? require(resolvedConfigPath)
            : await import(`${pathToFileURL(resolvedConfigPath).href}?config_load=${++configLoadSequence}`);
        const exported = isRecord(mod) && mod.default !== undefined ? mod.default : mod;
        const resolved: unknown = typeof exported === 'function' ? await exported(process.env) : exported;
        if (!isRecord(resolved)) {
            throw new Error(
                `O arquivo "${path.basename(resolvedConfigPath)}" deve exportar um objeto de configuracao valido (ex: export default config).`,
            );
        }
        return resolved;
    } finally {
        hooks.deregister();
    }
}

/**
 * Carrega, interpola, valida e expande pipeline.config.ts (ou .json/.js) em uma lista de tasks prontas.
 */
export async function loadPipelineConfig(
    configPath: string,
    cli: Partial<CliOptions> = {},
): Promise<LoadedPipelineConfig> {
    const resolvedConfigPath = path.resolve(configPath);
    if (!fs.existsSync(resolvedConfigPath)) {
        throw new Error(
            `Arquivo de configuracao nao encontrado: ${resolvedConfigPath}\n` +
                `Dica: copie "pipeline.config.example.ts" para "pipeline.config.ts" e ajuste conforme seu ambiente.`,
        );
    }

    const rawConfig = await readRawConfigModule(resolvedConfigPath);
    if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
        throw new Error('A configuracao deve ser um objeto.');
    }
    const cfg = decodeConfig(interpolateDeep(rawConfig, process.env));

    if (cli.localPackaging !== undefined && cli.localPackaging !== DEFAULT_PACKAGING)
        throw new Error('--local-packaging deve ser hybrid.');
    if (cli.localPackaging && (!cli.skipUpload || cli.publicationTarget))
        throw new Error('--local-packaging exige --skip-upload sem --publication-target.');
    const target = cli.publicationTarget && publicationTarget(cli.publicationTarget, process.env);
    const configDir = path.dirname(resolvedConfigPath);
    const baseDir = path.resolve(configDir, cfg.baseDir || '.');
    const safeDefaults = getSafeLimits();

    const defaults = {
        branch: (cfg.defaults?.branch || 'develop').trim(),
        notebookId: (cfg.defaults?.notebookId || '').trim(),
        profile: (cfg.defaults?.profile || 'springboot').trim(),
        enableCodegraph: parseBool(cfg.defaults?.enableCodegraph, true),
        packaging: cfg.defaults?.packaging ?? DEFAULT_PACKAGING,
        graphFormat: cfg.defaults?.graphFormat ?? DEFAULT_GRAPH_FORMAT,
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
        concurrency: Math.max(1, parseIntSafe(cli.concurrency ?? cfg.runtime?.concurrency, 1)),
        uploadConcurrency: Math.max(1, parseIntSafe(cli.uploadConcurrency ?? cfg.runtime?.uploadConcurrency, 3)),
        maxLogFiles: Math.max(1, parseIntSafe(cfg.runtime?.maxLogFiles, 30)),
        stateFile: path.resolve(baseDir, cfg.runtime?.stateFile || '.pipeline-state.json'),
        nlm: cli.skipUpload ? nlmReadPolicy(undefined, {}) : nlmReadPolicy(cfg.runtime?.nlm),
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

    const warnings: string[] = [];
    const hasLegacyWordTarget = (scope: unknown): boolean =>
        isRecord(scope) && Object.hasOwn(scope, 'targetSourceWords');
    if (
        hasLegacyWordTarget(cfg.defaults) ||
        groups.some(
            (group) =>
                hasLegacyWordTarget(group) || (Array.isArray(group?.repos) && group.repos.some(hasLegacyWordTarget)),
        )
    ) {
        warnings.push('targetSourceWords é legado e foi ignorado. Os campos limits controlam a divisão das fontes.');
    }
    const expanded: ResolvedTask[] = [];
    const localGroups = new Map<string, number>();
    // Preserve disambiguated source and clone names even when the other branch belongs to another notebook.
    const slugCount = new Map<string, number>();

    for (let gIdx = 0; gIdx < groups.length; gIdx++) {
        const group = groups[gIdx];
        if (!group) continue;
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
        const groupIncludeBranch = parseBool(group.includeBranchInSourceName, defaults.includeBranchInSourceName);
        const groupSourcePrefix = group.sourcePrefix !== undefined ? String(group.sourcePrefix) : defaults.sourcePrefix;
        const groupLimits = normalizeLimits(group.limits, defaults.limits);

        const groupRepos = Array.isArray(group.repos) ? group.repos : [];
        for (const repoEntry of groupRepos) {
            const entry: RawScope = typeof repoEntry === 'string' ? { url: repoEntry } : repoEntry || {};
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
            const slug = repoSlug.toLowerCase();
            slugCount.set(slug, (slugCount.get(slug) ?? 0) + 1);
            const configured = (entry.notebookId || groupNotebookId).trim();
            if (target && configured.toLowerCase() !== target.baseline) continue;
            const notebookId =
                target && cli.publicationTarget === 'intelligent'
                    ? target.notebookId
                    : cli.skipUpload && !validNotebookTarget(configured)
                      ? ''
                      : configured;
            if (!notebookId) {
                const prior = localGroups.get(groupId);
                if (prior !== undefined && prior !== gIdx)
                    throw new Error(`Identidade de grupo local duplicada: ${groupId}.`);
                localGroups.set(groupId, gIdx);
            }
            const enableCodegraph = cli.skipCodegraph ? false : parseBool(entry.enableCodegraph, groupEnableCg);
            const enableRepomix = cli.skipRepomix ? false : parseBool(entry.enableRepomix, groupEnableRm);
            const enableUpload = cli.skipUpload ? false : parseBool(entry.enableUpload, groupEnableUp);
            const includeBranch = parseBool(entry.includeBranchInSourceName, groupIncludeBranch);
            const sourcePrefix = entry.sourcePrefix !== undefined ? String(entry.sourcePrefix) : groupSourcePrefix;

            expanded.push({
                groupId,
                groupDescription: group.description || '',
                repoSlug,
                url,
                branch,
                profile,
                notebookId,
                packaging:
                    cli.localPackaging ?? target?.packaging ?? entry.packaging ?? group.packaging ?? defaults.packaging,
                enableCodegraph,
                enableRepomix,
                enableUpload,
                includeBranchInSourceName: includeBranch,
                sourcePrefix,
                gitAuthFromEnv: parseBool(entry.gitAuthFromEnv ?? group.gitAuthFromEnv, defaults.gitAuthFromEnv),
                gitShallowClone: parseBool(entry.gitShallowClone ?? group.gitShallowClone, defaults.gitShallowClone),
                sourceEncoding: sourceEncoding(
                    entry.sourceEncoding ?? group.sourceEncoding ?? cfg.defaults?.sourceEncoding,
                ),
                repomixMaxOldSpaceMb: parseIntSafe(
                    entry.repomixMaxOldSpaceMb ?? group.repomixMaxOldSpaceMb,
                    defaults.repomixMaxOldSpaceMb,
                ),
                uploadRetries: Math.max(
                    0,
                    parseIntSafe(entry.uploadRetries ?? group.uploadRetries, defaults.uploadRetries),
                ),
                uploadRetryDelayMs: Math.max(
                    0,
                    parseIntSafe(entry.uploadRetryDelayMs ?? group.uploadRetryDelayMs, defaults.uploadRetryDelayMs),
                ),
                limits: normalizeLimits(entry.limits, groupLimits),
                graphFormat: entry.graphFormat ?? group.graphFormat ?? defaults.graphFormat,
                notebookSourceLimit: cli.skipUpload
                    ? 50
                    : sourceLimit(
                          entry.notebookSourceLimit ?? group.notebookSourceLimit ?? defaults.notebookSourceLimit,
                          `${groupId}/${repoSlug}`,
                      ),
                moduleRoots: moduleRoots(entry.moduleRoots ?? group.moduleRoots ?? defaults.moduleRoots),
                integrations: integrationSettings(repoSlug, [
                    cfg.defaults?.integrations,
                    group.integrations,
                    entry.integrations,
                ]),
                legacyDirName: null,
                localDirName: '',
                sourceName: '',
                stateKey: '',
            });
        }
    }

    if (target && !expanded.length) throw new Error('Nenhum projeto associado a NOTEBOOK_ID.');
    // Mantém a pasta estável, independentemente de quais outras tarefas estejam habilitadas.
    const notebookSourceCollision = new Map<string, string>();
    const notebookLimits = new Map<string, number>();
    const localDirectories = new Set<string>();
    const legacyDirectories = new Map<string, number>();
    for (const task of expanded) {
        if (!cli.skipUpload && task.notebookId) {
            const existingLimit = notebookLimits.get(task.notebookId);
            if (existingLimit !== undefined && existingLimit !== task.notebookSourceLimit) {
                throw new Error(`Capacidades notebookSourceLimit conflitantes para o notebook ${task.notebookId}.`);
            }
            notebookLimits.set(task.notebookId, task.notebookSourceLimit);
        }
        const isRepeatedSlug = (slugCount.get(task.repoSlug.toLowerCase()) ?? 0) > 1;
        const safeBranch = sanitizeSegment(task.branch);

        task.legacyDirName = isRepeatedSlug ? `${task.repoSlug}__${safeBranch}__${task.groupId}` : task.repoSlug;
        const legacyKey = task.legacyDirName.toLowerCase();
        legacyDirectories.set(legacyKey, (legacyDirectories.get(legacyKey) || 0) + 1);
        const identity = hashIdentity([task.groupId.toLowerCase(), task.repoSlug.toLowerCase(), task.url, task.branch]);
        task.localDirName = `repo-${task.repoSlug.slice(0, 60)}__${identity.slice(0, 20)}`;
        if (localDirectories.has(task.localDirName.toLowerCase())) {
            throw new Error(
                `Repositorio duplicado: ${task.groupId}/${task.repoSlug} (${task.branch}). Configure um nome distinto.`,
            );
        }
        localDirectories.add(task.localDirName.toLowerCase());

        const shouldAppendBranch = task.includeBranchInSourceName || isRepeatedSlug;
        task.sourceName = shouldAppendBranch
            ? `${task.sourcePrefix}${task.repoSlug}-${safeBranch}`
            : `${task.sourcePrefix}${task.repoSlug}`;

        if (
            Buffer.byteLength(task.sourceName, 'utf8') > 180 ||
            /[<>:"/\\|?*\x00-\x1F]|[. ]$/.test(task.sourceName) ||
            /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(task.sourceName)
        ) {
            throw new Error(`Nome de fonte invalido para ${task.groupId}/${task.repoSlug}: ${task.sourceName}`);
        }
        task.stateKey = `task:${identity}:${hashIdentity(task.notebookId).slice(0, 16)}`;

        if (task.enableUpload && task.notebookId) {
            const nbKey = `${task.notebookId}::${task.sourceName.toLowerCase()}`;
            if (notebookSourceCollision.has(nbKey)) {
                throw new Error(
                    `Colisao de sourceName "${task.sourceName}" no notebook "${task.notebookId}". ` +
                        `Use "sourcePrefix" ou "includeBranchInSourceName": true para diferenciar os grupos.`,
                );
            }
            notebookSourceCollision.set(nbKey, task.stateKey);
        }
    }
    for (const task of expanded) {
        if (
            legacyDirectories.get(task.legacyDirName?.toLowerCase() ?? '') !== 1 ||
            localDirectories.has(task.legacyDirName?.toLowerCase() ?? '') ||
            /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(task.legacyDirName ?? '')
        ) {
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
        tasks = tasks.filter((t) => wanted.has(t.repoSlug.toLowerCase()) || wanted.has(t.sourceName.toLowerCase()));
    }

    // Validacao estrutural das tasks filtradas
    for (const task of tasks) {
        if (!task.branch) {
            throw new Error(`Repositorio "${task.repoSlug}" (grupo "${task.groupId}") esta sem branch definida.`);
        }
        if ((task.enableCodegraph || task.enableRepomix) && !profiles[task.profile]) {
            throw new Error(
                `Perfil "${task.profile}" nao encontrado em "profiles" (repo "${task.repoSlug}", grupo "${task.groupId}").`,
            );
        }
        if (task.enableUpload && !cli.dryRun && !validNotebookTarget(task.notebookId)) {
            throw new Error(
                `Repositorio "${task.repoSlug}" (grupo "${task.groupId}") esta com upload ativo mas sem "notebookId" válido (configure no .env ou no pipeline.config.ts).`,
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
