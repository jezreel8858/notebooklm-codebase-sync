import { withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import {
    listLocalCatalogs,
    localCatalog,
    pinLocalCatalog,
    releaseLocalCatalog,
} from '../src/application/local/catalog.ts';
import { parseCliArgs } from '../src/presentation/cli/arguments.ts';
import { writeLauncher } from './helpers/local-pipeline.ts';
import { sourceCatalog, saveCatalog } from '../tools/consultation-selection.ts';
import { consultationsDirectory, consultationTargetPolicy } from '../tools/consultation-preparation.ts';
import { recommendSources } from '../tools/consultation-discovery.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import type * as SqliteModule from 'node:sqlite';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { loadPipelineConfig } from '../src/infrastructure/config/config.ts';
import { countWords, getSafeLimits } from '../src/domain/limits.ts';
import { validateFileForNotebookLM } from '../src/infrastructure/filesystem/file-limits.ts';
import {
    acquireLock,
    commandEnvironment,
    gitAuthEnvironment,
    resolvePipelineExecutable,
    writeJsonAtomic,
} from '../src/infrastructure/runtime/runtime.ts';
import { readManifest, transportMarker } from '../src/application/generation/artifacts.ts';
import { hashIdentity, sha256 } from '../src/shared/identity.ts';
import { projectRoot as root } from '../src/shared/project-root.ts';
import type { ResolvedTask, ToolName } from '../src/domain/config.ts';
import type { ArtifactManifest, TransportIdentity } from '../src/domain/artifact.ts';
import type { IntegrationCatalog } from '../src/domain/integration.ts';
import type { ProfileConfig, PipelineIntegrationConfig } from '../pipeline.types.ts';
import { required } from './helpers/required.ts';
import { initializeWorkflowDb } from '../tools/workflow-storage.ts';

type AssertModule = typeof assert;
type FsModule = typeof fs;
type PathModule = typeof path;

interface RemoteSource {
    id: string;
    title: string;
    status?: number;
    content?: string;
}

interface RemoteFixture {
    sources: RemoteSource[];
    next: number;
    events: [string, string][];
    failPart?: string | false;
    processingFailure?: string | false;
    failGet?: string;
    failDelete?: boolean;
    badList?: boolean;
    transientListFailures?: number;
    listAttempts?: number;
    expectedNotebookId?: string;
}

interface FixtureSettings {
    integrations?: PipelineIntegrationConfig;
    enableCodegraph?: boolean;
    graphFormat?: 'compact';
    notebookId?: string;
    uploadRetries?: number;
    notebookSourceLimit?: number | string;
    targetSourceWords?: unknown;
    limits?: Partial<Record<'rmMaxBytes' | 'rmMaxWords' | 'dbMaxBytes' | 'dbMaxWords', number | string>>;
    sourcePrefix?: string;
    includeBranchInSourceName?: boolean;
    profile?: string;
}

interface FixtureRepo extends FixtureSettings {
    name: string;
    url: string;
}
interface FixtureGroup extends FixtureSettings {
    id: string;
    repos: [FixtureRepo, ...FixtureRepo[]];
}
interface FixtureConfig {
    baseDir: string;
    defaults: FixtureSettings;
    profiles: Record<string, ProfileConfig> & { springboot: ProfileConfig };
    runtime: { concurrency: number; uploadConcurrency: number; binaries: Partial<Record<ToolName, string>> };
    groups: [FixtureGroup, ...FixtureGroup[]];
}

interface FixtureIntent extends Partial<TransportIdentity> {
    displayTitle?: string;
    sourceId?: string;
    phase?: string;
    uploadedAt?: number;
}

interface FixturePending {
    generationId: string;
    baselineSourceIds: string[];
    legacyOwnedIds: string[];
    intents: Record<string, FixtureIntent>;
    cleanupIds?: string[];
}

interface FixtureState {
    state_version: number;
    status: string;
    generationId: string;
    snapshotId: string;
    notebookId: string;
    fingerprint: string;
    active: Record<string, FixtureIntent>;
    pending?: FixturePending;
    unresolvedUploads?: Record<string, FixtureIntent>;
}

/** Invalid journals are intentional test inputs, separate from the persisted state contract. */
interface RawPendingFixture extends Omit<FixturePending, 'generationId' | 'intents'> {
    generationId?: string;
    intents?: Record<string, FixtureIntent> | [];
}

function fixtureIntents(pending: RawPendingFixture): Record<string, FixtureIntent> {
    const intents = required(pending.intents);
    assert(!Array.isArray(intents));
    return intents;
}

function temporary(t: TestContext): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline tests '));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    return directory;
}

function run(
    file: string,
    args: readonly string[],
    options: Omit<SpawnSyncOptionsWithStringEncoding, 'encoding'> = {},
): SpawnSyncReturns<string> {
    return spawnSync(file, args, { encoding: 'utf8', timeout: 90000, windowsHide: true, ...options });
}

function expectExit(result: SpawnSyncReturns<string>, status: number): void {
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stdout + result.stderr);
}

function writeJson(file: string, value: unknown): void {
    fs.writeFileSync(file, JSON.stringify(value));
}

function expectReadOnlyRemote(before: RemoteFixture, after: RemoteFixture): void {
    const mutations = (remote: RemoteFixture) => remote.events.filter(([action]) => action !== 'get');
    assert.deepEqual({ ...after, events: mutations(after) }, { ...before, events: mutations(before) });
}

function fakeTool(): void {
    const assert: AssertModule = module.require('node:assert/strict');
    const fs: FsModule = module.require('node:fs');
    const path: PathModule = module.require('node:path');
    const args = process.argv.slice(2);
    const tool = args.shift();
    const argument = (index: number): string => {
        const value = args[index];
        assert(value !== undefined);
        return value;
    };
    if (args[0] === '--version') {
        console.log(tool + ' 1.0.0');
        return;
    }
    const recordPhase = (kind: string) => {
        const settingsFile = path.join(__dirname, 'phase-settings.json');
        if (!fs.existsSync(settingsFile)) return;
        const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8')) as {
            projects: number;
            selections: number;
        };
        const eventsFile = path.join(__dirname, 'phase-events.jsonl');
        const events = fs
            .readFileSync(eventsFile, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { kind: string; repo?: string });
        const completed = new Set(
            events.filter((event) => ['git-ready', 'git-failed'].includes(event.kind)).map((event) => event.repo),
        );
        assert.equal(completed.size, settings.projects, 'Extraction/publication started before all Git tasks settled');
        if (kind === 'notebook')
            assert(
                events.filter((event) => event.kind === 'selection-ready').length >= settings.selections,
                'Notebook accessed before local facts were collected',
            );
        fs.appendFileSync(eventsFile, JSON.stringify({ kind, command: args.join(' ') }) + '\n');
    };
    if (tool === 'repomix') {
        recordPhase('selection-start');
        if (process.env.GIT_TOKEN) throw new Error('Git credentials inherited by Repomix');
        if (!fs.lstatSync(path.join(argument(0), '.git')).isDirectory()) throw new Error('Missing Repomix boundary');
        const profile = JSON.parse(fs.readFileSync(argument(args.indexOf('--config') + 1), 'utf8')) as {
            fixtureFiles?: string[];
            ignore?: { customPatterns?: unknown };
            output: { style: string; filePath: string };
            security: { enableSecurityCheck: boolean };
        };
        if (profile.ignore?.customPatterns && !Array.isArray(profile.ignore.customPatterns))
            throw new Error('Invalid ignore');
        if (profile.output.style !== 'json' || !profile.security.enableSecurityCheck)
            throw new Error('Invalid evidence profile');
        const empty = fs.existsSync(path.join(__dirname, 'empty-repomix-selection'));
        fs.writeFileSync(
            profile.output.filePath,
            JSON.stringify({
                files: empty
                    ? {}
                    : Object.fromEntries(
                          (profile.fixtureFiles ?? ['index.js']).map((file) => [
                              file,
                              fs.readFileSync(path.join(argument(0), file), 'utf8').trim(),
                          ]),
                      ),
                directoryStructure: 'index.js\nsecret.js',
            }),
        );
        recordPhase('selection-ready');
        return;
    }
    if (tool === 'codegraph') {
        const { DatabaseSync }: typeof SqliteModule = module.require('node:sqlite');
        const configPath = argument(args.indexOf('--user-config') + 1);
        const snapshot = argument(args.indexOf('build') + 1);
        if (
            path.dirname(configPath) === snapshot ||
            fs.existsSync(path.join(snapshot, '.codegraphrc.json')) ||
            fs.existsSync(path.join(snapshot, '.git'))
        ) {
            throw new Error('Graph config isolation');
        }
        const profile = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { fixture?: boolean };
        if (!profile.fixture) throw new Error('Missing graph profile');
        const db = new DatabaseSync(argument(args.indexOf('--db') + 1));
        db.exec(
            'CREATE TABLE nodes (id, name, kind, file, line); CREATE TABLE edges (id, source_id, target_id, kind);' +
                "INSERT INTO nodes VALUES (1, 'fixture', 'constant', 'index.js', 3);",
        );
        db.close();
        return;
    }

    const stateFile = path.join(__dirname, 'fake-notebook.json');
    recordPhase('notebook');
    // Different notebook scopes can publish concurrently. The simulator uses one shared file,
    // so serialize its entire read/modify/write transaction, including list and get operations.
    const lock = stateFile + '.lock';
    const deadline = Date.now() + 15_000;
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    for (;;) {
        try {
            fs.mkdirSync(lock);
            break;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || Date.now() >= deadline) throw error;
            Atomics.wait(sleeper, 0, 0, 10);
        }
    }
    try {
        const remote = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as RemoteFixture;
        const write = () => fs.writeFileSync(stateFile, JSON.stringify(remote));
        const command = args[1];
        if (remote.expectedNotebookId !== undefined) {
            if (command === 'list') {
                assert.deepEqual(args, ['source', 'list', remote.expectedNotebookId, '--json']);
            } else if (command === 'add') {
                assert.equal(args[2], remote.expectedNotebookId);
            } else if (command === 'rename') {
                assert.equal(args[args.indexOf('--notebook') + 1], remote.expectedNotebookId);
            }
        }
        if (command === 'list') {
            if (remote.transientListFailures !== undefined) {
                remote.listAttempts = (remote.listAttempts ?? 0) + 1;
                if (remote.transientListFailures > 0) {
                    remote.transientListFailures--;
                    write();
                    console.log(JSON.stringify({ status: 'error', error: 'API error (code 8): RESOURCE_EXHAUSTED' }));
                    process.exitCode = 1;
                    return;
                }
                write();
            }
            console.log(JSON.stringify(remote.badList ? {} : remote.sources));
        } else if (command === 'add') {
            if (process.env.GIT_TOKEN || process.env.NLM_TEST_TOKEN !== 'nlm-fixture') {
                throw new Error('Invalid child environment');
            }
            if (args.includes('--wait') || args.includes('--title') || !args.includes('--json'))
                throw new Error('Invalid add');
            const file = argument(args.indexOf('--file') + 1);
            const title = path.basename(file);
            remote.events.push(['add', title]);
            const failed = remote.failPart === title;
            const processingFailed = remote.processingFailure === title;
            const source = {
                id: String(remote.next++),
                title: title.replace(/\.md$/, ''),
                status: processingFailed ? 3 : 2,
                content: processingFailed ? '' : fs.readFileSync(file, 'utf8'),
            };
            remote.sources.push(source);
            write();
            if (failed) process.exitCode = 1;
            else console.log(JSON.stringify({ source_type: 'file', source_id: source.id, title: source.title }));
        } else if (command === 'rename') {
            const source = remote.sources.find(({ id }) => id === args[2]);
            assert(source);
            remote.events.push(['rename', source.id]);
            source.title = argument(3);
            write();
        } else if (command === 'get') {
            remote.events.push(['get', argument(2)]);
            write();
            if (remote.failGet === args[2]) process.exitCode = 1;
            else {
                const source = remote.sources.find(({ id }) => id === args[2]);
                console.log(
                    JSON.stringify({
                        ...source,
                        title: source?.title ?? '',
                        content: source?.content ?? '',
                        source_type: source ? 'Markdown' : '',
                        char_count: source?.content?.length ?? 0,
                    }),
                );
            }
        } else if (command === 'delete') {
            const id = argument(2);
            remote.events.push(['delete', id]);
            if (remote.failDelete) process.exitCode = 1;
            else remote.sources = remote.sources.filter((source) => source.id !== id);
            write();
        } else {
            throw new Error('Unknown mock command');
        }
    } finally {
        fs.rmdirSync(lock);
    }
}

function launcher(dir: string, tool: string): string {
    const script = path.join(dir, 'fake tool.cjs');
    fs.writeFileSync(script, '(' + fakeTool.toString() + ')();');
    return writeLauncher(dir, tool + ' launcher', script, tool);
}

test('setup installs missing tools locally, preserves configuration and makes login explicit', (t) => {
    const directory = temporary(t);
    for (const name of [
        'setup.js',
        'setup.ts',
        'package.json',
        '.env.example',
        'pipeline.config.example.ts',
        'pipeline.types.ts',
        'src',
    ]) {
        fs.cpSync(path.join(root, name), path.join(directory, name), { recursive: true });
    }
    const bin = path.join(directory, 'path');
    const eventsFile = path.join(directory, 'setup-events');
    const script = path.join(directory, 'setup fixture.cjs');
    fs.mkdirSync(bin);
    function setupTool(): void {
        const assert: AssertModule = module.require('node:assert/strict');
        const fs: FsModule = module.require('node:fs');
        const path: PathModule = module.require('node:path');
        const [tool, ...args] = process.argv.slice(2);
        assert(tool);
        const record = (event: string) => fs.appendFileSync(path.join(__dirname, 'setup-events'), event + '\n');
        if (tool === 'npm' || tool === 'uv') {
            assert.notEqual(process.env.GIT_TOKEN, 'fixture-only');
            const prefix = args[args.indexOf('--prefix') + 1];
            if (tool === 'npm') assert(prefix);
            const destination =
                tool === 'npm' ? path.join(prefix ?? '', 'node_modules', '.bin') : process.env.UV_TOOL_BIN_DIR;
            const name = tool === 'uv' ? 'nlm' : path.basename(prefix ?? '');
            record(name);
            assert(destination);
            fs.mkdirSync(destination, { recursive: true });
            const suffix = process.platform === 'win32' ? '.cmd' : '';
            fs.copyFileSync(
                path.join(__dirname, 'path', 'good-' + name + suffix),
                path.join(destination, name + suffix),
            );
        } else if (tool.startsWith('good-')) {
            if (args.includes('login')) record('login');
            else console.log('fixture version graph.db --json --file --db --user-config --notebook --confirm');
        } else {
            process.exitCode = 1;
        }
    }
    fs.writeFileSync(script, '(' + setupTool.toString() + ')();');
    for (const tool of ['npm', 'uv', 'codegraph', 'repomix', 'nlm', 'good-codegraph', 'good-repomix', 'good-nlm']) {
        writeLauncher(bin, tool, script, tool);
    }
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: bin + path.delimiter + process.env.PATH };
    delete env.GIT_TOKEN;
    const invoke = (...args: string[]) => run(process.execPath, [path.join(directory, 'setup.js'), ...args], { env });
    expectExit(invoke('doctor'), 1);
    assert.equal(fs.existsSync(path.join(directory, 'pipeline.config.ts')), false);
    const envContents = 'GIT_TOKEN=fixture-only\nNOTEBOOK_ID=fixture\n';
    fs.writeFileSync(path.join(directory, '.env'), envContents);
    expectExit(invoke('install', '--local-only'), 0);
    assert.equal(fs.readFileSync(path.join(directory, '.env'), 'utf8'), envContents);
    assert.equal(fs.readFileSync(eventsFile, 'utf8'), 'codegraph\nrepomix\n');
    expectExit(invoke('doctor'), 1);
    expectExit(invoke('install'), 0);
    expectExit(invoke('doctor'), 0);
    expectExit(invoke('install', '--login'), 0);
    assert.equal(fs.readFileSync(eventsFile, 'utf8'), 'codegraph\nrepomix\nnlm\nlogin\n');
});

