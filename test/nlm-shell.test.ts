import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { projectRoot } from '../src/shared/project-root.ts';
import { parse } from 'yaml';
import { assessReturnMessage } from '../tools/compare-agent-evals.ts';

interface Terminal {
    name: string;
    kind: 'bash' | 'cmd';
    executable: string | null;
}

interface Fixture {
    root: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
}

interface Capture {
    identity: string;
    args: string[];
    cwd: string;
    python: (string | null)[];
    dotenv: string | null;
    gitToken: string | null;
    path: string;
}

const windows = process.platform === 'win32';

function environmentValue(name: string): string | undefined {
    return Object.entries(process.env).find(([key]) => key.toUpperCase() === name.toUpperCase())?.[1];
}

function gitBash(): string | null {
    const found = spawnSync('where.exe', ['git'], { encoding: 'utf8', windowsHide: true });
    const roots = (found.stdout || '')
        .split(/\r?\n/)
        .filter(Boolean)
        .flatMap((git) => {
            const directory = path.dirname(git);
            return [directory, path.dirname(directory), path.resolve(directory, '../..')];
        });
    for (const variable of ['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA']) {
        const directory = environmentValue(variable);
        if (directory) roots.push(path.join(directory, 'Git'), path.join(directory, 'Programs', 'Git'));
    }
    // Deliberately find Git for Windows, not System32/bash.exe (which starts WSL).
    for (const root of new Set(roots)) {
        for (const relative of ['bin/bash.exe', 'usr/bin/bash.exe']) {
            const candidate = path.join(root, relative);
            if (fs.existsSync(candidate)) return candidate;
        }
    }
    return null;
}

const terminals: Terminal[] = windows
    ? [
          { name: 'Git Bash', kind: 'bash', executable: gitBash() },
          {
              name: 'CMD',
              kind: 'cmd',
              executable:
                  environmentValue('ComSpec') ||
                  path.join(environmentValue('SystemRoot') || 'C:\\Windows', 'System32', 'cmd.exe'),
          },
      ]
    : [{ name: 'Bash', kind: 'bash', executable: fs.existsSync('/bin/bash') ? '/bin/bash' : null }];

function fixture(t: TestContext): Fixture {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nlm shell ação '));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const file of ['package.json', 'nlm.ts', 'pipeline.types.ts']) {
        fs.copyFileSync(path.join(projectRoot, file), path.join(root, file));
    }
    // Node 22.18's native recursive-copy fast path corrupts Unicode Windows
    // destinations (nodejs/node#61950). A filter selects its JS copy path while
    // retaining Unicode in the fixture that the actual wrapper must execute.
    fs.cpSync(path.join(projectRoot, 'src'), path.join(root, 'src'), { recursive: true, filter: () => true });
    assert(fs.existsSync(path.join(root, 'src', 'application', 'setup', 'nlm.ts')), 'Fixture NLM não foi copiado.');
    const cwd = path.join(root, 'arquivos do usuário');
    fs.mkdirSync(cwd);
    const env: NodeJS.ProcessEnv = Object.fromEntries(
        Object.entries(process.env).filter(
            ([key]) => !/^(?:PATH$|NLM_|NOTEBOOKLM_|GIT_TOKEN$|PYTHON|NODE_OPTIONS$)/i.test(key),
        ),
    );
    env.PATH = [path.dirname(process.execPath), environmentValue('PATH') || ''].join(path.delimiter);
    env.NLM_TEST_NODE = process.execPath;
    env.GIT_TOKEN = 'unrelated-git-secret';
    fs.writeFileSync(path.join(root, '.env'), 'NLM_TEST_DOTENV="configuração local"\n');
    return { root, cwd, env };
}

function quoteBash(value: string): string {
    return `'${value.replaceAll("'", "'\\''")}'`;
}

