import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { projectRoot } from '../src/shared/project-root.ts';
import { prefetchPlan, readPrefetchMap, registry } from './agent-registry.ts';
import { resolvePhase } from './agent-context.ts';

const directory = 'docs/agent-prefetch';
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

function render(id: string) {
    const plan = prefetchPlan(id);
    const agent = registry.agents[id]!;
    if (!agent.enabled) throw new Error('Disabled agent');
    const phases = new Set(
        Object.values(plan)
            .flatMap((sections) => Object.values(sections))
            .filter(Boolean),
    );
    if (!phases.size) throw new Error('Empty plan');
    const lines = [
        '# ' + id,
        '',
        'Gerado por `npm run agent:prefetch:generate`. Não edite. Uso restrito a G05.',
        '',
        'Bundle `' + agent.prefetch + '` · SHA-256 do plano `' + digest(JSON.stringify(plan)) + '`',
        '',
        'Linhas inclusivas por bloco, na ordem do lote. SHA-256 por origem na fase sobre os corpos UTF-8 concatenados (linha vazia vira um espaço, LF após cada linha).',
    ];
    for (const phase of phases) {
        const { blocks } = resolvePhase(id, phase);
        lines.push('', '## ' + phase, '');
        for (const [file, sections] of Object.entries(plan)) {
            const selected = Object.keys(sections).filter((key) => sections[key] === phase);
            if (!selected.length) continue;
            const parts = blocks.filter((block) => block.file === file);
            if (!parts.length) throw new Error('Empty source slice');
            const names = selected.map((key) =>
                key ? '`' + key + '`' : Object.keys(sections).length === 1 ? 'integral' : 'início',
            );
            const spans = parts.map(({ start, end }) => start + '-' + end);
            const hash = digest(parts.map((part) => part.body).join(''));
            lines.push('- `' + file + '` · ' + spans.join(', ') + ' · ' + names.join(' / ') + ' · `' + hash + '`');
        }
    }
    return { phases, file: directory + '/' + id + '.md', content: lines.join('\n') + '\n' };
}

export function verifiedPrefetchMap(id: string) {
    const expected = render(id);
    if (readPrefetchMap(projectRoot, id).replaceAll('\r\n', '\n') !== expected.content)
        throw new Error('Stale prefetch map: ' + expected.file);
    return expected;
}

function maps(generate: boolean) {
    const folder = path.join(projectRoot, directory);
    const agents = Object.keys(registry.agents).filter((id) => registry.agents[id]!.enabled);
    if (!fs.lstatSync(path.dirname(folder)).isDirectory()) throw new Error('Invalid docs directory');
    if (generate && !fs.existsSync(folder)) fs.mkdirSync(folder);
    const original = fs.lstatSync(folder);
    function checkDirectory() {
        const current = fs.lstatSync(folder);
        if (
            !current.isDirectory() ||
            current.dev !== original.dev ||
            current.ino !== original.ino ||
            path.relative(folder, fs.realpathSync(folder))
        )
            throw new Error('Invalid map directory');
    }
    checkDirectory();
    const existing = new Set(fs.readdirSync(folder));
    const valid = new Set(agents.map((id) => id + '.md'));
    if ([...existing].some((name) => !valid.has(name))) throw new Error('Unexpected file in ' + directory);
    if (!generate) {
        for (const id of agents) verifiedPrefetchMap(id);
        return;
    }
    // Resolve and validate every input before writing. Never truncate an existing file through a link.
    const outputs = agents.map((id) => {
        if (existing.has(id + '.md')) readPrefetchMap(projectRoot, id);
        return render(id);
    });
    for (const { file, content } of outputs) {
        const temporary = path.join(folder, randomUUID() + '.tmp');
        checkDirectory();
        fs.writeFileSync(temporary, content, { flag: 'wx' });
        try {
            checkDirectory();
            fs.renameSync(temporary, path.join(projectRoot, file));
        } catch (error) {
            checkDirectory();
            fs.rmSync(temporary, { force: true });
            throw error;
        }
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const mode = process.argv[2];
    if (
        path.relative(projectRoot, fs.realpathSync(process.cwd())) ||
        process.argv.length !== 3 ||
        (mode !== 'generate' && mode !== 'check')
    )
        throw new Error('Expected generate or check at the workspace root');
    maps(mode === 'generate');
}
