import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { parse } from 'yaml';
import { projectRoot } from '../src/shared/project-root.ts';
import { exportAgent, technicalFiles } from '../tools/export-agent.ts';
import { workflowContractHash } from '../tools/workflow-contract-version.ts';

const reviewer = 'code-reviewer';
const writer = 'docs-engineer';
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

function temporary(t: TestContext) {
    // The Windows runner can expose TEMP under a short 8.3 alias. Match the
    // native path used by the exporter's strict redirection guard.
    const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'copilot-portability-'));
    assert(!path.resolve(root).startsWith(projectRoot + path.sep));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
}

for (const id of [reviewer, writer]) {
    test(id + ' exports reproducibly and resolves in an isolated consumer', async (t) => {
        const parent = temporary(t);
        const workspace = path.join(parent, 'consumer');
        const manifest = await exportAgent(id, 'standalone', workspace);
        const other = path.join(parent, 'other');
        assert.deepEqual(await exportAgent(id, 'standalone', other), manifest);
        assert.deepEqual(await exportAgent(id, 'standalone', workspace, true), manifest);
        assert.equal(manifest.dependencies.runtime, null);
        assert.equal(Object.keys(manifest.files).length, id === reviewer ? 3 : 4);
        assert.equal(Object.keys(manifest.dependencies).length, 2);
        const read = (file: string) => fs.readFileSync(path.join(workspace, file), 'utf8');
        assert.deepEqual(JSON.parse(read('manifest.json')), manifest);
        for (const [file, hash] of Object.entries(manifest.files)) {
            assert.match(
                file,
                /^(INSTALL\.md|\.github\/agents\/[\w-]+\.agent\.md|\.github\/skills\/[\w-]+\/(?:SKILL\.md|references\/document-templates\.md))$/,
            );
            assert.equal(digest(read(file)), hash);
            assert(!read(file).includes(projectRoot));
            assert.doesNotMatch(
                read(file),
                /notebooklm|jira|\.pipeline-runtime|workflow-contract\/|node_modules|agent-prefetch|sqlite|catalog\.yaml/i,
            );
        }

        // Synthetic consumer. Only the selected package and explicitly supplied
        // facts are available. No model, host API or project runtime is involved.
        fs.writeFileSync(path.join(workspace, 'AGENTS.md'), 'Somente leitura. Retorne o resultado no chat.');
        const profile = read('.github/agents/' + id + '-standalone.agent.md');
        const front = parse(profile.split('---\n')[1]!);
        assert.deepEqual(front.tools, ['read_file']);
        assert.equal(front.name, id + '-standalone');
        assert.match(profile, /seleção explícita/);
        assert.match(profile, /investigação governada.*falha do MCP.*pare/);
        const skillPath = /\.github\/skills\/[\w-]+\/SKILL.md/.exec(profile)![0];
        const skill = read(skillPath);
        const snapshot = () =>
            fs
                .readdirSync(workspace, { recursive: true, withFileTypes: true })
                .filter((item) => item.isFile())
                .map((item) => [item.name, digest(fs.readFileSync(path.join(item.parentPath, item.name), 'utf8'))]);
        const original = snapshot();
        if (id === reviewer) {
            const base = '1'.repeat(40),
                head = '2'.repeat(40);
            const evidence = {
                base,
                head,
                scope: ['src/count.ts'],
                criterion: 'zero deve ser aceito',
                tests: 'sem caso zero',
            };
            const diff = [
                'diff --git a/src/count.ts b/src/count.ts',
                '--- a/src/count.ts',
                '+++ b/src/count.ts',
                '@@ -1 +1 @@',
                '-return n >= 0;',
                '+return n > 0;',
            ].join('\n');
            const [_, file, line, added] = /\+\+\+ b\/(\S+)\n@@ -1 \+(\d+) @@\n-.+\n\+(.+)/.exec(diff)!;
            assert.match(skill, /critérios de aceite|testes a critérios/);
            assert(evidence.scope.includes(file!));
            const report = {
                revision: evidence.head,
                scope: file,
                line: Number(line),
                criterion: evidence.criterion,
                finding: added?.includes('n > 0') ? 'regressão em zero' : undefined,
                limits: evidence.tests,
            };
            assert.equal(report.revision, head);
            assert.equal(report.finding, 'regressão em zero');
            assert.equal(report.line, 1);
        } else {
            const facts = { goal: 'Documentar lote', source: 'E01', limit: 'latência desconhecida' };
            const template = /\]\((references\/document-templates\.md)\)/.exec(skill)![1]!;
            const adr = read(path.join(path.dirname(skillPath), template))
                .split('## ADR (MADR)')[1]!
                .split('##')[0]!;
            assert.match(adr, /decisão.*consequências/);
            const draft = [
                '# ' + facts.goal,
                'Status draft',
                '## Decisão',
                'Lote unitário (' + facts.source + ')',
                '## Consequências',
                facts.limit,
            ].join('\n');
            assert.match(draft, /Status draft[\s\S]*E01[\s\S]*latência desconhecida/);
        }
        assert.deepEqual(snapshot(), original);
    });

    test(id + ' governed package pins the external runtime and verifies each file', async (t) => {
        const parent = temporary(t);
        const target = path.join(parent, 'governed');
        const manifest = await exportAgent(id, 'governed', target);
        const runtime = manifest.dependencies.runtime;
        assert(runtime);
        assert.equal(runtime.workflow_contract_sha256, workflowContractHash());
        assert(runtime.requires_lf_sha256['AGENTS.md']);
        assert(runtime.requires_lf_sha256['.github/agents/catalog.yaml']);
        assert(runtime.requires_lf_sha256['.github/agents/prefetch.yaml']);
        const map = 'docs/agent-prefetch/' + id + '.md';
        const source = (file: string) => fs.readFileSync(path.join(projectRoot, file), 'utf8').replaceAll('\r\n', '\n');
        assert.deepEqual(
            Object.keys(runtime.requires_lf_sha256).filter((file) => file.startsWith('docs/agent-prefetch/')),
            [map],
        );
        assert.equal(runtime.requires_lf_sha256[map], digest(source(map)));
        assert.equal(fs.readFileSync(path.join(target, manifest.host.profile), 'utf8'), source(manifest.host.profile));
        assert(source(manifest.host.profile).includes(map));
        assert(!fs.existsSync(path.join(target, 'docs')));
        assert(runtime.contracts.length > 0);
        if (id === reviewer) assert(runtime.npm_scripts_sha256['lt:evidence']);
        t.diagnostic(
            id +
                ' dependency files=' +
                Object.keys(manifest.files).length +
                ' runtime instructions=' +
                Object.keys(runtime.requires_lf_sha256).length,
        );
        assert(manifest.host.tools.includes('workflow-contract/submit_workflow_result'));
        assert(!fs.existsSync(path.join(target, 'AGENTS.md')));
        assert(!fs.existsSync(path.join(target, 'tools')));
        assert(!fs.existsSync(path.join(target, '.github/agents/catalog.yaml')));
        assert.deepEqual(await exportAgent(id, 'governed', target, true), manifest);
        await assert.rejects(exportAgent(id, 'standalone', target, true));
        fs.appendFileSync(path.join(target, manifest.host.profile), '\n tools: [*]');
        await assert.rejects(exportAgent(id, 'governed', target, true), /INTEGRITY/);
    });
}

