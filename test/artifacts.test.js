'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { captureSnapshot, permalink, repoIdentity, sha256, withRepomixBoundary } = require('../src/_lib_snapshot');
const { artifactTitle, evidenceProfile, generateArtifacts, generationMetadata, readManifest, selectCode, transportMarker } = require('../src/_lib_artifacts');
const { readGraph } = require('../src/_dump_codegraph_db');
const { countWords } = require('../src/_lib_limits');

function fixture(t, files, options = {}) {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-fixture-'));
    t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
    const root = path.join(baseDir, 'snapshot');
    const directory = path.join(baseDir, 'output');
    fs.mkdirSync(root);
    fs.mkdirSync(directory);
    const task = {
        url: 'https://x:secret@github.com/example/repo2.git?token=secret', branch: 'develop2', sourceName: 'repo2-develop2',
        profile: 'fixture', enableRepomix: true, enableCodegraph: true, targetSourceWords: 20_000,
        moduleRoots: [], limits: { rmMaxBytes: 2100, rmMaxWords: 2000, dbMaxBytes: 5000, dbMaxWords: 2000 }, ...options,
    };
    const inventory = new Map();
    for (const [file, body] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), body);
        inventory.set(file, { path: file, raw_sha256: sha256(body), reason: null });
    }
    const snapshot = {
        root, inventory,
        meta: { repo_identity: repoIdentity(task.url, baseDir), branch: task.branch, snapshot_type: 'git',
            snapshot_id: 'a'.repeat(64), commit: 'c'.repeat(40), tree: 'b'.repeat(40) },
    };
    const metadata = (schema) => generationMetadata(snapshot, task, {}, { repomix: '1.19.0', codegraph: '3.17.0' }, 'generator', schema);
    return { baseDir, root, directory, task, snapshot, metadata,
        select: (files) => selectCode(snapshot, { files }),
        generate: (selected, graph) => generateArtifacts({ task, directory, snapshot, meta: metadata(), selected, graph }),
    };
}

test('allowlist, BOM, physical coordinates, exact content, fences and long Unicode lines', (t) => {
    const long = '🎸'.repeat(1700);
    const f = fixture(t, { 'src2/file.js': '\uFEFF\r\n\r\n  é `````  \r\n' + long + '\n\n',
        'empty.js': '', 'one.js': 'x\r', 'excluded.js': 'conteúdo reservado' });
    const selected = selectCode(f.snapshot, {
        files: { 'src2/file.js': 'é `````  \r\n' + long, 'empty.js': '', 'one.js': 'x' },
        directoryStructure: 'excluded.js',
    });
    assert.deepEqual(selected.get('src2/file.js').lines, ['', '', '  é `````  ', long, '']);
    assert.equal(selected.get('src2/file.js').line_count, 5);
    assert.deepEqual(selected.get('empty.js').lines, []);
    assert.deepEqual(selected.get('one.js').lines, ['x\r']);
    const manifest = f.generate(selected);
    const titles = manifest.artifacts.map(({ displayTitle }) => displayTitle);
    assert(titles.includes('repo2-develop2-codigo-src2-parte-a.md'));
    assert(titles.includes('repo2-develop2-indice.md') || titles.includes('repo2-develop2-indice-parte-a.md'));
    assert(titles.every((title) => !/--sync-|[a-f0-9]{32}|-parte-\d|\.\d+\.md/.test(title)));
    assert.equal(artifactTitle('repo2', 'codigo', 'module2', 26, 30), 'repo2-codigo-module2-parte-aa.md');
    assert.equal(manifest.inventory.find(({ path: file }) => file === 'excluded.js').reasonDetailAvailable, false);
    const info = manifest.inventory.find(({ path: file }) => file === 'src2/file.js');
    assert.deepEqual([info.bom, info.encoding, info.newline, info.terminal_newline], [true, 'utf-8', 'mixed', true]);
    let reconstructed = '';
    let offsets = 0;
    for (const artifact of manifest.artifacts) {
        const body = fs.readFileSync(path.join(f.directory, artifact.localPath), 'utf8');
        const staged = transportMarker({
            owner: 'a'.repeat(16), operationId: '00000000-0000-4000-8000-000000000000',
            snapshotId: manifest.snapshot_id, generationId: manifest.generation_id, ...artifact,
        }) + '\n\n' + body;
        assert(body.includes(manifest.generation_id));
        assert(!body.includes('conteúdo reservado'));
        assert(!body.includes('\uFFFD'));
        assert(Buffer.byteLength(staged) <= 2100);
        assert(countWords(staged) <= 2000);
        for (const block of manifest.evidence.filter(({ artifactKey }) => artifactKey === artifact.artifactKey)) {
            const afterId = body.split(`Evidência: ${block.id}\n`)[1];
            const fenced = afterId.match(/^(\x60{3,})\n([\s\S]*?)^\1$/m);
            assert(fenced);
            const lines = fenced[2].slice(0, -1).split('\n').map((line) => line.slice(line.indexOf(' | ') + 3));
            if (block.original_line) {
                assert.equal(block.original_line, 4);
                assert.equal(block.start_offset, offsets);
                offsets = block.end_offset;
                reconstructed += lines[0];
            } else {
                assert.deepEqual(lines, selected.get(block.path).lines.slice(block.first - 1, block.last));
            }
        }
    }
    assert.equal(reconstructed, long);
    assert.equal(offsets, long.length);
    assert(manifest.evidence.some(({ path: file, first, last }) => file === 'src2/file.js' && first <= 3 && 3 <= last));
});

