import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import type { ManagedNlmCandidate } from '../../infrastructure/runtime/managed-nlm.ts';
import {
    compareNlmVersions,
    managedNlmManifestPath,
    managedNlmReleasePaths,
    readManagedNlmRelease,
    resolveManagedNlmExecutables,
    validateNlmVersion,
} from '../../infrastructure/runtime/managed-nlm.ts';
import {
    acquireLock,
    commandEnvironment,
    commandInvocation,
    projectToolsDir,
    resolveExecutable,
    writeJsonAtomic,
} from '../../infrastructure/runtime/runtime.ts';
import {
    ensureWritableDirectory,
    prepareNlmStorage,
    resolveNlmStorage,
} from '../../infrastructure/runtime/nlm-storage.ts';
import { createDiagnosticSanitizer, formatProcessFailure } from '../../infrastructure/runtime/process-diagnostics.ts';
import { projectRoot } from '../../shared/project-root.ts';
import { isProcessAlive } from '../../shared/time.ts';

export { validateNlmVersion } from '../../infrastructure/runtime/managed-nlm.ts';
export type { ManagedNlmCandidate } from '../../infrastructure/runtime/managed-nlm.ts';

interface InstallerOptions {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    sanitize: (message: string) => string;
}

export interface UpdateManagedNlmOptions {
    version?: string;
    installerEnv: NodeJS.ProcessEnv;
    installTimeoutMs?: number;
    verify: (candidate: ManagedNlmCandidate, probeEnv: NodeJS.ProcessEnv) => string | Promise<string>;
    log?: (message: string) => void;
    sanitize?: (message: string) => string;
    toolsDir?: string;
    cwd?: string;
    uvExecutable?: string;
    runInstall?: (executable: string, args: readonly string[], options: InstallerOptions) => void | Promise<void>;
}

export interface UpdateManagedNlmResult extends ManagedNlmCandidate {
    version: string;
    manifestPath: string;
    previousVersion?: string;
    changed: boolean;
}

function runInstaller(executable: string, args: readonly string[], options: InstallerOptions): void {
    const invocation = commandInvocation(executable, args);
    const result = spawnSync(invocation.executable, invocation.args, {
        ...invocation.options,
        cwd: options.cwd,
        env: options.env,
        encoding: 'utf8',
        timeout: options.timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
    });
    if (result.error || result.status !== 0) {
        throw new Error(
            formatProcessFailure('uv tool install', result, {
                timeoutMs: options.timeoutMs,
                sanitize: options.sanitize,
                includeStdout: true,
            }),
        );
    }
}

function installerEnvironment(original: NodeJS.ProcessEnv, overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const managed = new Set(Object.keys(overrides).map((key) => key.toUpperCase()));
    const environment = Object.fromEntries(
        Object.entries(original).filter(
            ([key]) => !/^(?:NLM_|NOTEBOOKLM_|GIT_TOKEN$)/i.test(key) && !managed.has(key.toUpperCase()),
        ),
    );
    return { ...environment, ...overrides };
}

export function isolatedNlmProbeOverrides(environment: NodeJS.ProcessEnv, directory: string): NodeJS.ProcessEnv {
    const overrides: NodeJS.ProcessEnv = {};
    for (const key of Object.keys(environment)) {
        if (/^(?:NLM_|NOTEBOOKLM_)/i.test(key)) {
            overrides[key] = key.toUpperCase() === 'NLM_DATA_DIR' ? directory : undefined;
        }
    }
    overrides.NLM_DATA_DIR = directory;
    overrides.PYTHONDONTWRITEBYTECODE = '1';
    overrides.PYTHONNOUSERSITE = '1';
    return overrides;
}

function isolatedProbeEnvironment(directory: string): NodeJS.ProcessEnv {
    const overrides = isolatedNlmProbeOverrides(process.env, directory);
    const environment = commandEnvironment('nlm', overrides);
    for (const [key, value] of Object.entries(environment)) {
        if (value === undefined || key.toUpperCase() === 'NLM_DATA_DIR') delete environment[key];
    }
    environment.NLM_DATA_DIR = directory;
    return environment;
}

