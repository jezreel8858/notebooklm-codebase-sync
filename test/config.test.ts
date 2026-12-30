import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { loadPipelineConfig } from '../src/infrastructure/config/config.ts';
import { parseCliArgs } from '../src/presentation/cli/arguments.ts';
import { projectRoot } from '../src/shared/project-root.ts';

function config() {
    return {
        defaults: { enableCodegraph: false, enableRepomix: false, enableUpload: false },
        profiles: {},
        groups: [{ id: 'fixture', repos: [{ name: 'sample', url: 'https://example.invalid/team/sample.git' }] }],
    };
}

function configurationDirectory(t: TestContext): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'config-compat-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ type: 'module' }));
    return directory;
}

function writeSource(directory: string, name: string, source: string): string {
    const file = path.join(directory, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
    return file;
}

test('sourceEncoding validates the codec and inherits repository, group and default settings', async (t) => {
    const directory = configurationDirectory(t);
    const settings = {
        ...config(),
        defaults: { ...config().defaults, sourceEncoding: 'ISO-8859-1' },
        groups: [
            { id: 'legacy', repos: ['https://example.invalid/legacy.git'] },
            {
                id: 'mixed',
                sourceEncoding: 'windows-1252',
                repos: [
                    'https://example.invalid/group.git',
                    { url: 'https://example.invalid/override.git', sourceEncoding: 'auto' },
                    { url: 'https://example.invalid/ejb.git', sourceEncoding: 'auto: iso-8859-1' },
                ],
            },
        ],
    };
    const file = writeSource(directory, 'encodings.json', JSON.stringify(settings));
    const { tasks } = await loadPipelineConfig(file);
    assert.deepEqual(
        tasks.map((task) => task.sourceEncoding),
        ['iso-8859-1', 'windows-1252', 'auto', 'auto:iso-8859-1'],
    );
    for (const sourceEncoding of [
        'invalid-codec',
        'hex',
        'base64',
        '',
        42,
        'auto: ',
        'auto::iso-8859-1',
        'auto:auto',
        'auto:auto:utf-8',
        'auto:invalid-codec',
        'auto: hex',
        'auto:binary',
        'auto:base64',
        'auto:base64url',
    ]) {
        fs.writeFileSync(file, JSON.stringify({ ...settings, defaults: { ...settings.defaults, sourceEncoding } }));
        await assert.rejects(loadPipelineConfig(file), /sourceEncoding/);
    }
});

test('configuration formats preserve the same resolved task under an ESM package', async (t) => {
    const directory = configurationDirectory(t);
    const expected = config();
    const serialized = JSON.stringify(expected);
    const typeModule = pathToFileURL(path.join(projectRoot, 'pipeline.types.ts')).href;
    const formats = [
        ['config.json', serialized],
        ['config.ts', `import { defineConfig } from '${typeModule}'; export default defineConfig(${serialized});`],
        ['esm.js', `export default ${serialized};`],
        [
            'esm-comment.js',
            `// Previously: module.exports = config; exports.default = config;\nexport default ${serialized};`,
        ],
        [
            'esm-string.js',
            `const example = 'module.exports = config; exports.default = config;';\nexport default ${serialized};`,
        ],
        ['commonjs.js', `module.exports = ${serialized};`],
        ['commonjs-default.js', `exports.default = ${serialized};`],
        [
            'factory.js',
            `module.exports = async (env) => { if (!env.PATH) throw new Error('Environment missing'); return ${serialized}; };`,
        ],
    ] as const;
    const tasks = [];
    for (const [name, source] of formats) {
        const file = path.join(directory, name);
        fs.writeFileSync(file, source);
        const result = await loadPipelineConfig(file);
        assert.equal(result.tasks.length, 1);
        assert.partialDeepStrictEqual(result.tasks[0], { packaging: 'hybrid', graphFormat: 'compact' });
        tasks.push(result.tasks);
    }
    for (const task of tasks) assert.deepEqual(task, tasks[0]);
});

test('CommonJS configuration helpers retain native cache, cycles and package loading', async (t) => {
    const directory = configurationDirectory(t);
    const expected = config();
    const counter = path.join(directory, 'helpers-loaded');
    writeSource(
        directory,
        'node_modules/native-package/package.json',
        JSON.stringify({ type: 'module', main: 'index.js' }),
    );
    writeSource(
        directory,
        'node_modules/native-package/index.js',
        `if (typeof module !== 'undefined') throw new Error('Package loader changed');`,
    );
    writeSource(
        directory,
        'helpers/groups.js',
        `
        const assert = require('node:assert/strict');
        require('node:fs').appendFileSync(${JSON.stringify(counter)}, 'groups\\n');
        assert.equal(require('../config.js').phase, 'loading');
        exports.phase = 'loading';
        const repos = require('./repos.js');
        module.exports = [{ id: 'fixture', repos }];
    `,
    );
    writeSource(
        directory,
        'helpers/repos.js',
        `
        const assert = require('node:assert/strict');
        require('node:fs').appendFileSync(${JSON.stringify(counter)}, 'repos\\n');
        assert.equal(require('./groups.js').phase, 'loading');
        module.exports = ${JSON.stringify(expected.groups[0]?.repos)};
    `,
    );
    const file = writeSource(
        directory,
        'config.js',
        `
        const assert = require('node:assert/strict');
        require('native-package');
        exports.phase = 'loading';
        const groups = require('./helpers/groups.js');
        assert.strictEqual(groups, require('./helpers/groups.js'));
        assert.strictEqual(groups, require.cache[require.resolve('./helpers/groups.js')].exports);
        assert.equal(__dirname, ${JSON.stringify(directory)});
        assert.equal(__filename, ${JSON.stringify(path.join(directory, 'config.js'))});
        module.exports = { ...${JSON.stringify(expected)}, groups };
    `,
    );
    const result = await loadPipelineConfig(file);
    assert.equal(result.tasks[0]?.repoSlug, 'sample');
    assert.equal(fs.readFileSync(counter, 'utf8'), 'groups\nrepos\n');
});

test('relative dynamic imports and top-level await work throughout asynchronous configuration factories', async (t) => {
    for (const kind of ['commonjs', 'esm', 'typescript'] as const) {
        await t.test(kind, async (t) => {
            const directory = configurationDirectory(t);
            const expected = config();
            writeSource(directory, 'groups.js', `module.exports = ${JSON.stringify(expected.groups)};`);
            writeSource(
                directory,
                'settings.js',
                `await Promise.resolve(); export default ${JSON.stringify(expected.defaults)};`,
            );
            const factory = `async (env) => {
                if (!env.PATH) throw new Error('Environment missing');
                await Promise.resolve();
                const { default: groups } = await import('./groups.js');
                const { default: defaults } = await import('./settings.js');
                return { ...${JSON.stringify(expected)}, defaults, groups };
            }`;
            const source =
                kind === 'commonjs'
                    ? `module.exports = ${factory};`
                    : `await Promise.resolve(); export default ${factory};`;
            const file = writeSource(directory, kind === 'typescript' ? 'config.ts' : 'config.js', source);
            const result = await loadPipelineConfig(file);
            assert.equal(result.tasks[0]?.repoSlug, 'sample');
            assert.equal(result.tasks[0]?.enableUpload, false);
        });
    }
});

test('configuration errors propagate without evaluating the module or factory twice', async (t) => {
    for (const kind of ['commonjs', 'esm', 'commonjs-factory', 'esm-factory'] as const) {
        await t.test(kind, async (t) => {
            const directory = configurationDirectory(t);
            const counter = path.join(directory, 'executions');
            const esm = kind.startsWith('esm');
            const imports = esm
                ? `import { appendFileSync } from 'node:fs';`
                : `const { appendFileSync } = require('node:fs');`;
            const failure = `appendFileSync(${JSON.stringify(counter)}, 'executed\\n'); throw new SyntaxError('configuration runtime failure');`;
            const source = kind.endsWith('factory')
                ? `${imports} ${esm ? 'export default' : 'module.exports ='} async () => { await Promise.resolve(); ${failure} };`
                : `${imports} ${failure} ${esm ? 'export default' : 'module.exports ='} ${JSON.stringify(config())};`;
            const file = writeSource(directory, 'config.js', source);
            await assert.rejects(loadPipelineConfig(file), (error: unknown) => {
                assert(error instanceof SyntaxError);
                assert.equal(error.message, 'configuration runtime failure');
                return true;
            });
            assert.equal(fs.readFileSync(counter, 'utf8'), 'executed\n');
        });
    }
});

test('configuration compatibility hooks are removed after successful and rejected async factories', async (t) => {
    for (const fail of [false, true]) {
        await t.test(fail ? 'rejected factory' : 'successful factory', async (t) => {
            const directory = configurationDirectory(t);
            const probeFile = writeSource(directory, 'probe.cjs', `module.exports = () => import('./later.js');`);
            writeSource(
                directory,
                'later.js',
                `module.exports = 'A later import must use the native ESM package format';`,
            );
            const file = writeSource(
                directory,
                'config.js',
                `
                require('./probe.cjs');
                module.exports = async () => {
                    await Promise.resolve();
                    ${fail ? "throw new Error('factory rejected');" : `return ${JSON.stringify(config())};`}
                };
            `,
            );
            if (fail) await assert.rejects(loadPipelineConfig(file), /factory rejected/);
            else assert.equal((await loadPipelineConfig(file)).tasks.length, 1);
            const probe: unknown = createRequire(file).cache[probeFile]?.exports;
            assert.equal(typeof probe, 'function');
            if (typeof probe !== 'function') assert.fail('Missing cached compatibility probe');
            const result: unknown = probe();
            assert(result instanceof Promise);
            await assert.rejects(result, /module is not defined/);
        });
    }
});

test('configuration validation rejects malformed external values before expansion', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'config-invalid-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'config.json');
    for (const [field, value, diagnostic] of [
        ['runtime', { binaries: { git: 42 } }, /runtime.binaries.git/],
        ['profiles', { broken: { repomix: 42 } }, /profiles.broken.repomix/],
        ['groups', [{ id: 'fixture', repos: 42 }], /repos deve ser uma lista/],
    ] as const) {
        fs.writeFileSync(file, JSON.stringify({ ...config(), [field]: value }));
        await assert.rejects(loadPipelineConfig(file), diagnostic);
    }
});

