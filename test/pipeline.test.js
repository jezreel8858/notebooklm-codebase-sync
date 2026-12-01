'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { loadPipelineConfig } = require('../src/_lib_config');
const { countWords, validateFileForNotebookLM } = require('../src/_lib_limits');
const { acquireLock, commandEnvironment, gitAuthEnvironment, writeJsonAtomic } = require('../src/_lib_runtime');

const root = path.resolve(__dirname, '..');

function temporary(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline tests '));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    return directory;
}

function run(file, args, options = {}) {
    return spawnSync(file, args, { encoding: 'utf8', timeout: 90000, windowsHide: true, ...options });
}

function expectExit(result, status) {
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stdout + result.stderr);
}

function writeJson(file, value) {
    fs.writeFileSync(file, JSON.stringify(value));
}

function fakeTool() {
    const fs = require('node:fs');
    const path = require('node:path');
    const args = process.argv.slice(2);
    const tool = args.shift();
    if (tool === 'repomix') {
        if (process.env.GIT_TOKEN) throw new Error('Git credentials inherited by Repomix');
        const content = '## File: fixture.js\n\n~~~js\n' + 'const fixture = true;\n'.repeat(32) + '~~~\n';
        fs.writeFileSync('_repomix-full.md', content);
        return;
    }

    const stateFile = path.join(__dirname, 'fake-notebook.json');
    const remote = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const write = () => fs.writeFileSync(stateFile, JSON.stringify(remote));
    const command = args[1];
    if (command === 'list') {
        console.log(JSON.stringify(remote.badList ? {} : remote.sources));
    } else if (command === 'add') {
        if (process.env.GIT_TOKEN || process.env.NLM_TEST_TOKEN !== 'nlm-fixture') {
            throw new Error('Invalid child environment');
        }
        const title = path.basename(args[args.indexOf('--file') + 1]);
        remote.events.push(['add', title]);
        const failed = remote.failPart && title.startsWith('sample.2--');
        if (!failed) remote.sources.push({ id: String(remote.next++), title: title.replace(/\.md$/, '') });
        write();
        if (failed) process.exitCode = 1;
    } else if (command === 'delete') {
        const id = args[2];
        remote.events.push(['delete', id]);
        if (remote.failDelete) process.exitCode = 1;
        else remote.sources = remote.sources.filter((source) => source.id !== id);
        write();
    } else {
        throw new Error('Unknown mock command');
    }
}

