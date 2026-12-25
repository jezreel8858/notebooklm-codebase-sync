import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import {
    captureSnapshot,
    permalink,
    repoIdentity,
    sha256,
    withRepomixBoundary,
} from '../src/infrastructure/git/snapshot.ts';
import {
    artifactTitle,
    codeBlocks,
    evidenceProfile,
    generateArtifacts,
    generationMetadata,
    readManifest,
    selectCode,
    transportMarker,
} from '../src/application/generation/artifacts.ts';
import { readGraph } from '../src/infrastructure/codegraph/graph.ts';
import { countWords } from '../src/domain/limits.ts';
import { isRecord } from '../src/shared/validation.ts';
import type {
    ArtifactSection,
    CoverageMode,
    GeneratedManifest,
    GeneratedArtifact,
    GenerationTask,
    SelectedFile,
} from '../src/domain/artifact.ts';
import type { GraphSnapshot } from '../src/domain/graph.ts';
import type { Snapshot, InventoryEntry } from '../src/domain/snapshot.ts';
import notebookCases from '../eval/notebook-cases.json' with { type: 'json' };

interface FixtureTask extends GenerationTask {
    url: string;
    branch: string;
    targetSourceWords?: number;
}
type FixtureOptions = Omit<Partial<FixtureTask>, 'limits'> & { limits?: Partial<GenerationTask['limits']> };

function required<T>(value: T | undefined | null): T {
    assert(value !== undefined && value !== null);
    return value;
}

function fixture(t: TestContext, files: Record<string, string | Buffer>, options: FixtureOptions = {}) {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-fixture-'));
    t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
    const root = path.join(baseDir, 'snapshot');
    const directory = path.join(baseDir, 'output');
    fs.mkdirSync(root);
    fs.mkdirSync(directory);
    const task: FixtureTask = {
        url: 'https://x:secret@github.com/example/repo2.git?token=secret',
        branch: 'develop2',
        sourceName: 'repo2-develop2',
        profile: 'fixture',
        enableRepomix: true,
        enableCodegraph: false,
        moduleRoots: [],
        ...options,
        limits: { rmMaxBytes: 2700, rmMaxWords: 2000, dbMaxBytes: 5000, dbMaxWords: 2000, ...options.limits },
    };
    const inventory = new Map<string, InventoryEntry>();
    for (const [file, body] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), body);
        inventory.set(file, { path: file, raw_sha256: sha256(body), reason: null });
    }
    const snapshot: Snapshot = {
        root,
        inventory,
        meta: {
            repo_identity: repoIdentity(task.url, baseDir),
            branch: task.branch,
            snapshot_type: 'git',
            snapshot_id: 'a'.repeat(64),
            commit: 'c'.repeat(40),
            tree: 'b'.repeat(40),
        },
    };
    const metadata = () =>
        generationMetadata(snapshot, task, {}, { repomix: '1.19.0', codegraph: '3.17.0' }, 'generator');
    return {
        baseDir,
        root,
        directory,
        task,
        snapshot,
        metadata,
        select: (files: unknown) => selectCode(snapshot, { files }),
        generate: (selected: Map<string, SelectedFile>, graph?: GraphSnapshot | null, output = directory) =>
            generateArtifacts({ task, directory: output, snapshot, meta: metadata(), selected, graph }),
    };
}

function uploadedPart(directory: string, manifest: GeneratedManifest, artifact: GeneratedArtifact) {
    const body = fs.readFileSync(path.join(directory, artifact.localPath), 'utf8');
    const marker = transportMarker({
        owner: '0123456789abcdef',
        operationId: '8fceca58-035d-431c-bd15-cfb3283b82ae',
        snapshotId: manifest.snapshot_id,
        generationId: manifest.generation_id,
        ...artifact,
    });
    const payload = marker + '\n\n' + body;
    assert.equal(artifact.digest, sha256(body));
    assert.equal(artifact.uploadBytes, Buffer.byteLength(payload));
    assert.equal(artifact.uploadWords, countWords(payload));
    assert(artifact.uploadBytes <= manifest.packaging.maxBytes);
    assert(artifact.uploadWords <= manifest.packaging.maxWords);
    return { body, payload };
}