test('selection rejects divergent or unsupported bytes and incompatible Repomix settings', (t) => {
    const f = fixture(t, { 'bytes.js': Buffer.from([0xff, 46]), 'ok.js': 'original' });
    assert.throws(() => f.select({ 'ok.js': 'changed' }), /Divergência.*ok.js/);
    assert.throws(() => f.select({ 'bytes.js': '�.' }), /Encoding.*bytes.js/);
    assert.throws(() => f.select({ '../outside.js': 'original' }), /Caminho relativo/);
    assert.throws(() => f.select([{ path: 'ok.js', content: 'original' }]), /files como objeto/);
    assert.throws(() => f.select({ 'absent.js': 'anything' }), /fora do snapshot/);
    assert.throws(() => evidenceProfile({ input: { processors: [{ command: 'ignored' }] } }), /input.processors/);
    assert.throws(() => evidenceProfile({ output: { compress: true }, security: { enableSecurityCheck: false } }), /output.compress.*security/);
    const profile = evidenceProfile({ output: { patterns: [{ pattern: '*.js', directoryStructureOnly: true }] } });
    assert.equal(profile.output.patterns[0].directoryStructureOnly, true);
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
            assert.equal(sha256(bytes), f.snapshot.inventory.get(name).raw_sha256);
        }
    };
    const checkBoundary = () => {
        assert(fs.lstatSync(boundary).isDirectory());
        assert.deepEqual(fs.readdirSync(boundary), []);
        assert(!f.snapshot.inventory.has('.git'));
    };
    assert.equal(await withRepomixBoundary(f.root, async () => {
        await Promise.resolve();
        checkBoundary();
        return 'done';
    }), 'done');
    assertRestored();

    await assert.rejects(withRepomixBoundary(f.root, async () => {
        checkBoundary();
        throw new Error('fixture failure');
    }), /fixture failure/);
    assertRestored();

    const abort = new AbortController();
    await assert.rejects(withRepomixBoundary(f.root, async () => {
        checkBoundary();
        abort.abort();
        abort.signal.throwIfAborted();
    }), { name: 'AbortError' });
    assertRestored();

    const sentinel = path.join(boundary, 'sentinel');
    await assert.rejects(withRepomixBoundary(f.root, async () => {
        fs.writeFileSync(sentinel, 'preserve');
    }), { code: 'ENOTEMPTY' });
    await assert.rejects(withRepomixBoundary(f.root, async () => {
        assert.fail('a preexisting boundary must not be used');
    }), { code: 'EEXIST' });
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
    assert.equal(readManifest(directory).coverage.code.included, 1);
    assert.equal(manifest.inventory[0].line_count, 0);
    assert.deepEqual(manifest.evidence, []);
    const code = manifest.artifacts.find(({ kind }) => kind === 'codigo');
    assert.match(fs.readFileSync(path.join(directory, code.localPath), 'utf8'), /Arquivo: "empty.js" · 0 linhas/);

    const invalidCode = [
        undefined,
        { enabled: false, included: 1, not_exported: 0 },
        { enabled: true, included: 0, not_exported: 1 },
        { enabled: true, included: 1.5, not_exported: 0 },
        { enabled: true, included: 2, not_exported: 0 },
    ];
    for (const coverage of invalidCode) {
        fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify({
            ...manifest, coverage: { ...manifest.coverage, code: coverage },
        }));
        assert.throws(() => readManifest(directory), emptyCoverage);
    }

    const graph = fixture(t, { 'empty.js': '' }, { enableRepomix: false });
    const graphManifest = graph.generate(new Map(), { symbols: [], relations: [], coverage: { enabled: true } });
    const graphDirectory = path.join(graph.baseDir, graphManifest.generation_id);
    fs.renameSync(graph.directory, graphDirectory);
    assert.equal(readManifest(graphDirectory).coverage_mode, 'graph_only');
    assert.deepEqual(graphManifest.coverage.code, { enabled: false, included: 0, not_exported: 1 });
    assert.deepEqual(graphManifest.artifacts.map(({ kind }) => kind), ['grafo', 'indice']);
});