function fakeCli(directory: string, name: string, identity: string): string {
    fs.mkdirSync(directory, { recursive: true });
    const script = path.join(directory, 'capture.cjs');
    fs.writeFileSync(
        script,
        `const args = process.argv.slice(2);
const capture = {
    identity: ${JSON.stringify(identity)},
    args,
    cwd: process.cwd(),
    python: [process.env.PYTHONUTF8 ?? null, process.env.PYTHONIOENCODING ?? null, process.env.PYTHONUNBUFFERED ?? null],
    dotenv: process.env.NLM_TEST_DOTENV ?? null,
    gitToken: process.env.GIT_TOKEN ?? null,
    path: process.env.PATH || process.env.Path || '',
};
process.stdout.write(JSON.stringify(capture) + '\\n');
process.stderr.write('diagnóstico: ação concluída\\n');
process.exitCode = Number(args.find((arg) => arg.startsWith('--fake-exit='))?.split('=')[1] || 0);
`,
    );
    const executable = path.join(directory, name + (windows ? '.cmd' : ''));
    fs.writeFileSync(
        executable,
        windows
            ? '@echo off\r\n"%NLM_TEST_NODE%" "%~dp0capture.cjs" %*\r\n'
            : `#!/bin/sh\nexec ${quoteBash(process.execPath)} ${quoteBash(script)} "$@"\n`,
        { mode: 0o700 },
    );
    return executable;
}

function runTerminal(terminal: Terminal, fixture: Fixture, args: readonly string[]): SpawnSyncReturns<string> {
    assert(terminal.executable);
    const command =
        terminal.kind === 'bash'
            ? `exec ${args.map(quoteBash).join(' ')}`
            : `"${args.map((value) => `"${value}"`).join(' ')}"`;
    return spawnSync(
        terminal.executable,
        terminal.kind === 'bash' ? ['--noprofile', '--norc', '-c', command] : ['/d', '/v:off', '/s', '/c', command],
        {
            cwd: fixture.cwd,
            env: fixture.env,
            encoding: 'utf8',
            timeout: 30000,
            windowsHide: true,
            windowsVerbatimArguments: terminal.kind === 'cmd',
        },
    );
}

function wrapperArgs(fixture: Fixture, args: readonly string[]): string[] {
    // Forward slashes are accepted by Windows Node and executable by Git Bash.
    return [process.execPath, path.join(fixture.root, 'nlm.ts')]
        .map((value) => value.replaceAll('\\', '/'))
        .concat(args);
}

function captured(result: SpawnSyncReturns<string>, status = 0): Capture {
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stdout + result.stderr);
    assert.match(result.stderr, /diagnóstico: ação concluída/);
    return JSON.parse(result.stdout.trim()) as Capture;
}

function runWrapper(app: Fixture, args: readonly string[] = []): SpawnSyncReturns<string> {
    return spawnSync(process.execPath, [path.join(app.root, 'nlm.ts'), ...args], {
        cwd: app.cwd,
        env: app.env,
        encoding: 'utf8',
        timeout: 30000,
        windowsHide: true,
    });
}

function expectFailure(result: SpawnSyncReturns<string>): void {
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /\[ERRO\]/);
}

function requireTerminal(t: TestContext, terminal: Terminal): boolean {
    if (terminal.executable) return true;
    if (process.env.NLM_REQUIRE_SHELL_TESTS === '1') {
        assert.fail(`${terminal.name} precisa estar instalado no runner para validar os terminais reais.`);
    }
    t.skip(`${terminal.name} indisponível neste ambiente.`);
    return false;
}