test('governed export and verification reject a stale map without coupling other bindings', async (t) => {
    const parent = temporary(t);
    const current = path.join(parent, 'current');
    const stale = path.join(parent, 'stale');
    await exportAgent(reviewer, 'governed', current);
    const original = fs.readFileSync(path.join(projectRoot, 'docs/agent-prefetch/code-reviewer.md'));
    const read = fs.readFileSync;
    t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
        const bytes = read(...args);
        if (Buffer.isBuffer(bytes) && bytes.equals(original)) bytes[0] = 0x21;
        return bytes;
    });
    await assert.rejects(exportAgent(reviewer, 'governed', stale), /Stale prefetch map/);
    assert(!fs.existsSync(stale));
    await assert.rejects(exportAgent(reviewer, 'governed', current, true), /Stale prefetch map/);
    await exportAgent(reviewer, 'standalone', path.join(parent, 'independent'));
    await exportAgent(writer, 'governed', path.join(parent, 'unrelated'));
});

test('governed export rejects another profile’s map or a trigger outside the plan', async (t) => {
    const target = path.join(temporary(t), 'invalid');
    const profile = fs.readFileSync(path.join(projectRoot, '.github/agents/code-reviewer.agent.md'));
    const read = fs.readFileSync;
    for (const [from, to, code] of [
        ['agent-prefetch/code-reviewer.md', 'agent-prefetch/docs-engineer.md', /EXPORT_PREFETCH_MAP/],
        ['PFretificar', 'PFinexistir', /EXPORT_PREFETCH$/],
    ] as const) {
        const altered = Buffer.from(profile.toString().replace(from, to));
        assert.equal(altered.length, profile.length);
        const fault = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
            const bytes = read(...args);
            return Buffer.isBuffer(bytes) && bytes.equals(profile) ? altered : bytes;
        });
        await assert.rejects(exportAgent(reviewer, 'governed', target), code);
        fault.mock.restore();
        assert(!fs.existsSync(target));
    }
});

