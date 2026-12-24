import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { projectRoot } from '../src/shared/project-root.ts';

import { prefetchPlan, readInstruction, registry } from './agent-registry.ts';

// Keep numbered blocks together in ctx_batch, which ranks paragraphs out of order.
export function resolvePhase(agent: string, phase: string) {
    const role = Object.hasOwn(registry.agents, agent) && registry.agents[agent]!.enabled && agent;
    // Empty plan values mark excluded sections and must never be selectable.
    if (!role || typeof phase !== 'string' || !phase) throw new Error('Invalid agent or phase');
    const blocks: { file: string; start: number; end: number; body: string }[] = [];
    for (const [file, plan] of Object.entries(prefetchPlan(role))) {
        if (!Object.values(plan).includes(phase)) continue;
        const text = readInstruction(projectRoot, file).replaceAll('\r\n', '\n').trimEnd();
        const content = text.replace(/^---\n[\s\S]*?\n---\n/, '');
        if (!content.split('\n').some((line) => line.trim() && !line.startsWith('#'))) {
            throw new Error('Missing instruction content');
        }
        const lines = text.split('\n');
        const headings = [''];
        const sections = Object.keys(plan);
        let active = plan[''] === phase;
        let fence: string | undefined;
        let start = 0;
        let body = '';
        let bodyBytes = 0;
        function flush(end: number) {
            if (body.trim()) blocks.push({ file, start, end, body });
            body = '';
            bodyBytes = 0;
        }
        for (const [index, line] of lines.entries()) {
            if (sections.length > 1) {
                const marker = /^(`{3,}|~{3,})/.exec(line)?.[1];
                if (!fence) fence = marker;
                else if (marker === fence && line.trim() === marker) fence = undefined;
                const heading = !fence && /^#{2,3} (.+)$/.exec(line)?.[1];
                if (heading) {
                    headings.push(heading);
                    active = plan[heading] === phase;
                    if (!active) flush(index);
                }
            }
            if (!active) continue;
            // Leave room for the command and both markers inside a 4 KiB text chunk.
            const bytes = Buffer.byteLength(line);
            if (bodyBytes + bytes > 3500) flush(index);
            if (bytes > 3500) throw new Error('Oversized instruction line');
            if (!body) start = index + 1;
            body += (line || ' ') + '\n';
            bodyBytes += (bytes || 1) + 1;
        }
        flush(lines.length);
        if (fence || headings.join('\n') !== sections.join('\n')) {
            throw new Error('Unexpected instruction sections');
        }
    }
    if (!blocks.length) throw new Error('Invalid or empty phase');
    const output = blocks
        .map(
            ({ file, start, end, body }, i) =>
                `${phase} ${i + 1}/${blocks.length} ${role} ${file}:${start}-${end}\n${body}${phase} FIM ${i + 1}`,
        )
        .join('\n\n');
    if (blocks.length > 20 || Buffer.byteLength(output) > 15 * 1024) throw new Error('Oversized instruction batch');
    return { blocks, output };
}

export function agentContext(agent: string, phase: string): string {
    return resolvePhase(agent, phase).output;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        if (path.relative(projectRoot, fs.realpathSync(process.cwd()))) throw new Error('Workspace mismatch');
        if (process.argv.length !== 4) throw new Error('Expected an agent and one phase');
        console.log(agentContext(process.argv[2]!, process.argv[3]!));
    } catch {
        console.error('Pre-fetch inválido. Pare e confira o perfil, a chave e a integridade dos arquivos canônicos.');
        process.exitCode = 1;
    }
}