for (const terminal of terminals) {
    test(`${terminal.name}: NLM configurado preserva argumentos, diretório e UTF-8`, (t) => {
        if (!requireTerminal(t, terminal)) return;
        const app = fixture(t);
        const toolsDirectory = path.join(app.root, 'ferramentas ação');
        const configured = fakeCli(toolsDirectory, 'nlm falso', 'configured');
        fs.appendFileSync(
            path.join(app.root, '.env'),
            `NLM_TEST_CLI='./${path.basename(configured)}'\nNLM_BIN='nao-deve-ser-utilizado'\n`,
        );
        fs.writeFileSync(
            path.join(app.root, 'pipeline.config.ts'),
            `export default ${JSON.stringify({
                baseDir: 'ferramentas ação',
                runtime: { binaries: { nlm: '${NLM_TEST_CLI}' } },
                groups: [{ id: 'fixture', repos: [] }],
            })};\n`,
        );
        const args = [
            'source',
            'add',
            'notebook-id',
            '--title',
            'ação & (revisão) ! ^ | < > $HOME $(echo injected)',
            '--file',
            'pasta com espaço/código.ts',
        ];
        const result = captured(runTerminal(terminal, app, wrapperArgs(app, args)));
        assert.equal(result.identity, 'configured');
        assert.deepEqual(result.args, args);
        assert.equal(result.cwd, app.cwd);
        assert.deepEqual(result.python, ['1', 'utf-8', '1']);
        assert.equal(result.dotenv, 'configuração local');
        assert.equal(result.gitToken, null);
    });

    test(`${terminal.name}: NLM local tem prioridade sem alterar PATH e preserva exit code`, (t) => {
        if (!requireTerminal(t, terminal)) return;
        const app = fixture(t);
        const managedDirectory = path.join(app.root, '.pipeline-tools', 'bin');
        fakeCli(managedDirectory, 'nlm', 'managed');
        const globalDirectory = path.join(app.root, 'global bin');
        fakeCli(globalDirectory, 'nlm', 'global');
        app.env.PATH = globalDirectory + path.delimiter + app.env.PATH;
        const args = ['login', '--profile', 'conta de teste', '--fake-exit=23'];
        const result = captured(runTerminal(terminal, app, wrapperArgs(app, args)), 23);
        assert.equal(result.identity, 'managed');
        assert.deepEqual(result.args, args);
        assert(!result.path.split(path.delimiter).includes(managedDirectory));
    });

    test(`${terminal.name}: npm run nlm e nlm:login funcionam com o NLM definido no .env`, (t) => {
        if (!requireTerminal(t, terminal)) return;
        const app = fixture(t);
        const configured = fakeCli(path.join(app.root, 'NLM personalizado'), 'nlm teste', 'dotenv');
        fs.appendFileSync(path.join(app.root, '.env'), `NLM_BIN='${configured}'\n`);
        app.cwd = app.root;
        let npmCommand = 'npm';
        if (terminal.kind === 'cmd') {
            const located = spawnSync('where.exe', ['npm.cmd'], {
                env: app.env,
                encoding: 'utf8',
                windowsHide: true,
            });
            assert.ifError(located.error);
            // CMD's quoted bare "npm" loses the batch script directory in %~dp0.
            // Resolve npm.cmd explicitly, just as a normal PATH invocation does.
            npmCommand = (located.stdout || '').split(/\r?\n/).find((candidate) => path.isAbsolute(candidate)) || '';
            assert(npmCommand, 'npm.cmd precisa estar no PATH do terminal de teste.');
        }
        for (const [script, args] of [
            ['nlm', ['login', '--profile', 'conta local']],
            ['nlm:login', ['--profile', 'conta local']],
        ] as const) {
            const result = captured(runTerminal(terminal, app, [npmCommand, '--silent', 'run', script, '--', ...args]));
            assert.equal(result.identity, 'dotenv');
            assert.deepEqual(result.args, ['login', '--profile', 'conta local']);
        }
    });
}

