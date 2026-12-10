'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { readManifest } = require('../src/_lib_artifacts');
const { hashIdentity, loadPipelineConfig } = require('../src/_lib_config');
const { resolvePipelineExecutable } = require('../src/_lib_runtime');
const { sha256 } = require('../src/_lib_snapshot');

const project = path.resolve(__dirname, '..');

function run(file, args) {
    const result = spawnSync(file, args, { encoding: 'utf8', timeout: 90_000, windowsHide: true });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
}

test('real Repomix preserves target ignores under an ignored host directory', async (t) => {
    assert(resolvePipelineExecutable('repomix', 'repomix', project), 'Repomix is required for this integration test');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'repomix integration '));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const host = path.join(directory, 'publisher');
    const target = path.join(directory, 'target');
    fs.mkdirSync(host);
    fs.mkdirSync(target);
    const git = (cwd, ...args) => run('git', ['-C', cwd, ...args]).trim();
    git(host, 'init', '-b', 'develop');
    fs.copyFileSync(path.join(project, '.gitignore'), path.join(host, '.gitignore'));
    assert.equal(git(host, 'check-ignore', '--', 'repos/.artifacts/probe/snapshot/src/keep.ts'),
        'repos/.artifacts/probe/snapshot/src/keep.ts');

    git(target, 'init', '-b', 'develop');
    git(target, 'config', 'core.autocrlf', 'false');
    const ignored = {
        'src/gitignored.ts': 'excludedByGitignore',
        'src/nested/gitignored.ts': 'excludedByNestedGitignore',
        'src/nested/repomix.ts': 'excludedByRepomixignore',
        'src/nested/dot.ts': 'excludedByDotIgnore',
        'src/custom.ts': 'excludedByCustomPattern',
    };
    const keep = '\n\nexport const keep = true;\n';
    const files = {
        '.gitignore': '/src/gitignored.ts\n',
        'src/nested/.gitignore': 'gitignored.ts\n',
        'src/nested/.repomixignore': 'repomix.ts\n',
        'src/nested/.ignore': 'dot.ts\n',
        'src/keep.ts': keep,
        ...Object.fromEntries(Object.entries(ignored).map(([name, symbol]) => [name, `export const ${symbol} = true;\n`])),
    };
    for (const [name, contents] of Object.entries(files)) {
        const file = path.join(target, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, contents);
    }
    git(target, 'add', '-f', '--', '.');
    git(target, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture');

    const profile = require('../configs/repomix-front-angular.config.json');
    const profilePath = path.join(directory, 'angular.json');
    fs.writeFileSync(profilePath, JSON.stringify({
        ...profile, ignore: { ...profile.ignore, customPatterns: [...profile.ignore.customPatterns, 'src/custom.ts'] },
    }));
    const config = {
        baseDir: host,
        defaults: { profile: 'angular', enableCodegraph: false, enableUpload: false },
        profiles: { angular: { repomix: profilePath } },
        groups: [{ id: 'fixtures', repos: [{ name: 'sample', url: target, branch: 'develop' }] }],
    };
    const configPath = path.join(directory, 'pipeline.json');
    const writeConfig = () => fs.writeFileSync(configPath, JSON.stringify(config));
    writeConfig();
    const { tasks: [task] } = await loadPipelineConfig(configPath);
    const territory = path.join(host, 'repos', '.artifacts', hashIdentity(task.stateKey).slice(0, 16));
    const pipeline = (...args) => run(process.execPath, [
        path.join(project, 'pipeline.js'), '--config', configPath, '--env', path.join(directory, 'unused.env'), ...args,
    ]);
    const inspect = (type, firstRun = false) => {
        const generations = fs.readdirSync(territory).map((name) => path.join(territory, name));
        assert.equal(generations.length, firstRun ? 1 : 2);
        const artifactDir = generations.find((candidate) => readManifest(candidate).snapshot_type === type);
        assert(artifactDir);
        const manifest = readManifest(artifactDir);
        assert.match(manifest.tools.repomix, /\b1\.19\.0\b/);
        assert.equal(manifest.coverage_mode, 'code_only');
        const included = manifest.inventory.filter(({ inclusion }) => inclusion === 'included');
        assert.deepEqual(included.filter(({ path: name }) => name.endsWith('.ts')).map(({ path: name }) => name), ['src/keep.ts']);
        assert.equal(manifest.coverage.code.included, included.length);
        for (const name of Object.keys(ignored)) {
            assert.equal(manifest.inventory.find((entry) => entry.path === name)?.reason, 'not_exported_by_repomix');
        }
        assert(manifest.inventory.every(({ path: name }) => !name.split('/').includes('.git')));
        assert.equal(manifest.artifact_schema_version, 2);
        assert.deepEqual(manifest.artifacts.map(({ displayTitle, sections }) => [displayTitle, sections]),
            [['sample.md', ['codigo', 'indice']]]);
        assert.deepEqual(fs.readdirSync(artifactDir).sort(), ['manifest.json', 'sample.md']);
        const document = fs.readFileSync(path.join(artifactDir, 'sample.md'), 'utf8');
        const [code, index] = document.split('\n## Índice\n');
        assert(index);
        assert.doesNotMatch(code, /Nenhum corpo de arquivo autorizado pelo Repomix/);
        assert.doesNotMatch(document, /excludedBy|Arquivo: "(?:.*\/)?\.git(?:\/|")/);
        for (const name of Object.keys(ignored)) {
            assert(!code.includes(name));
            assert(index.includes(name));
            assert(!manifest.evidence.some((entry) => entry.path === name));
        }
        return { manifest, file: included.find((entry) => entry.path === 'src/keep.ts'), code };
    };

    assert.match(pipeline(), /LOCAL_OK/);
    const tracked = inspect('git', true);
    assert.equal(tracked.manifest.commit, git(target, 'rev-parse', 'HEAD'));
    assert.equal(tracked.manifest.tree, git(target, 'rev-parse', 'HEAD^{tree}'));
    assert.equal(tracked.file.raw_sha256, sha256(keep));
    assert.match(tracked.code, /L000001 \| \nL000002 \| \nL000003 \| export const keep = true;/);

    await t.test('--skip-git uses the existing local copy with no configured Git executable', () => {
        const localCopy = path.join(host, 'repos', task.localDirName);
        const localKeep = '\n\nexport const keep = false;\n';
        fs.writeFileSync(path.join(localCopy, 'src', 'keep.ts'), localKeep);
        config.runtime = { binaries: { git: path.join(directory, 'missing-git') } };
        writeConfig();
        assert.match(pipeline('--skip-git'), /LOCAL_OK/);
        const local = inspect('local');
        assert.equal(local.manifest.commit, undefined);
        assert.equal(local.manifest.tree, undefined);
        assert.equal(local.manifest.tools.git, undefined);
        assert.equal(local.file.raw_sha256, sha256(localKeep));
        assert.match(local.code, /L000003 \| export const keep = false;/);
        assert.doesNotMatch(local.code, /Permalink:|commit:/);
    });
});
