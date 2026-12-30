import fs from 'node:fs';
import { removeManagedDirectory } from '../../infrastructure/filesystem/managed-directory.ts';
import path from 'node:path';
import packageMetadata from '../../../package.json' with { type: 'json' };
import type { CliOptions, ResolvedConfig, ResolvedTask, ToolName } from '../../domain/config.ts';
import type { TaskSummary, TaskStatus, Logger } from '../../domain/pipeline.ts';
import type { LocalGeneration } from '../local/catalog.ts';
import { retireGeneration } from '../local/catalog.ts';
import { withWorkflowDb } from '../../infrastructure/persistence/workflow-db.ts';
import type { Snapshot } from '../../domain/snapshot.ts';
import type { GenerationMetadata, ManifestDocument, SelectedFile } from '../../domain/artifact.ts';
import type { IntegrationInput, IntegrationProjectFacts, IntegrationProjection } from '../../domain/integration.ts';
import { collectIntegrationFacts } from '../integration/collect.ts';
import { validateIntegrationEvidence } from '../integration/validate.ts';
import type { NotebookClient, Transmit } from '../../domain/ports.ts';
import type { StateRepository } from '../../domain/state-repository.ts';
import { createKeyedMutex, type Exclusive } from '../../shared/concurrency.ts';
import type { CommandOptions, ProcessRunner } from '../../infrastructure/runtime/command-runner.ts';
import {
    commandEnvironment,
    gitAuthEnvironment,
    gitBrowserAuthRequested,
    writeJsonAtomic,
} from '../../infrastructure/runtime/runtime.ts';
import { captureSnapshot, resolveGitSnapshot, withRepomixBoundary } from '../../infrastructure/git/snapshot.ts';
import { readGraph } from '../../infrastructure/codegraph/graph.ts';
import { analyzeGraph } from '../../infrastructure/codegraph/analyzer.ts';
import {
    generateArtifacts,
    generationMetadata,
    readManifest,
    cleanupArtifacts,
    selectCode,
} from '../generation/artifacts.ts';
import type { TaskProfiles } from '../generation/profiles.ts';
import { synchronizePublication } from '../publication/synchronize.ts';
import { isPublished } from '../publication/publisher.ts';
import { hashIdentity, sha256 } from '../../shared/identity.ts';
import { errorMessage, hasErrorCode } from '../../shared/validation.ts';
import { fmtDuration } from '../../shared/time.ts';

interface ProjectDependencies {
    config: ResolvedConfig;
    cli: CliOptions;
    runCmd: ProcessRunner;
    log: Logger;
    readProfile: (task: ResolvedTask) => TaskProfiles;
    repository: StateRepository;
    notebookPublishMutex: Exclusive;
    uploadLimiter: Transmit;
    client: NotebookClient;
    signal: AbortSignal;
    isInterrupted: () => boolean;
    executables: Record<ToolName, string | null>;
    generator: string;
    onLocalGeneration?: (generation: LocalGeneration) => void;
}

export interface PreparedProject {
    task: ResolvedTask;
    integrations?: IntegrationProjectFacts;
    finish: (projection?: IntegrationProjection) => Promise<TaskSummary>;
    dispose: () => void;
}

export type ProjectPreparation = PreparedProject | TaskSummary;

export interface PreparedRepository {
    task: ResolvedTask;
    collect: () => Promise<ProjectPreparation>;
}

export type RepositoryPreparation = PreparedRepository | TaskSummary;