function writeLauncher(dir, name, script, tool) {
    if (process.platform === 'win32') {
        const file = path.join(dir, name + '.cmd');
        fs.writeFileSync(file, '@echo off\r\n"' + process.execPath + '" "' + script + '" ' + tool + ' %*\r\n');
        return file;
    }
    const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
    const file = path.join(dir, name);
    fs.writeFileSync(file, '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(script) + ' ' + tool + ' "$@"\n', { mode: 0o700 });
    return file;
}

function launcher(dir, tool) {
    const script = path.join(dir, 'fake tool.js');
    fs.writeFileSync(script, '(' + fakeTool.toString() + ')();');
    return writeLauncher(dir, tool + ' launcher', script, tool);
}

test('setup installs missing tools locally, preserves configuration and makes login explicit', (t) => {
    const directory = temporary(t);
    for (const name of ['setup.js', 'package.json', '.env.example', 'pipeline.config.example.ts', 'pipeline.types.ts', 'src']) {
        fs.cpSync(path.join(root, name), path.join(directory, name), { recursive: true });
    }
    const bin = path.join(directory, 'path');
    const eventsFile = path.join(directory, 'setup-events');
    const script = path.join(directory, 'setup fixture.js');
    fs.mkdirSync(bin);
    function setupTool() {
        const assert = require('node:assert/strict');
        const fs = require('node:fs');
        const path = require('node:path');
        const [tool, ...args] = process.argv.slice(2);
        const record = (event) => fs.appendFileSync(path.join(__dirname, 'setup-events'), event + '\n');
        if (tool === 'npm' || tool === 'uv') {
            assert.notEqual(process.env.GIT_TOKEN, 'fixture-only');
            const prefix = args[args.indexOf('--prefix') + 1];
            const destination = tool === 'npm' ? path.join(prefix, 'node_modules', '.bin') : process.env.UV_TOOL_BIN_DIR;
            const name = tool === 'uv' ? 'nlm' : path.basename(prefix);
            record(name);
            fs.mkdirSync(destination, { recursive: true });
            const suffix = process.platform === 'win32' ? '.cmd' : '';
            fs.copyFileSync(path.join(__dirname, 'path', 'good-' + name + suffix), path.join(destination, name + suffix));
        } else if (tool.startsWith('good-')) {
            if (args.includes('login')) record('login');
            else console.log('fixture version graph.db --json --file --wait --confirm');
        } else {
            process.exitCode = 1;
        }
    }
    fs.writeFileSync(script, '(' + setupTool.toString() + ')();');
    for (const tool of ['npm', 'uv', 'codegraph', 'repomix', 'nlm', 'good-codegraph', 'good-repomix', 'good-nlm']) {
        writeLauncher(bin, tool, script, tool);
    }
    const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH };
    delete env.GIT_TOKEN;
    const invoke = (...args) => run(process.execPath, [path.join(directory, 'setup.js'), ...args], { env });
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

function git(directory, ...args) {
    const result = run('git', ['-C', directory, ...args]);
    expectExit(result, 0);
    return result.stdout.trim();
}

function fixture(t) {
    const dir = temporary(t);
    const gitRepo = path.join(dir, 'origin with space');
    fs.mkdirSync(gitRepo);
    git(gitRepo, 'init', '-b', 'develop');
    fs.writeFileSync(path.join(gitRepo, 'index.js'), 'const fixture = true;\n');
    git(gitRepo, 'add', 'index.js');
    git(gitRepo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture');
    const configPath = path.join(dir, 'config.json');
    const profile = path.join(dir, 'repomix-profile.json');
    const remoteFile = path.join(dir, 'fake-notebook.json');
    const stateFile = path.join(dir, '.pipeline-state.json');
    const config = {
        baseDir: dir,
        defaults: { enableCodegraph: false, notebookId: 'test notebook', uploadRetries: 0, limits: { rmMaxBytes: 550 } },
        profiles: { springboot: { repomix: profile } },
        runtime: { concurrency: 2, uploadConcurrency: 1, binaries: { repomix: launcher(dir, 'repomix'), nlm: launcher(dir, 'nlm') } },
        groups: [{ id: 'fixtures', repos: [{ name: 'sample', url: gitRepo }] }],
    };
    writeJson(profile, {});
    writeJson(configPath, config);
    writeJson(remoteFile, {
        sources: [{ id: 'old', title: 'sample.md' }, { id: 'other', title: 'manual.md' }],
        next: 1, events: [], failPart: false,
    });
    const readRemote = () => JSON.parse(fs.readFileSync(remoteFile, 'utf8'));
    const saveRemote = (values) => writeJson(remoteFile, { ...readRemote(), ...values });
    const readState = () => Object.values(JSON.parse(fs.readFileSync(stateFile, 'utf8')));
    const pipeline = (...args) => run(process.execPath, [path.join(root, 'pipeline.js'), '--config', configPath,
        '--env', path.join(dir, 'unused.env'), ...args], {
        env: { ...process.env, GIT_TOKEN: 'git-fixture', NLM_TEST_TOKEN: 'nlm-fixture' },
    });
    return { dir, config, configPath, profile, gitRepo, pipeline, readRemote, saveRemote, readState };
}

test('validation rejects unreadable or invalid profiles and empty selections', (t) => {
    const f = fixture(t);
    expectExit(f.pipeline('--validate-only', '--no-pause'), 0);
    expectExit(f.pipeline('--validate-only', '--repo', 'missing'), 1);
    fs.writeFileSync(f.profile, 'invalid');
    expectExit(f.pipeline('--validate-only'), 1);
    fs.unlinkSync(f.profile);
    expectExit(f.pipeline('--validate-only'), 1);
    assert.equal(fs.existsSync(path.join(f.dir, 'repos')), false);
});

test('retries a partial upload, preserves old sources until complete, and invalidates on profile changes', (t) => {
    const f = fixture(t);
    f.saveRemote({ failPart: true });
    expectExit(f.pipeline(), 1);
    const partial = f.readRemote();
    assert(partial.sources.some(({ id }) => id === 'old'));
    assert(!partial.events.some(([action]) => action === 'delete'));
    assert.equal(f.readState()[0].status, 'PARCIAL');
    const uploaded = f.readState()[0].receipts;
    assert(uploaded['sample.1.md']);

    f.saveRemote({ failPart: false, failDelete: true });
    expectExit(f.pipeline('--skip-git'), 1);
    const cleanupPending = f.readRemote();
    assert(cleanupPending.sources.some(({ id }) => id === 'old'));
    assert.equal(f.readState()[0].status, 'PARCIAL');
    assert.equal(cleanupPending.events.filter(([action, title]) => action === 'add' && title.startsWith('sample.1--')).length, 1);

    f.saveRemote({ failDelete: false });
    expectExit(f.pipeline('--skip-git'), 0);
    const published = f.readRemote();
    assert(!published.sources.some(({ id }) => id === 'old'));
    assert(published.sources.some(({ id }) => id === 'other'));
    assert.equal(f.readState()[0].status, 'OK');
    assert.equal(published.events.filter(([action]) => action === 'add').length,
        cleanupPending.events.filter(([action]) => action === 'add').length);
    const skipped = f.pipeline();
    expectExit(skipped, 0);
    assert.match(skipped.stdout, /PULADO/);
    assert.deepEqual(f.readRemote(), published);

    f.saveRemote({ sources: [...published.sources, { id: 'new-manual', title: 'sample.md' }] });
    writeJson(f.profile, { include: ['src/**'] });
    expectExit(f.pipeline(), 0);
    assert(f.readRemote().events.length > published.events.length);
    assert.equal(f.readRemote().sources.length, published.sources.length + 1);
    assert(f.readRemote().sources.some(({ id }) => id === 'new-manual'));
});

test('treats an invalid source list as pending and supports an offline dry run', (t) => {
    const f = fixture(t);
    f.saveRemote({ badList: true });
    expectExit(f.pipeline(), 1);
    assert.deepEqual(f.readRemote().events, []);
    assert.equal(f.readState()[0].status, 'PARCIAL');
    const previous = f.readState();
    f.config.runtime.binaries.nlm = './missing-cli';
    writeJson(f.configPath, f.config);
    expectExit(f.pipeline('--dry-run'), 0);
    assert.deepEqual(f.readState(), previous);
});

test('repository identity is stable across selections and clones with a different origin are rejected', async (t) => {
    const f = fixture(t);
    const original = (await loadPipelineConfig(f.configPath)).tasks[0];
    f.config.groups.push({
        id: 'other',
        notebookId: 'different',
        repos: [{ name: 'sample', url: 'https://example.invalid/different.git' }],
    });
    writeJson(f.configPath, f.config);
    const { tasks } = await loadPipelineConfig(f.configPath);
    assert.equal(tasks[0].localDirName, original.localDirName);
    assert.equal(tasks[0].stateKey, original.stateKey);
    assert.notEqual(tasks[1].localDirName, tasks[0].localDirName);
    assert.notEqual(tasks[1].stateKey, tasks[0].stateKey);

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
    const f = fixture(t);
    const broken = path.join(f.dir, 'broken.json');
    writeJson(broken, { ignore: { customPatterns: {} } });
    f.config.profiles.broken = { repomix: broken };
    f.config.groups[0].repos.unshift({ name: 'broken', url: f.gitRepo, profile: 'broken' });
    writeJson(f.configPath, f.config);
    const result = f.pipeline('--skip-upload');
    expectExit(result, 1);
    assert.match(result.stdout, /RESUMO FINAL/);
    assert.match(result.stdout, /broken.*ERRO_TAREFA/);
    assert.match(result.stdout, /sample.*LOCAL_OK/);
    assert.equal(fs.existsSync(path.join(f.dir, 'pipeline.lock')), false);
    const logs = path.join(f.dir, 'logs');
    const log = fs.readFileSync(path.join(logs, fs.readdirSync(logs)[0]), 'utf8');
    assert.match(log, /RESUMO FINAL/);
});

test('lock rejects a second owner and JSON replacement leaves a readable state', (t) => {
    const dir = temporary(t);
    const file = path.join(dir, 'pipeline.lock');
    const alive = (pid) => pid === process.pid;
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

test('splits large UTF-8 lines and graph rows within their part budgets', async (t) => {
    const dir = temporary(t);
    const markdown = path.join(dir, 'input.md');
    const content = '😀'.repeat(301);
    fs.writeFileSync(markdown, '## File: sample.js\n\n~~~js\n' + content + '\n~~~\n');
    const dbFile = path.join(dir, 'fixture.db');
    const db = new DatabaseSync(dbFile);
    db.exec('CREATE TABLE nodes (value TEXT)');
    db.prepare('INSERT INTO nodes VALUES (?)').run(content);
    db.close();

    const maxBytes = 253;
    const maxWords = 60;
    for (const [script, input, prefix, extension] of [
        ['_split_repomix_md.js', markdown, 'markdown', '.md'],
        ['_dump_codegraph_db.js', dbFile, 'graph', '.txt'],
    ]) {
        const result = run(process.execPath, [path.join(root, 'src', script), input, path.join(dir, prefix),
            String(maxBytes), 'sample', String(maxWords)]);
        expectExit(result, 0);
        const parts = fs.readdirSync(dir).filter((name) => name.startsWith(prefix) && name.endsWith(extension));
        assert(parts.length > 1);
        let emojiCount = 0;
        for (const part of parts) {
            const file = path.join(dir, part);
            const text = fs.readFileSync(file, 'utf8');
            assert(!text.includes('\uFFFD'));
            emojiCount += text.match(/😀/gu)?.length || 0;
            assert((await validateFileForNotebookLM(file, { maxBytes, maxWords })).ok);
            if (extension === '.md') assert.equal(text.match(/^~~~/gm)?.length, 2);
        }
        assert.equal(emojiCount, 301);
    }
});

test('streamed word counts match unsplit counts and tool credentials are isolated', async (t) => {
    const dir = temporary(t);
    const file = path.join(dir, 'stream.txt');
    const content = 'a'.repeat(65535) + '😀 followed_by words';
    fs.writeFileSync(file, content);
    const valid = await validateFileForNotebookLM(file, { checksum: true });
    assert.equal(valid.words, countWords(content));
    assert.match(valid.checksum, /^[a-f0-9]{64}$/);
    assert.equal((await validateFileForNotebookLM(file, { maxWords: 1 })).ok, false);
    const previous = { git: process.env.GIT_TOKEN, nlm: process.env.NLM_TOKEN };
    t.after(() => {
        for (const [key, value] of [['GIT_TOKEN', previous.git], ['NLM_TOKEN', previous.nlm]]) {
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
    const lookup = (url) => run('git', ['config', '--get-urlmatch', 'http.extraHeader', url], {
        env: { ...commandEnvironment('git'), ...credentialEnv, GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: path.join(dir, 'unused.gitconfig') },
        cwd: dir,
    });
    const sameHost = lookup('https://one.example.invalid/project.git');
    expectExit(sameHost, 0);
    assert.match(sameHost.stdout, /Authorization: Basic /);
    expectExit(lookup('https://two.example.invalid/project.git'), 1);
    assert.deepEqual(gitAuthEnvironment('https://one.example.invalid/project.git', false), {});
});