test('login e catálogo usam a mesma CLI e o mesmo perfil mesmo com outro nlm gerenciado', (t) => {
    const app = fixture(t);
    const configured = fakeCli(path.join(app.root, 'ferramentas ação'), 'nlm teste', 'configured');
    const managed = path.join(app.root, '.pipeline-tools', 'bin');
    fakeCli(managed, 'nlm', 'managed');
    fs.writeFileSync(path.join(managed, 'capture.cjs'), 'process.exitCode = 7;');
    fs.writeFileSync(
        path.join(app.root, 'pipeline.config.ts'),
        `export default ${JSON.stringify({
            baseDir: 'ferramentas ação',
            runtime: { binaries: { nlm: './' + path.basename(configured) } },
            groups: [{ id: 'fixture', repos: [] }],
        })};`,
    );
    const id = '11111111-2222-3333-4444-555555555555';
    app.env.NOTEBOOK_ID = id;
    app.env.CONSULT_ALLOWED_NOTEBOOK_IDS = '';
    app.env.EVIDENCE_ISOLATED_NOTEBOOK_IDS = '';
    app.env.CONSULT_NOTEBOOK_DESCRIPTIONS = '';
    fs.writeFileSync(
        path.join(path.dirname(configured), 'capture.cjs'),
        `const fs = require('node:fs');
        const mark = require('node:path').join(process.env.NOTEBOOKLM_MCP_CLI_PATH, 'fixture-login');
        const cmd = process.argv.slice(2).join(' ');
        if (cmd === 'login') fs.writeFileSync(mark, 'ok');
        else if (cmd === 'notebook list --json' && fs.existsSync(mark))
            console.log(JSON.stringify([{id: '${id}', title:'Teste'}]));
else if (cmd === 'source list ${id} --json')
    console.log(JSON.stringify(['a','b'].map(x=>({id:'src'+x,title:'portal parte '+x,status:2}))));
        else process.exitCode = 1;`,
    );
    const login = runWrapper(app, ['login']);
    assert.equal(login.status, 0, login.stderr);
    for (const dir of ['tools', 'node_modules/yaml']) {
        fs.cpSync(path.join(projectRoot, dir), path.join(app.root, dir), {
            recursive: true,
            filter: (file) => dir !== 'tools' || file === path.join(projectRoot, dir) || file.endsWith('.ts'),
        });
    }
    const catalog = (...args: string[]) =>
        spawnSync(process.execPath, ['tools/consult-notebook.ts', ...args], {
            cwd: app.root,
            env: app.env,
            encoding: 'utf8',
            timeout: 30000,
            windowsHide: true,
        });
    const result = catalog('list-notebooks');
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const page = JSON.parse(result.stdout);
    assert.equal(page.items[0].id, id);
    const remote = catalog('list-sources', page.catalog_sha256, id);
    assert.equal(remote.status, 0, remote.stdout);
    const hash = JSON.parse(remote.stdout).catalog_sha256;
    fs.writeFileSync(
        path.join(path.dirname(configured), 'capture.cjs'),
        "console.error('httpx.ReadTimeout: private-value'); process.exitCode = 1;",
    );
    const timeout = catalog('list-notebooks');
    assert.equal(timeout.status, 1);
    const error = JSON.parse(timeout.stdout);
    assert.equal(error.code, 'CATALOG_TIMEOUT');
    assert.match(error.message, /origem=cli.*tentativas=2/);
    assert.doesNotMatch(timeout.stdout + timeout.stderr, /private-value|ReadTimeout/);
    fs.writeFileSync(path.join(app.root, 'pipeline.config.ts'), "throw new Error('private-value');");
    const cached = catalog('catalog-page', page.catalog_sha256, '0');
    assert.equal(cached.status, 0, cached.stdout + cached.stderr);
    assert.deepEqual(JSON.parse(cached.stdout), page);
    const grouped = catalog('catalog-page', hash, '0', '--projects');
    assert.equal(grouped.status, 0, grouped.stdout);
    assert.deepEqual(JSON.parse(grouped.stdout).items, [
        { title: 'portal', label: 'portal (2 fontes)', groups: [1, 2], by_title: true, count: 2 },
    ]);
    const { request_id, draft_path } = JSON.parse(catalog('allocate').stdout);
    const receiptId = 'T01-02-01',
        root = 'agent-root',
        agent = 'prompt-engineer';
    const payload = { route_id: 'SUPPORT_NOTEBOOK', workflow: 'SUPPORT' };
    const handoff = { id: receiptId, task: 'REFINE_PROMPT', from: root, to: agent, payload };
    const objective = 'Revisão 🧪\nnull: 1';
    fs.writeFileSync(
        path.join(app.root, draft_path),
        JSON.stringify({
            requestId: request_id,
            schemaVersion: 1,
            timeoutSeconds: 30,
            receipt: {
                id: receiptId,
                agent,
                return_to: root,
                task: handoff.task,
                outcome: 'completed',
                result: {
                    ...payload,
                    status: 'READY',
                    mode: 'FLOW_TRACING',
                    refinement_round: 1,
                    notebook_id: id,
                    objective,
                    scope: { repositories: [], revision: null, environment: null },
                    output_requirements: { format: 'texto', requirements: ['true'] },
                    source_selection: { method: 'ask_questions', groups: 'all', catalog_sha256: hash },
                    assumptions: [],
                    refinements: [],
                    limitations: [],
                    clarification: null,
                    question: 'Não emitir esta pergunta.',
                },
            },
        }),
    );
    const args = ['--root-agent', root, '--source-receipt-id', receiptId, '--receipt-yaml'];
    const ready = catalog('prepare', request_id, ...args, receiptId);
    assert.equal(ready.status, 0, ready.stdout);
    assert.equal(assessReturnMessage({ handoff, message: ready.stdout, selected_agent: agent }).decision, 'COMPLETE');
    assert(!ready.stdout.includes('emitir esta'));
    const decode = (value: string) => parse(value.trim().split('\n').slice(1, -1).join('\n')).receipt;
    const prepared = decode(ready.stdout);
    assert.equal(prepared.result.objective, objective);
    const recovered = catalog(
        'inspect-prepared',
        request_id,
        prepared.result.prepared_ref.sha256,
        ...args,
        'T01-02-02',
    );
    assert.equal(recovered.status, 0, recovered.stdout);
    assert.deepEqual(decode(recovered.stdout), { ...prepared, id: 'T01-02-02', task: 'RECOVER_PREPARATION' });
    const blocked = catalog(
        'recover-prepared',
        request_id,
        prepared.result.prepared_ref.sha256,
        ...args,
        'T01-03-02',
        '--receipt-only',
        '--report',
    );
    assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr);
    const recovery = {
        id: 'T01-03-02',
        from: root,
        to: 'notebooklm-consultant',
        task: 'RECOVER_CONSULTATION',
        payload: { prepared_ref: prepared.result.prepared_ref },
    };
    const checked = assessReturnMessage({ handoff: recovery, selected_agent: recovery.to, message: blocked.stdout });
    assert.equal(checked.decision, 'STOP');
    assert.equal(decode(blocked.stdout).diagnostic.code, 'PREPARATION_NOT_SUBMITTED');
    assert(!blocked.stdout.includes('emitir esta'));
    const failure = catalog('list-notebooks');
    assert.equal(failure.status, 1);
    assert.equal(JSON.parse(failure.stdout).code, 'CATALOG_STARTUP');
    assert.doesNotMatch(failure.stdout + failure.stderr, /private-value/);
});