test('allowlist, BOM, physical coordinates, exact content, fences and long Unicode lines', (t) => {
    const long = '🎸'.repeat(1700);
    const f = fixture(t, {
        'src2/file.js': '\uFEFF\r\n\r\n  é `````  \r\n' + long + '\n\n',
        'empty.js': '',
        'one.js': 'x\r',
        'excluded.js': 'conteúdo reservado',
    });
    const selected = selectCode(f.snapshot, {
        files: { 'src2/file.js': 'é `````  \r\n' + long, 'empty.js': '', 'one.js': 'x' },
        directoryStructure: 'excluded.js',
    });
    assert.deepEqual(required(selected.get('src2/file.js')).lines, ['', '', '  é `````  ', long, '']);
    assert.equal(required(selected.get('src2/file.js')).line_count, 5);
    assert.deepEqual(required(selected.get('empty.js')).lines, []);
    assert.deepEqual(required(selected.get('one.js')).lines, ['x\r']);
    const manifest = f.generate(selected);
    const titles = manifest.artifacts.map(({ displayTitle }) => displayTitle);
    assert(titles.some((title) => title.endsWith('-code-parte-b.md')));
    assert(titles.every((title) => /^repo2-develop2-(code|context)(-parte-[a-z]+)?\.md$/.test(title)));
    assert.equal(
        required(manifest.inventory.find(({ path: file }) => file === 'excluded.js')).reasonDetailAvailable,
        false,
    );
    const info = manifest.inventory.find(({ path: file }) => file === 'src2/file.js');
    assert(info);
    assert.deepEqual([info.bom, info.encoding, info.newline, info.terminal_newline], [true, 'utf-8', 'mixed', true]);
    let reconstructed = '';
    let offsets = 0;
    for (const artifact of manifest.artifacts) {
        const { body } = uploadedPart(f.directory, manifest, artifact);
        assert(body.includes(manifest.generation_id));
        assert(!body.includes('conteúdo reservado'));
        assert(!body.includes('\uFFFD'));
        for (const block of manifest.evidence.filter(({ artifactKey }) => artifactKey === artifact.artifactKey)) {
            const afterId = body.split(`Evidência: ${block.id}\n`)[1];
            assert(afterId);
            const fenced = afterId.match(/^(\x60{3,})\n([\s\S]*?)^\1$/m);
            assert(fenced);
            const lines = required(fenced[2])
                .slice(0, -1)
                .split('\n')
                .map((line) => line.slice(line.indexOf(' | ') + 3));
            if (block.original_line) {
                assert.equal(block.original_line, 4);
                assert.equal(block.start_offset, offsets);
                offsets = required(block.end_offset);
                reconstructed += lines[0];
            } else {
                assert.deepEqual(lines, required(selected.get(block.path)).lines.slice(block.first - 1, block.last));
            }
        }
    }
    assert.equal(reconstructed, long);
    assert.equal(offsets, long.length);
    const first = manifest.evidence.find(
        ({ path: file, first, last }) => file === 'src2/file.js' && first <= 3 && 3 <= last,
    );
    assert(first);
    const firstPart = manifest.artifacts.find(({ artifactKey }) => artifactKey === first.artifactKey);
    const { body } = uploadedPart(f.directory, manifest, required(firstPart));
    assert(body.indexOf('Arquivo: "src2/file.js"') >= 0);
    assert(body.indexOf('Arquivo: "src2/file.js"') < body.indexOf(`Evidência: ${first.id}`));
});

test('code cuts respect callable ranges over nearer inner declarations without adding blocks', (t) => {
    const file = 'lib/converter.ts';
    const lines = Array.from({ length: 224 }, (_, n) => String(n + 1));
    const files = { [file]: lines.join('\n') };
    const f = fixture(t, files);
    const selected = required(f.select(files).get(file));
    const symbols = [
        { name: 'convert', kind: 'function', file, line: 101, end_line: 132 },
        { name: 'factor', kind: 'constant', file, line: 120, end_line: 120 },
    ];
    const chunks = (s: typeof symbols) => [...codeBlocks(selected, f.metadata(), s, () => true)];
    assert.deepEqual(
        chunks(symbols).map((b) => [b.first, b.last]),
        [
            [1, 132],
            [133, 224],
        ],
    );
    assert.deepEqual(
        chunks(symbols.toReversed()).map((b) => b.id),
        chunks(symbols).map((b) => b.id),
    );
    const nested = chunks([...symbols, { name: 'wrap', kind: 'method', file, line: 127, end_line: 154 }]);
    assert.deepEqual(
        nested.map((b) => b.last),
        [100, 224],
    );
    assert.deepEqual(
        chunks([]).map((b) => b.last),
        [120, 224],
    );
});

test('continuations carry qualified scope only within a known callable range and preserve bounded Unicode fragments', (t) => {
    const file = 'src/Worker.java';
    const lines = Array.from({ length: 400 }, (_, i) => (i === 180 ? '🌐'.repeat(1000) : String(i + 1)));
    const files = { [file]: lines.join('\n') };
    const f = fixture(t, files);
    const selected = required(f.select(files).get(file));
    const symbols = [
        { file, name: 'run', qualified_name: 'Worker.run', kind: 'method', line: 3, end_line: 280 },
        { file, name: 'unknown', kind: 'function', line: 5, end_line: null },
        { file, name: 'Worker', kind: 'class', line: 1, end_line: 400 },
    ];
    const chunks = [...codeBlocks(selected, f.metadata(), symbols, () => true)];
    assert.match(
        required(chunks[1]).text,
        /Símbolos: "Worker\.run" \(continuação L000003–L000280, neste bloco L000121–L000240\)/,
    );
    assert.match(required(chunks[2]).text, /neste bloco L000241–L000280/);
    assert(!required(chunks[1]).text.includes('unknown'));
    assert(!required(chunks[3]).text.includes('continuação'));
    const limited = [...codeBlocks(selected, f.metadata(), symbols, (s) => Buffer.byteLength(s) <= 1200)];
    const fragments = limited.filter((b) => b.original_line === 181);
    assert(fragments.length > 1);
    assert(fragments.every((b) => b.text.includes('Worker.run') && !b.text.includes('\uFFFD')));
    assert.equal(fragments.map((b) => required(b.text.match(/L000181 \| (.+)/)?.[1])).join(''), lines[180]);
    assert(limited.every((b) => Buffer.byteLength(b.text) <= 1200 && b.last - b.first < 135));
    assert.deepEqual(
        limited.flatMap((b) =>
            b.start_offset ? [] : Array.from({ length: b.last - b.first + 1 }, (_, i) => b.first + i),
        ),
        lines.map((_, i) => i + 1),
    );
});

