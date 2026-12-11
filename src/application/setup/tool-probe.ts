import { spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import type { ToolName } from '../../domain/config.ts';
import {
    commandEnvironment,
    commandInvocation,
    resolvePipelineExecutable,
} from '../../infrastructure/runtime/runtime.ts';
import { formatProcessFailure } from '../../infrastructure/runtime/process-diagnostics.ts';
import { projectRoot } from '../../shared/project-root.ts';
import { errorMessage, hasErrorCode } from '../../shared/validation.ts';

type Capability = [command: string[], ...markers: string[]];
export type ToolCheck =
    | { executable: string; version: string; issue?: never }
    | { issue: string; executable?: never; version?: never };

export interface ProbeOptions {
    timeoutMs: number | undefined;
    sanitize: (text: string) => string;
    /** An update candidate uses isolated data instead of the active NLM profile. */
    env?: NodeJS.ProcessEnv;
}

const capabilities: Partial<Record<ToolName, Capability[]>> = {
    codegraph: [
        [['build'], '--db', 'graph.db'],
        [[], '--user-config'],
    ],
    nlm: [
        [['source', 'list'], '--json'],
        [['source', 'add'], '--file', '--json'],
        [['source', 'get'], '--json'],
        [['source', 'rename'], '--notebook'],
        [['source', 'delete'], '--confirm'],
    ],
};

export function probe(tool: ToolName, executable: string, args: readonly string[], options: ProbeOptions): string {
    const timeoutMs = options.timeoutMs ?? (tool === 'nlm' ? 60_000 : 20_000);
    const command = [tool, ...args].join(' ');
    let result: SpawnSyncReturns<string>;
    try {
        const invocation = commandInvocation(executable, args);
        result = spawnSync(invocation.executable, invocation.args, {
            cwd: projectRoot,
            encoding: 'utf8',
            ...invocation.options,
            env: {
                ...(options.env ?? commandEnvironment(tool)),
                NO_COLOR: '1',
                NO_UPDATE_NOTIFIER: '1',
                COLUMNS: '120',
            },
            timeout: timeoutMs,
        });
    } catch (error) {
        throw new Error(formatProcessFailure(command, { error }, { sanitize: options.sanitize }), { cause: error });
    }
    if (result.error || result.status !== 0) {
        const message = formatProcessFailure(command, result, {
            timeoutMs,
            sanitize: options.sanitize,
            includeStdout: args.includes('--help') || args.includes('--version'),
        });
        const hint = hasErrorCode(result.error, 'ETIMEDOUT')
            ? '\nPara ampliar o diagnóstico, execute npm run doctor -- --probe-timeout-ms 120000.'
            : '';
        throw new Error(message + hint);
    }
    return (result.stdout + result.stderr).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
}

export function checkCapabilities(tool: ToolName, executable: string, options: ProbeOptions): void {
    for (const [command, ...markers] of capabilities[tool] ?? []) {
        const help = probe(tool, executable, [...command, '--help'], options);
        const helpOptions: string[] = help.match(/--[\w-]+/g) ?? [];
        const supported = markers.every((marker) =>
            marker.startsWith('--') ? helpOptions.includes(marker) : help.includes(marker),
        );
        if (!supported) {
            throw new Error(`interface incompatível em "${[tool, ...command, '--help'].join(' ')}"`);
        }
    }
}

export function checkTool(tool: ToolName, bin: string, baseDir: string, options: ProbeOptions): ToolCheck {
    const executable = resolvePipelineExecutable(tool, bin, baseDir);
    if (!executable) return { issue: `comando "${bin}" não encontrado` };
    try {
        const version = probe(tool, executable, ['--version'], options).trim().split(/\r?\n/)[0] ?? '';
        checkCapabilities(tool, executable, options);
        return { executable, version };
    } catch (error) {
        return { issue: `falha em "${executable}" (${errorMessage(error)})` };
    }
}
