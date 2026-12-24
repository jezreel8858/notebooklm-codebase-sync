import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { ToolName } from '../../domain/config.ts';
import { validNotebookTarget } from '../../domain/publication.ts';
import {
    commandEnvironment,
    commandInvocation,
    gitBrowserAuthRequested,
    gitCommandTimeout,
    type CommandInvocation,
} from './runtime.ts';
import { boundedDiagnostic, createDiagnosticSanitizer, formatProcessFailure } from './process-diagnostics.ts';
import { prepareNlmStorage, resolveNlmStorage } from './nlm-storage.ts';
import { projectRoot } from '../../shared/project-root.ts';
import { watchNlmCancellation } from './nlm-process-cancellation.ts';

export interface CommandOptions {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    binary?: boolean;
    quiet?: boolean;
    timeout?: number;
}
export interface ProcessResult<T = string> {
    code: number;
    stdout: T;
    notStarted: boolean;
    ms?: number;
    stderr?: string;
    failure?: string;
    timedOut?: boolean;
    aborted?: boolean;
}
export interface ProcessRunner {
    (
        tool: ToolName | 'node',
        args: string[],
        options: CommandOptions & { binary: true },
    ): Promise<ProcessResult<Buffer>>;
    (
        tool: ToolName | 'node',
        args: string[],
        options?: CommandOptions & { binary?: false },
    ): Promise<ProcessResult<string>>;
    (tool: ToolName | 'node', args: string[], options: CommandOptions): Promise<ProcessResult<string | Buffer>>;
}
interface RunnerDependencies {
    baseDir: string;
    executables: Record<ToolName, string | null>;
    signal: AbortSignal;
    isInterrupted: () => boolean;
    logRaw: (text: string) => void;
    sanitizeLog: (text: string) => string;
    verbose: boolean;
    gitTimeoutMs?: number;
}
export function createCommandRunner(dependencies: RunnerDependencies): ProcessRunner {
    const { baseDir, executables, signal, isInterrupted, logRaw, sanitizeLog, verbose } = dependencies;
    const gitTimeoutMs = dependencies.gitTimeoutMs ?? gitCommandTimeout();
    const preparedStorage = new Set<string>();
    const storageWarnings = new Set<string>();
    function run(
        tool: ToolName | 'node',
        args: string[],
        options: CommandOptions & { binary: true },
    ): Promise<ProcessResult<Buffer>>;
    function run(
        tool: ToolName | 'node',
        args: string[],
        options?: CommandOptions & { binary?: false },
    ): Promise<ProcessResult<string>>;
    function run(
        tool: ToolName | 'node',
        args: string[],
        options: CommandOptions,
    ): Promise<ProcessResult<string | Buffer>>;
    function run(
        tool: ToolName | 'node',
        args: string[],
        { cwd = baseDir, env = {}, binary = false, quiet = false, timeout: requestedTimeout }: CommandOptions = {},
    ): Promise<ProcessResult<string | Buffer>> {
        const timeout = requestedTimeout ?? (tool === 'git' ? gitTimeoutMs : undefined);
        const ownedTree = tool === 'nlm' || tool === 'git';
        const browserAuth = tool === 'git' && gitBrowserAuthRequested({ ...process.env, ...env });
        const sanitizeDiagnostic = createDiagnosticSanitizer([], { ...process.env, ...env });
        const sanitize = (text: string): string => sanitizeDiagnostic(sanitizeLog(text));
        const empty = binary ? Buffer.alloc(0) : '';
        if (isInterrupted() || signal.aborted) {
            return Promise.resolve({ code: 130, stdout: empty, notStarted: true, aborted: true });
        }
        const executable = tool === 'node' ? process.execPath : executables[tool];
        const failedToStart = (error: unknown): ProcessResult<string | Buffer> => {
            const failure = formatProcessFailure(executable || tool, { error }, { sanitize });
            logRaw(`[COMMAND ERROR] ${failure}\n`);
            return { code: 1, stdout: empty, notStarted: true, failure };
        };
        if (!executable) {
            const error = Object.assign(new Error(`Executável ${tool} indisponível.`), { code: 'ENOENT' });
            return Promise.resolve(failedToStart(error));
        }
        let invocation: CommandInvocation;
        try {
            if (tool === 'nlm') {
                const storage = resolveNlmStorage({ projectRoot, env: { ...process.env, ...env } });
                if (!preparedStorage.has(storage.dataDir)) {
                    prepareNlmStorage(storage);
                    preparedStorage.add(storage.dataDir);
                }
                for (const warning of storage.warnings) {
                    if (storageWarnings.has(warning)) continue;
                    storageWarnings.add(warning);
                    logRaw(sanitize(`[NLM STORAGE] ${warning}\n`));
                }
            }
            invocation = commandInvocation(executable, args);
        } catch (error) {
            return Promise.resolve(failedToStart(error));
        }
        return new Promise((resolve) => {
            const start = Date.now();
            let loggedArgs = quiet ? args.slice(0, 2).join(' ') : args.join(' ');
            // Keep quiet stdout/stderr and other arguments private. Expose only the list target
            // and its known JSON flag so the local log can be correlated with the configured notebook.
            if (quiet && tool === 'nlm' && args[0] === 'source' && args[1] === 'list' && validNotebookTarget(args[2])) {
                const target = JSON.stringify(sanitize(args[2]));
                loggedArgs = `source list ${target}${args.includes('--json') ? ' --json' : ''}`;
            }
            logRaw(sanitize(`\n>>> CMD (${cwd}): ${executable} ${loggedArgs}\n`));
            const timeoutSignal = timeout ? AbortSignal.timeout(timeout) : undefined;
            const childSignal = timeoutSignal ? AbortSignal.any([signal, timeoutSignal]) : signal;
            let child: ChildProcessWithoutNullStreams;
            try {
                child = spawn(invocation.executable, invocation.args, {
                    cwd,
                    shell: false,
                    env: commandEnvironment(tool, env),
                    windowsHide: !browserAuth,
                    ...(ownedTree ? { detached: process.platform !== 'win32' } : { signal: childSignal }),
                    ...invocation.options,
                });
            } catch (error) {
                resolve(failedToStart(error));
                return;
            }
            const stopWatching = ownedTree ? watchNlmCancellation(child, childSignal) : async () => {};
            // GCM uses its own credential-helper pipes and GUI, not this stdin.
            if (tool === 'git') child.stdin.end();
            const chunks: Buffer[] = [];
            const stderrChunks: Buffer[] = [];
            const stderrLimit = 64 * 1024;
            let stderrBytes = 0;
            let stderrOverflow = false;
            let notStarted = false;
            let spawnError: Error | undefined;
            child.stdout.on('data', (data: Buffer) => {
                chunks.push(data);
                if (!quiet && !binary) {
                    const text = data.toString('utf8');
                    logRaw(text);
                    if (verbose) process.stdout.write(sanitizeLog(text));
                }
            });
            child.stderr.on('data', (data: Buffer) => {
                if (!stderrOverflow) {
                    stderrBytes += data.length;
                    if (stderrBytes <= stderrLimit) stderrChunks.push(data);
                    else {
                        // Do not expose a partial credential at the capture boundary.
                        // Oversized diagnostics are omitted, but the pipe is still drained.
                        stderrOverflow = true;
                        stderrChunks.length = 0;
                    }
                }
                if (!quiet && !binary) {
                    const text = data.toString('utf8');
                    logRaw(text);
                    if (verbose) process.stderr.write(sanitizeLog(text));
                }
            });
            child.on('error', (error) => {
                notStarted = error.name !== 'AbortError' && !child.pid;
                spawnError = error;
            });
            child.on('close', async (code, exitSignal) => {
                await stopWatching();
                const output = Buffer.concat(chunks);
                const timedOut = timeoutSignal?.aborted && childSignal.reason === timeoutSignal.reason;
                const aborted = signal.aborted || isInterrupted();
                const failed = code !== 0 || spawnError !== undefined || timedOut || aborted;
                let diagnostics: Pick<ProcessResult, 'stderr' | 'failure'> = {};
                if (failed) {
                    const stderr = boundedDiagnostic(
                        stderrOverflow
                            ? '[stderr excedeu 64 KiB; conteúdo omitido]'
                            : Buffer.concat(stderrChunks).toString('utf8'),
                        sanitize,
                    );
                    const error = timedOut
                        ? Object.assign(new Error('Tempo limite excedido.'), { code: 'ETIMEDOUT' })
                        : spawnError?.name === 'AbortError'
                          ? undefined
                          : spawnError;
                    const failure = formatProcessFailure(
                        executable,
                        {
                            status: code,
                            signal: exitSignal ?? (spawnError?.name === 'AbortError' ? 'SIGTERM' : null),
                            error,
                            stderr,
                        },
                        { sanitize, ...(timeout === undefined ? {} : { timeoutMs: timeout }) },
                    );
                    diagnostics = { failure, ...(stderr ? { stderr } : {}) };
                    logRaw(`[COMMAND ERROR] ${failure}\n`);
                    if (verbose) process.stderr.write(`${failure}\n`);
                }
                resolve({
                    code: aborted ? 130 : failed && code === 0 ? 1 : (code ?? 1),
                    stdout: binary ? output : output.toString('utf8'),
                    notStarted,
                    ms: Date.now() - start,
                    ...(timedOut ? { timedOut: true } : {}),
                    ...(aborted ? { aborted: true } : {}),
                    ...diagnostics,
                });
            });
        });
    }
    return run;
}