test('selection rejects divergent or unsupported bytes and incompatible Repomix settings', (t) => {
    const f = fixture(t, { 'bytes.js': Buffer.from([0xff, 46]), 'ok.js': 'original' });
    assert.throws(() => f.select({ 'ok.js': 'changed' }), /Divergência.*ok.js/);
    assert.throws(() => f.select({ 'bytes.js': '�.' }), /Encoding.*bytes.js/);
    assert.throws(() => f.select({ '../outside.js': 'original' }), /Caminho relativo/);
    assert.throws(() => f.select([{ path: 'ok.js', content: 'original' }]), /files como objeto/);
    assert.throws(() => f.select({ 'absent.js': 'anything' }), /fora do snapshot/);
    assert.throws(() => evidenceProfile({ input: { processors: [{ command: 'ignored' }] } }), /input.processors/);
    assert.throws(
        () => evidenceProfile({ output: { compress: true }, security: { enableSecurityCheck: false } }),
        /output.compress.*security/,
    );
    const profile = evidenceProfile({ output: { patterns: [{ pattern: '*.js', directoryStructureOnly: true }] } });
    assert.equal(required(required(profile.output.patterns)[0]).directoryStructureOnly, true);
    assert.equal(profile.output.style, 'json');
});

test('temporary Repomix boundary restores the snapshot after success and failure', async (t) => {
    const files = {
        'src/keep.ts': '\uFEFF\r\nconst keep = true;\r\n',
        '.gitignore': 'private.ts\n',
        'src/.gitignore': 'nested.ts\n',
        '.ignore': 'dot.ts\n',
        '.repomixignore': 'repomix.ts\n',
    };
    const f = fixture(t, files);
    const boundary = path.join(f.root, '.git');
    const before = structuredClone(f.snapshot);
    const assertRestored = () => {
        assert(!fs.existsSync(boundary));
        assert.deepEqual(f.snapshot, before);
        for (const [name, text] of Object.entries(files)) {
            const bytes = fs.readFileSync(path.join(f.root, name));
            assert.deepEqual(bytes, Buffer.from(text));
            assert.equal(sha256(bytes), required(f.snapshot.inventory.get(name)).raw_sha256);
        }
    };
    const checkBoundary = () => {
        assert(fs.lstatSync(boundary).isDirectory());
        assert.deepEqual(fs.readdirSync(boundary), []);
        assert(!f.snapshot.inventory.has('.git'));
    };
    assert.equal(
        await withRepomixBoundary(f.root, async () => {
            await Promise.resolve();
            checkBoundary();
            return 'done';
        }),
        'done',
    );
    assertRestored();

    await assert.rejects(
        withRepomixBoundary(f.root, async () => {
            checkBoundary();
            throw new Error('fixture failure');
        }),
        /fixture failure/,
    );
    assertRestored();

    const abort = new AbortController();
    await assert.rejects(
        withRepomixBoundary(f.root, async () => {
            checkBoundary();
            abort.abort();
            abort.signal.throwIfAborted();
        }),
        { name: 'AbortError' },
    );
    assertRestored();

    const sentinel = path.join(boundary, 'sentinel');
    await assert.rejects(
        withRepomixBoundary(f.root, async () => {
            fs.writeFileSync(sentinel, 'preserve');
        }),
        { code: 'ENOTEMPTY' },
    );
    await assert.rejects(
        withRepomixBoundary(f.root, async () => {
            assert.fail('a preexisting boundary must not be used');
        }),
        { code: 'EEXIST' },
    );
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'preserve');
});

test('rejects empty code coverage and preserves graph-only semantics', (t) => {
    const f = fixture(t, { 'empty.js': '' }, { enableCodegraph: false });
    const emptyCoverage = { code: 'EMPTY_CODE_COVERAGE' };
    assert.throws(() => f.select({}), emptyCoverage);
    assert.throws(() => f.generate(new Map()), emptyCoverage);
    assert.deepEqual(fs.readdirSync(f.directory), []);

    const manifest = f.generate(f.select({ 'empty.js': '' }));
    const directory = path.join(f.baseDir, manifest.generation_id);
    fs.renameSync(f.directory, directory);
    const loadedCoverage = readManifest(directory).coverage;
    assert(isRecord(loadedCoverage) && isRecord(loadedCoverage.code));
    assert.equal(loadedCoverage.code.included, 1);
    assert.equal(required(manifest.inventory[0]).line_count, 0);
    assert.deepEqual(manifest.evidence, []);
    const code = manifest.artifacts.find(({ sections }) => sections.includes('codigo'));
    assert.match(
        fs.readFileSync(path.join(directory, required(code).localPath), 'utf8'),
        /Arquivo: "empty.js" · 0 linhas/,
    );

    const invalidCode = [
        undefined,
        { enabled: false, included: 1, not_exported: 0 },
        { enabled: true, included: 0, not_exported: 1 },
        { enabled: true, included: 1.5, not_exported: 0 },
        { enabled: true, included: 2, not_exported: 0 },
    ];
    for (const coverage of invalidCode) {
        fs.writeFileSync(
            path.join(directory, 'manifest.json'),
            JSON.stringify({
                ...manifest,
                coverage: { ...manifest.coverage, code: coverage },
            }),
        );
        assert.throws(() => readManifest(directory), emptyCoverage);
    }
    const manifestFile = path.join(directory, 'manifest.json');
    fs.writeFileSync(manifestFile, JSON.stringify({ ...manifest, artifacts: [{ ...code, sections: ['indice'] }] }));
    assert.throws(() => readManifest(directory), emptyCoverage);
    const legacy = {
        ...manifest,
        artifact_schema_version: 1,
        naming_policy: 1,
        artifacts: [{ ...code, kind: 'codigo' }],
    };
    fs.writeFileSync(manifestFile, JSON.stringify(legacy));
    assert.equal(readManifest(directory).artifact_schema_version, 1);
    fs.writeFileSync(manifestFile, JSON.stringify({ ...legacy, inventory: [] }));
    assert.throws(() => readManifest(directory), emptyCoverage);

    const graph = fixture(t, { 'empty.js': '' }, { enableRepomix: false, enableCodegraph: true });
    const graphManifest = graph.generate(new Map(), { symbols: [], relations: [], coverage: { enabled: true } });
    const graphDirectory = path.join(graph.baseDir, graphManifest.generation_id);
    fs.renameSync(graph.directory, graphDirectory);
    assert.equal(readManifest(graphDirectory).coverage_mode, 'graph_only');
    assert.deepEqual(graphManifest.coverage.code, { enabled: false, included: 0, not_exported: 1 });
    assert.deepEqual(
        graphManifest.artifacts.map(({ sections }) => sections),
        [['grafo', 'indice']],
    );
    fs.writeFileSync(
        path.join(graphDirectory, 'manifest.json'),
        JSON.stringify({ ...graphManifest, artifact_schema_version: 3 }),
    );
    assert.throws(() => readManifest(graphDirectory), /Schema de artefatos desconhecido/);
});