/** Install at the final address: Python launchers and environments cannot safely be relocated after probing. */
export async function updateManagedNlm({
    version,
    installerEnv,
    installTimeoutMs = 900_000,
    verify,
    log = () => {},
    sanitize = createDiagnosticSanitizer([], installerEnv),
    toolsDir = projectToolsDir,
    cwd = projectRoot,
    uvExecutable,
    runInstall = runInstaller,
}: UpdateManagedNlmOptions): Promise<UpdateManagedNlmResult> {
    if (version !== undefined) validateNlmVersion(version);
    if (!Number.isSafeInteger(installTimeoutMs) || installTimeoutMs < 1 || installTimeoutMs > 3_600_000) {
        throw new Error('O limite de instalação deve ficar entre 1 e 3600000 milissegundos.');
    }
    const uv = uvExecutable ?? resolveExecutable('uv', cwd);
    if (!uv)
        throw new Error(
            'Instale uv e deixe o comando no PATH. https://docs.astral.sh/uv/getting-started/installation/',
        );
    ensureWritableDirectory(toolsDir);
    const releaseLock = acquireLock(path.join(toolsDir, 'nlm-update.lock'), isProcessAlive);
    let candidateDirectory: string | undefined;
    let activated = false;
    try {
        const previous = readManagedNlmRelease(toolsDir);
        const releaseId = randomUUID();
        const { releaseDir, toolDir, binDir } = managedNlmReleasePaths(toolsDir, releaseId);
        ensureWritableDirectory(path.dirname(releaseDir));
        fs.mkdirSync(releaseDir, { mode: 0o700 });
        candidateDirectory = releaseDir;
        const tmp = path.join(toolsDir, 'tmp');
        const overrides = {
            UV_TOOL_DIR: toolDir,
            UV_TOOL_BIN_DIR: binDir,
            UV_CACHE_DIR: path.join(toolsDir, 'cache', 'uv'),
            UV_PYTHON_INSTALL_DIR: path.join(toolsDir, 'python'),
            TEMP: tmp,
            TMP: tmp,
            TMPDIR: tmp,
            PYTHONUTF8: '1',
            PYTHONIOENCODING: 'utf-8',
        };
        for (const directory of new Set([
            toolDir,
            binDir,
            overrides.UV_CACHE_DIR,
            overrides.UV_PYTHON_INSTALL_DIR,
            tmp,
        ])) {
            ensureWritableDirectory(directory);
        }
        const packageSpec = version === undefined ? 'notebooklm-mcp-cli' : `notebooklm-mcp-cli==${version}`;
        log(`[ATUALIZAÇÃO] Preparando ${packageSpec} em uma instalação isolada.`);
        await runInstall(
            uv,
            ['tool', 'install', '--refresh', '--prerelease', 'disallow', '--resolution', 'highest', packageSpec],
            { cwd, env: installerEnvironment(installerEnv, overrides), timeoutMs: installTimeoutMs, sanitize },
        );
        const nlmExecutable = resolveExecutable(path.join(binDir, 'nlm'), cwd);
        const mcpExecutable = resolveExecutable(path.join(binDir, 'notebooklm-mcp'), cwd);
        if (!nlmExecutable || !mcpExecutable)
            throw new Error('A instalação candidata não fornece nlm e notebooklm-mcp.');
        const candidate = { releaseId, releaseDir, nlmExecutable, mcpExecutable };
        const probeEnv = isolatedProbeEnvironment(path.join(releaseDir, 'probe-data'));
        prepareNlmStorage(resolveNlmStorage({ projectRoot: cwd, env: probeEnv }));
        const installedVersion = validateNlmVersion(await verify(candidate, probeEnv));
        if (version !== undefined && installedVersion !== version) {
            throw new Error('A versão instalada diverge da versão solicitada. A instalação anterior foi preservada.');
        }
        if (previous && version === undefined && compareNlmVersions(installedVersion, previous.version) < 0) {
            throw new Error(
                `A versão candidata ${installedVersion} é inferior à versão ativa ${previous.version}. ` +
                    'Atualização automática recusada; instalação anterior preservada. ' +
                    `Para selecionar essa versão deliberadamente, use npm run update -- --version ${installedVersion}.`,
            );
        }
        const manifestPath = managedNlmManifestPath(toolsDir);
        if (previous?.version === installedVersion) {
            try {
                const active = resolveManagedNlmExecutables(toolsDir, (filename) => resolveExecutable(filename, cwd));
                if (active && validateNlmVersion(await verify(active, probeEnv)) === installedVersion) {
                    return { ...active, manifestPath, previousVersion: previous.version, changed: false };
                }
            } catch {
                log('[ATUALIZAÇÃO] A instalação ativa precisa de reparo; a candidata validada será ativada.');
            }
        }
        writeJsonAtomic(manifestPath, { schemaVersion: 1, releaseId, version: installedVersion });
        activated = true;
        return {
            ...candidate,
            version: installedVersion,
            manifestPath,
            ...(previous ? { previousVersion: previous.version } : {}),
            changed: true,
        };
    } finally {
        if (candidateDirectory && !activated) {
            try {
                fs.rmSync(candidateDirectory, { recursive: true, force: true });
            } catch {
                log(
                    '[AVISO] A candidata não ativada foi preservada para inspeção; a instalação ativa não foi alterada.',
                );
            }
        }
        releaseLock();
    }
}
