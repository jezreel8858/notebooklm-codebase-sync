import { spawn } from 'node:child_process';
import type { ToolName } from '../../domain/config.ts';
import { commandEnvironment, commandInvocation } from './runtime.ts';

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
}
export function createCommandRunner(dependencies: RunnerDependencies): ProcessRunner {
    const { baseDir, executables, signal, isInterrupted, logRaw, sanitizeLog, verbose } = dependencies;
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
        { cwd = baseDir, env = {}, binary = false, quiet = false, timeout }: CommandOptions = {},
    ): Promise<ProcessResult<string | Buffer>> {
        const empty = binary ? Buffer.alloc(0) : '';
        if (isInterrupted()) return Promise.resolve({ code: 130, stdout: empty, notStarted: true });
        const executable = tool === 'node' ? process.execPath : executables[tool];
        if (!executable) return Promise.resolve({ code: 1, stdout: empty, notStarted: true });
        const invocation = commandInvocation(executable, args);
        return new Promise((resolve) => {
            const start = Date.now();
            logRaw(`\n>>> CMD (${cwd}): ${executable} ${quiet ? args.slice(0, 2).join(' ') : args.join(' ')}\n`);
            const child = spawn(invocation.executable, invocation.args, {
                cwd,
                shell: false,
                env: { ...commandEnvironment(tool), ...env },
                windowsHide: true,
                signal: timeout ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : signal,
                ...invocation.options,
            });
            const chunks: Buffer[] = [];
            let notStarted = false;
            child.stdout.on('data', (data: Buffer) => {
                chunks.push(data);
                if (!quiet && !binary) {
                    const text = data.toString('utf8');
                    logRaw(text);
                    if (verbose) process.stdout.write(sanitizeLog(text));
                }
            });
            child.stderr.on('data', (data: Buffer) => {
                if (!quiet && !binary) {
                    const text = data.toString('utf8');
                    logRaw(text);
                    if (verbose) process.stderr.write(sanitizeLog(text));
                }
            });
            child.on('error', (error) => {
                notStarted = error.name !== 'AbortError' && !child.pid;
                logRaw(`[SPAWN ERROR] ${error.message}\n`);
            });
            child.on('close', (code) => {
                const output = Buffer.concat(chunks);
                resolve({
                    code: code ?? 1,
                    stdout: binary ? output : output.toString('utf8'),
                    notStarted,
                    ms: Date.now() - start,
                });
            });
        });
    }
    return run;
}
