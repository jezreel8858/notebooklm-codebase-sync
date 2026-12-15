import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createHash } from 'node:crypto';
import { verifiedPrefetchMap } from '../tools/agent-prefetch.ts';
import {
    registry,
    loadRegistry,
    prefetchFile,
    prefetchPlan,
    readPrefetchMap,
    readInstruction,
} from '../tools/agent-registry.ts';
import { taskContracts } from '../tools/task-contracts.ts';
import { routeProblem } from '../tools/workflow-rules.ts';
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
    const plan = prefetchPlan(id);
    const phases = new Set(Object.values(plan).flatMap(Object.values).filter(Boolean));
    return { id, text, plan, phases, files: new Set(Object.keys(plan)) };
});
const keys = new Set(profiles.flatMap((p) => [...p.phases]));
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

test('multi-provider frontmatter and ordered file, section and phase assignments are pinned', () => {
    // Review profile and phase changes independently of the generated fallback maps.
    const risk = '.github/skills/lt-solution-design/references/risk-checklist.md';
    const snapshot = profiles.map(({ id, text, plan }) => {
        if (id === 'lt-code-validator') {
            assert.deepEqual(Object.entries(plan[risk]!), [['', 'PFdesenho']]);
        }
        return [id, sha256(text.split('---\n')[1]!), sha256(JSON.stringify(plan))];
    });
    assert.equal(snapshot.length, 11);
    assert.equal(keys.size, 72);
    assert.equal(
        profiles.reduce((n, p) => n + p.phases.size, 0),
        143,
    );
    assert.equal(new Set(profiles.flatMap((p) => [...p.files])).size, 46);
    assert.equal(sha256(JSON.stringify(snapshot)), 'e0651026d8ad10acb7eefc8500e76a1e8cc37ab5cb6ea73d8de0cd9f1b888720');
});