export function createProjectProcessor(
    dependencies: ProjectDependencies,
): (task: ResolvedTask, index: number, total: number) => Promise<RepositoryPreparation> {
    const {
        config,
        cli,
        runCmd,
        log,
        readProfile,
        repository,
        notebookPublishMutex,
        uploadLimiter,
        client,
        signal,
        isInterrupted,
        executables,
        generator,
    } = dependencies;
    const reposDir = path.join(config.baseDir, 'repos');
    const artifactsDir = path.join(reposDir, '.artifacts');
    const versionProbes = new Map<ToolName, Promise<readonly [ToolName, string]>>();
    const interactiveGit = createKeyedMutex();
    async function toolVersions(task: ResolvedTask): Promise<Record<string, string>> {
        const names: ToolName[] = [
            ...(!cli.skipGit ? ['git' as const] : []),
            ...(task.enableRepomix ? ['repomix' as const] : []),
            ...(task.enableCodegraph ? ['codegraph' as const] : []),
            ...(task.enableUpload && !cli.dryRun ? ['nlm' as const] : []),
        ];
        const versions = await Promise.all(
            names.map((tool) => {
                if (!versionProbes.has(tool)) {
                    versionProbes.set(
                        tool,
                        runCmd(tool, ['--version'], { quiet: true, timeout: 20_000 }).then((res) => {
                            const version = res.stdout
                                .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
                                .trim()
                                .split(/\r?\n/)[0];
                            if (res.code || !version) throw new Error(`Versão efetiva de ${tool} indisponível.`);
                            if (tool === 'nlm') log(`NLM versão efetiva: ${version} | executável=${executables.nlm}`);
                            return [tool, version] as const;
                        }),
                    );
                }
                const pending = versionProbes.get(tool);
                if (!pending) throw new Error(`Version probe not initialized: ${tool}`);
                return pending;
            }),
        );
        // The NLM version affects publication, not the bytes of the generated artifacts.
        return { node: process.version, ...Object.fromEntries(versions.filter(([tool]) => tool !== 'nlm')) };
    }

    async function processTask(task: ResolvedTask, index: number, total: number): Promise<RepositoryPreparation> {
        const tag = `[${index}/${total} ${task.groupId}/${task.repoSlug}]`;
        let repoPath = path.join(reposDir, task.localDirName);
        const startTime = Date.now();
        const gitAuthEnv = gitAuthEnvironment(task.url, task.gitAuthFromEnv);

        const summary: TaskSummary = {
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
        const finish = (status: TaskStatus) => {
            summary.status = status;
            if (status.startsWith('ERRO_')) summary.errors = Math.max(1, summary.errors);
            summary.duration = fmtDuration(Date.now() - startTime);
            return summary;
        };
        let profiles;
        try {
            profiles = readProfile(task);
        } catch (err) {
            log(`${tag} [2/6 CONFIG] ${errorMessage(err)}`, 'ERRO');
            return finish('ERRO_CONFIG');
        }

        const readOrigin = (directory: string) =>
            runCmd('git', ['-C', directory, 'config', '--local', '--get', 'remote.origin.url'], { quiet: true });
        const sameOrigin = (configured: string, actual: string) => {
            const normalize = (url: string) => {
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
                        if (
                            path.dirname(fs.realpathSync(legacy)) !== resolvedRepos ||
                            path.dirname(repoPath) !== reposDir
                        ) {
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

        const runRemoteGit = async (operation: string, args: string[]) => {
            const start = Date.now();
            const heartbeat = setInterval(() => {
                log(
                    `${tag} [1/6 GIT] ${operation} em andamento há ${fmtDuration(Date.now() - start)}; confira o navegador se houver autenticação pendente.`,
                );
            }, 30_000);
            heartbeat.unref();
            try {
                return await runCmd('git', args, { env: gitAuthEnv, quiet: true });
            } finally {
                clearInterval(heartbeat);
            }
        };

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

            const res = await runRemoteGit('clone', cloneArgs);
            if (res.code !== 0) {
                log(`${tag} [1/6 GIT] Falha ao clonar (exit ${res.code}). ${res.failure ?? ''} Pulando.`, 'ERRO');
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
            const fetchArgs = [
                '-C',
                repoPath,
                'fetch',
                '-q',
                '--',
                'origin',
                `+refs/heads/${task.branch}:${trackingRef}`,
            ];
            const fetchRes = await runRemoteGit('fetch', fetchArgs);
            if (fetchRes.code !== 0) {
                log(
                    `${tag} [1/6 GIT] Falha no git fetch (exit ${fetchRes.code}). ${fetchRes.failure ?? ''} Pulando.`,
                    'ERRO',
                );
                return finish('ERRO_GIT');
            }

            const checkoutRes = await runCmd('git', ['-C', repoPath, 'checkout', '-q', '-B', task.branch, trackingRef]);
            if (checkoutRes.code !== 0) {
                log(
                    `${tag} [1/6 GIT] Falha no git checkout -B ${task.branch} (exit ${checkoutRes.code}). ${checkoutRes.failure ?? ''}`,
                    'ERRO',
                );
                return finish('ERRO_GIT');
            }

            const resetRes = await runCmd('git', ['-C', repoPath, 'reset', '-q', '--hard', trackingRef]);
            if (resetRes.code !== 0) {
                log(`${tag} [1/6 GIT] Falha no git reset (exit ${resetRes.code}). ${resetRes.failure ?? ''}`, 'ERRO');
                return finish('ERRO_GIT');
            }
        }

        if (!task.enableRepomix && !task.enableCodegraph) return finish('SEM_ARQUIVOS');
        const git = (args: string[], options: CommandOptions = {}) => runCmd('git', args, { ...options, quiet: true });
        const gitMetadata = cli.skipGit
            ? null
            : await resolveGitSnapshot({ task, baseDir: config.baseDir, repoPath, run: git });
        log(
            `${tag} Repositório disponível${gitMetadata?.commit ? ` | commit=${gitMetadata.commit}` : ' para snapshot local'}.`,
        );
        return {
            task,
            collect: async (): Promise<ProjectPreparation> => {
                const versions = await toolVersions(task);
                log(`${tag} [COLETA LOCAL] Preparando snapshot e seleção de arquivos.`);
                const integrationEnabled = task.integrations.enabled && task.enableRepomix;
                const effective = {
                    ...profiles,
                    source_encoding: task.sourceEncoding ?? 'auto',
                    encoding_tools: [packageMetadata.dependencies.chardet, packageMetadata.dependencies['iconv-lite']],
                    ...(task.enableCodegraph
                        ? { codegraph_environment: commandEnvironment('codegraph').CODEGRAPH_ENGINE ?? 'auto' }
                        : {}),
                    ...(task.enableRepomix ? { repomix_memory_mb: task.repomixMaxOldSpaceMb } : {}),
                    ...(integrationEnabled
                        ? { integrations: task.integrations, extractorDependencies: packageMetadata.dependencies }
                        : {}),
                };
                const metadata = (snapshot: Pick<Snapshot, 'meta'>, projection?: IntegrationProjection) =>
                    generationMetadata(snapshot, task, effective, versions, generator, projection);
                const fingerprint = (meta: GenerationMetadata) => hashIdentity([meta.generation_id, task.notebookId]);
                const previous = repository.get(task.stateKey);
                const canReuseGeneration = (meta: GenerationMetadata) =>
                    !cli.force && !cli.dryRun && task.enableUpload && isPublished(previous, fingerprint(meta));
                const territory = path.join(artifactsDir, hashIdentity(task.stateKey).slice(0, 16));
                const ensureTerritory = () => {
                    for (const dir of [reposDir, artifactsDir, territory]) {
                        fs.mkdirSync(dir, { recursive: true });
                        if (!fs.lstatSync(dir).isDirectory()) throw new Error(`Diretório gerenciado inválido: ${dir}`);
                    }
                };
                let work: string | null = null;
                let materials: { snapshot: Snapshot; selected: Map<string, SelectedFile> } | null = null;
                let frozenSnapshot: Snapshot | null = null;
                const dispose = () => {
                    if (work) {
                        removeManagedDirectory(work, territory);
                        work = null;
                    }
                };
                const publishArtifacts = async (
                    meta: GenerationMetadata,
                    manifest: ManifestDocument,
                    directory: string,
                    cached = false,
                ): Promise<TaskSummary> => {
                    if (manifest.generation_id !== meta.generation_id || manifest.snapshot_id !== meta.snapshot_id)
                        throw new Error('Identidade do manifesto diverge da geração preparada.');
                    summary.files = manifest.artifacts.length;
                    if (isInterrupted()) return finish('PARCIAL');
                    const record = {
                        manifestSha256: hashIdentity(manifest),
                        generationId: meta.generation_id,
                        snapshotId: meta.snapshot_id,
                        commit: meta.commit,
                        branch: task.branch,
                        profile: task.profile,
                        notebookId: task.notebookId,
                        fingerprint: fingerprint(meta),
                    };
                    const queuedAt = Date.now();
                    log(`${tag} Aguardando publicação exclusiva no notebook.`);
                    await notebookPublishMutex(task.notebookId, async () => {
                        log(`${tag} Publicação iniciada; espera pelo notebook=${fmtDuration(Date.now() - queuedAt)}.`);
                        ensureTerritory();
                        work ??= fs.mkdtempSync(path.join(territory, '.work-'));
                        const staging = path.join(work, 'upload');
                        fs.mkdirSync(staging);
                        const result = await synchronizePublication({
                            task,
                            record,
                            manifest,
                            directory,
                            territory,
                            staging,
                            repository,
                            client,
                            transmit: uploadLimiter,
                            recoverMissingIds: new Set(cli.recoverMissingIds ?? []),
                            signal,
                            log: (message, level) => log(`${tag} ${message}`, level),
                        });
                        Object.assign(summary, { uploaded: result.uploaded, removed: result.removed });
                        if (result.status !== 'OK') summary.errors++;
                        else
                            cleanupArtifacts(
                                territory,
                                meta.generation_id,
                                (message) => log(`${tag} ${message}`, 'AVISO'),
                                (generation) =>
                                    withWorkflowDb(config.baseDir, (db) =>
                                        retireGeneration(db, territory, generation),
                                    ) ?? true,
                            );
                    });
                    if (summary.errors || isInterrupted()) return finish('PARCIAL');
                    if (cached && summary.uploaded === 0 && summary.removed === 0) {
                        log(`${tag} Snapshot, ferramentas e configuração iguais; publicação remota reconciliada.`);
                        return finish('PULADO');
                    }
                    return finish('OK');
                };
                const reconcileCached = async (meta: GenerationMetadata): Promise<TaskSummary | null> => {
                    if (!canReuseGeneration(meta)) return null;
                    const directory = path.join(territory, meta.generation_id);
                    let manifest: ManifestDocument;
                    try {
                        manifest = readManifest(directory);
                        for (const artifact of manifest.artifacts) {
                            const filename = path.join(directory, artifact.localPath);
                            if (
                                !fs.lstatSync(filename).isFile() ||
                                sha256(fs.readFileSync(filename)) !== artifact.digest
                            )
                                throw new Error(`Digest local divergente: ${artifact.displayTitle}.`);
                        }
                    } catch (error) {
                        if (hasErrorCode(error, 'ENOENT')) return null;
                        throw error;
                    }
                    log(`${tag} Reconciliando publicação remota com os artefatos canônicos em cache.`);
                    try {
                        return await publishArtifacts(meta, manifest, directory, true);
                    } finally {
                        dispose();
                    }
                };
                const gitGeneration = gitMetadata && metadata({ meta: gitMetadata });
                // Keep remote reconciliation in finish(), including cache hits without integration extraction.
                const deferredCache = !integrationEnabled && gitGeneration && canReuseGeneration(gitGeneration);
                const materialize = async () => {
                    if (materials) return materials;
                    if (frozenSnapshot && work) {
                        const selected = task.enableRepomix
                            ? selectCode(
                                  frozenSnapshot,
                                  JSON.parse(
                                      fs.readFileSync(path.join(work, 'repomix-selection.json'), 'utf8'),
                                  ) as unknown,
                              )
                            : new Map<string, SelectedFile>();
                        materials = { snapshot: frozenSnapshot, selected };
                        return materials;
                    }
                    ensureTerritory();
                    work = fs.mkdtempSync(path.join(territory, '.work-'));
                    const root = path.join(work, 'snapshot');
                    fs.mkdirSync(root, { mode: 0o700 });
                    const snapshot = await captureSnapshot({
                        task,
                        baseDir: config.baseDir,
                        repoPath,
                        root,
                        local: cli.skipGit,
                        ...(executables.git ? { git: executables.git } : {}),
                        run: git,
                        signal,
                        gitMetadata: gitMetadata ?? undefined,
                    });
                    log(`${tag} Snapshot: ${snapshot.inventory.size} entrada(s) inventariada(s).`);
                    const selected = new Map<string, SelectedFile>();
                    if (task.enableRepomix) {
                        if (!profiles.repomix) throw new Error('Perfil Repomix indisponível.');
                        const selection = path.join(work, 'repomix-selection.json');
                        const profilePath = path.join(work, 'repomix-profile.json');
                        writeJsonAtomic(profilePath, {
                            ...profiles.repomix,
                            output: { ...profiles.repomix.output, filePath: selection },
                        });
                        const result = await withRepomixBoundary(root, () =>
                            runCmd('repomix', [root, '--config', profilePath], {
                                cwd: root,
                                quiet: true,
                                env: { NODE_OPTIONS: `--max-old-space-size=${task.repomixMaxOldSpaceMb}` },
                            }),
                        );
                        if (result.code || !fs.existsSync(selection))
                            throw new Error(`Falha ao gerar seleção do Repomix (exit ${result.code}).`);
                        let json: unknown;
                        try {
                            json = JSON.parse(fs.readFileSync(selection, 'utf8'));
                        } catch {
                            throw new Error('JSON intermediário do Repomix inválido.');
                        }
                        try {
                            for (const [file, value] of selectCode(snapshot, json)) selected.set(file, value);
                        } catch (err) {
                            if (hasErrorCode(err, 'EMPTY_CODE_COVERAGE')) {
                                log(
                                    `${tag} 0 arquivo(s) selecionado(s). Publicação interrompida. Fontes anteriores preservadas.`,
                                    'ERRO',
                                );
                            }
                            throw err;
                        }
                    }
                    log(`${tag} ${selected.size} arquivo(s) selecionado(s).`);
                    frozenSnapshot = snapshot;
                    materials = { snapshot, selected };
                    return materials;
                };
                const input = (snapshot: Snapshot, selected: Map<string, SelectedFile>): IntegrationInput => ({
                    projectKey: task.stateKey,
                    sourceName: task.sourceName,
                    notebookId: task.notebookId,
                    settings: task.integrations,
                    snapshot,
                    selected,
                });
                try {
                    let preparedSnapshotMeta = gitMetadata;
                    let facts: IntegrationProjectFacts | null = null;
                    if (!deferredCache) {
                        const { snapshot, selected } = await materialize();
                        preparedSnapshotMeta = snapshot.meta;
                        if (integrationEnabled) {
                            facts = collectIntegrationFacts(input(snapshot, selected));
                            if (!task.notebookId) facts.localGroupId = task.groupId;
                        }
                    } else {
                        log(`${tag} Artefatos em cache; verificação remota agendada após a reconciliação global.`);
                    }
                    if (!preparedSnapshotMeta) throw new Error('Snapshot preparado indisponível.');
                    const immutableSnapshotMeta = preparedSnapshotMeta;
                    // Keep only facts and the frozen files across the barrier, not every source line in memory.
                    materials = null;
                    if (facts)
                        log(
                            `${tag} [INTEGRAÇÕES LOCAIS] Descoberta executada no snapshot selecionado: ` +
                                `${facts.facts.length} fato(s), ${facts.diagnostics.length} diagnóstico(s).`,
                        );
                    return {
                        task,
                        ...(facts ? { integrations: facts } : {}),
                        dispose,
                        finish: async (projection?: IntegrationProjection): Promise<TaskSummary> => {
                            try {
                                if (facts && !projection) throw new Error('Reconciliação de integrações ausente.');
                                const meta = metadata({ meta: immutableSnapshotMeta }, projection);
                                const cached = await reconcileCached(meta);
                                if (cached) return cached;
                                if (isInterrupted()) return finish('PARCIAL');
                                const { snapshot, selected } = await materialize();
                                if (facts) validateIntegrationEvidence([input(snapshot, selected)], [facts]);
                                if (!work) throw new Error('Diretório de preparação indisponível.');
                                const graph = task.enableCodegraph
                                    ? readGraph(
                                          await analyzeGraph(runCmd, work, snapshot, profiles.codegraph ?? {}),
                                          snapshot,
                                          task.enableRepomix ? selected : null,
                                      )
                                    : null;
                                const draft = path.join(work, 'output');
                                fs.mkdirSync(draft);
                                const generated = generateArtifacts({
                                    task,
                                    directory: draft,
                                    meta,
                                    snapshot,
                                    selected,
                                    graph,
                                    integrations: projection,
                                });
                                const directory = path.join(territory, meta.generation_id);
                                if (!fs.existsSync(directory)) fs.renameSync(draft, directory);
                                else {
                                    if (!fs.lstatSync(directory).isDirectory())
                                        throw new Error(`Diretório gerenciado inválido: ${directory}`);
                                    // A missing cache file can be reconstructed from this immutable generation.
                                    // Existing files must agree before completing a missing manifest.
                                    for (const artifact of generated.artifacts) {
                                        const filename = path.join(directory, artifact.localPath);
                                        if (!fs.existsSync(filename))
                                            fs.copyFileSync(
                                                path.join(draft, artifact.localPath),
                                                filename,
                                                fs.constants.COPYFILE_EXCL,
                                            );
                                        else if (
                                            !fs.lstatSync(filename).isFile() ||
                                            sha256(fs.readFileSync(filename)) !== artifact.digest
                                        )
                                            throw new Error(`Digest local divergente: ${artifact.displayTitle}.`);
                                    }
                                    const manifestPath = path.join(directory, 'manifest.json');
                                    if (!fs.existsSync(manifestPath))
                                        fs.copyFileSync(
                                            path.join(draft, 'manifest.json'),
                                            manifestPath,
                                            fs.constants.COPYFILE_EXCL,
                                        );
                                }
                                log(
                                    `${tag} Artefatos canônicos em ${directory} | manifesto=${path.join(directory, 'manifest.json')}.`,
                                );
                                const manifest = readManifest(directory);
                                const manifestSha256 = hashIdentity(generated);
                                if (hashIdentity(manifest) !== manifestSha256) {
                                    throw new Error('Artefatos divergentes para a mesma identidade de geração.');
                                }
                                summary.files = manifest.artifacts.length;
                                const { maxWords, maxBytes } = generated.packaging;
                                log(
                                    `${tag} ${summary.files} documento(s) publicável(is) | limites efetivos: ${maxWords} palavras, ${maxBytes} bytes.`,
                                );
                                for (const { displayTitle, uploadWords, uploadBytes } of generated.artifacts) {
                                    log(
                                        `${tag} ${displayTitle} | ${uploadWords} palavras, ${uploadBytes} bytes com transporte.`,
                                    );
                                }
                                if (cli.skipUpload && !cli.dryRun)
                                    dependencies.onLocalGeneration?.({ task, directory, manifestSha256 });
                                if (!task.enableUpload || cli.dryRun)
                                    return finish(cli.dryRun ? 'SIMULADO' : 'LOCAL_OK');
                                return await publishArtifacts(meta, manifest, directory);
                            } finally {
                                dispose();
                            }
                        },
                    };
                } catch (error) {
                    dispose();
                    throw error;
                }
            },
        };
    }

    return async (task, index, total) => {
        // Checkout can also invoke credential helpers (e.g. Git LFS).
        if (
            !cli.skipGit &&
            /^https:\/\//i.test(task.url) &&
            gitBrowserAuthRequested() &&
            Object.keys(gitAuthEnvironment(task.url, task.gitAuthFromEnv)).length === 0
        ) {
            log(
                `[${index}/${total} ${task.groupId}/${task.repoSlug}] [1/6 GIT] Aguardando vez na sincronização GCM browser.`,
            );
            return interactiveGit('browser', () => processTask(task, index, total));
        }
        return processTask(task, index, total);
    };
}
