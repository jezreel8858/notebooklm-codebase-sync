import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { projectRoot } from '../src/shared/project-root.ts';
import { parse } from 'yaml';
import { agentContext } from '../tools/agent-context.ts';

function read(file: string) {
    return fs.readFileSync(path.join(projectRoot, file), 'utf8').replaceAll('\r\n', '\n').trimEnd();
}

const rootContext = (key: string) => agentContext('agent-root', key);
const { agents } = parse(read('.github/agents/catalog.yaml')) as { agents: Record<string, { profile: string }> };
const profiles = Object.entries(agents).map(([id, { profile }]) => {
    const text = read(profile);
    const prefetch = text.split('\n## Pre-fetch\n')[1]!.split('\n## ')[0]!;
    return {
        id,
        text,
        phases: new Set(text.match(/\bPF[a-z]+\b/g)),
        files: new Set(Array.from(prefetch.matchAll(/^- `([^`]+)`/gm), (m) => m[1]!)),
    };
});
const keys = new Set(profiles.flatMap((p) => [...p.phases]));

for (const { id, text, phases, files } of profiles) {
    test(`${id} loads only its own phases in complete, disjoint batches from declared sources`, () => {
        assert(text.includes(`{"commands":["node tools/agent-context.ts ${id} PFinicio"],"queries":["PFinicio"]}`));
        const loaded = new Set<string>();
        for (const key of keys)
            if (!phases.has(key)) assert.throws(() => agentContext(id, key), /Invalid or empty phase/, key);
        const seen = new Set<string>();
        for (const phase of phases) {
            const result = agentContext(id, phase);
            assert(Buffer.byteLength(result) <= 15 * 1024, phase);
            const blocks = result.split('\n\n');
            assert(blocks.length <= 20, phase);
            for (const [i, block] of blocks.entries()) {
                assert(Buffer.byteLength(block) < 3800, phase);
                const lines = block.split('\n');
                const header = /^(\w+) (\d+)\/(\d+) ([\w-]+) (.+):(\d+)-(\d+)$/.exec(lines.shift()!);
                assert(header, phase);
                const [, key, part, count, role, file, first, last] = header;
                assert.deepEqual([key, Number(part), Number(count)], [phase, i + 1, blocks.length]);
                assert.equal(lines.pop(), `${phase} FIM ${i + 1}`);
                assert(
                    file &&
                        /^(AGENTS\.md|docs\/workflow-lifecycle\.md|\.github\/agents\/catalog\.yaml|\.github\/skills\/[\w/-]+\.md)$/.test(
                            file,
                        ),
                );
                assert.equal(role, id);
                loaded.add(file);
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
        if (id !== 'agent-root') {
            assert.deepEqual(loaded, files);
            return;
        }
        for (const file of files) assert(loaded.has(file), file);
        for (const name of ['execution', 'continuity']) {
            const file = `.github/skills/agent-orchestration/references/${name}.md`;
            for (const [i, line] of read(file).split('\n').entries()) {
                if (line.trim()) assert(seen.has(`${file}:${i + 1}`), line);
            }
        }
    });
}

test('activation, triage and the Jira route keep gates while deferring unrelated procedures', () => {
    const start = ['PFinicio', 'PFcomum', 'PFrota'].map(rootContext).join('\n');
    assert.match(start, /Router First/);
    assert.match(start, /entry_stage: agent-router/);
    assert.match(start, /validate_handoff/);
    assert.doesNotMatch(start, /## (Conferência da triagem|Handoffs de domínio|Outras continuidades|Preparação)/);
    assert.match(rootContext('PFretorno'), /## Conferência da triagem/);
    assert.match(rootContext('PFretorno'), /ROUTE_DELIVERABLE/);
    assert.match(agentContext('agent-router', 'PFtriagem'), /subbug SQUAD-125.*LT_EXTERNAL_NOTEBOOK/);
    assert.match(agentContext('agent-router', 'PFretificar'), /ROUTE_DELIVERABLE/);
    assert.match(rootContext('PFfalha'), /REQUEST_CORRECTION/);
    assert.match(rootContext('PFfalha'), /HANDOFF_SHAPE.*ROUTE_DELIVERABLE/);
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

test('same keys return only the permitted side of each contract', () => {
    assert.throws(() => agentContext('other', 'PFinicio'));
    assert.throws(() => agentContext('constructor', 'PFcomum'));
    assert.throws(() => agentContext('agent-router', 'PFretomar'));
    const discover = agentContext('source-discovery', 'PFjira');
    assert.match(discover, /Chave exata antes de JQL/);
    assert.doesNotMatch(discover, /Coleta mínima \(workflow TECHNICAL_LEAD\)|Operações Jira de escrita/);
    assert.match(agentContext('source-discovery', 'PFlt'), /Coleta mínima/);
    const prompt = agentContext('prompt-engineer', 'PFlt');
    const consumer = agentContext('notebooklm-consultant', 'PFlt');
    assert.match(prompt, /## Prompt ao Gemini/);
    assert.doesNotMatch(prompt, /## Retorno à raiz/);
    assert.match(consumer, /## Retorno à raiz/);
    assert.doesNotMatch(consumer, /## Prompt ao Gemini/);
    assert.match(agentContext('prompt-engineer', 'PFsolucao'), /## SOLUTION_ADVISORY/);
    assert.doesNotMatch(agentContext('prompt-engineer', 'PFsolucao'), /## GENERAL_SUPPORT/);
    assert.match(agentContext('docs-engineer', 'PFsolucao'), /## Solução técnica/);
    assert.doesNotMatch(agentContext('docs-engineer', 'PFsolucao'), /## ADR|SOLUTION_ADVISORY/);
    assert.match(agentContext('docs-engineer', 'PFhistoria'), /## Critérios de aceite/);
    assert.doesNotMatch(agentContext('docs-engineer', 'PFspike'), /## Critérios de aceite/);
    assert.doesNotMatch(agentContext('jira-publisher', 'PFserver'), /## Jira Cloud/);
});

test('agent phases use the same Node helpers as the manual shortcuts without starting npm', () => {
    const { scripts } = JSON.parse(read('package.json'));
    assert.equal(scripts.consult, 'node tools/consult-notebook.ts');
    assert.equal(scripts.evidence, 'node tools/evidence.ts');

    const prompt = 'prompt-engineer';
    const consultant = 'notebooklm-consultant';
    for (const { id, text, phases } of profiles.filter(({ id }) => id === prompt || id === consultant)) {
        assert(text.includes(scripts.consult));
        if (id === prompt) assert(text.includes(scripts.evidence));
        for (const part of [text, ...[...phases].map((phase) => agentContext(id, phase))])
            assert.doesNotMatch(part, /\bnpm run (?:--silent )?(?:consult|evidence)\b|\b(?:consult|evidence) -- /);
    }
    const evidence = agentContext(prompt, 'PFevidencias');
    for (const command of ['init', 'init <chave>', 'build', 'recover-images'])
        assert(evidence.includes(`${scripts.evidence} ${command}`), command);
    for (const [role, phase, command] of [
        [prompt, 'PFselecao', 'prepare-context --build'],
        [prompt, 'PFpublicar', 'allocate'],
        [prompt, 'PFpublicar', 'prepare <request_id>'],
        [prompt, 'PFrecuperar', 'inspect-prepared'],
        [consultant, 'PFconsulta', 'prepared'],
        [consultant, 'PFrecuperar', 'recover-prepared'],
        [consultant, 'PFresposta', 'project-prepared'],
    ] as const)
        assert(agentContext(role, phase).includes(`${scripts.consult} ${command}`), phase);
});

test('selection, recovery and reconciliation exclude fresh submissions and mutations', () => {
    const task = (role: string, key: string) =>
        ['PFinicio', 'PFcomum', key].map((k) => agentContext(role, k)).join('\n');
    const select = task('prompt-engineer', 'PFselecao');
    const recovered = task('prompt-engineer', 'PFrecuperar');
    assert.match(select, /NEEDS_SELECTION/);
    for (const role of ['agent-root', 'prompt-engineer']) {
        const selection = agentContext(role, 'PFselecao');
        assert.match(
            selection,
            /prepare-context --resume <request_id> agent-root <evidence_sha256>.*evidence\.draft_path/,
        );
        assert.match(selection, /--list-notebooks.*list-sources.*pule listagens, páginas e perguntas/);
        assert.match(selection, /NEEDS_SELECTION.*request_id, draft_path.*evidence_sha256/);
        assert.match(selection, /Escolha única.*picker\.mode\.question.*picker\.mode\.options/);
        assert.match(selection, /Multisseleção.*picker\.question.*somente `items\[\]\.label`/);
    }
    assert.match(rootContext('PFretomar'), /MISSING_INPUT.*draft_path.*source_selection.*sem repetir o catálogo/);
    assert.match(agentContext('prompt-engineer', 'PFprojecao'), /JSON\.stringify\(\{[^}]*picker, items/);
    assert.doesNotMatch(select, /Publicação determinística|## Elicitação e continuidade/);
    assert.match(recovered, /inspect-prepared/);
    assert.doesNotMatch(recovered, /prepare-context|## Seleção de contexto|## Publicação determinística/);
    const consult = task('notebooklm-consultant', 'PFrecuperar');
    assert.match(consult, /node tools\/consult-notebook\.ts recover-prepared /);
    assert.doesNotMatch(consult, /consult-notebook\.ts prepared |--retry-not-sent/);
    assert.match(agentContext('notebooklm-consultant', 'PFconsulta'), /--retry-not-sent/);
    const jira = task('jira-publisher', 'PFreconciliar') + agentContext('jira-publisher', 'PFcontrole');
    assert.match(jira, /somente leitura de efeito indeterminado/);
    assert.doesNotMatch(jira, /## APPLY|## Antes da chamada de coleta/);
    assert.match(agentContext('jira-publisher', 'PFaplicar'), /baseline atual/);
    assert.doesNotMatch(agentContext('jira-publisher', 'PFprevia'), /## APPLY/);
    assert.match(agentContext('lt-code-validator', 'PFexecucao'), /## Resolução pelo lt-code-validator/);
    for (const role of ['code-implementer', 'code-reviewer'])
        assert.doesNotMatch(agentContext(role, 'PFcomum'), /## Resolução pelo lt-code-validator/);
    assert.doesNotMatch(agentContext('code-implementer', 'PFimplementar'), /## PUBLISH_PR/);
});

test('CLI refuses paths, extra arguments and incomplete sources without partial output', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-context-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const cli = 'tools/agent-context.ts';
    const source = '.github/skills/agent-orchestration/references/continuity.md';
    for (const file of [cli, source, 'src/shared/project-root.ts', '.github/skills/context-mode-usage/SKILL.md']) {
        fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
        fs.copyFileSync(path.join(projectRoot, file), path.join(dir, file));
    }
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8' });
    const good = run('agent-root', 'PFretomar');
    assert.equal(good.status, 0, good.stderr);
    assert.equal(good.stdout.trimEnd(), rootContext('PFretomar'));
    const other = spawnSync(process.execPath, [path.join(dir, cli), 'agent-root', 'PFretomar'], {
        cwd: projectRoot,
        encoding: 'utf8',
    });
    assert.equal(other.status, 1);
    assert.equal(other.stdout, '');
    fs.appendFileSync(path.join(dir, source), '\n## Nova regra sem fase\n');
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Instruções globais do workspace\n');
    for (const args of [
        ['agent-root', source],
        ['agent-root', 'PFretomar', source],
        ['agent-root', 'PFretomar'],
        ['agent-root', 'PFinicio'],
        ['agent-router', 'PFretomar'],
    ]) {
        const rejected = run(...args);
        assert.equal(rejected.status, 1);
        assert.equal(rejected.stdout, '');
        assert.match(rejected.stderr, /Pre-fetch inválido/);
    }
});
