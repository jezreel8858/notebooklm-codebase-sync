import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readManifest } from '../src/application/generation/artifacts.ts';
import { loadPipelineConfig } from '../src/infrastructure/config/config.ts';
import { resolvePipelineExecutable } from '../src/infrastructure/runtime/runtime.ts';
import { hashIdentity, sha256 } from '../src/shared/identity.ts';
import { isRecord } from '../src/shared/validation.ts';
import type { PipelineConfig } from '../pipeline.types.ts';
import profile from '../configs/repomix-front-angular.config.json' with { type: 'json' };

const project = path.resolve(import.meta.dirname, '..');

function run(file: string, args: string[]) {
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
    const git = (cwd: string, ...args: string[]) => run('git', ['-C', cwd, ...args]).trim();
    git(host, 'init', '-b', 'develop');
    fs.copyFileSync(path.join(project, '.gitignore'), path.join(host, '.gitignore'));
    assert.equal(
        git(host, 'check-ignore', '--', 'repos/.artifacts/probe/snapshot/src/keep.ts'),
        'repos/.artifacts/probe/snapshot/src/keep.ts',
    );

    git(target, 'init', '-b', 'develop');
    git(target, 'config', 'core.autocrlf', 'false');
    const ignored = {
        'src/gitignored.ts': 'excludedByGitignore',
        'src/nested/gitignored.ts': 'excludedByNestedGitignore',
        'src/nested/repomix.ts': 'excludedByRepomixignore',
        'src/nested/dot.ts': 'excludedByDotIgnore',
        'src/custom.ts': 'excludedByCustomPattern',
        'src/Ação.ts': 'excludedByUtf8Gitignore',
        'src/nested/Café.ts': 'excludedByUtf8Repomixignore',
        'src/nested/Serviço.ts': 'excludedByUtf8DotIgnore',
    };
    const keep = '\n\nexport const keep = true;\n// Ação\n';
    const legacy = Buffer.from('// mês', 'latin1');
    const files = {
        '.gitignore': '/src/gitignored.ts\n/src/Ação.ts\n',
        'src/nested/.gitignore': 'gitignored.ts\n',
        'src/nested/.repomixignore': 'repomix.ts\nCafé.ts\n',
        'src/nested/.ignore': 'dot.ts\nServiço.ts\n',
        'src/keep.ts': keep,
        'src/legacy.ts': legacy,
        ...Object.fromEntries(
            Object.entries(ignored).map(([name, symbol]) => [name, `export const ${symbol} = true;\n`]),
        ),
    };
    for (const [name, contents] of Object.entries(files)) {
        const file = path.join(target, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, contents);
    }
    git(target, 'add', '-f', '--', '.');
    git(target, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture');

    const profilePath = path.join(directory, 'angular.json');
    fs.writeFileSync(
        profilePath,
        JSON.stringify({
            ...profile,
            ignore: { ...profile.ignore, customPatterns: [...profile.ignore.customPatterns, 'src/custom.ts'] },
        }),
    );
    const config: PipelineConfig<'angular'> = {
        baseDir: host,
        defaults: {
            profile: 'angular',
            enableCodegraph: false,
            enableUpload: false,
            sourceEncoding: 'auto: iso-8859-1',
        },
        profiles: { angular: { repomix: profilePath } },
        groups: [{ id: 'fixtures', repos: [{ name: 'sample', url: target, branch: 'develop' }] }],
    };
    const configPath = path.join(directory, 'pipeline.json');
    const writeConfig = () => fs.writeFileSync(configPath, JSON.stringify(config));
    writeConfig();
    const {
        tasks: [task],
    } = await loadPipelineConfig(configPath);
    assert(task);
    const territory = path.join(host, 'repos', '.artifacts', hashIdentity(task.stateKey).slice(0, 16));
    const pipeline = (...args: string[]) =>
        run(process.execPath, [
            path.join(project, 'pipeline.ts'),
            '--config',
            configPath,
            '--env',
            path.join(directory, 'unused.env'),
            ...args,
        ]);
    const inspect = (type: 'git' | 'local', firstRun = false) => {
        const generations = fs.readdirSync(territory).map((name) => path.join(territory, name));
        assert.equal(generations.length, firstRun ? 1 : 2);
        const artifactDir = generations.find((candidate) => readManifest(candidate).snapshot_type === type);
        assert(artifactDir);
        const manifest = readManifest(artifactDir);
        assert(isRecord(manifest.tools) && typeof manifest.tools.repomix === 'string');
        assert.match(manifest.tools.repomix, /\b1\.19\.0\b/);
        assert.equal(manifest.coverage_mode, 'code_only');
        const inventory = manifest.inventory;
        assert(Array.isArray(inventory) && inventory.every(isRecord));
        const included = inventory.filter(({ inclusion }) => inclusion === 'included');
        assert.deepEqual(
            included
                .filter(({ path: name }) => typeof name === 'string' && name.endsWith('.ts'))
                .map(({ path: name }) => name),
            ['src/keep.ts', 'src/legacy.ts'],
        );
        const legacyEntry = included.find((entry) => entry.path === 'src/legacy.ts');
        assert.equal(legacyEntry?.encoding, 'iso-8859-1');
        assert.equal(legacyEntry?.raw_sha256, sha256(legacy));
        assert(isRecord(manifest.coverage) && isRecord(manifest.coverage.code));
        assert.equal(manifest.coverage.code.included, included.length);
        for (const name of Object.keys(ignored)) {
            assert.equal(inventory.find((entry) => entry.path === name)?.reason, 'not_exported_by_repomix');
        }
        assert(inventory.every(({ path: name }) => typeof name === 'string' && !name.split('/').includes('.git')));
        assert.equal(manifest.artifact_schema_version, 2);
        assert.deepEqual(
            manifest.artifacts.map(({ displayTitle, sections }) => [displayTitle, sections]),
            [
                ['sample-code.md', ['codigo']],
                ['sample-context.md', ['integracoes', 'indice']],
            ],
        );
        assert.deepEqual(fs.readdirSync(artifactDir).sort(), ['manifest.json', 'sample-code.md', 'sample-context.md']);
        const code = fs.readFileSync(path.join(artifactDir, 'sample-code.md'), 'utf8');
        const context = fs.readFileSync(path.join(artifactDir, 'sample-context.md'), 'utf8');
        const [, index] = context.split('\n## Índice\n');
        assert(code && index);
        const evidence = manifest.evidence;
        assert(Array.isArray(evidence) && evidence.every(isRecord));
        assert.doesNotMatch(code, /Nenhum corpo de arquivo autorizado pelo Repomix/);
        for (const document of [code, context]) {
            assert.doesNotMatch(document, /excludedBy|Arquivo: "(?:.*\/)?\.git(?:\/|")/);
        }
        for (const name of Object.keys(ignored)) {
            assert(!code.includes(name));
            assert(index.includes(name));
            assert(!evidence.some((entry) => entry.path === name));
        }
        const file = included.find((entry) => entry.path === 'src/keep.ts');
        assert(file);
        return { manifest, file, code };
    };

    assert.match(pipeline(), /LOCAL_OK/);
    const tracked = inspect('git', true);
    assert.equal(tracked.manifest.commit, git(target, 'rev-parse', 'HEAD'));
    assert.equal(tracked.manifest.tree, git(target, 'rev-parse', 'HEAD^{tree}'));
    assert.equal(tracked.file.raw_sha256, sha256(keep));
    assert.equal(tracked.file.encoding, 'utf-8');
    assert.match(tracked.code, /L000004 \| \/\/ Ação/);
    assert.match(tracked.code, /L000001 \| \/\/ mês/);
    assert.deepEqual(fs.readFileSync(path.join(target, 'src', 'legacy.ts')), legacy);
    assert.match(tracked.code, /L000001 \| \nL000002 \| \nL000003 \| export const keep = true;/);

    await t.test('--skip-git uses the existing local copy with no configured Git executable', () => {
        const localCopy = path.join(host, 'repos', task.localDirName);
        const localKeep = '\n\nexport const keep = false;\n';
        fs.writeFileSync(path.join(localCopy, 'src', 'keep.ts'), localKeep);
        config.defaults = { ...config.defaults, sourceEncoding: 'ISO-8859-1' };
        config.runtime = { binaries: { git: path.join(directory, 'missing-git') } };
        writeConfig();
        assert.match(pipeline('--skip-git'), /LOCAL_OK/);
        const local = inspect('local');
        assert.equal(local.manifest.commit, undefined);
        assert.equal(local.manifest.tree, undefined);
        assert(isRecord(local.manifest.tools));
        assert.equal(local.manifest.tools.git, undefined);
        assert.equal(local.file.raw_sha256, sha256(localKeep));
        assert.match(local.code, /L000003 \| export const keep = false;/);
        assert.doesNotMatch(local.code, /Permalink:|commit:/);
    });
});