test('Git captures exact blobs with control files and local capture has independent identity', async (t) => {
    const f = fixture(t, {});
    const repoPath = path.join(f.baseDir, 'original');
    fs.mkdirSync(repoPath);
    const git = (args, binary = false) => {
        const run = spawnSync('git', ['-C', repoPath, ...args], { encoding: binary ? 'buffer' : 'utf8' });
        assert.equal(run.status, 0, String(run.stderr));
        return { stdout: run.stdout, code: 0 };
    };
    git(['init', '-b', 'develop']);
    git(['config', 'core.autocrlf', 'false']);
    fs.writeFileSync(path.join(repoPath, 'sample.js'), '\n\r\nconst a = true;\r\n');
    fs.writeFileSync(path.join(repoPath, '.repomixignore'), 'sensitive.js\n');
    fs.writeFileSync(path.join(repoPath, 'pointer.js'), 'version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 5\n');
    git(['add', '.']);
    git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=test', 'commit', '-m', 'fixture']);
    const commit = git(['rev-parse', 'HEAD']).stdout.trim();
    const blob = git(['rev-parse', 'HEAD:sample.js']).stdout.trim();
    git(['update-index', '--add', '--cacheinfo', `120000,${blob},outside-link`]);
    git(['update-index', '--add', '--cacheinfo', `160000,${commit},submodule`]);
    git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=test', 'commit', '-m', 'non-regular entries']);
    fs.writeFileSync(path.join(repoPath, 'sample.js'), 'local change');
    const root = path.join(f.root, 'git');
    fs.mkdirSync(root);
    const lookup = (...args) => spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', args, { encoding: 'utf8' }).stdout.split(/\r?\n/)[0];
    const frozen = await captureSnapshot({
        task: f.task, baseDir: f.baseDir, repoPath, root, git: lookup('git'),
        run: (args, opts) => git(args.slice(2), opts?.binary),
    });
    assert.equal(fs.readFileSync(path.join(root, 'sample.js'), 'utf8'), '\n\r\nconst a = true;\r\n');
    assert(fs.existsSync(path.join(root, '.repomixignore')));
    assert.equal(frozen.inventory.get('pointer.js').reason, 'git_lfs_pointer');
    assert(!fs.existsSync(path.join(root, 'pointer.js')));
    assert.equal(frozen.inventory.get('outside-link').reason, 'symlink');
    assert.equal(frozen.inventory.get('submodule').reason, 'gitlink');
    assert(!fs.existsSync(path.join(root, 'outside-link')));
    assert(!fs.existsSync(path.join(root, 'submodule')));
    assert.match(permalink(frozen.meta, 'sample.js', 3, 4), /github.com\/example\/repo2\/blob\/[a-f0-9]{40}\/sample.js#L3-L4$/);
    assert.equal(permalink({ ...frozen.meta, repo_identity: 'https://unknown.invalid/repo' }, 'sample.js', 3, 4), null);
    const localRoot = path.join(f.root, 'local');
    fs.mkdirSync(localRoot);
    const local = await captureSnapshot({ task: f.task, baseDir: f.baseDir, repoPath, root: localRoot, local: true });
    assert.notEqual(local.meta.snapshot_id, frozen.meta.snapshot_id);
    assert.equal(fs.readFileSync(path.join(localRoot, 'sample.js'), 'utf8'), 'local change');
    assert.equal(local.meta.commit, undefined);
    assert.equal(permalink(local.meta, 'sample.js', 1, 1), null);
    assert.notEqual(f.metadata(1).generation_id, f.metadata(2).generation_id);
});

function graphDatabase(directory, label, options = {}) {
    const file = path.join(directory, label + '.db');
    function exec(sql) {
        const db = new DatabaseSync(file);
        try { db.exec(sql); } finally { db.close(); }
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
    exec("INSERT INTO nodes VALUES (7, 'same', 'function', 'src/a.js', 1); INSERT INTO edges VALUES (42, 7, 7, 'calls')");
    const selected = f.select({ 'src/a.js': 'function same() {}' });
    const result = readGraph(file, f.snapshot, selected);
    assert.equal(result.symbols[0].end_line, null);
    assert.equal(result.relations[0].analyzer_confidence, null);
    exec("INSERT INTO edges VALUES (43, 7, 99, 'calls')");
    assert.throws(() => readGraph(file, f.snapshot, selected), /órfã/);
    const missing = graphDatabase(f.baseDir, 'incompatible', { missing: true });
    assert.throws(() => readGraph(missing.file, f.snapshot, selected), /edges: kind/);
});

test('graph joins IDs, masks dynamic sinks, orders semantically and excludes non-allowlisted bodies and symbols', (t) => {
    const f = fixture(t, { 'src/a.js': '\nfunction same() {}\n', 'lib/b.js': 'function same() {}', 'secret.js': 'private_symbol' });
    const selected = f.select({ 'src/a.js': 'function same() {}', 'lib/b.js': 'function same() {}' });
    const make = (label, ids) => {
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
    assert.deepEqual([direct.source.file, direct.source.line, direct.target.file, direct.target.line], ['src/a.js', 2, 'lib/b.js', null]);
    assert.equal(graph.relations.find(({ dynamic_kind }) => dynamic_kind === 'eval').target, null);
    assert.equal(graph.relations.length, 3);
    const manifest = f.generate(selected, graph);
    const docs = manifest.artifacts.map(({ localPath }) => fs.readFileSync(path.join(f.directory, localPath), 'utf8'));
    assert(docs.every((doc) => doc.includes(manifest.generation_id) && !doc.includes('private_symbol')));
    assert(docs.some((doc) => doc.includes('Local exato da chamada não informado pelo grafo')));
    assert(docs.every((doc) => !doc.includes('100%') && !doc.includes('callsite_line')));
    const marker = transportMarker({ owner: 'owner', operationId: 'operation', artifactKey: 'key', digest: 'sha',
        snapshotId: 'snap', generationId: manifest.generation_id });
    assert(docs.every((doc) => !doc.includes(marker)));
});