test('NLM configurado inexistente falha sem substituir a escolha por .env, managed ou PATH', (t) => {
    const app = fixture(t);
    const managedDirectory = path.join(app.root, '.pipeline-tools', 'bin');
    fakeCli(managedDirectory, 'nlm', 'managed');
    const globalDirectory = path.join(app.root, 'global bin');
    const global = fakeCli(globalDirectory, 'nlm', 'global');
    app.env.PATH = globalDirectory + path.delimiter + app.env.PATH;
    fs.appendFileSync(path.join(app.root, '.env'), `NLM_BIN='${global}'\n`);
    fs.writeFileSync(
        path.join(app.root, 'pipeline.config.ts'),
        `export default ${JSON.stringify({
            runtime: { binaries: { nlm: './inexistente/nlm' } },
            groups: [{ id: 'fixture', repos: [] }],
        })};\n`,
    );
    const result = runWrapper(app, ['login']);
    expectFailure(result);
    assert.match(result.stderr, /nlm não encontrado/);
    assert.match(result.stderr, /npm run setup/);
    assert.match(result.stderr, /runtime\.binaries\.nlm/);
});

test('erro da configuração é diagnosticado sem expor segredo carregado do .env', (t) => {
    const app = fixture(t);
    const secret = 'segredo-local-nao-publicar';
    fs.appendFileSync(path.join(app.root, '.env'), `NLM_TEST_TOKEN='${secret}'\n`);
    fs.writeFileSync(
        path.join(app.root, 'pipeline.config.ts'),
        "throw new Error('configuração inválida: ' + process.env.NLM_TEST_TOKEN);\nexport default {};\n",
    );
    const result = runWrapper(app, ['--help']);
    expectFailure(result);
    assert.match(result.stderr, /configuração inválida: \*\*\*/);
    assert(!result.stderr.includes(secret));
});

test('erro ao iniciar executável resolvido não produz sucesso nem oculta o diagnóstico', (t) => {
    const app = fixture(t);
    const directory = path.join(app.root, 'inicialização inválida');
    const executable = fakeCli(directory, 'nlm falso', 'must-not-run');
    if (windows) {
        // The .cmd exists, but its configured interpreter does not. This reaches
        // the asynchronous spawn error after successful executable resolution.
        for (const key of Object.keys(app.env)) {
            if (key.toUpperCase() === 'COMSPEC') delete app.env[key];
        }
        app.env.ComSpec = path.join(directory, 'cmd-inexistente.exe');
    } else {
        fs.writeFileSync(executable, '#!/interpreter-that-does-not-exist\n', { mode: 0o700 });
    }
    fs.appendFileSync(path.join(app.root, '.env'), `NLM_BIN='${executable}'\n`);
    const result = runWrapper(app, ['login']);
    expectFailure(result);
    assert.match(result.stderr, /comando "nlm"/);
    assert.match(result.stderr, /ENOENT|não encontrado|indisponível/);
});
