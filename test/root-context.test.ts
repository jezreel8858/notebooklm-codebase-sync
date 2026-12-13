import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { projectRoot } from '../src/shared/project-root.ts';
import { rootContext } from '../tools/root-context.ts';

function read(file: string) {
    return fs.readFileSync(path.join(projectRoot, file), 'utf8').replaceAll('\r\n', '\n').trimEnd();
}

const profile = read('.github/agents/agent-root.agent.md');
const phases = new Set(profile.match(/\bPF[a-z]+\b/g));

test('every root phase fits one batch, with numbered blocks matching disjoint canonical lines', () => {
    const seen = new Set<string>();
    for (const phase of phases) {
        const result = rootContext(phase);
        assert(Buffer.byteLength(result) <= 15 * 1024, phase);
        const blocks = result.split('\n\n');
        assert(blocks.length <= 20, phase);
        for (const [i, block] of blocks.entries()) {
            assert(Buffer.byteLength(block) < 3800, phase);
            const lines = block.split('\n');
            const header = /^(\w+) (\d+)\/(\d+) (.+):(\d+)-(\d+)$/.exec(lines.shift()!);
            assert(header, phase);
            const [, key, part, count, file, first, last] = header;
            assert.deepEqual([key, Number(part), Number(count)], [phase, i + 1, blocks.length]);
            assert.equal(lines.pop(), `${phase} FIM ${i + 1}`);
            assert(file && /^(AGENTS\.md|\.github\/agents\/catalog\.yaml|\.github\/skills\/[\w/-]+\.md)$/.test(file));
            const original = read(file)
                .split('\n')
                .slice(Number(first) - 1, Number(last));
            assert.deepEqual(
                lines,
                original.map((line) => line || ' '),
            );
            for (let j = Number(first); j <= Number(last); j++) {
                const location = `${file}:${j}`;
                assert(!seen.has(location), location);
                seen.add(location);
            }
        }
    }
    for (const name of ['execution', 'continuity']) {
        const file = `.github/skills/agent-orchestration/references/${name}.md`;
        for (const [i, line] of read(file).split('\n').entries()) {
            if (line.trim()) assert(seen.has(`${file}:${i + 1}`), line);
        }
    }
});

test('activation, triage and the Jira route keep gates while deferring unrelated procedures', () => {
    const start = ['PFinicio', 'PFcomum', 'PFrota'].map(rootContext).join('\n');
    assert.match(start, /Router First/);
    assert.match(start, /entry_stage: agent-router/);
    assert.match(start, /validate_handoff/);
    assert.doesNotMatch(start, /## (Conferência da triagem|Handoffs de domínio|Outras continuidades|Preparação)/);
    assert.match(rootContext('PFretorno'), /## Conferência da triagem/);
    assert.match(rootContext('PFfalha'), /REQUEST_CORRECTION/);
    assert.match(rootContext('PFlt'), /## Estrutura mínima de intake/);
    assert.match(rootContext('PFdescoberta'), /## Decisão de suficiência/);
    assert.doesNotMatch(rootContext('PFdescoberta'), /Exemplo completo de DISCOVER/);
    assert.match(rootContext('PFevidencias'), /autorização para enviar/);
    assert.doesNotMatch(rootContext('PFevidencias'), /## Preparação/);
    assert.match(rootContext('PFselecao'), /Decisão obrigatória de fontes/);
    assert.match(rootContext('PFpreparo'), /prepared_ref\.source_receipt_id/);
    assert.match(rootContext('PFpreparo'), /scope\.issue_key/);
    assert.doesNotMatch(rootContext('PFpreparo'), /Publicação determinística|## Conteúdo do recibo READY/);
    assert.match(rootContext('PFconsulta'), /transport_status.*BLOQUEADO/);
    assert.match(rootContext('PFresposta'), /AWAITING_USER_DECISION/);
    assert.match(rootContext('PFretomar'), /Primeiro reconcilie com RECOVER_CONSULTATION/);
    assert.doesNotMatch(rootContext('PFretomar'), /## Continuidade manual autorizada/);
    assert.match(rootContext('PFprojecao'), /RECOVER_PREPARATION/);
});

test('CLI refuses paths, extra arguments and incomplete sources without partial output', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'root-context-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const cli = 'tools/root-context.ts';
    const source = '.github/skills/agent-orchestration/references/continuity.md';
    for (const file of [cli, source, 'src/shared/project-root.ts', '.github/skills/context-mode-usage/SKILL.md']) {
        fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
        fs.copyFileSync(path.join(projectRoot, file), path.join(dir, file));
    }
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8' });
    const good = run('PFretomar');
    assert.equal(good.status, 0, good.stderr);
    assert.equal(good.stdout.trimEnd(), rootContext('PFretomar'));
    const other = spawnSync(process.execPath, [path.join(dir, cli), 'PFretomar'], {
        cwd: projectRoot,
        encoding: 'utf8',
    });
    assert.equal(other.status, 1);
    assert.equal(other.stdout, '');
    fs.appendFileSync(path.join(dir, source), '\n## Nova regra sem fase\n');
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Instruções globais do workspace\n');
    for (const args of [[source], ['PFretomar', source], ['PFretomar'], ['PFinicio']]) {
        const rejected = run(...args);
        assert.equal(rejected.status, 1);
        assert.equal(rejected.stdout, '');
        assert.match(rejected.stderr, /Pre-fetch inválido/);
    }
});