test('mapped Markdown references exist without granting the reader a different role', () => {
    const sources = new Set(profiles.flatMap(({ files }) => [...files]));
    for (const file of sources) {
        if (!file.endsWith('.md')) continue;
        for (const [, reference] of read(file).matchAll(/\[[^\]\n]*\]\(([^\s)#]+\.md)(?:#[^)]*)?\)/g)) {
            if (reference!.includes('://')) continue;
            const target = path.posix.join(path.posix.dirname(file), reference!);
            assert(!target.startsWith('../') && !path.isAbsolute(target), file);
            if (target.startsWith('.github/skills/')) assert(sources.has(target), file + ' -> ' + target);
            else assert(fs.statSync(path.join(projectRoot, target)).isFile(), file + ' -> ' + target);
        }
    }
    const validator = 'lt-code-validator';
    assert.match(agentContext(validator, 'PFparecer'), /PFdesenho.*risk-checklist\.md/);
    assert.match(agentContext(validator, 'PFdesenho'), /## Entrega ao LT[\s\S]*# Checklist de qualidade proporcional/);
    assert.doesNotMatch(agentContext(validator, 'PFparecer'), /# Checklist de qualidade proporcional/);
    assert.doesNotMatch(rootContext('PFlt'), /# Checklist de qualidade proporcional/);
    assert.doesNotMatch(rootContext('PFentrega'), /## APPLY|## Autorização da prévia/);
    assert.match(agentContext('docs-engineer', 'PFcomum'), /delivery-contract\.md:/);
    assert.match(agentContext('jira-publisher', 'PFcomum'), /publication-contract\.md:/);
});

for (const { id, text, phases, files } of profiles) {
    test(`${id} loads only its own phases in complete, disjoint batches from declared sources`, () => {
        const section = text.split('\n## Pre-fetch\n')[1]!.split('\n## ')[0]!;
        const triggers = [...section.matchAll(/^- `(PF[a-z][a-z0-9]*)` — \S/gm)].map((m) => m[1]!);
        assert.equal(triggers.length, phases.size, id);
        assert.deepEqual(new Set(triggers), phases);
        assert.deepEqual(new Set(text.match(/\bPF[a-z][a-z0-9]*\b/g)), phases);
        assert.deepEqual(section.match(/\.github\/skills\/[\w./-]+\.md/g), [
            '.github/skills/context-mode-usage/SKILL.md',
        ]);
        assert.deepEqual(text.match(/docs\/agent-prefetch\/[\w-]+\.md/g), ['docs/agent-prefetch/' + id + '.md']);
        assert.deepEqual(
            [...text.matchAll(/node tools\/agent-context\.ts (\S+) (\S+?)`/g)].map((m) => m.slice(1)),
            [[id, 'PFinicio']],
        );
        const loaded = new Set<string>();
        assert.throws(() => agentContext(id, ''), /Invalid agent or phase/);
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
        assert.deepEqual(loaded, files);
        if (id !== 'agent-root') return;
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
    assert.match(rootContext('PFcomum'), /ciclo durável segue PFduravel/);
    assert.match(
        read('.github/agents/agent-root.agent.md'),
        /Mesmo com COMPLETE.*pedido integral.*PFfalha sem reclassificar/,
    );
    assert.match(start, /entry_stage: routing/);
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

test('local roles share the semantic contract without exposing transport or evidence tools to the root', () => {
    const id = registry.localStages.consultation!.executor;
    const prompt = agentContext('prompt-engineer', 'PFlocal');
    const root = rootContext('PFlocal');
    const analysis = agentContext(id, 'PFconsulta');
    const report = agentContext(id, 'PFretorno');
    const recovery = agentContext(id, 'PFrecuperar');
    assert.match(prompt, /resolve_local_context[\s\S]*prepare_local_consultation/);
    assert.match(root, /recover_local_report[\s\S]*AWAITING_USER_DECISION/);
    assert.match(analysis, /search_local_evidence[\s\S]*read_local_evidence/);
    assert.match(analysis, /Sustentação por afirmação/);
    for (const value of [report, agentContext('notebooklm-consultant', 'PFretorno')])
        assert.match(value, /Conteúdo analítico por modo/);
    assert.match(report, /finalize_local_report/);
    assert.match(recovery, /recover_local_report/);
    assert.doesNotMatch(prompt + root + recovery, /search_local_evidence|read_local_evidence|finalize_local_report/);
    assert.doesNotMatch(
        analysis + report + recovery,
        /consult-notebook\.ts|notebook-terminal|capture_integrity|transport_status/,
    );
    assert.throws(() => agentContext(id, 'PFselecao'));
    assert.throws(() => agentContext('notebooklm-consultant', 'PFlocal'));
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

function fixture(t: TestContext) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-context-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const file of [
        'tools/agent-prefetch.ts',
        'tools/agent-context.ts',
        'tools/agent-registry.ts',
        'tools/task-contracts.ts',
        'src/shared/validation.ts',
        'src/shared/project-root.ts',
        'node_modules/yaml',
        '.github/agents',
        '.github/skills',
        'AGENTS.md',
        'docs/workflow-lifecycle.md',
    ]) {
        fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
        fs.cpSync(path.join(projectRoot, file), path.join(dir, file), { recursive: true });
    }
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
    return dir;
}

test('CLI refuses paths, extra arguments and incomplete sources without partial output', (t) => {
    const dir = fixture(t);
    const cli = 'tools/agent-context.ts';
    const source = '.github/skills/agent-orchestration/references/continuity.md';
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
        ['agent-router', ''],
    ]) {
        const rejected = run(...args);
        assert.equal(rejected.status, 1);
        assert.equal(rejected.stdout, '');
        assert.match(rejected.stderr, /Pre-fetch inválido/);
    }
});

test('registry rejects malformed bindings, unsafe paths, missing dependencies and weakened gates', (t) => {
    const dir = fixture(t);
    const catalog = '.github/agents/catalog.yaml';
    const config = read(catalog);
    const cases = [
        ['version: 3', 'version: 999', /VERSION/],
        ['entry_stage: routing', 'entry_stage: routing\nentry_stage: hidden', /INVALID_YAML/],
        ['  code-reviewer:', '  code-reviewer: {}\n  code-reviewer:', /INVALID_YAML/],
        ['contracts: [CONSULT]', 'contracts: [UNTRUSTED]', /UNKNOWN_CONTRACT/],
        ['    enabled: true', '    enabled: null', /AGENT/],
        ['    enabled: true', '    enabled: false\n    import: arbitrary', /FIELDS/],
        ['prefetch: reviewer', 'prefetch: absent', /PREFETCH/],
        ['agent-root.agent.md', 'agent-router.agent.md', /PROFILE_PATH/],
        ['task: CONSULT,', 'task: RECOVER_CONSULTATION,', /STAGE_TASK/],
        ['executor: notebooklm-consultant', 'executor: prompt-engineer', /INCOMPATIBLE_EXECUTOR/],
        ['stages: [preparation, consultation]', 'stages: [preparation, absent]', /UNKNOWN_STAGE/],
        ['stages: [preparation, consultation]', 'stages: [preparation]', /MISSING_REVIEW_GATE/],
        ['stages: [preparation, consultation]', 'stages: [consultation, preparation]', /REVIEW_GATE/],
        ['stages: [preparation, consultation]', 'stages: [consultation]', /PREPARATION/],
        ['automatic_advance: false', 'automatic_advance: true', /REVIEW_POLICY/],
        ['stages: [validation, implementation, review]', 'stages: [validation, implementation]', /INDEPENDENT_REVIEW/],
        ['stages: [documentation, publication]', 'stages: [documentation]', /PUBLICATION/],
        ['stages: [pull-request]', 'stages: [review]', /PR_SCOPE/],
    ] as const;
    for (const [before, after, code] of cases) {
        assert(config.includes(before), before);
        fs.writeFileSync(path.join(dir, catalog), config.replace(before, after));
        assert.throws(() => loadRegistry(dir), code, before);
    }
    fs.writeFileSync(path.join(dir, catalog), config);
    const pf = read(prefetchFile);
    for (const [before, after, code] of [
        ['common: []', 'common: [reviewer]', /CYCLIC_BUNDLE/],
        ['common: []', 'common: [absent]', /UNKNOWN_BUNDLE/],
        ['{common: PFinicio}', '{common: PFinicio, reviewer: PFphase}', /AMBIGUOUS_BUNDLE/],
        ['  AGENTS.md:', '  ../AGENTS.md:', /UNSAFE_SOURCE/],
        ['  AGENTS.md:', '  .github/skills/absent/SKILL.md:', /INVALID_DEPENDENCY/],
    ] as const) {
        fs.writeFileSync(path.join(dir, prefetchFile), pf.replace(before, after));
        assert.throws(() => loadRegistry(dir), code, before);
    }
    fs.writeFileSync(path.join(dir, prefetchFile), pf);
    taskContracts.SYNTHETIC = { tasks: ['CONSULT'] };
    try {
        assert.throws(() => loadRegistry(dir), /DUPLICATE_TASK/);
    } finally {
        delete taskContracts.SYNTHETIC;
    }
    const profile = '.github/agents/code-reviewer.agent.md';
    fs.writeFileSync(path.join(dir, profile), read(profile).replace('name: code-reviewer', 'name: another'));
    assert.throws(() => loadRegistry(dir), /REGISTRY_PROFILE/);
});

function instructionFixture(t: TestContext) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-instruction-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const source = '.github/skills/example/SKILL.md';
    const file = path.join(dir, source);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'alpha');
    return { dir, file, readSource: () => readInstruction(dir, source) };
}

test('instruction reads observe same-size edits even with restored timestamps and reject invalid UTF-8', (t) => {
    const { file, readSource } = instructionFixture(t);
    const time = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(file, time, time);
    assert.equal(readSource(), 'alpha');
    fs.writeFileSync(file, 'bravo');
    fs.utimesSync(file, time, time);
    assert.equal(readSource(), 'bravo');
    fs.writeFileSync(file, Buffer.from([0xff]));
    assert.throws(readSource, /REGISTRY_UNREADABLE/);
});

test('a validated instruction cannot be read again through a directory link or an added hardlink', (t) => {
    const { dir, file, readSource } = instructionFixture(t);
    assert.equal(readSource(), 'alpha');
    const parent = path.dirname(file);
    const moved = path.join(dir, 'redirected');
    fs.renameSync(parent, moved);
    fs.symlinkSync(moved, parent, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(readSource, /INVALID_DEPENDENCY/);
    fs.unlinkSync(parent);
    fs.renameSync(moved, parent);
    assert.equal(readSource(), 'alpha');
    fs.linkSync(file, path.join(dir, 'alias.md'));
    assert.throws(readSource, /INVALID_DEPENDENCY/);
});

test('a file symlink cannot replace a validated instruction', (t) => {
    const { dir, file, readSource } = instructionFixture(t);
    assert.equal(readSource(), 'alpha');
    const moved = path.join(dir, 'outside.md');
    fs.renameSync(file, moved);
    try {
        fs.symlinkSync(moved, file, 'file');
    } catch (error) {
        if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM')
            return t.skip('Windows did not grant permission to create a file symlink');
        throw error;
    }
    assert.throws(readSource, /INVALID_DEPENDENCY/);
});

test('a different file at the same path between validation and open is rejected', (t) => {
    const { dir, file, readSource } = instructionFixture(t);
    const replacement = path.join(dir, 'replacement.md');
    fs.writeFileSync(replacement, 'bravo');
    const open = fs.openSync;
    let swapped = false;
    t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
        if (args[0] === file && !swapped) {
            fs.renameSync(file, path.join(dir, 'previous.md'));
            fs.renameSync(replacement, file);
            swapped = true;
        }
        return open(...args);
    });
    assert.throws(readSource, /REGISTRY_UNREADABLE/);
    assert(swapped);
    assert.equal(readSource(), 'bravo');
});

test('a same-size change while the descriptor is open invalidates the bytes already read', (t) => {
    const { file, readSource } = instructionFixture(t);
    const readFile = fs.readFileSync;
    const fault = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof readFile>) => {
        const bytes = readFile(...args);
        fs.writeFileSync(file, 'bravo');
        const time = new Date('2020-01-01T00:00:00Z');
        fs.utimesSync(file, time, time);
        return bytes;
    });
    assert.throws(readSource, /REGISTRY_UNREADABLE/);
    fault.mock.restore();
    assert.equal(readSource(), 'bravo');
});

test('a phase opens only the requested sources and fails closed on the second read', (t) => {
    const opened = t.mock.method(fs, 'openSync');
    assert.throws(() => agentContext('agent-router', ''), /Invalid agent or phase/);
    assert.equal(opened.mock.calls.length, 0);
    const first = rootContext('PFinicio');
    assert.deepEqual(
        opened.mock.calls.map((call) => call.arguments[0]),
        [path.join(projectRoot, 'AGENTS.md'), path.join(projectRoot, '.github/skills/context-mode-usage/SKILL.md')],
    );
    const readFile = fs.readFileSync;
    let count = 0;
    const fault = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof readFile>) => {
        if (++count === 2) throw new Error('private read error');
        return readFile(...args);
    });
    assert.throws(() => rootContext('PFinicio'), { message: 'REGISTRY_UNREADABLE' });
    assert.equal(count, 2);
    fault.mock.restore();
    assert.equal(rootContext('PFinicio'), first);
});

test('disabled bindings affect only dependent routes and cannot be fetched', (t) => {
    const dir = fixture(t);
    const file = '.github/agents/catalog.yaml';
    fs.writeFileSync(
        path.join(dir, file),
        read(file).replace(
            '  notebooklm-consultant:\n    enabled: true',
            '  notebooklm-consultant:\n    enabled: false',
        ),
    );
    const agent = loadRegistry(dir).agents['notebooklm-consultant']!;
    assert.equal(agent.enabled, false);
    const before = registry.agents['notebooklm-consultant']!;
    registry.agents['notebooklm-consultant'] = agent;
    try {
        assert.equal(routeProblem('SUPPORT_NOTEBOOK', 'CHAT'), 'ROUTE_UNAVAILABLE');
        assert.equal(routeProblem('SUPPORT_EXTERNAL', 'CHAT'), undefined);
        assert.equal(routeProblem('LT_REVIEW', 'CHAT'), undefined);
        assert.throws(() => agentContext('notebooklm-consultant', 'PFconsulta'));
        assert.throws(() => verifiedPrefetchMap('notebooklm-consultant'), /Disabled agent/);
    } finally {
        registry.agents['notebooklm-consultant'] = before;
    }
});

test('an alternative CONSULT executor inherits its full pre-fetch and a new phase from declarations alone', (t) => {
    const dir = fixture(t);
    const file = '.github/agents/catalog.yaml';
    const original = read(file);
    const entry = original.slice(
        original.indexOf('  notebooklm-consultant:\n'),
        original.indexOf('  lt-code-validator:\n'),
    );
    const alternate = entry
        .replaceAll('notebooklm-consultant', 'alternate-consultant')
        .replace('prefetch: consultant', 'prefetch: alternate');
    fs.writeFileSync(
        path.join(dir, file),
        original
            .replace(entry, entry + alternate)
            .replace('executor: notebooklm-consultant', 'executor: alternate-consultant'),
    );
    fs.writeFileSync(
        path.join(dir, '.github/agents/alternate-consultant.agent.md'),
        read('.github/agents/notebooklm-consultant.agent.md').replaceAll(
            'notebooklm-consultant',
            'alternate-consultant',
        ),
    );
    const custom = '.github/skills/notebook-grounding/references/extra.md';
    const plan =
        read(prefetchFile).replace('bundles:\n', 'bundles:\n  alternate: [consultant]\n') +
        '\n  ' +
        custom +
        ':\n    "": {}\n    "Regras": {alternate: PFextra}\n';
    fs.writeFileSync(path.join(dir, prefetchFile), plan);
    fs.writeFileSync(path.join(dir, custom), '# Extra\n## Regras\nConteúdo focal');
    const loaded = loadRegistry(dir);
    assert.equal(loaded.stages.consultation!.executor, 'alternate-consultant');
    assert.deepEqual(loaded.agents['alternate-consultant']!.contracts, ['CONSULT']);
    const run = (key: string) =>
        spawnSync(process.execPath, ['tools/agent-context.ts', 'alternate-consultant', key], {
            cwd: dir,
            encoding: 'utf8',
        });
    const inherited = run('PFconsulta');
    assert.equal(inherited.status, 0, inherited.stderr);
    assert.equal(
        inherited.stdout.replaceAll('\r\n', '\n').trimEnd(),
        agentContext('notebooklm-consultant', 'PFconsulta').replaceAll(
            'notebooklm-consultant .github/',
            'alternate-consultant .github/',
        ),
    );
    mapCommand(dir, 'generate');
    const map = fs.readFileSync(path.join(dir, 'docs/agent-prefetch/alternate-consultant.md'), 'utf8');
    assert.match(map, /^# alternate-consultant\n/);
    assert.match(map, /## PFconsulta/);
    assert.match(map, /## PFextra[\s\S]*extra\.md. · 2-3/);
    assert.doesNotMatch(map, /Conteúdo focal/);
    const extra = run('PFextra');
    assert.equal(extra.status, 0, extra.stderr);
    assert.match(extra.stdout, /Conteúdo focal/);
    assert.doesNotMatch(extra.stdout, /# Extra/);
    for (const contents of [
        '## Outra\nNão projetar',
        '## Regras\nTexto\n## Regras\nNão projetar',
        '## Regras\n' + 'x'.repeat(3501),
        '## Regras\n' + ('x'.repeat(2800) + '\n').repeat(6),
    ]) {
        fs.writeFileSync(path.join(dir, custom), contents);
        const rejected = run('PFextra');
        assert.equal(rejected.status, 1);
        assert.equal(rejected.stdout, '');
    }
    const parts = Array.from({ length: 21 }, (_, i) => 'Bloco ' + i);
    fs.writeFileSync(
        path.join(dir, prefetchFile),
        plan + parts.map((name) => '    "' + name + '": {}\n    "' + name + ' fim": {alternate: PFextra}\n').join(''),
    );
    fs.writeFileSync(
        path.join(dir, custom),
        '## Regras\nFoco\n' + parts.map((name) => '## ' + name + '\n## ' + name + ' fim\nTrecho\n').join(''),
    );
    const oversized = run('PFextra');
    assert.equal(oversized.status, 1);
    assert.equal(oversized.stdout, '');
});

test('verified fallback ranges reconstruct every authorized batch by literal lines, with no extra sections', () => {
    for (const { id, phases } of profiles) {
        const map = verifiedPrefetchMap(id);
        assert.deepEqual(map.phases, phases);
        assert.deepEqual(
            [...map.content.matchAll(/^## (\w+)$/gm)].map((m) => m[1]),
            [...phases],
        );
        for (const phase of phases) {
            const section = map.content.split('\n## ' + phase + '\n')[1]!.split('\n## ')[0]!;
            const blocks: string[] = [];
            for (const [, file, ranges, hash] of section.matchAll(
                /^- `([^`]+)` · ([\d, -]+) · .* · `([\da-f]{64})`$/gm,
            )) {
                const source = read(file!).split('\n');
                let slice = '';
                for (const range of ranges!.split(', ')) {
                    const [start, end] = range.split('-').map(Number);
                    assert(start && end && end >= start && end <= source.length);
                    const body = source
                        .slice(start - 1, end)
                        .map((line) => (line || ' ') + '\n')
                        .join('');
                    slice += body;
                    blocks.push(file + ':' + range + '\n' + body);
                }
                assert.equal(sha256(slice), hash, file);
            }
            const batch = blocks
                .map((b, i) => `${phase} ${i + 1}/${blocks.length} ${id} ${b}${phase} FIM ${i + 1}`)
                .join('\n\n');
            assert.equal(batch, agentContext(id, phase));
        }
    }
    const map = verifiedPrefetchMap('agent-root').content;
    assert.doesNotMatch(map, /## PFcatalogo|`Agentes`|\.agent\.md|workflow_id|handoff_id|\.pipeline-runtime/);
    assert.throws(() => readInstruction(projectRoot, 'docs/agent-prefetch/agent-root.md'), /UNSAFE_PATH/);
    assert.throws(() => readPrefetchMap(projectRoot, '../agent-root'), /UNSAFE_PATH/);
});

test('technical unavailability, a residual gap and a security denial have different reading limits', () => {
    const start = rootContext('PFinicio');
    assert.match(start, /indisponibilidade técnica comprovada.*perfil habilitado/);
    assert.match(start, /ctx_search.*source.*linhas faltantes/);
    assert.match(start, /read_file.*lacuna residual delimitada/);
    assert.match(start, /nunca todo o arquivo parcialmente mapeado/);
    assert.match(
        start,
        /Pare em erro desconhecido da CLI, negativa, redirecionamento, divergência.*lacuna obrigatória/,
    );
    assert.match(start, /Sem instrução obrigatória, bloqueie a fase/);
    const durable = agentContext('code-reviewer', 'PFduravel');
    assert.match(durable, /submit_workflow_result[\s\S]*result_ref/);
    assert.doesNotMatch(durable, /## Execução pela raiz/);
});

function mapCommand(dir: string, mode: 'check' | 'generate', ok = true) {
    const result = spawnSync(process.execPath, ['tools/agent-prefetch.ts', mode], { cwd: dir, encoding: 'utf8' });
    assert.equal(result.status, ok ? 0 : 1, result.stderr);
    if (!ok) assert.equal(result.stdout, '');
}

test('generation is deterministic, check is read-only and maps never replace a rejected or missing input', (t) => {
    const dir = fixture(t);
    const folder = path.join(dir, 'docs/agent-prefetch');
    const file = path.join(folder, 'agent-root.md');
    mapCommand(dir, 'check', false);
    assert(!fs.existsSync(folder));
    mapCommand(dir, 'generate');
    const snapshot = () =>
        fs
            .readdirSync(folder)
            .sort()
            .map((name) => [name, fs.readFileSync(path.join(folder, name), 'utf8')]);
    const baseline = snapshot();
    assert.equal(baseline.length, 11);
    const original = fs.readFileSync(file, 'utf8');
    assert.equal(original, verifiedPrefetchMap('agent-root').content);
    for (const name of ['AGENTS.md', prefetchFile])
        fs.writeFileSync(path.join(dir, name), read(name).replaceAll('\n', '\r\n') + '\r\n');
    mapCommand(dir, 'generate');
    assert.deepEqual(snapshot(), baseline);
    const time = new Date('2000-01-01');
    fs.utimesSync(file, time, time);
    mapCommand(dir, 'check');
    assert.equal(fs.statSync(file).mtimeMs, time.getTime());
    fs.unlinkSync(file);
    mapCommand(dir, 'check', false);
    assert(!fs.existsSync(file));
    for (const invalid of [
        read('docs/agent-prefetch/agent-router.md'),
        original.replace(/[a-f0-9]{64}/, '0'.repeat(64)),
        original.replace('1-', '2-'),
    ]) {
        fs.writeFileSync(file, invalid);
        mapCommand(dir, 'check', false);
        assert.equal(fs.readFileSync(file, 'utf8'), invalid);
    }
    fs.writeFileSync(file, original);
    const extra = path.join(folder, 'extra.md');
    fs.writeFileSync(extra, 'extra');
    mapCommand(dir, 'check', false);
    fs.unlinkSync(extra);
    const hardlink = path.join(dir, 'link.md');
    fs.linkSync(file, hardlink);
    mapCommand(dir, 'check', false);
    mapCommand(dir, 'generate', false);
    assert.equal(fs.readFileSync(hardlink, 'utf8'), original);
    fs.unlinkSync(hardlink);
    const reader = path.join(dir, 'tools/agent-context.ts');
    const literal = spawnSync(process.execPath, [reader, 'agent-root', 'PFinicio'], { cwd: dir, encoding: 'utf8' });
    assert.equal(literal.stdout.trimEnd().replaceAll('\r\n', '\n'), rootContext('PFinicio'));
    const skill = path.join(dir, '.github/skills/context-mode-usage/SKILL.md');
    fs.appendFileSync(skill, '\nNova obrigação.\n');
    mapCommand(dir, 'check', false);
    fs.unlinkSync(skill);
    mapCommand(dir, 'generate', false);
    assert.deepEqual(snapshot(), baseline);
    const failed = spawnSync(process.execPath, [reader, 'agent-root', 'PFinicio'], { cwd: dir, encoding: 'utf8' });
    assert.equal(failed.status, 1);
    assert.equal(failed.stdout, '');
});

test('adding a skill to an existing trigger requires no change to the profile or loader', (t) => {
    const dir = fixture(t);
    const key = 'code-reviewer';
    const profile = registry.agents[key]!.profile;
    const map = path.join(dir, 'docs/agent-prefetch/' + key + '.md');
    const skill = '.github/skills/review-checks/SKILL.md';
    const extra = path.join(dir, skill);
    fs.mkdirSync(path.dirname(extra));
    fs.writeFileSync(extra, '# Quality\n## Critérios\nVerificar regressões\n## Privado\nNão projetar');
    const yaml = path.join(dir, prefetchFile);
    const plan =
        read(prefetchFile) +
        '\n  ' +
        skill +
        ':\n    "": {}\n    "Critérios": {reviewer: PFcomum}\n    "Privado": {}\n';
    fs.writeFileSync(yaml, plan);
    mapCommand(dir, 'generate');
    const first = fs.readFileSync(map, 'utf8');
    assert(first.includes(skill + '` · 2-3 · `Critérios`'));
    assert.doesNotMatch(first, /Privado|Verificar regressões/);
    assert.equal(fs.readFileSync(path.join(dir, profile), 'utf8').replaceAll('\r\n', '\n').trimEnd(), read(profile));
    const run = spawnSync(process.execPath, ['tools/agent-context.ts', key, 'PFcomum'], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Verificar regressões/);
    assert.doesNotMatch(run.stdout, /Privado|Não projetar/);
    for (const changed of [
        plan.replace('reviewer: PFcomum}\n    "Privado"', 'reviewer: PFextra}\n    "Privado"'),
        read(prefetchFile),
        plan.replace(
            '"Critérios": {reviewer: PFcomum}\n    "Privado": {}',
            '"Critérios": {}\n    "Privado": {reviewer: PFcomum}',
        ),
    ]) {
        fs.writeFileSync(yaml, changed);
        mapCommand(dir, 'check', false);
    }
    const renamed = skill.replace('review-checks', 'other-checks');
    fs.mkdirSync(path.dirname(path.join(dir, renamed)));
    fs.copyFileSync(extra, path.join(dir, renamed));
    fs.writeFileSync(yaml, plan.replace(skill, renamed));
    mapCommand(dir, 'check', false);
    assert.equal(fs.readFileSync(map, 'utf8'), first);
});
