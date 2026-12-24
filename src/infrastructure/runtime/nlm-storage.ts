import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export interface NlmStorageOptions {
    projectRoot: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
}

export interface NlmStorage {
    dataDir: string;
    tmpDir: string;
    cacheDir: string;
    source: 'NLM_DATA_DIR' | 'NOTEBOOKLM_MCP_CLI_PATH' | 'default';
    warnings: readonly string[];
    environment: NodeJS.ProcessEnv;
}

const shellExpression = /\$\(|`|\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_][A-Za-z0-9_]*%|^~(?:[\\/]|$)/;

function environmentValue(env: NodeJS.ProcessEnv, key: string, windows: boolean): string | undefined {
    if (!windows) return env[key];
    const spelling = Object.keys(env).findLast((name) => name.toUpperCase() === key);
    return spelling === undefined ? undefined : env[spelling];
}

function unquote(value: string): string {
    const trimmed = value.trim();
    const quote = trimmed[0];
    return trimmed.length >= 2 && (quote === '"' || quote === "'") && trimmed.at(-1) === quote
        ? trimmed.slice(1, -1)
        : trimmed;
}

function invalidPath(source: string, detail: string): Error {
    return new Error(
        `${source}: ${detail}. Configure NLM_DATA_DIR com um caminho literal gravável, ` +
            'por exemplo .pipeline-runtime/notebooklm ou D:/Dados/notebooklm; comandos de shell não são executados.',
    );
}

function storagePath(raw: string, source: string, projectRoot: string, windows: boolean): string {
    let value = unquote(raw);
    if (!value.trim()) throw invalidPath(source, 'o diretório não pode ser vazio');
    if (shellExpression.test(value)) throw invalidPath(source, 'expressões de shell não são aceitas como diretório');
    if (/[\x00-\x1f\x7f]/.test(value)) throw invalidPath(source, 'o diretório contém caracteres de controle');
    const paths = windows ? path.win32 : path.posix;
    if (windows) {
        value = value.replace(/^\/([a-z])(?:\/|$)/i, '$1:/');
        if (/^[a-z]:(?![\\/])/i.test(value)) {
            throw invalidPath(source, 'caminhos relativos a uma unidade Windows são ambíguos');
        }
        if (/^[\\/](?![\\/])/.test(value)) {
            throw invalidPath(source, 'use uma unidade Windows, UNC ou um caminho relativo ao projeto');
        }
        const withoutDrive = value.replace(/^[a-z]:/i, '');
        if (/[<>:"|?*]/.test(withoutDrive))
            throw invalidPath(source, 'o diretório contém caracteres inválidos no Windows');
        if (
            withoutDrive
                .split(/[\\/]/)
                .some((segment) => /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment))
        ) {
            throw invalidPath(source, 'o diretório contém um nome reservado do Windows');
        }
    } else if (/^[a-z]:/i.test(value) || value.startsWith('\\\\')) {
        throw invalidPath(source, 'um caminho Windows não pode ser usado neste sistema operacional');
    }
    return paths.resolve(projectRoot, value);
}

/** Resolve data paths without running a shell, touching disk, or changing the parent environment. */
export function resolveNlmStorage({
    projectRoot,
    env = process.env,
    platform = process.platform,
}: NlmStorageOptions): NlmStorage {
    const windows = platform === 'win32';
    const paths = windows ? path.win32 : path.posix;
    if (!paths.isAbsolute(projectRoot)) throw new Error('A raiz do projeto deve ser um caminho absoluto.');
    const canonical = environmentValue(env, 'NLM_DATA_DIR', windows);
    const legacy = environmentValue(env, 'NOTEBOOKLM_MCP_CLI_PATH', windows);
    let source: NlmStorage['source'] = 'default';
    let dataDir = paths.join(projectRoot, '.pipeline-runtime', 'notebooklm');
    const warnings: string[] = [];
    if (canonical !== undefined) {
        dataDir = storagePath(canonical, 'NLM_DATA_DIR', projectRoot, windows);
        source = 'NLM_DATA_DIR';
    } else if (legacy?.trim()) {
        if (shellExpression.test(unquote(legacy))) {
            warnings.push(
                'NOTEBOOKLM_MCP_CLI_PATH contém uma expressão de shell que não foi executada. ' +
                    'Usando o diretório local do projeto; configure NLM_DATA_DIR para escolher outro diretório.',
            );
        } else {
            dataDir = storagePath(legacy, 'NOTEBOOKLM_MCP_CLI_PATH', projectRoot, windows);
            source = 'NOTEBOOKLM_MCP_CLI_PATH';
        }
    }
    const tmpDir = paths.join(dataDir, 'tmp');
    const cacheDir = paths.join(dataDir, 'cache');
    const environment: NodeJS.ProcessEnv = {
        NOTEBOOKLM_MCP_CLI_PATH: dataDir,
        TEMP: tmpDir,
        TMP: tmpDir,
        TMPDIR: tmpDir,
        XDG_CACHE_HOME: cacheDir,
    };
    const authStorage = environmentValue(env, 'NLM_AUTH_STORAGE', windows);
    if (authStorage !== undefined && authStorage !== '') {
        const mode = authStorage.trim().toLowerCase();
        if (mode !== 'file' && mode !== 'protected') {
            throw new Error(
                'NLM_AUTH_STORAGE deve ser file ou protected; remova a variável para respeitar o perfil existente.',
            );
        }
        environment.NLM_AUTH_STORAGE = mode;
    }
    return { dataDir, tmpDir, cacheDir, source, warnings, environment };
}

function storageFailure(directory: string, error: unknown): Error {
    const code =
        typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
            ? ` (${error.code})`
            : '';
    return new Error(
        `Diretório do NLM indisponível para escrita${code}: "${directory}". ` +
            'Configure NLM_DATA_DIR com um diretório permitido e gravável; nenhuma credencial foi removida.',
        { cause: error },
    );
}

/** Probe a directory with an exclusively created file, leaving existing files untouched. */
export function ensureWritableDirectory(directory: string): void {
    const probe = path.join(directory, `.nlm-write-probe-${randomUUID()}`);
    let descriptor: number | undefined;
    let created = false;
    try {
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        descriptor = fs.openSync(probe, 'wx', 0o600);
        created = true;
        fs.writeSync(descriptor, 'nlm-write-probe');
        fs.closeSync(descriptor);
        descriptor = undefined;
        fs.unlinkSync(probe);
        created = false;
    } finally {
        if (descriptor !== undefined) {
            try {
                fs.closeSync(descriptor);
            } catch {
                // Preserve the original filesystem failure for the caller.
            }
        }
        if (created) {
            try {
                fs.unlinkSync(probe);
            } catch {
                // Only the exclusively created probe is eligible for cleanup.
            }
        }
    }
}

/** Verify only our data directories; never migrate credentials or alter persisted auth modes. */
export function prepareNlmStorage(storage: NlmStorage): void {
    for (const directory of new Set([storage.dataDir, storage.tmpDir, storage.cacheDir])) {
        try {
            ensureWritableDirectory(directory);
        } catch (error) {
            throw storageFailure(directory, error);
        }
    }
}