test('compact generation ignores upload capacity only for local runs', async (t) => {
    const cfg = config();
    const file = writeSource(
        configurationDirectory(t),
        'local.json',
        JSON.stringify({
            ...cfg,
            defaults: { ...cfg.defaults, enableUpload: true },
            groups: [{ ...cfg.groups[0], graphFormat: 'compact', notebookSourceLimit: 0 }],
        }),
    );
    const { tasks } = await loadPipelineConfig(file, { skipUpload: true });
    assert.partialDeepStrictEqual(tasks[0], { graphFormat: 'compact', enableUpload: false, notebookSourceLimit: 50 });
    await assert.rejects(loadPipelineConfig(file), /notebookSourceLimit/);
});

test('explicit packaging and graphFormat at each scope match the defaults', async (t) => {
    const directory = configurationDirectory(t);
    const source = {
        ...config(),
        defaults: { ...config().defaults, packaging: 'hybrid', graphFormat: 'compact' },
        groups: [
            { id: 'inherited', repos: ['https://example.invalid/one.git'] },
            {
                id: 'override',
                packaging: 'hybrid',
                graphFormat: 'compact',
                repos: [
                    'https://example.invalid/two.git',
                    { url: 'https://example.invalid/three.git', packaging: 'hybrid', graphFormat: 'compact' },
                ],
            },
        ],
    };
    const { tasks } = await loadPipelineConfig(writeSource(directory, 'config.json', JSON.stringify(source)));
    assert.equal(tasks.length, 3);
    for (const task of tasks) assert.partialDeepStrictEqual(task, { packaging: 'hybrid', graphFormat: 'compact' });
});

