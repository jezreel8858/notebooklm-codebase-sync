import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { SpawnOptions } from 'node:child_process';
import { projectRoot } from '../../shared/project-root.ts';
import { hasErrorCode } from '../../shared/validation.ts';
import { resolveNlmStorage } from './nlm-storage.ts';
import { resolveManagedNlmExecutables } from './managed-nlm.ts';

export interface CommandInvocation {
    executable: string;
    args: string[];
    options: Pick<SpawnOptions, 'windowsVerbatimArguments'>;
}

const windows = process.platform === 'win32';
const systemEnvironment =
    /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|HOME|USERPROFILE|USER|USERNAME|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?|TEMP|TMP|TMPDIR|LANG|LANGUAGE|LC_.*|TZ|XDG_.*|SSH_AUTH_SOCK|SSL_CERT_(?:FILE|DIR)|NODE_EXTRA_CA_CERTS|JAVA_HOME)$/i;
const toolEnvironment: Readonly<Record<string, RegExp>> = {
    git: /^(?:GIT_(?:SSH(?:_.*)?|SSL_.*|ASKPASS|EXEC_PATH|CONFIG_(?:GLOBAL|SYSTEM|NOSYSTEM)|TERMINAL_PROMPT)|GCM_(?:INTERACTIVE|GUI_PROMPT|GUI_SOFTWARE_RENDERING|MODAL_PARENTHWND|PROVIDER|AUTHORITY|NAMESPACE|CREDENTIAL_STORE|GITHUB_AUTHMODES|GITHUB_ACCOUNTFILTERING|GITLAB_AUTHMODES)|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|DBUS_SESSION_BUS_ADDRESS|(?:HTTPS?|ALL|NO)_PROXY)$/i,
    nlm: /^(?:NLM_|NOTEBOOKLM_|(?:HTTPS?|ALL|NO)_PROXY$)/i,
    browser: /^(?:DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|DBUS_SESSION_BUS_ADDRESS|(?:HTTPS?|ALL|NO)_PROXY)$/i,
    codegraph: /^CODEGRAPH_/i,
    repomix: /^REPOMIX_/i,
};

function environmentValue(environment: NodeJS.ProcessEnv, name: string): string | undefined {
    if (!windows) return environment[name];
    const key = Object.keys(environment).find((candidate) => candidate.toUpperCase() === name.toUpperCase());
    return key === undefined ? undefined : environment[key];
}

export function commandEnvironment(tool: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    const toolPattern = toolEnvironment[tool];
    const environment: NodeJS.ProcessEnv = Object.fromEntries(
        Object.entries(process.env).filter(
            ([key]) =>
                (systemEnvironment.test(key) || toolPattern?.test(key)) &&
                (tool === 'nlm' || !/TOKEN|SECRET|PASSWORD|COOKIE/i.test(key)),
        ),
    );
    Object.assign(environment, overrides);
    if (windows) {
        // Node passes only one spelling of PATH to Windows children. Honor an explicit
        // override even when the parent and caller use different key casing.
        const pathKey = Object.keys(overrides).find((key) => key.toUpperCase() === 'PATH');
        const pathValue = pathKey === undefined ? environmentValue(environment, 'PATH') : overrides[pathKey];
        for (const key of Object.keys(environment)) {
            if (key.toUpperCase() === 'PATH') delete environment[key];
        }
        if (pathValue !== undefined) environment.PATH = pathValue;
    }
    if (tool === 'nlm') {
        const storageEnvironment = resolveNlmStorage({ projectRoot, env: environment }).environment;
        if (windows) {
            const managed = new Set(Object.keys(storageEnvironment).map((key) => key.toUpperCase()));
            managed.add('NLM_AUTH_STORAGE');
            for (const key of Object.keys(environment)) {
                if (managed.has(key.toUpperCase())) delete environment[key];
            }
        }
        Object.assign(environment, storageEnvironment);
        // The Python CLI can otherwise select a legacy Windows codepage for piped
        // output. These settings belong to nlm, not the other repository tools.
        environment.PYTHONUTF8 = '1';
        environment.PYTHONIOENCODING = 'utf-8';
        environment.PYTHONUNBUFFERED = '1';
    }
    return environment;
}

/** Bound each Git subprocess, including authentication and transfer. */
export function gitCommandTimeout(environment: NodeJS.ProcessEnv = process.env): number {
    const raw = environmentValue(environment, 'GIT_TIMEOUT_MS') ?? '300000';
    const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(value) || value < 1 || value > 1_800_000) {
        throw new Error('GIT_TIMEOUT_MS deve ser um inteiro entre 1 e 1800000.');
    }
    return value;
}

/** Explicit GCM browser mode is opt-in. */
export function gitBrowserAuthRequested(environment: NodeJS.ProcessEnv = process.env): boolean {
    const modes = environmentValue(environment, 'GCM_GITHUB_AUTHMODES') ?? '';
    return modes
        .toLowerCase()
        .split(',')
        .some((mode) => mode.trim() === 'browser' || mode.trim() === 'oauth');
}

