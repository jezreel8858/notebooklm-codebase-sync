import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { SpawnOptions } from 'node:child_process';
import { projectRoot } from '../../shared/project-root.ts';
import { hasErrorCode } from '../../shared/validation.ts';

export interface CommandInvocation {
    executable: string;
    args: string[];
    options: Pick<SpawnOptions, 'windowsVerbatimArguments'>;
}

const windows = process.platform === 'win32';
const systemEnvironment =
    /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|HOME|USERPROFILE|USER|USERNAME|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?|TEMP|TMP|TMPDIR|LANG|LANGUAGE|LC_.*|TZ|XDG_.*|SSH_AUTH_SOCK|SSL_CERT_(?:FILE|DIR)|NODE_EXTRA_CA_CERTS|JAVA_HOME)$/i;
const toolEnvironment: Readonly<Record<string, RegExp>> = {
    git: /^(?:GIT_(?:SSH(?:_.*)?|SSL_.*|ASKPASS|CONFIG_(?:GLOBAL|SYSTEM|NOSYSTEM)|TERMINAL_PROMPT)|(?:HTTPS?|ALL|NO)_PROXY)$/i,
    nlm: /^(?:NLM_|NOTEBOOKLM_|(?:HTTPS?|ALL|NO)_PROXY$)/i,
    codegraph: /^CODEGRAPH_/i,
    repomix: /^REPOMIX_/i,
};

export function commandEnvironment(tool: string): NodeJS.ProcessEnv {
    const toolPattern = toolEnvironment[tool];
    return Object.fromEntries(
        Object.entries(process.env).filter(
            ([key]) =>
                (systemEnvironment.test(key) || toolPattern?.test(key)) &&
                (tool === 'nlm' || !/TOKEN|SECRET|PASSWORD|COOKIE/i.test(key)),
        ),
    );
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

export function resolveExecutable(bin: string, baseDir: string): string | null {
    const extensions = windows && !path.extname(bin) ? ['.exe', '.com', '.cmd', '.bat', ''] : [''];
    const directories =
        /[\\/]/.test(bin) || path.isAbsolute(bin)
            ? [baseDir]
            : (process.env.PATH || '')
                  .split(path.delimiter)
                  .filter(Boolean)
                  .map((dir) => dir.replace(/^"|"$/g, ''));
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
};

export function resolvePipelineExecutable(tool: string, bin: string, baseDir: string): string | null {
    const managed = managedToolPaths[tool];
    if (bin === tool && managed) {
        const executable = resolveExecutable(path.join(projectToolsDir, ...managed), baseDir);
        if (executable) return executable;
    }
    return resolveExecutable(bin, baseDir);
}

export function commandInvocation(executable: string, args: readonly string[]): CommandInvocation {
    if (!windows || !/\.(cmd|bat)$/i.test(executable)) {
        return { executable, args: [...args], options: {} };
    }
    const values = [executable, ...args];
    if (values.some((value) => /[%"\r\n\x00]/.test(value))) {
        throw new Error('Argumento incompatível com um lançador .cmd/.bat. Configure o executável diretamente.');
    }
    const command = values.map((value) => `"${value}"`).join(' ');
    return {
        executable: process.env.ComSpec || path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'),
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
