import { styleText } from 'node:util';
import type { LogLevel, TaskStatus, TaskSummary } from '../../domain/pipeline.ts';

type TextColor = Extract<Parameters<typeof styleText>[0], string>;
const levelColors: Record<LogLevel, TextColor> = { INFO: 'cyan', AVISO: 'yellow', ERRO: 'red' };
const statusColors = {
    OK: 'green',
    LOCAL_OK: 'green',
    PULADO: 'gray',
    PARCIAL: 'yellow',
    SIMULADO: 'cyan',
    SEM_ARQUIVOS: 'yellow',
    ERRO_CONFIG: 'red',
    ERRO_GIT: 'red',
    ERRO_TAREFA: 'red',
} satisfies Record<TaskStatus, TextColor>;
const statuses = /\b(?:LOCAL_OK|SEM_ARQUIVOS|ERRO_CONFIG|ERRO_GIT|ERRO_TAREFA|SIMULADO|PARCIAL|PULADO|OK)\b/g;

function isTaskStatus(value: string): value is TaskStatus {
    return Object.hasOwn(statusColors, value);
}

/** Render a terminal copy. Callers keep the original, masked line for persistence. */
export function formatTerminalLine(line: string, level: LogLevel, stream: NodeJS.WritableStream): string {
    const paint = (format: Parameters<typeof styleText>[0], text: string) => styleText(format, text, { stream });
    const prefix = /^(\[[\d/: ]+\]) (\[(?:INFO|AVISO|ERRO)\]) /.exec(line);
    const message = prefix ? line.slice(prefix[0].length) : line;
    let decorated: string;
    if (level !== 'INFO') decorated = paint(levelColors[level], message);
    else if (/^={3,}$/.test(message)) decorated = paint('dim', message);
    else if (/^=== .+ ===$/.test(message)) decorated = paint(['bold', 'cyan'], message);
    else {
        decorated = message.replace(/\[(?:\d+\/\d+ [^\]]+|RESULTADO|VALIDACAO)\]/g, (tag) => paint('cyan', tag));
        decorated = decorated.replace(statuses, (status) =>
            isTaskStatus(status) ? paint(['bold', statusColors[status]], status) : status,
        );
    }
    if (prefix?.[1] && prefix[2]) {
        return `${paint('dim', prefix[1])} ${paint(['bold', levelColors[level]], prefix[2])} ${decorated}`;
    }
    return decorated;
}

/** Preserve stdout/stderr routing and let Node decide color support for each destination. */
export function writeTerminalLine(line: string, level: LogLevel = 'INFO'): void {
    const stream = level === 'INFO' ? process.stdout : process.stderr;
    const rendered = formatTerminalLine(line, level, stream);
    if (level === 'ERRO') console.error(rendered);
    else if (level === 'AVISO') console.warn(rendered);
    else console.log(rendered);
}

export function formatTaskResult(result: TaskSummary, index: number, total: number): string {
    return (
        `[${index}/${total} ${result.group}/${result.repo}] [RESULTADO] ${result.status} | ` +
        `fontes: ${result.files} | env: ${result.uploaded} | rem: ${result.removed} | err: ${result.errors} | ${result.duration}`
    );
}

export function formatSummaryTotals(results: readonly TaskSummary[], planned: number): string {
    const counts = new Map<TaskStatus, number>();
    for (const { status } of results) counts.set(status, (counts.get(status) ?? 0) + 1);
    const totals = [...counts].map(([status, count]) => `${status}: ${count}`);
    const notStarted = Math.max(0, planned - results.length);
    if (notStarted) totals.push(`não iniciados: ${notStarted}`);
    return [`Projetos processados: ${results.length}/${planned}`, ...totals].join(' | ');
}