function git(directory: string, ...args: string[]): string {
    const result = run('git', ['-C', directory, ...args]);
    expectExit(result, 0);
    return result.stdout.trim();
}

function fixture(t: TestContext, childEnvironment: NodeJS.ProcessEnv = {}) {
    const dir = temporary(t);
    const gitRepo = path.join(dir, 'origin with space');
    fs.mkdirSync(gitRepo);
    git(gitRepo, 'init', '-b', 'develop');
    fs.writeFileSync(path.join(gitRepo, 'index.js'), '\n\nconst fixture = true;\n');
    git(gitRepo, 'add', 'index.js');
    git(gitRepo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture');
    const configPath = path.join(dir, 'config.json');
    const profile = path.join(dir, 'repomix-profile.json');
    const remoteFile = path.join(dir, 'fake-notebook.json');
    const stateFile = path.join(dir, '.pipeline-state.json');
    const config: FixtureConfig = {
        baseDir: dir,
        // Legacy publication fixtures exercise the supported opt-out. Cross-project fixtures enable it below.
        defaults: {
            enableCodegraph: false,
            notebookId: 'test notebook',
            uploadRetries: 0,
            integrations: { enabled: false },
        },
        profiles: { springboot: { repomix: profile } },
        runtime: {
            concurrency: 2,
            uploadConcurrency: 1,
            binaries: { repomix: launcher(dir, 'repomix'), nlm: launcher(dir, 'nlm') },
        },
        groups: [{ id: 'fixtures', repos: [{ name: 'sample', url: gitRepo }] }],
    };
    writeJson(profile, {});
    writeJson(configPath, config);
    writeJson(remoteFile, {
        sources: [
            { id: 'manual', title: 'sample-codigo.md' },
            { id: 'other', title: 'manual.md' },
        ],
        next: 1,
        events: [],
        failPart: false,
    });
    const readRemote = (): RemoteFixture => JSON.parse(fs.readFileSync(remoteFile, 'utf8')) as RemoteFixture;
    const saveRemote = (values: Partial<RemoteFixture>) => writeJson(remoteFile, { ...readRemote(), ...values });
    const readState = (): FixtureState[] =>
        Object.values(JSON.parse(fs.readFileSync(stateFile, 'utf8')) as Record<string, FixtureState>);
    const pipeline = (...args: string[]) =>
        run(
            process.execPath,
            [path.join(root, 'pipeline.ts'), '--config', configPath, '--env', path.join(dir, 'unused.env'), ...args],
            {
                env: { ...process.env, GIT_TOKEN: 'git-fixture', NLM_TEST_TOKEN: 'nlm-fixture', ...childEnvironment },
            },
        );
    return { dir, config, configPath, profile, gitRepo, stateFile, pipeline, readRemote, saveRemote, readState };
}

const sampleAdds = [
    ['add', 'sample-code.md'],
    ['add', 'sample-context.md'],
];

function samplePair(active: FixtureState['active']) {
    const pair = Object.values(active);
    assert.deepEqual(
        pair.map(({ displayTitle }) => displayTitle),
        ['sample-code.md', 'sample-context.md'],
    );
    assert(pair.every(({ sourceId }) => sourceId));
    return pair;
}

function sampleEvents(pair: FixtureIntent[]) {
    return [
        ...sampleAdds,
        ...pair.map(({ sourceId }) => ['rename', sourceId]),
        ...pair.map(({ sourceId }) => ['get', sourceId]),
    ];
}

function artifactTerritory(dir: string, task: Pick<ResolvedTask, 'stateKey'>): string {
    return path.join(dir, 'repos', '.artifacts', hashIdentity(task.stateKey).slice(0, 16));
}

function multipartFixture(t: TestContext) {
    const f = fixture(t);
    fs.appendFileSync(
        path.join(f.gitRepo, 'index.js'),
        Array.from({ length: 24 }, (_, index) => `// ${'multipart padding '.repeat(8)}${index}\n`).join(''),
    );
    git(f.gitRepo, 'add', '.');
    git(f.gitRepo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'multipart');
    f.config.defaults.limits = { rmMaxBytes: 2600 };
    writeJson(f.configPath, f.config);
    return f;
}

test('publication passes the notebook resolved from .env and records the list target without source bodies', (t) => {
    const f = fixture(t, { NOTEBOOK_ID: undefined });
    const notebookId = '11223344-5566-4788-99aa-bbccddeeff00';
    fs.writeFileSync(path.join(f.dir, 'unused.env'), `NOTEBOOK_ID=${notebookId}\n`);
    f.config.defaults.notebookId = '${NOTEBOOK_ID}';
    writeJson(f.configPath, f.config);
    f.saveRemote({
        expectedNotebookId: notebookId,
        sources: [{ id: 'manual', title: 'manual.md', content: 'PRIVATE_NOTEBOOK_SOURCE_BODY' }],
    });
    expectExit(f.pipeline(), 0);
    assert.equal(required(f.readState()[0]).notebookId, notebookId);
    const directory = path.join(f.dir, 'logs');
    const log = fs
        .readdirSync(directory)
        .filter((name) => name.endsWith('.log'))
        .map((name) => fs.readFileSync(path.join(directory, name), 'utf8'))
        .join('\n');
    assert(log.includes(`source list "${notebookId}" --json`));
    assert.doesNotMatch(log, /PRIVATE_NOTEBOOK_SOURCE_BODY|nlm-fixture|git-fixture/);
    assert.equal(f.readRemote().events.filter(([action]) => action === 'add').length, 2);
});

test('SQLite activation keeps a published task reusable across CLI processes without new uploads', (t) => {
    const f = fixture(t);
    expectExit(f.pipeline(), 0);
    const legacy = path.join(f.dir, '.pipeline-state.json');
    const before = fs.readFileSync(legacy);
    const remote = f.readRemote();
    assert.equal(initializeWorkflowDb(f.dir).imported?.pipeline_state, 1);
    const repeated = f.pipeline();
    expectExit(repeated, 0);
    assert.match(repeated.stdout, /workflow\.db/);
    assert.match(repeated.stdout, /PULADO/);
    expectReadOnlyRemote(remote, f.readRemote());
    assert.deepEqual(fs.readFileSync(legacy), before);
});

test('validation rejects unreadable or invalid profiles and empty selections', (t) => {
    const f = fixture(t);
    expectExit(f.pipeline('--validate-only', '--no-pause'), 0);
    expectExit(f.pipeline('--validate-only', '--repo', 'missing'), 1);
    writeJson(f.profile, { input: { processors: [{ command: 'untrusted' }] } });
    const rejected = f.pipeline('--validate-only');
    expectExit(rejected, 1);
    assert.match(rejected.stderr, /input.processors/);
    writeJson(f.profile, {});
    f.config.groups[0].repos.push({ name: 'capacity-conflict', url: f.gitRepo, notebookSourceLimit: 100 });
    writeJson(f.configPath, f.config);
    const conflict = f.pipeline('--validate-only');
    expectExit(conflict, 1);
    assert.match(conflict.stderr, /notebookSourceLimit conflitantes/);
    f.config.groups[0].repos.pop();
    writeJson(f.configPath, f.config);
    fs.writeFileSync(f.profile, 'invalid');
    expectExit(f.pipeline('--validate-only'), 1);
    fs.unlinkSync(f.profile);
    expectExit(f.pipeline('--validate-only'), 1);
    assert.equal(fs.existsSync(path.join(f.dir, 'repos')), false);
});

test('resumes a partial publication, preserves old sources until complete, and invalidates on profile changes', async (t) => {
    const f = fixture(t);
    const padding = Array.from({ length: 24 }, (_, index) => `// ${'fixture padding '.repeat(8)}${index}\n`).join('');
    fs.appendFileSync(path.join(f.gitRepo, 'index.js'), padding);
    git(f.gitRepo, 'add', 'index.js');
    git(
        f.gitRepo,
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '-m',
        'multipart fixture',
    );
    f.config.defaults.limits = { rmMaxBytes: 2600 };
    writeJson(f.configPath, f.config);
    const {
        tasks: [task],
    } = await loadPipelineConfig(f.configPath);
    assert(task);
    const owner = hashIdentity(task.stateKey).slice(0, 16);
    const failingPart = 'sample-code-parte-b.md';
    f.saveRemote({
        failPart: failingPart,
        sources: [
            ...f.readRemote().sources,
            { id: 'old', title: `sample--sync-${owner}-${'a'.repeat(32)}.md`, status: 2 },
        ],
    });
    expectExit(f.pipeline(), 1);
    const partial = f.readRemote();
    assert(partial.sources.some(({ id }) => id === 'old'));
    assert(!partial.events.some(([action]) => action === 'delete'));
    assert.equal(required(f.readState()[0]).status, 'PARCIAL');
    const uploaded = Object.values(required(required(f.readState()[0]).pending).intents);
    assert.equal(
        required(uploaded.find(({ displayTitle }) => displayTitle === 'sample-code-parte-a.md')).sourceId,
        '1',
    );
    assert.equal(required(uploaded.find(({ displayTitle }) => displayTitle === failingPart)).sourceId, undefined);
    assert(partial.sources.some(({ title }) => title === 'sample-code-parte-b'));

    f.saveRemote({ failPart: false, failDelete: true });
    expectExit(f.pipeline(), 1);
    const cleanupPending = f.readRemote();
    assert(cleanupPending.sources.some(({ id }) => id === 'old'));
    assert.equal(required(f.readState()[0]).status, 'PARCIAL');
    assert.equal(
        cleanupPending.events.filter(([action, title]) => action === 'add' && title === failingPart).length,
        1,
    );

    f.saveRemote({ failDelete: false });
    expectExit(f.pipeline(), 0);
    const published = f.readRemote();
    assert(!published.sources.some(({ id }) => id === 'old'));
    assert(published.sources.some(({ id }) => id === 'other'));
    assert(published.sources.some(({ id }) => id === 'manual'));
    const [publishedState] = f.readState();
    assert(publishedState);
    assert.equal(publishedState.status, 'OK');
    assert.equal(Object.keys(publishedState.active).length, uploaded.length);
    assert(uploaded.length > 1);
    assert.equal(
        published.events.filter(([action]) => action === 'add').length,
        cleanupPending.events.filter(([action]) => action === 'add').length,
    );
    const skipped = f.pipeline();
    expectExit(skipped, 0);
    assert.match(skipped.stdout, /PULADO/);
    expectReadOnlyRemote(published, f.readRemote());

    f.saveRemote({
        sources: [
            ...published.sources,
            {
                id: 'new-manual',
                title: 'sample-code-parte-a.md',
                status: 2,
                content: 'Manual source without sync identity.',
            },
        ],
    });
    writeJson(f.profile, { output: { topFilesLength: 12 } });
    const beforeCollision = f.readRemote();
    const collision = f.pipeline();
    expectExit(collision, 1);
    assert.match(collision.stdout + collision.stderr, /Colisão de título sem propriedade comprovada/);
    expectReadOnlyRemote(beforeCollision, f.readRemote());
    f.saveRemote({
        sources: f
            .readRemote()
            .sources.map((source) => (source.id === 'new-manual' ? { ...source, title: 'manual-review.md' } : source)),
    });
    expectExit(f.pipeline(), 0);
    const updated = f.readRemote();
    assert.notEqual(required(f.readState()[0]).fingerprint, publishedState.fingerprint);
    assert(updated.events.length > published.events.length);
    assert.equal(updated.sources.length, published.sources.length + 1);
    assert(updated.sources.some(({ id }) => id === 'new-manual'));
    const previousIds = new Set(published.sources.map(({ id }) => id));
    const replacement = updated.sources.find(
        ({ id, title }) => !previousIds.has(id) && title === 'sample-code-parte-a.md' && id !== 'new-manual',
    );
    assert(replacement);
    assert.match(required(replacement.content), /L000003 \| const fixture = true;/);
});

test('identical multipart runs and force reuse remote IDs and preserve manual homonyms', (t) => {
    const f = multipartFixture(t);
    expectExit(f.pipeline(), 0);
    const first = required(f.readState()[0]);
    const active = Object.values(first.active);
    assert(active.length > 1);
    const homonym: RemoteSource = {
        id: 'manual-homonym',
        title: required(active[0]?.displayTitle),
        status: 2,
        content: 'Notas manuais sem marcador de sincronização.',
    };
    f.saveRemote({ sources: [...f.readRemote().sources, homonym] });
    const before = f.readRemote();
    const repeated = f.pipeline();
    expectExit(repeated, 0);
    assert.match(repeated.stdout, /PULADO/);
    assert.match(repeated.stdout, /Reconciliando publicação remota com os artefatos canônicos em cache/);
    assert.doesNotMatch(repeated.stdout, /Snapshot: \d+ entrada\(s\)/);
    expectReadOnlyRemote(before, f.readRemote());
    expectExit(f.pipeline('--force'), 0);
    expectReadOnlyRemote(before, f.readRemote());
    const after = required(f.readState()[0]);
    assert.equal(after.generationId, first.generationId);
    assert.deepEqual(
        Object.values(after.active)
            .map(({ sourceId }) => sourceId)
            .sort(),
        active.map(({ sourceId }) => sourceId).sort(),
    );
    assert.deepEqual(
        f.readRemote().sources.find(({ id }) => id === homonym.id),
        homonym,
    );
});

test('rebuilds a lost publication journal from multipart remote markers without uploads', (t) => {
    const f = multipartFixture(t);
    expectExit(f.pipeline(), 0);
    const first = required(f.readState()[0]);
    assert(Object.keys(first.active).length > 1);
    const remote = f.readRemote();
    fs.unlinkSync(f.stateFile);
    expectExit(f.pipeline(), 0);
    expectReadOnlyRemote(remote, f.readRemote());
    const recovered = required(f.readState()[0]);
    assert.equal(recovered.status, 'OK');
    assert.equal(recovered.generationId, first.generationId);
    assert.deepEqual(
        Object.values(recovered.active)
            .map(({ sourceId }) => sourceId)
            .sort(),
        Object.values(first.active)
            .map(({ sourceId }) => sourceId)
            .sort(),
    );
    const current = f.readRemote();
    const ids = new Set(Object.values(first.active).map(({ sourceId }) => sourceId));
    const duplicates = current.sources
        .filter(({ id }) => ids.has(id))
        .map((source) => ({ ...source, id: `duplicate-${source.id}` }));
    f.saveRemote({ sources: [...current.sources, ...duplicates] });
    writeJson(f.stateFile, {});
    expectExit(f.pipeline(), 0);
    const deduplicated = f.readRemote();
    assert.equal(deduplicated.sources.length, current.sources.length);
    for (const source of current.sources) {
        const survivors = deduplicated.sources.filter(
            ({ id }) => id === source.id || (ids.has(source.id) && id === `duplicate-${source.id}`),
        );
        assert.equal(survivors.length, 1);
        assert.deepEqual({ ...required(survivors[0]), id: source.id }, source);
    }
    assert.equal(
        deduplicated.events.filter(([action]) => action === 'add').length,
        current.events.filter(([action]) => action === 'add').length,
    );
    const remaining = new Set(deduplicated.sources.map(({ id }) => id));
    const removed = deduplicated.events
        .slice(current.events.length)
        .filter(([action]) => action === 'delete')
        .map(([, id]) => id);
    assert.equal(removed.length, duplicates.length);
    assert.deepEqual(
        removed.sort(),
        [...current.sources, ...duplicates]
            .filter(({ id }) => !remaining.has(id))
            .map(({ id }) => id)
            .sort(),
    );
    const duplicateIds = new Set(duplicates.map(({ id }) => id));
    const reconciled = required(f.readState()[0]);
    assert.equal(reconciled.status, 'OK');
    assert.equal(reconciled.generationId, first.generationId);
    assert.deepEqual(
        Object.values(reconciled.active)
            .map(({ sourceId }) => sourceId)
            .sort(),
        deduplicated.sources
            .filter(({ id }) => ids.has(id) || duplicateIds.has(id))
            .map(({ id }) => id)
            .sort(),
    );
    expectExit(f.pipeline(), 0);
    expectReadOnlyRemote(deduplicated, f.readRemote());
});

test('reconciles owned multipart duplicates even when the journal is already OK', (t) => {
    const f = multipartFixture(t);
    expectExit(f.pipeline(), 0);
    const first = required(f.readState()[0]);
    const originals = new Set(Object.values(first.active).map(({ sourceId }) => sourceId));
    assert(originals.size > 1);
    const remote = f.readRemote();
    const copies = remote.sources
        .filter(({ id }) => originals.has(id))
        .map((source) => ({
            ...source,
            id: `duplicate-${source.id}`,
            content: required(source.content).replace(
                /operation=[^\s]+/,
                'operation=22222222-2222-4222-8222-222222222222',
            ),
        }));
    f.saveRemote({ sources: [...remote.sources, ...copies] });
    const repaired = f.pipeline();
    expectExit(repaired, 0);
    assert.doesNotMatch(repaired.stdout, /PULADO/);
    const after = f.readRemote();
    assert.deepEqual(after.sources, remote.sources);
    assert.equal(
        after.events.filter(([action]) => action === 'add').length,
        remote.events.filter(([action]) => action === 'add').length,
    );
    assert.deepEqual(
        after.events
            .slice(remote.events.length)
            .filter(([action]) => action === 'delete')
            .map(([, id]) => id)
            .sort(),
        copies.map(({ id }) => id).sort(),
    );
    const third = f.pipeline();
    expectExit(third, 0);
    assert.match(third.stdout, /PULADO/);
    expectReadOnlyRemote(after, f.readRemote());
});

test('restores a missing canonical manifest or artifact without duplicating published sources', async (t) => {
    const f = fixture(t);
    expectExit(f.pipeline(), 0);
    const task = required((await loadPipelineConfig(f.configPath)).tasks[0]);
    const generation = required(f.readState()[0]).generationId;
    const directory = path.join(artifactTerritory(f.dir, task), generation);
    const manifest = readManifest(directory);
    const remote = f.readRemote();
    for (const filename of ['manifest.json', required(manifest.artifacts[0]).localPath]) {
        fs.unlinkSync(path.join(directory, filename));
        expectExit(f.pipeline(), 0);
        assert(fs.statSync(path.join(directory, filename)).isFile());
        assert.equal(required(f.readState()[0]).generationId, generation);
        expectReadOnlyRemote(remote, f.readRemote());
    }
    const artifactFile = path.join(directory, required(manifest.artifacts[0]).localPath);
    const originalBody = fs.readFileSync(artifactFile);
    fs.writeFileSync(artifactFile, 'corrupted local artifact');
    const corrupted = f.pipeline();
    expectExit(corrupted, 1);
    assert.match(corrupted.stdout + corrupted.stderr, /Digest local divergente/);
    assert.equal(fs.readFileSync(artifactFile, 'utf8'), 'corrupted local artifact');
    expectReadOnlyRemote(remote, f.readRemote());
    fs.writeFileSync(artifactFile, originalBody);
    fs.writeFileSync(path.join(directory, 'manifest.json'), '{broken');
    const failed = f.pipeline();
    expectExit(failed, 1);
    assert.match(failed.stdout + failed.stderr, /Manifesto de artefatos inválido/);
    assert.equal(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'), '{broken');
    expectReadOnlyRemote(remote, f.readRemote());
});

test('an unproven manual title blocks new uploads and remains intact on retries', (t) => {
    const f = fixture(t);
    const manual: RemoteSource = {
        id: 'manual-current-title',
        title: 'sample-code.md',
        status: 2,
        content: '# Fonte manual\nEste conteúdo não pertence ao sincronizador.',
    };
    f.saveRemote({ sources: [...f.readRemote().sources, manual] });
    const remote = f.readRemote();
    for (let attempt = 0; attempt < 2; attempt++) {
        expectExit(f.pipeline(), 1);
        expectReadOnlyRemote(remote, f.readRemote());
    }
});

test('repairs an absent active remote source instead of skipping from local state alone', (t) => {
    const f = fixture(t);
    expectExit(f.pipeline(), 0);
    const source = required(Object.values(required(f.readState()[0]).active)[0]);
    f.saveRemote({ sources: f.readRemote().sources.filter(({ id }) => id !== source.sourceId) });
    const before = f.readRemote();
    const repaired = f.pipeline();
    expectExit(repaired, 0);
    assert.doesNotMatch(repaired.stdout, /PULADO/);
    const after = f.readRemote();
    assert.equal(
        after.events.filter(([action]) => action === 'add').length,
        before.events.filter(([action]) => action === 'add').length + 1,
    );
    assert.equal(after.sources.filter(({ title }) => title === source.displayTitle).length, 1);
    assert.notEqual(required(Object.values(required(f.readState()[0]).active)[0]).sourceId, source.sourceId);
});

test('resumes a partial publication with a valid older manifest before starting the new generation', (t) => {
    const f = fixture(t);
    expectExit(f.pipeline(), 0);
    const [prior] = f.readState();
    assert(prior);
    const oldSources = samplePair(prior.active);

    f.saveRemote({ failDelete: true });
    writeJson(f.profile, { output: { topFilesLength: 12 } });
    expectExit(f.pipeline(), 1);
    const pending = required(required(f.readState()[0]).pending);
    const pendingSources = samplePair(pending.intents);
    assert.deepEqual(
        pending.cleanupIds,
        oldSources.map(({ sourceId }) => sourceId),
    );

    f.saveRemote({ failDelete: false, events: [] });
    writeJson(f.profile, { output: { topFilesLength: 13 } });
    expectExit(f.pipeline(), 0);
    const [published] = f.readState();
    assert(published);
    const newSources = samplePair(published.active);
    assert.equal(published.status, 'OK');
    assert.equal(published.pending, undefined);
    const events = f.readRemote().events;
    assert.deepEqual(
        events.filter(([action]) => action !== 'get'),
        [
            ...oldSources.map(({ sourceId }) => ['delete', sourceId]),
            ...sampleEvents(newSources).filter(([action]) => action !== 'get'),
            ...pendingSources.map(({ sourceId }) => ['delete', sourceId]),
        ],
    );
    const assertConfirmedBeforeDeletion = (current: FixtureIntent[], previous: FixtureIntent[]) => {
        const firstDeletion = events.findIndex(
            ([action, id]) => action === 'delete' && previous.some(({ sourceId }) => sourceId === id),
        );
        for (const { sourceId } of current) {
            const confirmed = events.findIndex(([action, id]) => action === 'get' && id === sourceId);
            assert(confirmed >= 0 && confirmed < firstDeletion);
        }
    };
    assertConfirmedBeforeDeletion(pendingSources, oldSources);
    assertConfirmedBeforeDeletion(newSources, pendingSources);
});

test('a new generation supersedes an older terminal failure without replaying obsolete uploads', (t) => {
    const f = fixture(t);
    expectExit(f.pipeline(), 0);
    const old = samplePair(required(f.readState()[0]).active);
    f.saveRemote({ processingFailure: 'sample-code.md' });
    writeJson(f.profile, { output: { topFilesLength: 12 } });
    expectExit(f.pipeline(), 1);
    const partial = required(f.readState()[0]);
    const batch = samplePair(required(partial.pending).intents);
    const failed = required(batch[0]);
    assert.equal(failed.phase, 'processing_failed');
    assert(old.every(({ sourceId }) => f.readRemote().sources.some(({ id }) => id === sourceId)));

    f.saveRemote({ processingFailure: false, events: [] });
    writeJson(f.profile, { output: { topFilesLength: 13 } });
    expectExit(f.pipeline(), 0);
    const published = required(f.readState()[0]);
    const replacement = samplePair(published.active);
    assert.notEqual(published.generationId, partial.generationId);
    assert.equal(published.pending, undefined);
    const events = f.readRemote().events;
    assert.deepEqual(
        events.filter(([action]) => action !== 'get'),
        [
            ['delete', failed.sourceId],
            ...sampleEvents(replacement).filter(([action]) => action !== 'get'),
            ...old.map(({ sourceId }) => ['delete', sourceId]),
            ['delete', required(batch[1]).sourceId],
        ],
    );
    const cleanup = events.findIndex(([action, id]) => action === 'delete' && id !== failed.sourceId);
    for (const { sourceId } of replacement) {
        const confirmed = events.findIndex(([action, id]) => action === 'get' && id === sourceId);
        assert(confirmed >= 0 && confirmed < cleanup);
    }
});

test('an absent upload in a valid old manifest can be superseded without uploading the obsolete generation', (t) => {
    const f = fixture(t);
    expectExit(f.pipeline(), 0);
    const active = required(Object.values(required(f.readState()[0]).active)[0]);
    f.saveRemote({ processingFailure: 'sample-code.md' });
    writeJson(f.profile, { output: { topFilesLength: 12 } });
    expectExit(f.pipeline(), 1);
    const partial = required(f.readState()[0]);
    const failed = required(Object.values(required(partial.pending).intents)[0]);
    const failedId = required(failed.sourceId);
    f.saveRemote({
        processingFailure: false,
        sources: f.readRemote().sources.filter(({ id }) => id !== failedId),
        events: [],
    });
    writeJson(f.profile, { output: { topFilesLength: 13 } });
    const rejected = f.pipeline();
    expectExit(rejected, 1);
    assert.match(rejected.stdout + rejected.stderr, /--recover-missing/);
    assert(!f.readRemote().events.some(([action]) => action === 'add' || action === 'delete'));
    expectExit(f.pipeline('--repo', 'sample', '--recover-missing', failedId), 0);
    const state = required(f.readState()[0]);
    assert.equal(state.status, 'OK');
    assert.notEqual(state.generationId, partial.generationId);
    assert.equal(required(state.unresolvedUploads?.[failedId]).operationId, failed.operationId);
    assert.equal(state.pending, undefined);
    const remote = f.readRemote();
    const replacement = required(Object.values(state.active)[0]);
    assert.deepEqual(
        remote.events.filter(([action]) => action === 'add'),
        sampleAdds,
    );
    assert(!remote.events.some(([action, id]) => action === 'delete' && id === failedId));
    const verified = remote.events.findIndex(([action, id]) => action === 'get' && id === replacement.sourceId);
    const deleted = remote.events.findIndex(([action, id]) => action === 'delete' && id === active.sourceId);
    assert(verified >= 0 && deleted > verified);
});

test('explicit missing recovery rejects an unknown ID before remote operations', (t) => {
    const f = fixture(t);
    expectExit(f.pipeline('--recover-missing', 'unknown'), 1);
    expectExit(f.pipeline('--repo', 'sample', '--recover-missing', 'unknown'), 1);
    expectExit(f.pipeline('--repo', 'sample', '--dry-run', '--recover-missing', 'unknown'), 1);
    assert.deepEqual(f.readRemote().events, []);
});

test('empty Repomix selection fails before publication and preserves active sources', (t) => {
    const f = fixture(t);
    expectExit(f.pipeline(), 0);
    const remote = f.readRemote();
    const state = fs.readFileSync(f.stateFile);
    fs.writeFileSync(path.join(f.dir, 'empty-repomix-selection'), '');
    const failed = f.pipeline('--force');
    expectExit(failed, 1);
    const output = failed.stdout + failed.stderr;
    assert.match(output, /EMPTY_CODE_COVERAGE/);
    assert.match(output, /0 arquivo\(s\) selecionado\(s\).*Fontes anteriores preservadas/);
    assert.deepEqual(f.readRemote(), remote);
    assert.deepEqual(fs.readFileSync(f.stateFile), state);
});

async function fixtureWithMissingPending(t: TestContext) {
    const f = fixture(t);
    const {
        tasks: [task],
    } = await loadPipelineConfig(f.configPath);
    assert(task);
    const oldSources = ['codigo', 'indice'].map((kind) => ({
        id: `old-${kind}`,
        title: `sample-${kind}.md`,
        status: 2,
    }));
    const manual = { id: 'manual-notes', title: 'sample-notes.md', status: 2 };
    const sources = [...f.readRemote().sources, ...oldSources, manual];
    f.saveRemote({ sources });

    const generationId = 'b'.repeat(64);
    const pending: RawPendingFixture = {
        generationId,
        baselineSourceIds: sources.map(({ id }) => id),
        legacyOwnedIds: [],
        intents: {},
    };
    const active = Object.fromEntries(
        oldSources.map(({ id, title }) => [
            hashIdentity(title),
            { sourceId: id, displayTitle: title, phase: 'confirmed' },
        ]),
    );
    const state = {
        state_version: 2,
        status: 'PARCIAL',
        generationId,
        snapshotId: 'a'.repeat(64),
        notebookId: task.notebookId,
        fingerprint: 'old-fingerprint',
        active,
        pending,
    };
    const saveState = () => writeJson(f.stateFile, { [task.stateKey]: state });
    const manifestFile = path.join(artifactTerritory(f.dir, task), generationId, 'manifest.json');
    assert.equal(fs.existsSync(path.dirname(manifestFile)), false);
    return { ...f, task, state, pending, oldSources, manual, saveState, manifestFile };
}

type MissingPendingFixture = Awaited<ReturnType<typeof fixtureWithMissingPending>>;

function addMissingPendingUploads(f: MissingPendingFixture, count = 3): RemoteSource[] {
    const sources: RemoteSource[] = [];
    for (let index = 0; index < count; index++) {
        const artifactKey = hashIdentity(['orphaned-artifact', index]);
        const body = `# Previous artifact ${index}\n\nconst previous = ${index};\n`;
        const intent = {
            owner: hashIdentity(f.task.stateKey).slice(0, 16),
            operationId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
            artifactKey,
            displayTitle: `sample-previous-${index}.md`,
            digest: sha256(body),
            snapshotId: f.state.snapshotId,
            generationId: required(f.pending.generationId),
            sourceId: `pending-${index}`,
            phase: 'processing',
            uploadedAt: 1,
        };
        fixtureIntents(f.pending)[artifactKey] = intent;
        sources.push({
            id: intent.sourceId,
            title: intent.displayTitle,
            status: 2,
            content: transportMarker(intent) + '\n\n' + body,
        });
    }
    f.saveRemote({ sources: [...f.readRemote().sources, ...sources] });
    return sources;
}

function expectPendingPreserved(f: MissingPendingFixture, diagnostic: RegExp): string {
    f.saveState();
    const before = fs.readFileSync(f.stateFile);
    const remote = f.readRemote();
    const failed = f.pipeline();
    expectExit(failed, 1);
    const output = failed.stdout + failed.stderr;
    assert.match(output, diagnostic);
    assert.match(output, /Fontes anteriores e estado preservados/);
    assert.deepEqual(fs.readFileSync(f.stateFile), before);
    assert.deepEqual(f.readRemote(), remote);
    return output;
}

test('missing pending manifest without intents resumes publication', async (t) => {
    const f = await fixtureWithMissingPending(t);
    f.saveState();
    const result = f.pipeline();
    expectExit(result, 0);

    const remote = f.readRemote();
    const [published] = f.readState();
    assert(published);
    assert.equal(published.state_version, 2);
    assert.equal(published.status, 'OK');
    assert.equal(published.pending, undefined);
    assert.notEqual(published.generationId, f.pending.generationId);
    assert.match(result.stdout, /Pendência anterior sem uploads iniciados substituída pela nova geração\./);
    assert(result.stdout.includes(`Anterior=${f.pending.generationId}, nova=${published.generationId}`));
    const pair = samplePair(published.active);
    const source = required(pair[0]);
    assert(pair.every(({ phase }) => phase === 'confirmed'));
    assert.deepEqual(remote.events, [...sampleEvents(pair), ...f.oldSources.map(({ id }) => ['delete', id])]);
    assert.deepEqual(
        remote.sources.find(({ id }) => id === f.manual.id),
        f.manual,
    );
    assert.match(
        required(required(remote.sources.find(({ id }) => id === source.sourceId)).content),
        /L000003 \| const fixture = true;/,
    );

    const before = fs.readFileSync(f.stateFile);
    const skipped = f.pipeline();
    expectExit(skipped, 0);
    assert.match(skipped.stdout, /PULADO/);
    expectReadOnlyRemote(remote, f.readRemote());
    assert.deepEqual(JSON.parse(fs.readFileSync(f.stateFile, 'utf8')), JSON.parse(before.toString('utf8')));
});

test('missing pending manifest with incomplete intents preserves state', async (t) => {
    const f = await fixtureWithMissingPending(t);
    const artifactKey = hashIdentity('pending-artifact');
    const intent = {
        artifactKey,
        displayTitle: 'sample.md',
        generationId: required(f.pending.generationId),
        phase: 'creating',
    };
    f.saveRemote({ sources: [...f.readRemote().sources, { id: 'pending-upload', title: 'sample', status: 2 }] });
    await t.test('known source ID without complete ownership metadata', () => {
        fixtureIntents(f.pending)[artifactKey] = { ...intent, sourceId: 'pending-upload', phase: 'processing' };
        const output = expectPendingPreserved(f, /intenções=1, IDs de upload conhecidos=1, limpezas pendentes=0/);
        assert(output.includes(f.manifestFile));
        assert.match(output, /ENOENT/);
    });
    await t.test('indeterminate creation without a source ID', () => {
        fixtureIntents(f.pending)[artifactKey] = intent;
        const output = expectPendingPreserved(f, /intenções=1, IDs de upload conhecidos=0, limpezas pendentes=0/);
        assert(output.includes(f.manifestFile));
        assert.match(output, /ENOENT/);
    });
});

test('missing pending manifest with cleanup preserves state', async (t) => {
    const f = await fixtureWithMissingPending(t);
    await t.test('remaining cleanup IDs', () => {
        f.pending.cleanupIds = [required(f.oldSources[0]).id];
        const output = expectPendingPreserved(
            f,
            /intenções=0, IDs de upload conhecidos=0, limpezas pendentes=1, registro de limpeza=presente/,
        );
        assert(output.includes(f.manifestFile));
        assert.match(output, /ENOENT/);
    });
    await t.test('empty cleanup record', () => {
        f.pending.cleanupIds = [];
        const output = expectPendingPreserved(
            f,
            /intenções=0, IDs de upload conhecidos=0, limpezas pendentes=0, registro de limpeza=presente/,
        );
        assert(output.includes(f.manifestFile));
        assert.match(output, /ENOENT/);
    });
});

test('missing pending manifest reconciles known IDs before publishing and deleting obsolete sources', async (t) => {
    const f = await fixtureWithMissingPending(t);
    const previousUploads = addMissingPendingUploads(f);
    const remote = f.readRemote();
    // Readable markers prove ownership even if the old batch never reached readiness.
    required(remote.sources.find(({ id }) => id === required(previousUploads[0]).id)).status = 1;
    required(remote.sources.find(({ id }) => id === required(previousUploads[1]).id)).status = 3;
    required(remote.sources.find(({ id }) => id === required(previousUploads[1]).id)).title = 'Renamed previous source';
    remote.sources = remote.sources.filter(({ id }) => id !== required(previousUploads[2]).id);
    f.saveRemote(remote);
    f.saveState();

    expectExit(f.pipeline('--repo', 'sample', '--recover-missing', required(previousUploads[2]).id), 0);
    const [published] = f.readState();
    assert(published);
    const [replacement] = Object.values(published.active);
    assert(replacement);
    const after = f.readRemote();
    assert.equal(published.status, 'OK');
    assert.equal(published.state_version, 2);
    assert.equal(published.pending, undefined);
    assert.equal(Object.keys(published.active).length, 2);
    assert.notEqual(published.generationId, f.pending.generationId);
    assert.deepEqual(
        after.events.filter(([action, id]) => action === 'get' && previousUploads.slice(0, 2).some((p) => p.id === id)),
        previousUploads.slice(0, 2).map(({ id }) => ['get', id]),
    );
    assert.deepEqual(
        after.events.filter(([action]) => action === 'add'),
        sampleAdds,
    );
    const confirmation = after.events.findIndex(([action, id]) => action === 'get' && id === replacement.sourceId);
    const deletions = after.events.filter(([action]) => action === 'delete');
    assert.deepEqual(
        deletions.map(([, id]) => id).sort(),
        [...f.oldSources, ...previousUploads.slice(0, 2)].map(({ id }) => id).sort(),
    );
    assert(after.events.findIndex(([action]) => action === 'delete') > confirmation);
    assert.deepEqual(
        after.sources.find(({ id }) => id === f.manual.id),
        f.manual,
    );
    assert(after.sources.some(({ id }) => id === 'manual'));
    assert(after.sources.some(({ id }) => id === 'other'));
    assert.match(
        required(required(after.sources.find(({ id }) => id === replacement.sourceId)).content),
        /L000003 \| const fixture = true;/,
    );

    const before = fs.readFileSync(f.stateFile);
    const skipped = f.pipeline();
    expectExit(skipped, 0);
    assert.match(skipped.stdout, /PULADO/);
    expectReadOnlyRemote(after, f.readRemote());
    assert.deepEqual(JSON.parse(fs.readFileSync(f.stateFile, 'utf8')), JSON.parse(before.toString('utf8')));
});

test('missing pending manifest with all known upload IDs absent publishes only the new generation', async (t) => {
    const f = await fixtureWithMissingPending(t);
    const previousUploads = addMissingPendingUploads(f);
    const ids = new Set(previousUploads.map(({ id }) => id));
    f.saveRemote({ sources: f.readRemote().sources.filter(({ id }) => !ids.has(id)) });
    f.saveState();

    const before = fs.readFileSync(f.stateFile);
    const rejected = f.pipeline();
    expectExit(rejected, 1);
    assert.match(rejected.stdout + rejected.stderr, /--recover-missing/);
    assert.deepEqual(fs.readFileSync(f.stateFile), before);
    expectExit(f.pipeline('--repo', 'sample', '--recover-missing', [...ids].join(',')), 0);
    const published = required(f.readState()[0]);
    assert.equal(published.status, 'OK');
    assert.deepEqual(new Set(Object.keys(required(published.unresolvedUploads))), ids);
    const remote = f.readRemote();
    assert.deepEqual(
        remote.events.filter(([action]) => action === 'add'),
        sampleAdds,
    );
    assert(!remote.events.some(([action, id]) => action === 'delete' && ids.has(id)));
    assert.deepEqual(
        remote.sources.find(({ id }) => id === f.manual.id),
        f.manual,
    );
});

test('missing pending manifest preserves journal and sources when remote identity cannot be confirmed', async (t) => {
    for (const reason of ['wrong marker', 'empty content', 'get failure', 'invalid list']) {
        await t.test(reason, async (t) => {
            const f = await fixtureWithMissingPending(t);
            const [source] = addMissingPendingUploads(f, 1);
            assert(source);
            const remote = f.readRemote();
            if (reason === 'wrong marker')
                required(remote.sources.at(-1)).content = 'A manual source with the same title';
            if (reason === 'empty content') required(remote.sources.at(-1)).content = '';
            if (reason === 'get failure') remote.failGet = source.id;
            if (reason === 'invalid list') remote.badList = true;
            f.saveRemote(remote);
            f.saveState();
            const before = fs.readFileSync(f.stateFile);

            const failed = f.pipeline();
            expectExit(failed, 1);
            assert.match(failed.stdout + failed.stderr, /Fontes anteriores e estado preservados/);
            assert.deepEqual(fs.readFileSync(f.stateFile), before);
            const after = f.readRemote();
            assert.deepEqual(after.sources, remote.sources);
            assert.equal(after.next, remote.next);
            assert(!after.events.some(([action]) => ['add', 'rename', 'delete'].includes(action)));
        });
    }
});

test('missing pending manifest rejects inconsistent identities before accessing remote content', async (t) => {
    for (const reason of [
        'wrong owner',
        'wrong snapshot',
        'wrong generation',
        'wrong artifact key',
        'invalid digest',
        'invalid operation',
        'duplicate IDs',
        'baseline ID',
    ]) {
        await t.test(reason, async (t) => {
            const f = await fixtureWithMissingPending(t);
            addMissingPendingUploads(f, 2);
            const [first, second] = Object.values(fixtureIntents(f.pending));
            assert(first);
            assert(second);
            if (reason === 'wrong owner') first.owner = '0'.repeat(16);
            if (reason === 'wrong snapshot') first.snapshotId = 'c'.repeat(64);
            if (reason === 'wrong generation') first.generationId = 'c'.repeat(64);
            if (reason === 'wrong artifact key') first.artifactKey = 'c'.repeat(64);
            if (reason === 'invalid digest') first.digest = 'invalid';
            if (reason === 'invalid operation') first.operationId = 'invalid';
            if (reason === 'duplicate IDs') second.sourceId = required(first.sourceId);
            if (reason === 'baseline ID') first.sourceId = f.manual.id;
            expectPendingPreserved(f, /Fontes anteriores e estado preservados/);
        });
    }
});

test('missing pending manifest keeps reconciled IDs across capacity failure and another generation', async (t) => {
    const f = await fixtureWithMissingPending(t);
    const uploads = addMissingPendingUploads(f, 2);
    f.config.defaults.notebookSourceLimit = f.readRemote().sources.length;
    writeJson(f.configPath, f.config);
    f.saveState();
    const before = f.readRemote().sources;
    const blocked = f.pipeline();
    expectExit(blocked, 1);
    assert.match(blocked.stdout + blocked.stderr, /Capacidade insuficiente/);
    const [pending] = f.readState();
    assert(pending);
    assert.equal(pending.status, 'PARCIAL');
    assert.notEqual(pending.generationId, f.pending.generationId);
    assert.equal(required(pending.pending).generationId, pending.generationId);
    assert.deepEqual(pending.active, f.state.active);
    assert.deepEqual(required(pending.pending).intents, {});
    assert(uploads.every(({ id }) => required(pending.pending).legacyOwnedIds.includes(id)));
    assert.deepEqual(f.readRemote().sources, before);
    assert(!f.readRemote().events.some(([action]) => ['add', 'rename', 'delete'].includes(action)));

    f.config.defaults.notebookSourceLimit += 2;
    writeJson(f.configPath, f.config);
    writeJson(f.profile, { output: { topFilesLength: 17 } });
    f.saveRemote({ events: [] });
    expectExit(f.pipeline(), 0);
    const [published] = f.readState();
    assert(published);
    const [replacement] = Object.values(published.active);
    assert(replacement);
    assert.notEqual(published.generationId, pending.generationId);
    assert.equal(published.status, 'OK');
    const remote = f.readRemote();
    const deletes = remote.events.filter(([action]) => action === 'delete').map(([, id]) => id);
    assert.deepEqual(deletes.sort(), [...f.oldSources, ...uploads].map(({ id }) => id).sort());
    const confirmation = remote.events.findIndex(([action, id]) => action === 'get' && id === replacement.sourceId);
    assert(remote.events.findIndex(([action]) => action === 'delete') > confirmation);
    assert.deepEqual(
        remote.sources.find(({ id }) => id === f.manual.id),
        f.manual,
    );
});

test('missing pending manifest recovery survives lost add response and interrupted cleanup without duplicate uploads', async (t) => {
    const f = await fixtureWithMissingPending(t);
    const uploads = addMissingPendingUploads(f, 2);
    f.saveRemote({ failPart: 'sample-code.md' });
    f.saveState();
    const prior = f.readRemote().sources;
    expectExit(f.pipeline(), 1);
    const [pending] = f.readState();
    assert(pending);
    assert.deepEqual(pending.active, f.state.active);
    assert(uploads.every(({ id }) => required(pending.pending).legacyOwnedIds.includes(id)));
    assert.equal(required(Object.values(required(pending.pending).intents)[0]).sourceId, undefined);
    assert(prior.every(({ id }) => f.readRemote().sources.some((source) => source.id === id)));
    assert(!f.readRemote().events.some(([action]) => action === 'delete'));

    f.saveRemote({ failPart: false, failDelete: true });
    expectExit(f.pipeline(), 1);
    const [cleanup] = f.readState();
    assert(cleanup);
    assert.equal(required(Object.values(required(cleanup.pending).intents)[0]).sourceId, '1');
    assert(uploads.every(({ id }) => required(required(cleanup.pending).cleanupIds).includes(id)));
    assert(prior.every(({ id }) => f.readRemote().sources.some((source) => source.id === id)));

    f.saveRemote({ failDelete: false });
    expectExit(f.pipeline(), 0);
    assert.equal(required(f.readState()[0]).status, 'OK');
    assert.equal(required(f.readState()[0]).pending, undefined);
    const remote = f.readRemote();
    assert.deepEqual(
        remote.events.filter(([action]) => action === 'add'),
        sampleAdds,
    );
    assert(![...f.oldSources, ...uploads].some(({ id }) => remote.sources.some((source) => source.id === id)));
    assert.deepEqual(
        remote.sources.find(({ id }) => id === f.manual.id),
        f.manual,
    );
});

test('malformed pending state is not treated as empty', async (t) => {
    const f = await fixtureWithMissingPending(t);
    await t.test('missing intents', () => {
        delete f.pending.intents;
        expectPendingPreserved(f, /Estado de publicação pendente inválido/);
    });
    await t.test('array instead of an intents record', () => {
        f.pending.intents = [];
        expectPendingPreserved(f, /Estado de publicação pendente inválido/);
    });
    await t.test('missing generation identity', () => {
        f.pending.intents = {};
        delete f.pending.generationId;
        expectPendingPreserved(f, /Identidade pendente inválida/);
    });
});

test('empty pending generation is rejected without remote mutations', async (t) => {
    const f = fixture(t);
    expectExit(f.pipeline(), 0);
    f.saveRemote({ failDelete: true });
    writeJson(f.profile, { output: { topFilesLength: 12 } });
    expectExit(f.pipeline(), 1);
    const {
        tasks: [task],
    } = await loadPipelineConfig(f.configPath);
    assert(task);
    const [partial] = f.readState();
    assert(partial);
    assert.equal(partial.status, 'PARCIAL');
    assert.equal(Object.values(partial.active).filter(({ sourceId }) => sourceId).length, 2);
    assert(Object.values(required(partial.pending).intents).some(({ sourceId }) => sourceId));
    assert.equal(required(required(partial.pending).cleanupIds).length, 2);
    const { generationId } = required(partial.pending);
    const directory = path.join(artifactTerritory(f.dir, task), generationId);
    const manifestFile = path.join(directory, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as ArtifactManifest;
    manifest.artifact_schema_version = 1;
    manifest.naming_policy = 1;
    required(manifest.artifacts[0]).kind = 'codigo';
    manifest.coverage.code = { enabled: true, included: 0, not_exported: manifest.inventory.length };
    manifest.inventory = manifest.inventory.map((entry) => ({ ...entry, inclusion: 'not_exported' }));
    manifest.evidence = [];
    writeJson(manifestFile, manifest);

    f.saveRemote({ failDelete: false });
    writeJson(f.profile, { output: { topFilesLength: 13 } });
    const remote = f.readRemote();
    const assertRejected = () => {
        const state = fs.readFileSync(f.stateFile);
        const failed = f.pipeline();
        expectExit(failed, 1);
        const output = failed.stdout + failed.stderr;
        assert.match(output, /EMPTY_CODE_COVERAGE/);
        assert(output.includes(generationId));
        assert(output.includes(manifestFile));
        assert.deepEqual(f.readRemote(), remote);
        assert.deepEqual(fs.readFileSync(f.stateFile), state);
        assert(fs.existsSync(manifestFile));
    };
    assertRejected();
    const states = JSON.parse(fs.readFileSync(f.stateFile, 'utf8')) as Record<string, FixtureState>;
    required(required(states[task.stateKey]).pending).intents = {};
    writeJson(f.stateFile, states);
    assertRejected();
});

test('hybrid configuration inherits limits and warns once about the legacy word target', async (t) => {
    const f = fixture(t);
    const safe = getSafeLimits();
    Object.assign(f.config.defaults, {
        targetSourceWords: 'legacy value',
        notebookSourceLimit: '50',
        limits: { rmMaxBytes: '9000', dbMaxWords: 2000 },
    });
    f.config.groups.push({
        id: 'other-group',
        targetSourceWords: 0,
        limits: { rmMaxWords: 1100, dbMaxBytes: 8000 },
        repos: [
            { name: 'group-limits', url: f.gitRepo },
            {
                name: 'repo-limits',
                url: f.gitRepo,
                targetSourceWords: null,
                limits: { rmMaxBytes: 7000, dbMaxWords: 1700 },
            },
        ],
    });
    writeJson(f.configPath, f.config);
    const before = fs.readFileSync(f.configPath);
    const { tasks, warnings } = await loadPipelineConfig(f.configPath);
    assert.deepEqual(
        tasks.map(({ limits }) => limits),
        [
            { rmMaxBytes: 9000, rmMaxWords: safe.maxWords, dbMaxBytes: safe.maxBytes, dbMaxWords: 2000 },
            { rmMaxBytes: 9000, rmMaxWords: 1100, dbMaxBytes: 8000, dbMaxWords: 2000 },
            { rmMaxBytes: 7000, rmMaxWords: 1100, dbMaxBytes: 8000, dbMaxWords: 1700 },
        ],
    );
    assert(tasks.every((task) => task.notebookSourceLimit === 50 && !Object.hasOwn(task, 'targetSourceWords')));
    assert.equal(warnings.filter((warning) => warning.includes('targetSourceWords')).length, 1);
    const result = f.pipeline('--validate-only');
    expectExit(result, 0);
    assert.equal((result.stdout + result.stderr).match(/targetSourceWords.*limits/g)?.length, 1);
    assert.deepEqual(fs.readFileSync(f.configPath), before);

    required(required(f.config.groups[1]).repos[1]).notebookSourceLimit = 0;
    writeJson(f.configPath, f.config);
    await assert.rejects(loadPipelineConfig(f.configPath), /notebookSourceLimit deve ser um inteiro positivo/);
    required(required(f.config.groups[1]).repos[1]).notebookSourceLimit = 49;
    writeJson(f.configPath, f.config);
    await assert.rejects(loadPipelineConfig(f.configPath), /Capacidades notebookSourceLimit conflitantes/);
});

test('hybrid publishing replaces a valid schema 1 capacity pending and confirms before deleting old active IDs', async (t) => {
    const f = fixture(t);
    const {
        tasks: [task],
    } = await loadPipelineConfig(f.configPath);
    assert(task);
    const oldSources = ['codigo', 'grafo', 'indice'].map((kind) => ({
        id: `old-${kind}`,
        title: `sample-${kind}.md`,
        status: 2,
    }));
    const manual = { id: 'manual-notes', title: 'sample-notes.md', status: 2 };
    const sources = [...f.readRemote().sources, ...oldSources, manual];
    f.saveRemote({ sources });

    const generationId = 'b'.repeat(64);
    const snapshotId = 'a'.repeat(64);
    const directory = path.join(artifactTerritory(f.dir, task), generationId);
    fs.mkdirSync(directory, { recursive: true });
    const inventory = Array.from({ length: 111 }, (_, index) => ({
        path: `dir-${index}/file.js`,
        inclusion: 'included',
    }));
    const artifacts = [...inventory.map((entry) => entry.path), 'index'].map((entry, index) => {
        const kind = index === inventory.length ? 'indice' : 'codigo';
        const displayTitle = kind === 'indice' ? 'sample-indice.md' : `sample-codigo-dir-${index}.md`;
        const body = `# sample · ${kind}\n\nArquivo: ${entry}\n`;
        fs.writeFileSync(path.join(directory, displayTitle), body);
        return {
            artifactKey: hashIdentity([kind, index]),
            displayTitle,
            localPath: displayTitle,
            kind,
            digest: sha256(body),
        };
    });
    writeJson(path.join(directory, 'manifest.json'), {
        artifact_schema_version: 1,
        naming_policy: 1,
        generation_id: generationId,
        snapshot_id: snapshotId,
        coverage_mode: 'code_only',
        coverage: { code: { enabled: true, included: inventory.length, not_exported: 0 } },
        inventory,
        artifacts,
        evidence: [],
    });
    assert.equal(readManifest(directory).artifacts.length, 112);
    assert(sources.length + artifacts.length > task.notebookSourceLimit);
    const active = Object.fromEntries(
        oldSources.map(({ id, title }) => [
            hashIdentity(title),
            { sourceId: id, displayTitle: title, phase: 'confirmed' },
        ]),
    );
    writeJson(f.stateFile, {
        [task.stateKey]: {
            state_version: 2,
            status: 'PARCIAL',
            generationId,
            snapshotId,
            notebookId: task.notebookId,
            fingerprint: 'old-fingerprint',
            active,
            pending: { generationId, baselineSourceIds: sources.map(({ id }) => id), legacyOwnedIds: [], intents: {} },
        },
    });

    expectExit(f.pipeline(), 0);
    const remote = f.readRemote();
    const [state] = f.readState();
    assert(state);
    assert.equal(state.state_version, 2);
    assert.equal(state.status, 'OK');
    assert.equal(state.pending, undefined);
    assert.notEqual(state.generationId, generationId);
    const pair = samplePair(state.active);
    const source = required(pair[0]);
    assert.deepEqual(remote.events, [...sampleEvents(pair), ...oldSources.map(({ id }) => ['delete', id])]);
    assert(remote.sources.some(({ id, title }) => id === manual.id && title === manual.title));
    assert(remote.sources.some(({ id, title }) => id === 'manual' && title === 'sample-codigo.md'));
    assert.match(
        required(required(remote.sources.find(({ id }) => id === source.sourceId)).content),
        /L000003 \| const fixture = true;/,
    );
    assert(!fs.existsSync(directory));
    const skipped = f.pipeline();
    expectExit(skipped, 0);
    assert.match(skipped.stdout, /PULADO/);
    expectReadOnlyRemote(remote, f.readRemote());
});

test('hybrid projects sharing a notebook preserve each other’s sources', async (t) => {
    const f = fixture(t);
    f.config.groups[0].repos.push({
        name: 'second',
        url: f.gitRepo,
        sourcePrefix: 'web-',
        includeBranchInSourceName: true,
    });
    writeJson(f.configPath, f.config);
    const {
        tasks: [first, second],
    } = await loadPipelineConfig(f.configPath);
    assert(first);
    assert(second);
    expectExit(f.pipeline(), 0);
    const before = JSON.parse(fs.readFileSync(f.stateFile, 'utf8')) as Record<string, FixtureState>;
    const oldFirst = samplePair(required(before[first.stateKey]).active);
    const oldSecond = Object.values(required(before[second.stateKey]).active);
    assert.deepEqual(
        oldSecond.map(({ displayTitle }) => displayTitle),
        ['web-second-develop-code.md', 'web-second-develop-context.md'],
    );

    const remoteBefore = f.readRemote();
    expectExit(f.pipeline('--repo', 'sample', '--force'), 0);
    const forced = JSON.parse(fs.readFileSync(f.stateFile, 'utf8')) as Record<string, FixtureState>;
    assert.deepEqual(forced[first.stateKey], before[first.stateKey]);
    assert.deepEqual(forced[second.stateKey], before[second.stateKey]);
    expectReadOnlyRemote(remoteBefore, f.readRemote());

    fs.appendFileSync(path.join(f.gitRepo, 'index.js'), '\nconst changedFixture = true;\n');
    git(f.gitRepo, 'add', 'index.js');
    git(
        f.gitRepo,
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '-m',
        'change the selected project snapshot',
    );
    const beforeChange = f.readRemote();
    expectExit(f.pipeline('--repo', 'sample'), 0);
    const after = JSON.parse(fs.readFileSync(f.stateFile, 'utf8')) as Record<string, FixtureState>;
    assert.deepEqual(after[second.stateKey], before[second.stateKey]);
    const newFirst = samplePair(required(after[first.stateKey]).active);
    assert(newFirst.every(({ sourceId }) => !oldFirst.some((source) => source.sourceId === sourceId)));
    const remote = f.readRemote();
    for (const { sourceId } of oldSecond)
        assert.deepEqual(
            remote.sources.find(({ id }) => id === sourceId),
            remoteBefore.sources.find(({ id }) => id === sourceId),
        );
    assert.deepEqual(
        remote.events.slice(beforeChange.events.length).filter(([action]) => action === 'delete'),
        oldFirst.map(({ sourceId }) => ['delete', sourceId]),
    );
    assert.deepEqual(
        remote.events.slice(beforeChange.events.length).filter(([action]) => action === 'add'),
        sampleAdds,
    );
});

test('pipeline applies environment read resilience and preserves source IDs when a repeated listing recovers', (t) => {
    const f = fixture(t, {
        NLM_READ_TIMEOUT_MS: '12000',
        NLM_READ_MAX_ATTEMPTS: '3',
        NLM_READ_RETRY_DELAY_MS: '1',
        NLM_READ_RETRY_MAX_DELAY_MS: '1',
        NLM_READ_TOTAL_TIMEOUT_MS: '36000',
    });
    f.saveRemote({ transientListFailures: 1 });
    const first = f.pipeline();
    expectExit(first, 0);
    assert.match(first.stdout, /NLM leituras: timeout por tentativa=12000 ms/);
    assert.match(first.stdout + first.stderr, /NLM source list: tentativa 1\/3 falhou \(limite de requisições\)/);
    assert((f.readRemote().listAttempts ?? 0) >= 2);
    const sources = f.readRemote().sources;
    assert.equal(f.readRemote().events.filter(([action]) => action === 'add').length, 2);
    const active = required(f.readState()[0]).active;
    f.saveRemote({ transientListFailures: 1 });
    const repeated = f.pipeline();
    expectExit(repeated, 0);
    assert.match(repeated.stdout + repeated.stderr, /NLM source list: tentativa 1\/3 falhou/);
    assert.match(repeated.stdout, /PULADO/);
    assert.deepEqual(f.readRemote().sources, sources);
    assert.deepEqual(required(f.readState()[0]).active, active);
    assert.equal(f.readRemote().events.filter(([action]) => action === 'add').length, 2);
});

test('treats an invalid source list as pending and supports an offline dry run', (t) => {
    const f = fixture(t);
    f.saveRemote({ badList: true });
    expectExit(f.pipeline(), 1);
    assert.deepEqual(f.readRemote().events, []);
    assert.equal(required(f.readState()[0]).status, 'PARCIAL');
    const previous = f.readState();
    f.config.runtime.binaries.nlm = './missing-cli';
    writeJson(f.configPath, f.config);
    expectExit(f.pipeline('--dry-run'), 0);
    assert.deepEqual(f.readState(), previous);
});

test('repository identity is stable across selections and clones with a different origin are rejected', async (t) => {
    const f = fixture(t);
    const original = required((await loadPipelineConfig(f.configPath)).tasks[0]);
    f.config.groups.push({
        id: 'other',
        notebookId: 'different',
        repos: [{ name: 'sample', url: 'https://example.invalid/different.git' }],
    });
    writeJson(f.configPath, f.config);
    const { tasks } = await loadPipelineConfig(f.configPath);
    assert.equal(required(tasks[0]).localDirName, original.localDirName);
    assert.equal(required(tasks[0]).stateKey, original.stateKey);
    assert.notEqual(required(tasks[1]).localDirName, required(tasks[0]).localDirName);
    assert.notEqual(required(tasks[1]).stateKey, required(tasks[0]).stateKey);

    const destination = path.join(f.dir, 'repos', original.localDirName);
    fs.mkdirSync(path.dirname(destination));
    git(f.dir, 'clone', f.gitRepo, destination);
    git(destination, 'remote', 'set-url', 'origin', 'https://example.invalid/wrong.git');
    const result = f.pipeline('--group', 'fixtures');
    expectExit(result, 1);
    assert.match(result.stderr, /origin da copia local difere/);
    assert.deepEqual(f.readRemote().events, []);
});

test('isolates task exceptions and keeps the final summary and log for the other worker', (t) => {
    const f = fixture(t, { FORCE_COLOR: '1', NO_COLOR: undefined, NODE_DISABLE_COLORS: undefined });
    const broken = path.join(f.dir, 'broken.json');
    writeJson(broken, { ignore: { customPatterns: {} } });
    f.config.profiles.broken = { repomix: broken };
    f.config.groups[0].repos.unshift({ name: 'broken', url: f.gitRepo, profile: 'broken' });
    f.config.defaults.sourcePrefix = 'git-fixture-';
    writeJson(f.configPath, f.config);
    const result = f.pipeline('--skip-upload');
    expectExit(result, 1);
    assert.match(result.stdout, /RESUMO FINAL/);
    assert.match(result.stdout, /broken.*ERRO_TAREFA/);
    assert.match(result.stdout, /sample.*LOCAL_OK/);
    assert.equal(fs.existsSync(path.join(f.dir, 'pipeline.lock')), false);
    const logs = path.join(f.dir, 'logs');
    const log = fs.readFileSync(path.join(logs, required(fs.readdirSync(logs)[0])), 'utf8');
    assert.match(log, /RESUMO FINAL/);
    assert(result.stdout.includes('\u001b['));
    assert(result.stderr.includes('\u001b['));
    assert.equal(stripVTControlCharacters(log), log);
    for (const output of [result.stdout, result.stderr, log]) assert.doesNotMatch(output, /git-fixture/);
    assert.match(log, /\*\*\*-sample/);
});

test('lock rejects a second owner and JSON replacement leaves a readable state', (t) => {
    const dir = temporary(t);
    const file = path.join(dir, 'pipeline.lock');
    const alive = (pid: number) => pid === process.pid;
    const release = acquireLock(file, alive);
    assert.throws(() => acquireLock(file, alive), /Outra instancia/);
    release();
    fs.writeFileSync(file, 'PID=1\n');
    acquireLock(file, alive)();
    const state = path.join(dir, 'state.json');
    writeJsonAtomic(state, { first: true });
    writeJsonAtomic(state, { second: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(state, 'utf8')), { second: true });
    assert.deepEqual(fs.readdirSync(dir), ['state.json']);
});

test('integrates generators from a private snapshot and publishes local code, graph and index artifacts', async (t) => {
    const f = fixture(t);
    f.config.defaults.enableCodegraph = true;
    f.config.runtime.binaries.codegraph = launcher(f.dir, 'codegraph');
    const graphProfile = path.join(f.dir, 'codegraph-profile.json');
    writeJson(graphProfile, { fixture: true });
    f.config.profiles.springboot.codegraph = graphProfile;
    fs.writeFileSync(path.join(f.gitRepo, '.codegraphrc.json'), '{"tracked":true}');
    git(f.gitRepo, 'add', '.codegraphrc.json');
    const commit = git(
        f.gitRepo,
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '-m',
        'add tracked config',
    );
    assert(commit);
    writeJson(f.configPath, f.config);
    const result = f.pipeline('--skip-upload');
    expectExit(result, 0);
    const {
        tasks: [task],
    } = await loadPipelineConfig(f.configPath);
    assert(task);
    const checkout = path.join(f.dir, 'repos', task.localDirName);
    assert.equal(fs.readFileSync(path.join(checkout, '.codegraphrc.json'), 'utf8'), '{"tracked":true}');
    assert(!fs.existsSync(path.join(checkout, 'repomix.config.json')));
    const output = artifactTerritory(f.dir, task);
    const directory = path.join(output, required(fs.readdirSync(output)[0]));
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8')) as ArtifactManifest;
    assert.equal(manifest.commit, git(f.gitRepo, 'rev-parse', 'HEAD'));
    assert.equal(manifest.coverage.code.included, 1);
    assert.equal(manifest.coverage.graph.symbols, 1);
    assert.deepEqual(
        manifest.artifacts.map(({ displayTitle, sections }) => [displayTitle, sections]),
        [
            ['sample-code.md', ['codigo']],
            ['sample-context.md', ['grafo', 'indice']],
        ],
    );
    assert.match(fs.readFileSync(path.join(directory, 'sample-code.md'), 'utf8'), /L000003 \| const fixture = true;/);
    assert.match(result.stdout, /2 documento\(s\) publicável\(is\) \| limites efetivos/);
    assert.match(result.stdout, /sample-code\.md \| \d+ palavras, \d+ bytes com transporte/);
    f.config.defaults.graphFormat = 'compact';
    writeJson(f.configPath, f.config);
    expectExit(f.pipeline('--skip-upload'), 0);
    assert.deepEqual(fs.readdirSync(output), [path.basename(directory)]);
    assert.deepEqual(readManifest(directory), manifest);
    assert.partialDeepStrictEqual(manifest.packaging, { policy: 'hybrid', graphFormat: 'compact-v2' });
    const markdown = fs.readFileSync(path.join(directory, 'sample-context.md'), 'utf8');
    assert.match(markdown, /Símbolo S1 \{"name":"fixture"/);
    assert.doesNotMatch(markdown, /L000003 \| const fixture = true;/);
    assert.deepEqual(f.readRemote().events, []);
});

test('integrates generators installed locally and scores the controlled Notebook fixture without account access', async (t) => {
    const repomix = resolvePipelineExecutable('repomix', 'repomix', root);
    const codegraph = resolvePipelineExecutable('codegraph', 'codegraph', root);
    if (!repomix || !codegraph) return t.skip('Repomix ou CodeGraph indisponível');
    const f = fixture(t);
    const openFixture = (revision: string) => path.join(root, 'eval', 'fixtures', 'revision-' + revision);
    git(f.gitRepo, 'rm', 'index.js');
    git(f.gitRepo, 'config', 'core.autocrlf', 'false');
    fs.cpSync(openFixture('a'), f.gitRepo, { recursive: true });
    fs.writeFileSync(path.join(f.gitRepo, '.gitignore'), 'ignored.js\n');
    git(f.gitRepo, 'add', '.');
    fs.writeFileSync(path.join(f.gitRepo, 'ignored.js'), 'function ignoredByGit() {}\n');
    git(f.gitRepo, 'add', '-f', 'ignored.js');
    git(f.gitRepo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'revision A');
    const graphConfig = path.join(f.dir, 'codegraph.json');
    writeJson(graphConfig, {});
    writeJson(f.profile, { include: ['**/*.js'], ignore: { useGitignore: true } });
    f.config.defaults.enableCodegraph = true;
    f.config.runtime.binaries = { repomix, codegraph };
    f.config.profiles.springboot.codegraph = graphConfig;
    writeJson(f.configPath, f.config);
    const {
        tasks: [task],
    } = await loadPipelineConfig(f.configPath);
    assert(task);
    const output = path.join(f.dir, 'repos', '.artifacts', hashIdentity(task.stateKey).slice(0, 16));
    const generate = () => {
        expectExit(f.pipeline('--skip-upload'), 0);
        const commit = git(f.gitRepo, 'rev-parse', 'HEAD');
        const manifests = fs.readdirSync(output).map((directory) => path.join(output, directory, 'manifest.json'));
        return required(
            manifests.find((file) => {
                const manifest = JSON.parse(fs.readFileSync(file, 'utf8')) as ArtifactManifest;
                return (
                    manifest.commit === commit &&
                    manifest.packaging.policy === 'hybrid' &&
                    manifest.packaging.graphFormat === 'compact-v2'
                );
            }),
        );
    };
    const fileA = generate();
    const manifestA = JSON.parse(fs.readFileSync(fileA, 'utf8')) as ArtifactManifest;
    assert.equal(manifestA.generation_id, path.basename(path.dirname(fileA)));
    assert(required(manifestA.coverage.graph.symbols) > 0);
    assert.equal(
        required(manifestA.inventory.find(({ path: file }) => file === 'excluded/reconcile.js')).inclusion,
        'not_exported',
    );
    assert.equal(
        required(manifestA.inventory.find(({ path: file }) => file === 'ignored.js')).inclusion,
        'not_exported',
    );
    fs.cpSync(openFixture('b'), f.gitRepo, { recursive: true });
    // The two fixtures have equal byte lengths and can share Git's timestamp granularity on Windows.
    git(f.gitRepo, 'add', '--renormalize', 'orders.js');
    git(f.gitRepo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'revision B');
    const fileB = generate();
    const answers = path.join(f.dir, 'answers.jsonl');
    const block = manifestA.evidence.find(
        ({ path: file, first, last }) => file === 'orders.js' && first <= 3 && last >= 3,
    );
    assert(block);
    fs.writeFileSync(
        answers,
        JSON.stringify({
            id: 'localizacao',
            answer: 'orders.js, linha 3.',
            citations: [
                {
                    revision: 'a',
                    repo_identity: manifestA.repo_identity,
                    commit: manifestA.commit,
                    snapshot_id: manifestA.snapshot_id,
                    path: 'orders.js',
                    first: 3,
                    last: 3,
                    evidence_id: block.id,
                    excerpt: 'export function checkout(order, handlers) {',
                },
            ],
        }) + '\n',
    );
    const score = run(process.execPath, [path.join(root, 'tools', 'score-notebook-answers.ts'), answers, fileA, fileB]);
    expectExit(score, 0);
    assert.deepEqual(Object.values(JSON.parse(score.stdout).passed_checks), [1, 1, 1, 1, 1, 1]);
    assert.deepEqual(f.readRemote().events, []);
});

test('streamed word counts match unsplit counts and tool credentials are isolated', async (t) => {
    const dir = temporary(t);
    const file = path.join(dir, 'stream.txt');
    const content = 'a'.repeat(65535) + '😀 followed_by words';
    fs.writeFileSync(file, content);
    const valid = await validateFileForNotebookLM(file, { checksum: true });
    assert.equal(valid.words, countWords(content));
    assert.match(required(valid.checksum), /^[a-f0-9]{64}$/);
    assert.equal((await validateFileForNotebookLM(file, { maxWords: 1 })).ok, false);
    const previous = { git: process.env.GIT_TOKEN, nlm: process.env.NLM_TOKEN };
    t.after(() => {
        for (const [key, value] of [
            ['GIT_TOKEN', previous.git],
            ['NLM_TOKEN', previous.nlm],
        ] as const) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    process.env.GIT_TOKEN = 'git-fixture';
    process.env.NLM_TOKEN = 'nlm-fixture';
    assert.equal(commandEnvironment('nlm').NLM_TOKEN, 'nlm-fixture');
    assert.equal(commandEnvironment('repomix').NLM_TOKEN, undefined);
    assert.equal(commandEnvironment('nlm').GIT_TOKEN, undefined);
    assert.equal(commandEnvironment('git').GIT_TOKEN, undefined);
    const credentialEnv = gitAuthEnvironment('https://one.example.invalid/project.git', true);
    const lookup = (url: string) =>
        run('git', ['config', '--get-urlmatch', 'http.extraHeader', url], {
            env: {
                ...commandEnvironment('git'),
                ...credentialEnv,
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_CONFIG_GLOBAL: path.join(dir, 'unused.gitconfig'),
            },
            cwd: dir,
        });
    const sameHost = lookup('https://one.example.invalid/project.git');
    expectExit(sameHost, 0);
    assert.match(sameHost.stdout, /Authorization: Basic /);
    expectExit(lookup('https://two.example.invalid/project.git'), 1);
    assert.deepEqual(gitAuthEnvironment('https://one.example.invalid/project.git', false), {});
});

function integrationPipelineFixture(t: TestContext, env: NodeJS.ProcessEnv = {}) {
    const f = fixture(t, env);
    f.config.defaults.integrations = { enabled: true };
    const backend = path.join(f.dir, 'backend origin');
    fs.mkdirSync(backend);
    git(backend, 'init', '-b', 'develop');
    const controller = [
        'import org.springframework.web.bind.annotation.RestController;',
        'import org.springframework.web.bind.annotation.RequestMapping;',
        'import org.springframework.web.bind.annotation.GetMapping;',
        '@RestController',
        '@RequestMapping("/api")',
        'class OrdersController {',
        '  @GetMapping("/orders")',
        '  public String orders() { return "orders"; }',
        '}',
    ].join('\n');
    fs.writeFileSync(path.join(backend, 'OrdersController.java'), controller);
    git(backend, 'add', '.');
    git(backend, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'backend');
    fs.writeFileSync(
        path.join(f.gitRepo, 'client.ts'),
        [
            'import { HttpClient } from "@angular/common/http";',
            'export class OrdersClient {',
            '  constructor(private readonly http: HttpClient) {}',
            '  list() { return this.http.get("https://orders.example.test/api/orders"); }',
            '}',
        ].join('\n'),
    );
    git(f.gitRepo, 'add', '.');
    git(f.gitRepo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'frontend');
    const backendProfile = path.join(f.dir, 'backend-profile.json');
    writeJson(f.profile, { fixtureFiles: ['client.ts'] });
    writeJson(backendProfile, { fixtureFiles: ['OrdersController.java'] });
    f.config.profiles.angular = { repomix: f.profile };
    f.config.profiles.springboot = { repomix: backendProfile };
    f.config.groups[0].repos[0].profile = 'angular';
    f.config.groups[0].repos.push({
        name: 'orders',
        url: backend,
        integrations: { serviceId: 'orders-api', httpBaseUrls: ['https://orders.example.test'] },
    });
    writeJson(f.configPath, f.config);
    const catalogs = (): Array<{ directory: string; catalog: IntegrationCatalog }> => {
        const base = path.join(f.dir, 'repos', '.integrations');
        return fs.readdirSync(base).map((name) => ({
            directory: path.join(base, name),
            catalog: JSON.parse(fs.readFileSync(path.join(base, name, 'catalog.json'), 'utf8')) as IntegrationCatalog,
        }));
    };
    return { ...f, backend, controller, catalogs };
}

interface PhaseEvent {
    kind: string;
    repo?: string;
    command?: string;
}

function trackGitBarrier(f: ReturnType<typeof fixture>, lastRepo: string, projects: number) {
    const executable = resolvePipelineExecutable('git', 'git', f.dir);
    assert(executable);
    const script = path.join(f.dir, 'git barrier.cjs');
    fs.writeFileSync(
        script,
        `
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const [, ...args] = process.argv.slice(2);
const settings = JSON.parse(fs.readFileSync(path.join(__dirname, 'phase-settings.json'), 'utf8'));
const eventsFile = path.join(__dirname, 'phase-events.jsonl');
const events = () => fs.readFileSync(eventsFile, 'utf8').split('\\n').filter(Boolean).map(JSON.parse);
const record = event => fs.appendFileSync(eventsFile, JSON.stringify(event) + '\\n');
const completed = () => new Set(events().filter(event => ['git-ready', 'git-failed'].includes(event.kind)).map(event => event.repo));
const cloned = args[0] === 'clone';
const directory = cloned ? args.at(-1) : args[0] === '-C' ? args[1] : '';
const repo = path.basename(directory || '');
const ready = cloned || args.includes('reset');
(async () => {
    if (repo === settings.failRepo && (cloned || args.includes('fetch'))) {
        record({kind: 'git-failed', repo});
        process.stderr.write('fixture Git failure\\n');
        process.exitCode = 1;
        return;
    }
    if (args.some(arg => ['ls-tree', 'cat-file'].includes(arg))) {
        if (completed().size !== settings.projects) throw new Error('Snapshot inspected before the Git barrier');
        record({kind: 'snapshot', repo});
    }
    const result = spawnSync(${JSON.stringify(executable)}, args, {encoding: null, stdio: ['inherit', 'pipe', 'pipe'], windowsHide: true});
    if (result.error) throw result.error;
    if (result.status !== 0) {
        if (ready || args.includes('fetch')) record({kind: 'git-failed', repo});
        if (result.stderr) process.stderr.write(result.stderr);
        process.exitCode = result.status || 1;
        return;
    }
    if (ready && repo === settings.lastRepo && completed().size < settings.projects - 1) {
        await new Promise((resolve, reject) => {
            const watcher = fs.watch(eventsFile, () => check());
            const timer = setTimeout(() => { watcher.close(); reject(new Error('Git peer barrier timed out')); }, 10000);
            const check = () => {
                if (completed().size < settings.projects - 1) return;
                clearTimeout(timer);
                watcher.close();
                resolve();
            };
            check();
        });
    }
    if (ready) record({kind: 'git-ready', repo});
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
})().catch(error => { console.error(error.message); process.exitCode = 1; });
`,
    );
    f.config.runtime.binaries.git = writeLauncher(f.dir, 'git tracker', script, 'git');
    writeJson(f.configPath, f.config);
    const eventsFile = path.join(f.dir, 'phase-events.jsonl');
    return {
        run(selections: number, failRepo?: string) {
            fs.writeFileSync(eventsFile, '');
            writeJson(path.join(f.dir, 'phase-settings.json'), { projects, selections, lastRepo, failRepo });
            return f.pipeline();
        },
        events: (): PhaseEvent[] =>
            fs
                .readFileSync(eventsFile, 'utf8')
                .split('\n')
                .filter(Boolean)
                .map((line) => JSON.parse(line) as PhaseEvent),
    };
}

test('ten projects reconcile the last HTTP and RabbitMQ caller with the first provider after a global Git barrier', async (t) => {
    const f = integrationPipelineFixture(t);
    f.config.runtime.concurrency = 4;
    f.config.defaults.integrations = { enabled: true, rabbitmq: { broker: 'fixture', virtualHost: '/orders' } };
    const publisher = [
        'import org.springframework.amqp.rabbit.core.RabbitTemplate;',
        'class Publisher {',
        '  private RabbitTemplate rabbit;',
        '  void send(Object payload) { rabbit.convertAndSend("", "orders.created", payload); }',
        '}',
    ].join('\n');
    fs.writeFileSync(path.join(f.gitRepo, 'Publisher.java'), publisher);
    git(f.gitRepo, 'add', '.');
    git(f.gitRepo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'publisher');
    fs.writeFileSync(
        path.join(f.backend, 'Listener.java'),
        [
            'import org.springframework.amqp.rabbit.annotation.RabbitListener;',
            'class Listener {',
            '  @RabbitListener(queues = "orders.created")',
            '  void receive(String payload) {}',
            '}',
        ].join('\n'),
    );
    git(f.backend, 'add', '.');
    git(f.backend, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'listener');
    writeJson(f.profile, { fixtureFiles: ['client.ts', 'Publisher.java'] });
    writeJson(path.join(f.dir, 'backend-profile.json'), { fixtureFiles: ['OrdersController.java', 'Listener.java'] });
    const fillerOrigin = path.join(f.dir, 'filler origin');
    fs.mkdirSync(fillerOrigin);
    git(fillerOrigin, 'init', '-b', 'develop');
    fs.writeFileSync(path.join(fillerOrigin, 'index.js'), 'export const value = 1;\n');
    git(fillerOrigin, 'add', '.');
    git(fillerOrigin, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'filler');
    const fillerProfile = path.join(f.dir, 'filler-profile.json');
    writeJson(fillerProfile, {});
    f.config.profiles.filler = { repomix: fillerProfile };
    const caller = required(f.config.groups[0].repos[0]);
    const provider = required(f.config.groups[0].repos[1]);
    const fillers = Array.from({ length: 8 }, (_, index) => ({
        name: `filler-${index}`,
        url: fillerOrigin,
        profile: 'filler',
    }));
    f.config.groups[0].repos = [provider, ...fillers, caller];
    writeJson(f.configPath, f.config);
    const tasks = (await loadPipelineConfig(f.configPath)).tasks;
    const first = required(tasks[0]);
    const last = required(tasks[9]);
    const tracked = trackGitBarrier(f, last.localDirName, 10);
    expectExit(tracked.run(10), 0);
    const events = tracked.events();
    const gitReady = events.filter(({ kind }) => kind === 'git-ready');
    assert.equal(gitReady.length, 10);
    assert.equal(gitReady.at(-1)?.repo, last.localDirName);
    const firstSelection = events.findIndex(({ kind }) => kind === 'selection-start');
    assert(firstSelection > events.findLastIndex(({ kind }) => kind === 'git-ready'));
    assert(
        events.findIndex(({ kind }) => kind === 'notebook') >
            events.findLastIndex(({ kind }) => kind === 'selection-ready'),
    );
    const initialCatalog = required(f.catalogs()[0]);
    assert.equal(initialCatalog.catalog.projects.length, 10);
    const relations = initialCatalog.catalog.relations;
    assert.deepEqual(relations.map(({ protocol }) => protocol).sort(), ['amqp', 'http']);
    for (const relation of relations) {
        assert.equal(relation.resolution, 'resolved');
        assert.equal(relation.source.projectKey, last.stateKey);
        assert(relation.targets.some(({ projectKey }) => projectKey === first.stateKey));
    }
    const states = (): Record<string, FixtureState> =>
        JSON.parse(fs.readFileSync(f.stateFile, 'utf8')) as Record<string, FixtureState>;
    const initialStates = states();
    for (const task of [first, last]) {
        const generation = required(initialStates[task.stateKey]).generationId;
        const manifest = readManifest(path.join(artifactTerritory(f.dir, task), generation));
        const projection = manifest.integrations as { relations: IntegrationCatalog['relations'] };
        assert.deepEqual(projection.relations.map(({ id }) => id).sort(), relations.map(({ id }) => id).sort());
        const body = fs.readFileSync(
            path.join(
                artifactTerritory(f.dir, task),
                generation,
                required(manifest.artifacts.find(({ category }) => category === 'context')).localPath,
            ),
            'utf8',
        );
        for (const relation of relations) assert(body.includes(relation.id));
    }
    const initialRemote = f.readRemote();
    const repeated = tracked.run(10);
    expectExit(repeated, 0);
    expectReadOnlyRemote(initialRemote, f.readRemote());
    assert.equal(tracked.events().filter(({ kind }) => kind === 'selection-start').length, 10);
    assert.equal((repeated.stdout.match(/Descoberta executada no snapshot selecionado/g) ?? []).length, 10);
    assert.deepEqual(states(), initialStates);

    fs.writeFileSync(path.join(f.gitRepo, 'Publisher.java'), '\n' + publisher);
    git(f.gitRepo, 'add', '.');
    git(
        f.gitRepo,
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '-m',
        'move publisher evidence',
    );
    expectExit(tracked.run(10), 0);
    const changed = states();
    assert.equal(required(changed[first.stateKey]).snapshotId, required(initialStates[first.stateKey]).snapshotId);
    assert.notEqual(required(changed[first.stateKey]).fingerprint, required(initialStates[first.stateKey]).fingerprint);
    assert.notEqual(required(changed[last.stateKey]).snapshotId, required(initialStates[last.stateKey]).snapshotId);
    for (const filler of tasks.slice(1, 9)) assert.deepEqual(changed[filler.stateKey], initialStates[filler.stateKey]);
    const changedCatalog = required(f.catalogs()[0]);
    assert.notEqual(changedCatalog.catalog.fingerprint, initialCatalog.catalog.fingerprint);
    const changedPublisher = required(changedCatalog.catalog.relations.find(({ protocol }) => protocol === 'amqp'));
    assert.notEqual(
        changedPublisher.source.commit,
        required(relations.find(({ protocol }) => protocol === 'amqp')).source.commit,
    );

    const failed = tracked.run(9, last.localDirName);
    expectExit(failed, 1);
    assert(!tracked.events().some(({ kind, repo }) => kind === 'snapshot' && repo === last.localDirName));
    assert.deepEqual(states()[last.stateKey], changed[last.stateKey]);
    const partial = required(f.catalogs()[0]);
    assert.equal(partial.catalog.projects.length, 9);
    assert.equal(partial.catalog.relations.length, 0);
    assert(partial.catalog.unavailableProjects.some(({ projectKey }) => projectKey === last.stateKey));
    const receipt = JSON.parse(fs.readFileSync(path.join(partial.directory, 'publication.json'), 'utf8')) as {
        complete: boolean;
    };
    assert.equal(receipt.complete, false);
});

test('a filtered integration run preserves catalogs and publication receipts in an unselected notebook', (t) => {
    const f = integrationPipelineFixture(t);
    required(f.config.groups[0].repos[1]).notebookId = 'other-notebook';
    writeJson(f.configPath, f.config);
    expectExit(f.pipeline(), 0);
    const other = required(f.catalogs().find(({ catalog }) => catalog.notebookId === 'other-notebook'));
    const filenames = ['catalog.json', 'publication.json'].map((name) => path.join(other.directory, name));
    const before = filenames.map((filename) => fs.readFileSync(filename));
    assert.equal((JSON.parse(required(before[1]).toString('utf8')) as { complete: boolean }).complete, true);
    const stateBefore = f.readState().find(({ notebookId }) => notebookId === 'other-notebook');
    expectExit(f.pipeline('--repo', 'sample'), 0);
    for (const [index, filename] of filenames.entries()) assert.deepEqual(fs.readFileSync(filename), before[index]);
    assert.deepEqual(
        f.readState().find(({ notebookId }) => notebookId === 'other-notebook'),
        stateBefore,
    );
});

test('a selected project with integration disabled invalidates coverage of its unselected peers in the same scope', async (t) => {
    const f = integrationPipelineFixture(t);
    expectExit(f.pipeline(), 0);
    const initial = required(f.catalogs()[0]);
    const receiptPath = path.join(initial.directory, 'publication.json');
    assert.equal((JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as { complete: boolean }).complete, true);
    const tasks = (await loadPipelineConfig(f.configPath)).tasks;
    const provider = required(tasks[1]);
    const previousState = (JSON.parse(fs.readFileSync(f.stateFile, 'utf8')) as Record<string, FixtureState>)[
        provider.stateKey
    ];
    const remote = f.readRemote();
    required(f.config.groups[0].repos[0]).integrations = { enabled: false };
    writeJson(f.configPath, f.config);
    expectExit(f.pipeline('--repo', 'sample'), 0);
    const partial = required(f.catalogs()[0]);
    assert.equal(partial.catalog.projects.length, 0);
    assert.equal(partial.catalog.relations.length, 0);
    assert.deepEqual(
        partial.catalog.unavailableProjects
            .map(({ sourceName, reason }) => ({ sourceName, reason }))
            .sort((left, right) => left.sourceName.localeCompare(right.sourceName)),
        [
            { sourceName: 'orders', reason: 'not_selected' },
            { sourceName: 'sample', reason: 'integrations_disabled' },
        ],
    );
    assert.equal((JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as { complete: boolean }).complete, false);
    assert.deepEqual(
        (JSON.parse(fs.readFileSync(f.stateFile, 'utf8')) as Record<string, FixtureState>)[provider.stateKey],
        previousState,
    );
    const previousProvider = required(remote.sources.find(({ title }) => title === 'orders-context.md'));
    assert.deepEqual(
        f.readRemote().sources.find(({ id }) => id === previousProvider.id),
        previousProvider,
    );
});

test('cached projects without integration defer Notebook reconciliation until the final phase', (t) => {
    const f = fixture(t);
    f.config.groups[0].repos.push({ name: 'second', url: f.gitRepo });
    writeJson(f.configPath, f.config);
    expectExit(f.pipeline(), 0);
    const remote = f.readRemote();
    const repeated = f.pipeline();
    expectExit(repeated, 0);
    const finalPhase = repeated.stdout.indexOf('[FASE 4/4 ARTEFATOS E PUBLICAÇÃO]');
    const firstReconciliation = repeated.stdout.indexOf(
        'Reconciliando publicação remota com os artefatos canônicos em cache',
    );
    assert(finalPhase >= 0 && firstReconciliation > finalPhase);
    assert.equal(
        (repeated.stdout.match(/Reconciliando publicação remota com os artefatos canônicos em cache/g) ?? []).length,
        2,
    );
    assert.doesNotMatch(repeated.stdout, /Snapshot: \d+ entrada\(s\)/);
    expectReadOnlyRemote(remote, f.readRemote());
});

test('integration pipeline reconciles all projects before upload and refreshes the caller when only the target changes', async (t) => {
    const f = integrationPipelineFixture(t);
    expectExit(f.pipeline(), 0);
    const first = required(f.catalogs()[0]);
    const relation = required(first.catalog.relations.find((item) => item.protocol === 'http'));
    assert.equal(relation.resolution, 'resolved');
    assert.equal(relation.targets[0]?.sourceName, 'orders');
    assert(relation.evidence.some((item) => item.path === 'client.ts'));
    assert(relation.evidence.some((item) => item.path === 'OrdersController.java'));
    assert.equal(
        f.readRemote().sources.filter((source) => ['sample-context.md', 'orders-context.md'].includes(source.title))
            .length,
        2,
    );
    assert.equal(
        (JSON.parse(fs.readFileSync(path.join(first.directory, 'publication.json'), 'utf8')) as { complete: boolean })
            .complete,
        true,
    );
    const originalFrontend = required(f.readRemote().sources.find((source) => source.title === 'sample-context.md'));
    assert.match(required(originalFrontend.content), /## Integrações/);
    const beforeRepeat = f.readRemote();
    const repeated = f.pipeline();
    expectExit(repeated, 0);
    assert.equal((repeated.stdout.match(/Descoberta executada no snapshot selecionado/g) ?? []).length, 2);
    assert.match(repeated.stdout, /PULADO/);
    expectReadOnlyRemote(beforeRepeat, f.readRemote());

    fs.writeFileSync(path.join(f.backend, 'OrdersController.java'), '\n' + f.controller);
    git(f.backend, 'add', '.');
    git(
        f.backend,
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '-m',
        'move endpoint',
    );
    expectExit(f.pipeline(), 0);
    const updatedFrontend = required(f.readRemote().sources.find((source) => source.title === 'sample-context.md'));
    assert.notEqual(updatedFrontend.id, originalFrontend.id);
    const updated = required(f.catalogs()[0]);
    assert.notEqual(updated.catalog.fingerprint, first.catalog.fingerprint);
    const updatedRelation = required(updated.catalog.relations.find((item) => item.protocol === 'http'));
    assert.equal(updatedRelation.resolution, 'resolved');
    assert.notEqual(updatedRelation.targets[0]?.commit, relation.targets[0]?.commit);
    assert.equal(updatedRelation.source.commit, relation.source.commit);

    const tasks = (await loadPipelineConfig(f.configPath)).tasks;
    const legacyCache = path.join(f.dir, 'repos', '.integration-cache');
    fs.mkdirSync(legacyCache, { recursive: true });
    fs.writeFileSync(
        path.join(legacyCache, `${path.basename(artifactTerritory(f.dir, required(tasks[0])))}.json`),
        '{broken',
    );
    const beforeRepair = f.readRemote();
    expectExit(f.pipeline(), 0);
    expectReadOnlyRemote(beforeRepair, f.readRemote());
});

test('SOAP pipeline joins HTTP headers, selected WSDL and a Java payload handler without redundant uploads on rediscovery', (t) => {
    const f = integrationPipelineFixture(t);
    fs.writeFileSync(
        path.join(f.gitRepo, 'client.ts'),
        [
            'import { HttpClient } from "@angular/common/http";',
            'export class OrdersClient {',
            '  constructor(private readonly http: HttpClient) {}',
            '  read() {',
            '    return this.http.post("https://orders.example.test/service", "<Envelope/>", { headers: {',
            '      "Content-Type": "text/xml; charset=utf-8",',
            '      SOAPAction: "urn:orders/read"',
            '    } });',
            '  }',
            '}',
        ].join('\n'),
    );
    fs.writeFileSync(
        path.join(f.backend, 'OrdersEndpoint.java'),
        [
            'import org.springframework.ws.server.endpoint.annotation.Endpoint;',
            'import org.springframework.ws.server.endpoint.annotation.PayloadRoot;',
            '@Endpoint',
            'public class OrdersEndpoint {',
            '  @PayloadRoot(namespace = "urn:orders", localPart = "ReadOrderRequest")',
            '  public void read(Object request) {}',
            '}',
        ].join('\n'),
    );
    fs.writeFileSync(
        path.join(f.backend, 'orders.wsdl'),
        [
            '<wsdl:definitions xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/"',
            '  xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/" xmlns:tns="urn:orders"',
            '  xmlns:xs="http://www.w3.org/2001/XMLSchema" targetNamespace="urn:orders">',
            '  <wsdl:types><xs:schema targetNamespace="urn:orders">',
            '    <xs:element name="ReadOrderRequest" type="xs:string"/>',
            '  </xs:schema></wsdl:types>',
            '  <wsdl:message name="ReadOrderInput">',
            '    <wsdl:part name="payload" element="tns:ReadOrderRequest"/>',
            '  </wsdl:message>',
            '  <wsdl:portType name="OrdersPort">',
            '    <wsdl:operation name="ReadOrder"><wsdl:input message="tns:ReadOrderInput"/></wsdl:operation>',
            '  </wsdl:portType>',
            '  <wsdl:binding name="OrdersBinding" type="tns:OrdersPort">',
            '    <soap:binding style="document" transport="http://schemas.xmlsoap.org/soap/http"/>',
            '    <wsdl:operation name="ReadOrder">',
            '      <soap:operation soapAction="urn:orders/read"/>',
            '      <wsdl:input><soap:body use="literal"/></wsdl:input>',
            '    </wsdl:operation>',
            '  </wsdl:binding>',
            '  <wsdl:service name="OrdersService"><wsdl:port name="OrdersPort" binding="tns:OrdersBinding">',
            '    <soap:address location="https://orders.example.test/service"/>',
            '  </wsdl:port></wsdl:service>',
            '</wsdl:definitions>',
        ].join('\n'),
    );
    writeJson(path.join(f.dir, 'backend-profile.json'), { fixtureFiles: ['OrdersEndpoint.java', 'orders.wsdl'] });
    for (const repository of [f.gitRepo, f.backend]) {
        git(repository, 'add', '.');
        git(
            repository,
            '-c',
            'user.name=Fixture',
            '-c',
            'user.email=fixture@example.invalid',
            'commit',
            '-m',
            'SOAP fixture',
        );
    }
    expectExit(f.pipeline(), 0);
    const catalog = required(f.catalogs()[0]).catalog;
    assert.equal(catalog.relations.length, 1);
    const relation = required(catalog.relations[0]);
    assert.equal(relation.protocol, 'soap');
    assert.equal(relation.resolution, 'resolved');
    assert.equal(relation.transport.destinationBasis, 'code');
    assert.equal(relation.targets[0]?.sourceName, 'orders');
    for (const filename of ['client.ts', 'orders.wsdl', 'OrdersEndpoint.java'])
        assert(relation.evidence.some(({ path: source, excerpt }) => source === filename && excerpt.length > 0));
    assert(
        relation.evidence.some(
            ({ path: source, first, last }) => source === 'OrdersEndpoint.java' && first <= 5 && last >= 5,
        ),
    );
    const remote = f.readRemote();
    const published = remote.sources.filter(({ title }) => ['sample-context.md', 'orders-context.md'].includes(title));
    assert.equal(published.length, 2);
    for (const source of published) assert(required(source.content).includes(relation.id));
    const states = f.readState();
    const repeated = f.pipeline();
    expectExit(repeated, 0);
    assert.equal((repeated.stdout.match(/Descoberta executada no snapshot selecionado/g) ?? []).length, 2);
    expectReadOnlyRemote(remote, f.readRemote());
    assert.deepEqual(f.readState(), states);
});

test('integration pipeline keeps remote completeness false after a partial upload and resumes without duplicate sources', (t) => {
    const f = integrationPipelineFixture(t);
    f.saveRemote({ failGet: '2' });
    expectExit(f.pipeline(), 1);
    const first = required(f.catalogs()[0]);
    assert.equal(
        (JSON.parse(fs.readFileSync(path.join(first.directory, 'publication.json'), 'utf8')) as { complete: boolean })
            .complete,
        false,
    );
    assert(f.readState().some((state) => state.status === 'PARCIAL'));
    const additions = f.readRemote().events.filter(([action]) => action === 'add').length;
    f.saveRemote({ failGet: '' });
    expectExit(f.pipeline(), 0);
    assert.equal(f.readRemote().events.filter(([action]) => action === 'add').length, additions);
    assert.equal(
        (JSON.parse(fs.readFileSync(path.join(first.directory, 'publication.json'), 'utf8')) as { complete: boolean })
            .complete,
        true,
    );
    assert.equal(
        f.readRemote().sources.filter((source) => ['sample-context.md', 'orders-context.md'].includes(source.title))
            .length,
        2,
    );
});

test('integration pipeline reports filtered projects as unavailable without asserting a complete notebook', (t) => {
    const f = integrationPipelineFixture(t);
    expectExit(f.pipeline('--repo', 'sample'), 0);
    const first = required(f.catalogs()[0]);
    assert.equal(first.catalog.projects.length, 1);
    assert.equal(first.catalog.unavailableProjects[0]?.sourceName, 'orders');
    assert.equal(first.catalog.unavailableProjects[0]?.reason, 'not_selected');
    assert.equal(first.catalog.relations[0]?.resolution, 'unresolved');
    assert.equal(
        (JSON.parse(fs.readFileSync(path.join(first.directory, 'publication.json'), 'utf8')) as { complete: boolean })
            .complete,
        false,
    );
});

test('integration pipeline marks a project with extraction disabled as outside the confirmed integration coverage', (t) => {
    const f = integrationPipelineFixture(t);
    required(f.config.groups[0].repos[1]).integrations = { enabled: false };
    writeJson(f.configPath, f.config);
    expectExit(f.pipeline(), 0);
    const first = required(f.catalogs()[0]);
    assert.equal(first.catalog.projects.length, 1);
    assert.equal(first.catalog.unavailableProjects[0]?.reason, 'integrations_disabled');
    assert.equal(first.catalog.relations[0]?.resolution, 'unresolved');
    assert.equal(
        f.readRemote().sources.filter((source) => ['sample-context.md', 'orders-context.md'].includes(source.title))
            .length,
        2,
    );
    assert.equal(
        (JSON.parse(fs.readFileSync(path.join(first.directory, 'publication.json'), 'utf8')) as { complete: boolean })
            .complete,
        false,
    );
});

test('intelligent publication isolates ownership, resolves a live fixture HTTP pair locally and rejects stale IDs', (t) => {
    const baseline = '11111111-2222-4333-8444-555555555555',
        experimental = '22222222-2222-4333-8444-555555555555';
    const env = {
        NOTEBOOK_ID: baseline,
        NOTEBOOK_INTELLIGENT_ID: experimental,
        CONSULT_ALLOWED_NOTEBOOK_IDS: experimental,
        NOTEBOOK_QUERY_MODE: 'intelligent',
        NOTEBOOK_INTELLIGENT_PACKAGING: 'hybrid',
    };
    const f = integrationPipelineFixture(t, env);
    f.config.defaults.notebookId = baseline;
    writeJson(f.configPath, f.config);
    f.saveRemote({ sources: [], expectedNotebookId: baseline });
    expectExit(f.pipeline(), 0);
    const original = f.readState();
    const remote = f.readRemote();
    assert.equal(original.length, 2);
    assert(remote.sources.some((s) => s.title === 'sample-context.md'));
    f.saveRemote({ sources: [], expectedNotebookId: experimental, events: [] });
    expectExit(f.pipeline('--publication-target', 'intelligent'), 0);
    assert.deepEqual(
        f.readState().filter((s) => s.notebookId === baseline),
        original,
    );
    const published = f.readState().filter((s) => s.notebookId === experimental);
    assert.equal(published.length, 2);
    const directory = consultationsDirectory(f.dir);
    const catalog = sourceCatalog(
        experimental,
        'fixture',
        f.readRemote().sources.map((s) => ({ ...s, status: 2 })),
        JSON.parse(fs.readFileSync(f.stateFile, 'utf8')),
        (s) => s,
    );
    catalog.query_mode = 'intelligent';
    assert.deepEqual(catalog.groups.map((g) => g.category).sort(), ['code', 'code', 'context', 'context']);
    const hash = saveCatalog(directory, catalog);
    const lookup = (intent: string) =>
        recommendSources(directory, f.stateFile, consultationTargetPolicy(env), hash, { intent, terms: ['sample'] });
    const result = lookup('http');
    assert.equal(result.metrics.remote_queries, 0);
    assert.deepEqual(result.recommended_groups, [1, 2, 3, 4], JSON.stringify(result));
    assert.equal(result.dependencies[0]?.protocol, 'http');
    assert.equal(lookup('architecture').recommended_groups.length, 2);
    assert.equal(lookup('visual').recommended_groups.length, 2);
    f.saveRemote(remote);
    expectExit(f.pipeline('--publication-target', 'baseline'), 0);
    assert.deepEqual(
        f.readState().filter((s) => s.notebookId === experimental),
        published,
    );
    writeJson(f.stateFile, {});
    assert.throws(() => lookup('http'), /divergente/);
});

test('local-only commands reject publication, ambiguous packaging or activation without --skip-upload', () => {
    for (const args of [
        ['--local-packaging', 'hybrid'],
        ['--skip-upload', '--local-packaging', 'hybrid', '--publication-target', 'baseline'],
        ['--skip-upload', '--local-packaging', 'consolidated'],
        ['--adopt-local'],
        ['--skip-upload', '--adopt-local', '--dry-run'],
    ])
        assert.throws(() => parseCliArgs(args));
});
test('local-only packaging requires SQLite, never promotes dry runs, and keeps partial runs separate', (t) => {
    const f = integrationPipelineFixture(t, {
        NOTEBOOK_ID: '',
        NOTEBOOK_INTELLIGENT_ID: '',
        CONSULT_ALLOWED_NOTEBOOK_IDS: '',
        CONSULTATION_PROVIDER: 'local',
        NOTEBOOK_INTELLIGENT_PACKAGING: 'bad-remote-setting',
    });
    delete f.config.defaults.notebookId;
    f.config.runtime.binaries.nlm = path.join(f.dir, 'no-such-nlm');
    writeJson(f.configPath, f.config);
    const args = ['--skip-upload', '--local-packaging', 'hybrid'];
    const noDb = f.pipeline(...args);
    expectExit(noDb, 1);
    assert.match(noDb.stderr + noDb.stdout, /SQLite/);
    assert(!fs.existsSync(path.join(f.dir, 'repos', '.artifacts')));
    initializeWorkflowDb(f.dir);
    const catalogs = () => withWorkflowDb(f.dir, (db) => listLocalCatalogs(db).map(({ id }) => localCatalog(db, id)))!;
    expectExit(f.pipeline(...args, '--validate-only'), 0);
    assert.deepEqual(catalogs(), []);
    expectExit(f.pipeline(...args, '--dry-run'), 0);
    assert.deepEqual(catalogs(), []);
    expectExit(f.pipeline(...args), 0);
    const [full] = catalogs();
    assert(full);
    assert.equal(full.partial, false);
    assert.equal(full.projects.length, 2);
    assert(full.projects.every((project) => project.packaging === 'hybrid'));
    assert(full.relations.some((edge) => edge.protocol === 'http' && edge.resolution === 'resolved'));
    expectExit(f.pipeline('--skip-upload', '--repo', 'sample'), 0);
    const [partial, prior] = catalogs();
    assert(partial?.partial);
    assert.deepEqual(prior, full);
    assert.deepEqual(partial.unavailable, ['orders']);
    assert.equal(partial.projects.length, 1);
    assert.equal(partial.projects[0]?.packaging, 'hybrid');
    assert(!partial.relations.some((edge) => edge.resolution === 'resolved'));
    assert(!fs.existsSync(path.join(f.dir, 'repos', '.integrations')));
    assert.equal(
        withWorkflowDb(f.dir, (db) => db.prepare('SELECT count(*) AS n FROM pipeline_state').get()?.n),
        0,
    );
    assert.deepEqual(f.readRemote().events, []);
    expectExit(f.pipeline('--skip-upload', '--adopt-local', '--repo', 'sample'), 1);
});

test('local adoption verifies its remote anchor, preserves publication receipts and retains pinned bytes', (t) => {
    const f = integrationPipelineFixture(t);
    initializeWorkflowDb(f.dir);
    expectExit(f.pipeline(), 0);
    const { directory } = required(f.catalogs()[0]);
    const paths = ['catalog.json', 'publication.json'].map((name) => path.join(directory, name));
    const receipts = paths.map((file) => fs.readFileSync(file));
    const remote = f.readRemote();
    const args = ['--skip-upload', '--adopt-local', '--repo', 'sample'];
    expectExit(f.pipeline(...args), 0);
    const initial = withWorkflowDb(f.dir, (db) => {
        const catalog = localCatalog(db, required(listLocalCatalogs(db)[0]).id);
        const project = required(catalog.projects[0]);
        assert(catalog.partial);
        assert(!catalog.relations.some((edge) => edge.resolution === 'resolved'));
        db.exec(`INSERT INTO investigations (id,route_id,delivery_mode,revision,status,updated_at,provider)
            VALUES ('fixture','SUPPORT_NOTEBOOK','MARKDOWN_FILE',1,'AWAITING_USER_DECISION',1,'local')`);
        pinLocalCatalog(db, 'fixture', catalog.id, [project.id]);
        return path.join(f.dir, 'repos', '.artifacts', project.task.slice(0, 16), project.generation);
    })!;
    const manifestPath = path.join(initial, 'manifest.json');
    const original = fs.readFileSync(manifestPath);
    const manifest = readManifest(initial);
    writeJson(manifestPath, { ...manifest, source: 'altered' });
    expectExit(f.pipeline(...args), 1);
    fs.writeFileSync(manifestPath, original);
    fs.appendFileSync(path.join(f.gitRepo, 'client.ts'), '\n// new revision\n');
    git(f.gitRepo, 'add', 'client.ts');
    git(f.gitRepo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'revision');
    expectExit(f.pipeline('--skip-upload'), 0);
    assert.deepEqual(
        paths.map((file) => fs.readFileSync(file)),
        receipts,
    );
    assert.deepEqual(f.readRemote(), remote);
    expectExit(f.pipeline(), 0);
    assert(fs.existsSync(manifestPath));
    withWorkflowDb(f.dir, (db) => releaseLocalCatalog(db, 'fixture'));
    expectExit(f.pipeline(), 0);
    assert(!fs.existsSync(manifestPath));
});