test('Git captures exact blobs with control files and local capture has independent identity', async (t) => {
    const f = fixture(t, {});
    const repoPath = path.join(f.baseDir, 'original');
    fs.mkdirSync(repoPath);
    const git = (args: string[], binary = false) => {
        const run = spawnSync('git', ['-C', repoPath, ...args], { encoding: binary ? 'buffer' : 'utf8' });
        assert.equal(run.status, 0, String(run.stderr));
        return { stdout: run.stdout, code: 0 };
    };
    git(['init', '-b', 'develop']);
    git(['config', 'core.autocrlf', 'false']);
    fs.writeFileSync(path.join(repoPath, 'sample.js'), '\n\r\nconst a = true;\r\n');
    fs.writeFileSync(path.join(repoPath, '.repomixignore'), 'sensitive.js\n');
    fs.writeFileSync(
        path.join(repoPath, 'pointer.js'),
        'version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 5\n',
    );
    git(['add', '.']);
    git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=test', 'commit', '-m', 'fixture']);
    const commit = git(['rev-parse', 'HEAD']).stdout.toString().trim();
    const blob = git(['rev-parse', 'HEAD:sample.js']).stdout.toString().trim();
    git(['update-index', '--add', '--cacheinfo', `120000,${blob},outside-link`]);
    git(['update-index', '--add', '--cacheinfo', `160000,${commit},submodule`]);
    git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=test', 'commit', '-m', 'non-regular entries']);
    fs.writeFileSync(path.join(repoPath, 'sample.js'), 'local change');
    const root = path.join(f.root, 'git');
    fs.mkdirSync(root);
    const lookup = (...args: string[]) =>
        spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', args, { encoding: 'utf8' }).stdout.split(
            /\r?\n/,
        )[0];
    const frozen = await captureSnapshot({
        task: f.task,
        baseDir: f.baseDir,
        repoPath,
        root,
        git: required(lookup('git')),
        run: (args, opts) => git(args.slice(2), opts?.binary),
    });
    assert.equal(fs.readFileSync(path.join(root, 'sample.js'), 'utf8'), '\n\r\nconst a = true;\r\n');
    assert(fs.existsSync(path.join(root, '.repomixignore')));
    assert.equal(required(frozen.inventory.get('pointer.js')).reason, 'git_lfs_pointer');
    assert(!fs.existsSync(path.join(root, 'pointer.js')));
    assert.equal(required(frozen.inventory.get('outside-link')).reason, 'symlink');
    assert.equal(required(frozen.inventory.get('submodule')).reason, 'gitlink');
    assert(!fs.existsSync(path.join(root, 'outside-link')));
    assert(!fs.existsSync(path.join(root, 'submodule')));
    assert.match(
        required(permalink(frozen.meta, 'sample.js', 3, 4)),
        /github.com\/example\/repo2\/blob\/[a-f0-9]{40}\/sample.js#L3-L4$/,
    );
    assert.equal(permalink({ ...frozen.meta, repo_identity: 'https://unknown.invalid/repo' }, 'sample.js', 3, 4), null);
    const localRoot = path.join(f.root, 'local');
    fs.mkdirSync(localRoot);
    const local = await captureSnapshot({ task: f.task, baseDir: f.baseDir, repoPath, root: localRoot, local: true });
    assert.notEqual(local.meta.snapshot_id, frozen.meta.snapshot_id);
    assert.equal(fs.readFileSync(path.join(localRoot, 'sample.js'), 'utf8'), 'local change');
    assert.equal(local.meta.commit, undefined);
    assert.equal(permalink(local.meta, 'sample.js', 1, 1), null);
    assert.equal(f.metadata().artifact_schema_version, 2);
});

function graphDatabase(directory: string, label: string, options: { full?: boolean; missing?: boolean } = {}) {
    const file = path.join(directory, label + '.db');
    function exec(sql: string) {
        const db = new DatabaseSync(file);
        try {
            db.exec(sql);
        } finally {
            db.close();
        }
    }
    exec(`CREATE TABLE nodes (id INTEGER PRIMARY KEY, name TEXT, kind TEXT, file TEXT, line INTEGER
        ${options.full ? ', end_line INTEGER' : ''});
        CREATE TABLE edges (id INTEGER PRIMARY KEY, source_id INTEGER, target_id INTEGER
        ${options.missing ? '' : ', kind TEXT'}${options.full ? ', confidence REAL, dynamic INTEGER, technique TEXT, dynamic_kind TEXT' : ''});`);
    return { exec, file };
}