export function gitAuthEnvironment(repoUrl: string, enabled: boolean): NodeJS.ProcessEnv {
    const token = process.env.GIT_TOKEN;
    if (!enabled || !token || !/^https?:\/\//i.test(repoUrl)) return {};
    const origin = new URL(repoUrl).origin;
    const user = process.env.GIT_USERNAME || 'oauth2';
    const basic = Buffer.from(`${user}:${token}`, 'utf8').toString('base64');
    return {
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: `http.${origin}/.extraHeader`,
        GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
        GIT_CONFIG_KEY_1: 'http.followRedirects',
        GIT_CONFIG_VALUE_1: 'false',
    };
}

function unquotePath(value: string): string {
    const quote = value[0];
    return value.length >= 2 && (quote === '"' || quote === "'") && value.at(-1) === quote ? value.slice(1, -1) : value;
}

function executablePath(value: string): string {
    const unquoted = unquotePath(value);
    // Git Bash drive paths are unambiguous. Do not reinterpret arbitrary POSIX
    // paths such as /usr/bin or shell expressions as Windows commands.
    return windows ? unquoted.replace(/^\/([a-z])(?:\/|$)/i, '$1:/') : unquoted;
}

export function resolveExecutable(bin: string, baseDir: string): string | null {
    bin = executablePath(bin);
    if (!bin) return null;
    const extensions = windows && !path.extname(bin) ? ['.exe', '.com', '.cmd', '.bat', ''] : [''];
    const directories =
        /[\\/]/.test(bin) || path.isAbsolute(bin)
            ? [baseDir]
            : (environmentValue(process.env, 'PATH') || '').split(path.delimiter).filter(Boolean).map(executablePath);
    for (const directory of directories) {
        for (const extension of extensions) {
            const candidate = path.resolve(directory, bin + extension);
            if (windows && !/\.(exe|com|cmd|bat)$/i.test(candidate)) continue;
            try {
                if (!fs.statSync(candidate).isFile()) continue;
                fs.accessSync(candidate, fs.constants.X_OK);
                return candidate;
            } catch (_) {
                // Try the next PATH entry.
            }
        }
    }
    return null;
}

export const projectToolsDir = path.join(projectRoot, '.pipeline-tools');
const managedToolPaths: Readonly<Record<string, readonly string[]>> = {
    codegraph: ['codegraph', 'node_modules', '.bin', 'codegraph'],
    repomix: ['repomix', 'node_modules', '.bin', 'repomix'],
    nlm: ['bin', 'nlm'],
    'notebooklm-mcp': ['bin', 'notebooklm-mcp'],
};

export function resolvePipelineExecutable(tool: string, bin: string, baseDir: string): string | null {
    bin = executablePath(bin);
    if (bin === tool && (tool === 'nlm' || tool === 'notebooklm-mcp')) {
        const release = resolveManagedNlmExecutables(projectToolsDir, (candidate) =>
            resolveExecutable(candidate, baseDir),
        );
        if (release) return tool === 'nlm' ? release.nlmExecutable : release.mcpExecutable;
    }
    const managed = managedToolPaths[tool];
    if (bin === tool && managed) {
        const executable = resolveExecutable(path.join(projectToolsDir, ...managed), baseDir);
        if (executable) return executable;
    }
    return resolveExecutable(bin, baseDir);
}

export function commandInvocation(executable: string, args: readonly string[]): CommandInvocation {
    executable = executablePath(executable);
    if (!windows || !/\.(cmd|bat)$/i.test(executable)) {
        return { executable, args: [...args], options: {} };
    }
    const values = [executable, ...args];
    if (values.some((value) => /[%"\r\n\x00]/.test(value))) {
        throw new Error('Argumento incompatível com um lançador .cmd/.bat. Configure o executável diretamente.');
    }
    const command = values.map((value) => `"${value}"`).join(' ');
    return {
        executable:
            environmentValue(process.env, 'COMSPEC') ||
            path.join(environmentValue(process.env, 'SYSTEMROOT') || 'C:\\Windows', 'System32', 'cmd.exe'),
        args: ['/d', '/v:off', '/s', '/c', `"${command}"`],
        options: { windowsVerbatimArguments: true },
    };
}

export function writeJsonAtomic(file: string, value: unknown): void {
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
        fs.writeFileSync(temporary, JSON.stringify(value, null, 2), {
            encoding: 'utf8',
            flag: 'wx',
            mode: 0o600,
            flush: true,
        });
        fs.renameSync(temporary, file);
    } finally {
        fs.rmSync(temporary, { force: true });
    }
}

export function acquireLock(file: string, isProcessAlive: (pid: number) => boolean): () => void {
    const temporary = `${file}.${randomUUID()}.tmp`;
    const recovery = `${file}.recover`;
    const contents = `PID=${process.pid} TOKEN=${randomUUID()}\n`;
    const linkLock = () => fs.linkSync(temporary, file);
    try {
        // A hard link publishes the initialized owner record in one exclusive operation.
        fs.writeFileSync(temporary, contents, { flag: 'wx', mode: 0o600 });
        try {
            linkLock();
        } catch (err) {
            if (!hasErrorCode(err, 'EEXIST')) throw err;
            const assertStale = (owner: string): void => {
                const pid = Number(owner.match(/PID=(\d+)/)?.[1]);
                if (!pid) throw new Error('O lock existente não identifica o processo proprietário.');
                if (isProcessAlive(pid)) throw new Error(`Outra instancia da pipeline esta em execucao (PID=${pid}).`);
            };
            let observedOwner: string | undefined;
            try {
                observedOwner = fs.readFileSync(file, 'utf8');
            } catch (readError) {
                if (!hasErrorCode(readError, 'ENOENT')) throw readError;
            }
            if (observedOwner !== undefined) assertStale(observedOwner);
            fs.mkdirSync(recovery);
            try {
                let currentOwner: string | undefined;
                try {
                    currentOwner = fs.readFileSync(file, 'utf8');
                } catch (readError) {
                    if (!hasErrorCode(readError, 'ENOENT')) throw readError;
                }
                if (currentOwner !== undefined) {
                    assertStale(currentOwner);
                    fs.unlinkSync(file);
                }
                linkLock();
            } finally {
                fs.rmdirSync(recovery);
            }
        }
        return () => {
            if (fs.readFileSync(file, 'utf8') === contents) fs.unlinkSync(file);
        };
    } finally {
        fs.rmSync(temporary, { force: true });
    }
}