test('export rejects unavailable agents, collisions, traversal and redirected parents', async (t) => {
    const parent = temporary(t);
    const dest = path.join(parent, 'package');
    for (const id of ['constructor', 'agent-root', '../code-reviewer', 'source-discovery', 'artifact-consultant']) {
        await assert.rejects(exportAgent(id, 'standalone', dest), /UNAVAILABLE/);
    }
    await assert.rejects(exportAgent(reviewer, 'auto', dest), /MODE/);
    assert(!fs.existsSync(dest));
    for (const out of [
        projectRoot,
        path.join(projectRoot, 'out'),
        parent + '/../outside',
        parent + '/NUL',
        parent + '/evil:file',
    ]) {
        await assert.rejects(exportAgent(reviewer, 'standalone', out), /PATH|OUTSIDE/);
    }
    fs.mkdirSync(dest);
    const sentinel = path.join(dest, 'AGENTS.md');
    fs.writeFileSync(sentinel, 'preserve');
    await assert.rejects(exportAgent(reviewer, 'standalone', dest), /EEXIST/);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'preserve');
    const link = path.join(parent, 'redirect');
    fs.symlinkSync(dest, link, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(exportAgent(reviewer, 'standalone', path.join(link, 'outside')), /REDIRECT/);
    assert.deepEqual(fs.readdirSync(dest), ['AGENTS.md']);
});

test('rejects undeclared files and does not trust the destination manifest', async (t) => {
    const parent = temporary(t);
    const target = path.join(parent, 'bundle');
    await exportAgent(reviewer, 'standalone', target);
    const extra = path.join(target, 'private.db');
    fs.writeFileSync(extra, 'private');
    await assert.rejects(exportAgent(reviewer, 'standalone', target, true), /UNDECLARED/);
    fs.unlinkSync(extra);
    fs.writeFileSync(path.join(target, 'manifest.json'), '{"files":{"../private.db":""}}');
    await assert.rejects(exportAgent(reviewer, 'standalone', target, true), /INTEGRITY/);
});

test('technical references must be declared, local, finite and complete', () => {
    const folder = '.github/skills/example/';
    const root = folder + 'SKILL.md',
        a = folder + 'references/a.md',
        b = folder + 'references/b.md';
    const declared = [root, a, b];
    const docs: Record<string, string> = { [root]: '[a](references/a.md)', [a]: '[b](b.md)', [b]: 'Done.' };
    const read = (file: string) => docs[file]!;
    assert.deepEqual([...technicalFiles(root, declared, read).keys()], declared);
    assert.throws(() => technicalFiles(root, [root, a], read), /DEPENDENCY/);
    docs[b] = '[a](a.md)';
    assert.throws(() => technicalFiles(root, declared, read), /CYCLE/);
    docs[b] = '[bad](../../private.md)';
    assert.throws(() => technicalFiles(root, declared, read), /LINK/);
    for (const invalid of [
        '[bad](https://example.invalid/file?signature=sample)',
        '[bad](//example.invalid/private.md)',
        '[bad](%2e%2e%2fsecret.md)',
        '[bad](C:\\temp\\private.md)',
        '[bad](file:///private.md)',
        '[bad]: ../private.md',
        '<img src="private.md">',
        'api_key=synthetic-test-value',
    ]) {
        docs[b] = invalid;
        assert.throws(() => technicalFiles(root, declared, read), /LINK|PRIVATE/);
    }
    docs[b] = '';
    assert.throws(() => technicalFiles(root, declared, read), /DEPENDENCY/);
});

test('CLI requires an explicit mode and destination and never installs', (t) => {
    const dest = path.join(temporary(t), 'cli');
    const run = (...args: string[]) =>
        spawnSync(process.execPath, [path.join(projectRoot, 'tools/export-agent.ts'), reviewer, ...args], {
            encoding: 'utf8',
            cwd: projectRoot,
        });
    assert.notEqual(run('--out', dest).status, 0);
    assert(!fs.existsSync(dest));
    const args = ['--mode', 'standalone', '--out', dest];
    assert.equal(run(...args).status, 0);
    assert.equal(run(...args, '--verify').status, 0);
    assert.notEqual(run(...args, '--overwrite').status, 0);
});