test('minimal graph schema projects nullable fields and rejects missing essentials or orphan endpoints', (t) => {
    const f = fixture(t, { 'src/a.js': 'function same() {}' });
    const { exec, file } = graphDatabase(f.baseDir, 'minimal');
    exec(
        "INSERT INTO nodes VALUES (7, 'same', 'function', 'src/a.js', 1); INSERT INTO edges VALUES (42, 7, 7, 'calls')",
    );
    const selected = f.select({ 'src/a.js': 'function same() {}' });
    const result = readGraph(file, f.snapshot, selected);
    assert.equal(required(result.symbols[0]).end_line, null);
    assert.equal(required(result.relations[0]).analyzer_confidence, null);
    exec("INSERT INTO edges VALUES (43, 7, 99, 'calls')");
    assert.throws(() => readGraph(file, f.snapshot, selected), /órfã/);
    const missing = graphDatabase(f.baseDir, 'incompatible', { missing: true });
    assert.throws(() => readGraph(missing.file, f.snapshot, selected), /edges: kind/);
});

test('graph joins IDs, masks dynamic sinks, orders semantically and excludes non-allowlisted bodies and symbols', (t) => {
    const f = fixture(
        t,
        { 'src/a.js': '\nfunction same() {}\n', 'lib/b.js': 'function same() {}', 'secret.js': 'private_symbol' },
        {
            enableCodegraph: true,
            limits: { rmMaxBytes: 10_000, rmMaxWords: 2000, dbMaxBytes: 10_000, dbMaxWords: 2000 },
        },
    );
    const selected = f.select({ 'src/a.js': 'function same() {}', 'lib/b.js': 'function same() {}' });
    const make = (label: string, ids: [number, number, number, number]) => {
        const { exec, file } = graphDatabase(f.baseDir, label, { full: true });
        const [a, b, sink, excluded] = ids;
        exec(`INSERT INTO nodes VALUES (${a}, 'same', 'function', 'src/a.js', 2, 2),
            (${b}, 'same', 'function', 'lib/b.js', 1, 900), (${sink}, 'a.js', 'file', 'src/a.js', 0, null),
            (${excluded}, 'private_symbol', 'function', 'secret.js', 1, 1);
            INSERT INTO edges VALUES (11, ${a}, ${b}, 'calls', 1, 0, 'direct', null),
            (12, ${a}, ${b}, 'calls', .6, 1, 'dispatch', null),
            (13, ${a}, ${sink}, 'calls', 0, 1, null, 'eval'),
            (14, ${a}, ${excluded}, 'calls', 1, 0, 'direct', null);`);
        return readGraph(file, f.snapshot, selected);
    };
    const graph = make('graph', [5, 6, 7, 8]);
    assert.deepEqual(graph, make('reordered', [66, 22, 38, 11]));
    assert.equal(graph.coverage.invalid_coordinates, 1);
    assert.equal(graph.coverage.omitted_relations, 1);
    const direct = graph.relations.find(({ analyzer_confidence }) => analyzer_confidence === 1);
    assert(direct && direct.target);
    assert.deepEqual(
        [direct.source.file, direct.source.line, direct.target.file, direct.target.line],
        ['src/a.js', 2, 'lib/b.js', null],
    );
    assert.equal(required(graph.relations.find(({ dynamic_kind }) => dynamic_kind === 'eval')).target, null);
    assert.equal(graph.relations.length, 3);
    const manifest = f.generate(selected, graph);
    const docs = manifest.artifacts.map(({ localPath }) => fs.readFileSync(path.join(f.directory, localPath), 'utf8'));
    assert(docs.every((doc) => doc.includes(manifest.generation_id) && !doc.includes('private_symbol')));
    assert(docs.some((doc) => doc.includes('Local exato da chamada não informado pelo grafo')));
    assert(docs.every((doc) => !doc.includes('100%') && !doc.includes('callsite_line')));
    const marker = transportMarker({
        owner: 'owner',
        operationId: 'operation',
        artifactKey: 'key',
        digest: 'sha',
        snapshotId: 'snap',
        generationId: manifest.generation_id,
    });
    assert(docs.every((doc) => !doc.includes(marker)));
});