test('packaging and graphFormat reject invalid values at every scope before applying overrides', async (t) => {
    const directory = configurationDirectory(t);
    for (const [field, value, diagnostic] of [
        ['defaults', { graphFormat: null }, /defaults\.graphFormat/],
        ['defaults', { graphFormat: 'expanded' }, /defaults\.graphFormat.*compact/],
        ['defaults', { packaging: 'consolidated' }, /defaults\.packaging.*hybrid/],
        ['groups', [{ packaging: 'bad', repos: [{ packaging: 'hybrid' }] }], /groups\[0\]\.packaging/],
        ['groups', [{ repos: [{ packaging: false }] }], /groups\[0\]\.repos\.packaging/],
        ['groups', [{ graphFormat: 'bad', repos: [{ graphFormat: 'compact' }] }], /groups\[0\]\.graphFormat/],
        ['groups', [{ repos: [{ graphFormat: false }] }], /groups\[0\]\.repos\.graphFormat/],
    ] as const) {
        const file = writeSource(directory, 'config.json', JSON.stringify({ ...config(), [field]: value }));
        await assert.rejects(loadPipelineConfig(file), diagnostic);
    }
});

test('local packaging accepts only hybrid and still requires a local run', () => {
    const args = ['--skip-upload', '--local-packaging'];
    assert.equal(parseCliArgs([...args, 'hybrid']).localPackaging, 'hybrid');
    assert.throws(() => parseCliArgs([...args, 'consolidated']), /--local-packaging hybrid/);
    assert.throws(() => parseCliArgs([...args, 'hybrid', '--local-packaging', 'hybrid']), /uma única vez/);
    assert.throws(() => parseCliArgs(['--local-packaging', 'hybrid']), /--skip-upload/);
});