test('packs 100 directories into code and context even above the legacy word target', (t) => {
    const files = Object.fromEntries(
        Array.from({ length: 100 }, (_, index) => {
            const directory = `dir-${String(index).padStart(3, '0')}`;
            return [
                `${directory}/file.js`,
                `\n\nexport function work${index}() {\n    // ${'word '.repeat(220).trimEnd()}\n    return ${index};\n}\n`,
            ];
        }),
    );
    const f = fixture(t, files, {
        enableCodegraph: true,
        limits: { rmMaxBytes: 190_000_000, rmMaxWords: 490_000, dbMaxBytes: 190_000_000, dbMaxWords: 490_000 },
    });
    const selected = f.select(Object.fromEntries(Object.entries(files).map(([file, body]) => [file, body.trim()])));
    const { exec, file } = graphDatabase(f.baseDir, 'many-directories');
    exec(
        Object.keys(files)
            .map((name, index) => `INSERT INTO nodes VALUES (${index + 1}, 'work${index}', 'function', '${name}', 3);`)
            .join('\n'),
    );
    exec(
        Array.from(
            { length: 99 },
            (_, index) => `INSERT INTO edges VALUES (${index + 1}, ${index + 1}, ${index + 2}, 'calls');`,
        ).join('\n'),
    );
    const graph = readGraph(file, f.snapshot, selected);
    assert.equal(graph.symbols.length, 100);
    assert.equal(graph.relations.length, 99);
    assert(countWords(Object.values(files).join('')) > 20_000);

    function check(manifest: GeneratedManifest, output: string) {
        assert.equal(manifest.artifact_schema_version, 2);
        assert.equal(manifest.naming_policy, 2);
        assert.equal(manifest.packaging.policy, 'hybrid');
        assert.equal(manifest.packaging.graphFormat, 'compact-v2');
        assert.equal(manifest.artifacts.length, 2);
        const code = required(manifest.artifacts[0]);
        const context = required(manifest.artifacts[1]);
        assert.equal(code.displayTitle, 'repo2-develop2-code.md');
        assert.equal(context.displayTitle, 'repo2-develop2-context.md');
        assert(manifest.artifacts.every(({ kind }) => kind === 'projeto'));
        assert.deepEqual(code.sections, ['codigo']);
        assert.deepEqual(context.sections, ['grafo', 'indice']);
        assert.equal(manifest.coverage.code.included, 100);
        assert.equal(manifest.evidence.length, 100);
        const { body } = uploadedPart(output, manifest, code);
        const { body: structure } = uploadedPart(output, manifest, context);
        assert.match(body, /L000003 \| export function work99\(\)/);
        assert(!body.includes('## Grafo\n') && !structure.includes('## Código\n'));
        assert.match(structure, /## Grafo\n[\s\S]*## Índice\n/);
        const index = required(structure.split('## Índice\n')[1]);
        for (const block of manifest.evidence) {
            assert.equal(block.artifactKey, code.artifactKey);
            assert(index.includes(block.path));
            assert(index.includes(block.id));
        }
        assert.match(index, /Símbolo: "work99" · "dir-099\/file\.js" · L000003/);
        assert(!index.includes(code.displayTitle));
        return body;
    }

    const flat = f.generate(selected, graph);
    assert.doesNotMatch(check(flat, f.directory), /### Módulo/);
    for (const { displayTitle, uploadWords, uploadBytes } of flat.artifacts)
        t.diagnostic(`${displayTitle}, ${uploadWords} palavras e ${uploadBytes} bytes incluindo transporte.`);

    f.task.moduleRoots = ['dir-000', 'dir-099'];
    f.task.targetSourceWords = 20_000;
    const modular = path.join(f.baseDir, 'modular');
    fs.mkdirSync(modular);
    const grouped = f.generate(selected, graph, modular);
    assert.notEqual(grouped.generation_id, flat.generation_id);
    const groupedBody = check(grouped, modular);
    assert.match(groupedBody, /### Módulo "dir-099"/);

    f.task.targetSourceWords = 10;
    const repeated = path.join(f.baseDir, 'repeated');
    fs.mkdirSync(repeated);
    const again = f.generate(new Map([...selected].reverse()), graph, repeated);
    assert.deepEqual(again, grouped);
    assert.equal(check(again, repeated), groupedBody);
});

test('refuses unsupported settings and mismatched graph metadata before writing any artifacts', (t) => {
    const files = { 'sample.ts': 'export const value = 1;' };
    const f = fixture(t, files, { enableCodegraph: true });
    const selected = f.select(files);
    const graph = { symbols: [], relations: [], coverage: { enabled: true } };
    for (const [key, expected] of [
        ['packaging', /packaging.*hybrid/],
        ['graphFormat', /graphFormat.*compact/],
    ] as const) {
        Object.assign(f.task, { [key]: 'invalid' });
        assert.throws(f.metadata, expected);
        delete f.task[key];
    }
    const meta = f.metadata();
    delete meta.packaging.graphFormat;
    assert.throws(
        () => generateArtifacts({ task: f.task, directory: f.directory, snapshot: f.snapshot, selected, graph, meta }),
        /hybrid.*compact/,
    );
    assert.throws(() => f.generate(selected, null), /hybrid.*compact/);
    assert.deepEqual(fs.readdirSync(f.directory), []);
});

test('uses only the active word and byte limits for each coverage mode', (t) => {
    const files = { 'main.js': 'const enabled = true;' };
    const limits = { rmMaxBytes: 8000, rmMaxWords: 3000, dbMaxBytes: 9000, dbMaxWords: 2000 };
    const modes: [boolean, boolean, CoverageMode, number, number, ArtifactSection[][]][] = [
        [true, false, 'code_only', 8000, 3000, [['codigo'], ['indice']]],
        [false, true, 'graph_only', 9000, 2000, [['grafo', 'indice']]],
        [true, true, 'code_and_graph', 8000, 2000, [['codigo'], ['grafo', 'indice']]],
    ];
    for (const [enableRepomix, enableCodegraph, mode, bytes, words, sections] of modes) {
        const f = fixture(t, files, { enableRepomix, enableCodegraph, limits });
        const selected = enableRepomix ? f.select(files) : new Map();
        const graph = enableCodegraph ? { symbols: [], relations: [], coverage: { enabled: true } } : null;
        const manifest = f.generate(selected, graph);
        assert.equal(manifest.coverage_mode, mode);
        assert.equal(manifest.packaging.maxBytes, bytes);
        assert.equal(manifest.packaging.maxWords, words);
        assert.equal(manifest.packaging.policy, 'hybrid');
        assert.equal(manifest.packaging.graphFormat, enableCodegraph ? 'compact-v2' : undefined);
        assert.deepEqual(
            manifest.artifacts.map((artifact) => artifact.sections),
            sections,
        );
        for (const artifact of manifest.artifacts) uploadedPart(f.directory, manifest, artifact);
    }
});

test('fits exactly at the effective limits and splits only when the next record would exceed either one', (t) => {
    const files = { 'src/main.js': '\n\nconst enabled = true;\n', 'src/other.js': 'const other = true;' };
    const f = fixture(t, files, { limits: { rmMaxBytes: 9999, rmMaxWords: 999 } });
    const selected = f.select({ ...files, 'src/main.js': files['src/main.js'].trim() });
    const baseline = f.generate(selected);
    const { uploadBytes, uploadWords } = required(baseline.artifacts[0]);
    const boundaries: [string, number, number][] = [
        ['exact', uploadWords, uploadBytes],
        ['word-overflow', uploadWords - 1, uploadBytes],
        ['byte-overflow', uploadWords, uploadBytes - 1],
    ];
    for (const [name, words, bytes] of boundaries) {
        const output = path.join(f.baseDir, name);
        fs.mkdirSync(output);
        f.task.limits = { rmMaxBytes: bytes, rmMaxWords: words };
        const manifest = f.generate(selected, null, output);
        const docs = manifest.artifacts
            .filter(({ category }) => category === 'code')
            .map((artifact) => uploadedPart(output, manifest, artifact));
        if (name === 'exact') {
            assert.equal(docs.length, 1);
            assert.equal(Buffer.byteLength(required(docs[0]).payload), bytes);
            assert.equal(countWords(required(docs[0]).payload), words);
        } else {
            assert.equal(docs.length, 2);
            assert.notEqual(manifest.generation_id, baseline.generation_id);
            assert.match(required(docs[0]).body, /L000003 \| const enabled = true;/);
            assert.match(required(docs[1]).body, /L000001 \| const other = true;/);
            assert(!required(docs[0]).body.includes(required(manifest.artifacts[1]).displayTitle));
        }
        assert(docs.every(({ body }) => !/## (?:Código|Grafo|Índice)\s*$/.test(body)));
    }
});

test('counts the complete payload instead of summing the word counts of individual records', (t) => {
    const f = fixture(
        t,
        { 'graph.js': '' },
        { enableRepomix: false, enableCodegraph: true, limits: { dbMaxBytes: 9999, dbMaxWords: 999 } },
    );
    const graph = {
        symbols: [
            { name: 'punctuation', file: 'graph.js', line: null, signature: '! '.repeat(180) },
            { name: 'identifiers', file: 'graph.js', line: null, signature: 'a,'.repeat(180) },
        ],
        relations: [],
        coverage: { enabled: true, symbols: 2 },
    };
    const baseline = f.generate(new Map(), graph);
    const whole = required(baseline.artifacts[0]);
    assert.equal(baseline.artifacts.length, 1);
    const { payload } = uploadedPart(f.directory, baseline, whole);
    const summed = payload.split('\n\n').reduce((total, record) => total + countWords(record), 0);
    assert(summed > whole.uploadWords);

    const exact = path.join(f.baseDir, 'exact');
    fs.mkdirSync(exact);
    f.task.limits.dbMaxWords = whole.uploadWords;
    const manifest = f.generate(new Map(), graph, exact);
    assert.equal(manifest.artifacts.length, 1);
    assert.equal(countWords(uploadedPart(exact, manifest, required(manifest.artifacts[0])).payload), whole.uploadWords);
});

test('numbers many parts alphabetically and produces identical files and evidence on replay', (t) => {
    const files = Object.fromEntries(
        Array.from({ length: 30 }, (_, index) => [`dir-${index}/file.js`, `// ${'a'.repeat(800)}\n`]),
    );
    const f = fixture(t, files, { limits: { rmMaxBytes: 3000, rmMaxWords: 5000 } });
    const selected = f.select(Object.fromEntries(Object.entries(files).map(([file, body]) => [file, body.trim()])));
    const manifest = f.generate(selected);
    assert(manifest.artifacts.length >= 27);
    assert.equal(required(manifest.artifacts[25]).displayTitle, 'repo2-develop2-code-parte-z.md');
    assert.equal(required(manifest.artifacts[26]).displayTitle, 'repo2-develop2-code-parte-aa.md');
    assert.equal(artifactTitle('repo2', 0, 1), 'repo2.md');
    const copy = path.join(f.baseDir, 'copy');
    fs.mkdirSync(copy);
    assert.deepEqual(f.generate(selected, null, copy), manifest);
    for (const artifact of manifest.artifacts) {
        const { body } = uploadedPart(f.directory, manifest, artifact);
        assert.equal(fs.readFileSync(path.join(copy, artifact.localPath), 'utf8'), body);
    }
    assert.equal(fs.readdirSync(f.directory).length, manifest.artifacts.length + 1);
});

test('rejects a graph record too large for an empty part without leaving draft files', (t) => {
    const f = fixture(
        t,
        { 'graph.js': '' },
        { enableRepomix: false, enableCodegraph: true, limits: { dbMaxBytes: 2500, dbMaxWords: 2000 } },
    );
    const graph = {
        symbols: [
            { name: 'small', file: 'graph.js', line: 1 },
            { name: 'a'.repeat(2800), file: 'graph.js', line: 1 },
        ],
        relations: [],
        coverage: { enabled: true, symbols: 2 },
    };
    assert.throws(() => f.generate(new Map(), graph), /Registro de grafo excede os limites efetivos/);
    assert.deepEqual(fs.readdirSync(f.directory), []);
});

test('compact graph keeps code and index intact and rejects oversized atomic relations', (t) => {
    const files = { 'a.ts': 'export const a = b();', 'b.ts': 'export function b() { return 1; }' };
    const f = fixture(t, files, { limits: { rmMaxBytes: 10000, dbMaxBytes: 10000 } });
    const codeOnly = f.metadata();
    f.task.graphFormat = 'compact';
    assert.deepEqual(f.metadata(), codeOnly);
    f.task.enableCodegraph = true;
    const source = { name: 'a', file: 'a.ts', line: 1 };
    const target = { name: 'b', file: 'b.ts', line: 1 };
    const graph: GraphSnapshot = {
        symbols: [source, target],
        relations: [
            {
                kind: 'calls',
                source,
                target,
                dynamic: null,
                limitation: null,
                analyzer_confidence: null,
                technique: null,
                dynamic_kind: null,
            },
        ],
        coverage: { enabled: true, symbols: 2, relations: 1 },
    };
    const selected = f.select(files);
    const compact = f.generate(selected, graph);
    const { body: code } = uploadedPart(f.directory, compact, required(compact.artifacts[0]));
    const { body: compactText } = uploadedPart(f.directory, compact, required(compact.artifacts[1]));
    assert.match(code, /L000001 \| export const a = b\(\);/);
    assert.match(code, /não comprovam commit ou rollback/);
    assert.match(compactText, /calls não comprova execução/);
    assert(!code.includes('## Grafo'));
    const index = required(compactText.split('## Índice\n')[1]);
    assert.equal(compact.evidence.length, 2);
    for (const block of compact.evidence) assert(index.includes(block.id));
    assert.match(compactText, /"target":"S2 b b.ts L1"/);

    f.task.limits.dbMaxBytes = 4500;
    Object.assign(source, { signature: 'x'.repeat(1500) });
    Object.assign(target, { signature: 'y'.repeat(1500) });
    const failed = path.join(f.baseDir, 'failed');
    fs.mkdirSync(failed);
    assert.throws(() => f.generate(selected, graph, failed), /Registro de grafo excede os limites efetivos/);
    assert.deepEqual(fs.readdirSync(failed), []);
    f.task.packaging = 'hybrid';
    const existing = path.join(failed, 'prior.md');
    fs.writeFileSync(existing, 'preserved');
    assert.throws(() => f.generate(selected, graph, failed), /Registro de grafo excede os limites efetivos/);
    assert.deepEqual(fs.readdirSync(failed), ['prior.md']);
    assert.equal(fs.readFileSync(existing, 'utf8'), 'preserved');
});

test('the Notebook evaluator accepts citations generated by hybrid documents', (t) => {
    const project = path.resolve(import.meta.dirname, '..');
    const fixtures = path.join(project, 'eval', 'fixtures');
    const cases = notebookCases;
    const answers = [];
    const manifests = [];
    for (const revision of ['a', 'b']) {
        const files = Object.fromEntries(
            ['orders.js', 'payments.js', 'shipping.js'].map((file) => {
                const changed = path.join(fixtures, 'revision-b', file);
                const source =
                    revision === 'b' && fs.existsSync(changed) ? changed : path.join(fixtures, 'revision-a', file);
                return [file, fs.readFileSync(source, 'utf8')];
            }),
        );
        const f = fixture(t, files, { limits: { rmMaxBytes: 25_000, rmMaxWords: 5000 } });
        const selected = f.select(Object.fromEntries(Object.entries(files).map(([file, body]) => [file, body.trim()])));
        f.snapshot.meta.snapshot_id = revision.repeat(64);
        const manifest = f.generate(selected);
        assert.equal(manifest.artifacts.length, 2);
        manifests.push(path.join(f.directory, 'manifest.json'));
        const { id, citations } = required(cases.find((item) => item.revision === revision && item.citations.length));
        const { path: file, first, last } = required(citations[0]);
        const block = manifest.evidence.find(
            (entry) => entry.path === file && entry.first <= first && entry.last >= last,
        );
        assert(block);
        answers.push({
            id,
            answer: `${file}, linhas ${first}–${last}.`,
            citations: [
                {
                    revision,
                    repo_identity: manifest.repo_identity,
                    snapshot_id: manifest.snapshot_id,
                    commit: manifest.commit,
                    path: file,
                    first,
                    last,
                    evidence_id: block.id,
                    excerpt: required(selected.get(file))
                        .lines.slice(first - 1, last)
                        .join('\n'),
                },
            ],
        });
    }
    const answersFile = path.join(path.dirname(required(manifests[0])), 'answers.json');
    fs.writeFileSync(answersFile, JSON.stringify(answers));
    const result = spawnSync(
        process.execPath,
        [path.join(project, 'tools', 'score-notebook-answers.ts'), answersFile, ...manifests],
        { encoding: 'utf8', timeout: 30_000 },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const report: unknown = JSON.parse(result.stdout);
    assert(isRecord(report) && isRecord(report.passed_checks));
    assert.equal(report.total_cases, 12);
    assert.deepEqual(Object.values(report.passed_checks), [2, 2, 2, 2, 2, 2]);
});

test('hybrid separates deterministic code and context without losing original evidence', (t) => {
    const files = { 'src/sample.ts': 'const answer = 42;\nconsole.log(answer);' };
    const f = fixture(t, files, { moduleRoots: ['src'], limits: { rmMaxBytes: 5000 } });
    const before = f.metadata();
    f.task.packaging = 'hybrid';
    const manifest = f.generate(f.select(files));
    assert.equal(before.generation_id, manifest.generation_id);
    assert(!('graphFormat' in manifest.packaging));
    const [code, context] = manifest.artifacts;
    assert(code && context);
    assert.deepEqual(
        manifest.artifacts.map((a) => a.category),
        ['code', 'context'],
    );
    const body = fs.readFileSync(path.join(f.directory, code.localPath), 'utf8');
    const index = fs.readFileSync(path.join(f.directory, context.localPath), 'utf8');
    assert.match(body, /L000001 \| const answer = 42;/);
    assert.match(body, /Permalink:/);
    assert.match(index, /Módulo "src"/);
    assert(!index.includes('const answer'));
    assert.equal(manifest.evidence[0]?.artifactKey, code.artifactKey);
    assert(index.includes(required(manifest.evidence[0]).id));
    const other = path.join(f.baseDir, 'again');
    fs.mkdirSync(other);
    assert.deepEqual(f.generate(f.select(files), null, other).artifacts, manifest.artifacts);
});