test('notebook configuration interpolates the default and preserves group and repository overrides', async (t) => {
    const directory = configurationDirectory(t);
    const previous = process.env.NOTEBOOK_ID;
    process.env.NOTEBOOK_ID = 'env-notebook';
    t.after(() => {
        if (previous === undefined) delete process.env.NOTEBOOK_ID;
        else process.env.NOTEBOOK_ID = previous;
    });
    const source = {
        defaults: { enableCodegraph: false, enableRepomix: false, enableUpload: true, notebookId: '${NOTEBOOK_ID}' },
        profiles: {},
        groups: [
            { id: 'default', repos: [{ name: 'one', url: 'https://example.invalid/one.git' }] },
            {
                id: 'override',
                notebookId: 'group-notebook',
                repos: [
                    { name: 'two', url: 'https://example.invalid/two.git' },
                    { name: 'three', url: 'https://example.invalid/three.git', notebookId: 'repo-notebook' },
                ],
            },
        ],
    };
    const file = writeSource(directory, 'config.ts', `export default ${JSON.stringify(source)};`);
    const { tasks } = await loadPipelineConfig(file);
    assert.deepEqual(
        tasks.map(({ notebookId }) => notebookId),
        ['env-notebook', 'group-notebook', 'repo-notebook'],
    );
    const invalid = writeSource(
        directory,
        'invalid.ts',
        `export default ${JSON.stringify({ ...source, defaults: { ...source.defaults, notebookId: '--json' } })};`,
    );
    await assert.rejects(loadPipelineConfig(invalid), /notebookId.*válido/);
});

test('publication target scopes allTasks before identity, keeping filters independent from query mode', async (t) => {
    const baseline = '11111111-2222-4333-8444-555555555555',
        experimental = '22222222-2222-4333-8444-555555555555';
    const previous = process.env;
    process.env = {
        ...previous,
        NOTEBOOK_ID: baseline,
        NOTEBOOK_INTELLIGENT_ID: experimental,
        NOTEBOOK_INTELLIGENT_PACKAGING: 'hybrid',
        CONSULT_ALLOWED_NOTEBOOK_IDS: experimental,
        NOTEBOOK_QUERY_MODE: 'intelligent',
    };
    t.after(() => {
        process.env = previous;
    });
    const cfg = config();
    const file = writeSource(
        configurationDirectory(t),
        'config.json',
        JSON.stringify({
            ...cfg,
            defaults: { ...cfg.defaults, notebookId: baseline },
            groups: [
                ...cfg.groups,
                { id: 'extra', repos: [{ name: 'other', url: 'https://example.invalid/other.git' }] },
                {
                    id: 'legacy',
                    notebookId: 'legacy',
                    repos: [{ name: 'third', url: 'https://example.invalid/third.git' }],
                },
            ],
        }),
    );
    const ordinary = await loadPipelineConfig(file);
    assert.equal(ordinary.allTasks.length, 3);
    const base = await loadPipelineConfig(file, { publicationTarget: 'baseline' });
    const experiment = await loadPipelineConfig(file, {
        publicationTarget: 'intelligent',
        onlyGroups: ['fixture'],
        onlyRepos: ['sample'],
        skipUpload: true,
    });
    assert.equal(experiment.tasks.length, 1);
    assert.equal(experiment.allTasks.length, 2);
    assert(experiment.allTasks.every((x) => x.notebookId === experimental && !x.enableUpload));
    assert.equal(base.allTasks[0]?.stateKey, ordinary.allTasks[0]?.stateKey);
    assert.notEqual(base.allTasks[0]?.stateKey, experiment.tasks[0]?.stateKey);
    assert.equal(base.allTasks[0]?.localDirName, experiment.tasks[0]?.localDirName);
    for (const run of [ordinary, base, experiment]) {
        assert(run.allTasks.every((task) => task.packaging === 'hybrid' && task.graphFormat === 'compact'));
    }
    process.env.NOTEBOOK_INTELLIGENT_PACKAGING = 'consolidated';
    await assert.rejects(loadPipelineConfig(file, { publicationTarget: 'intelligent' }), /PACKAGING.*hybrid/);
});
