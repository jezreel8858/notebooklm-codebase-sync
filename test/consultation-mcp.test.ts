import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { projectRoot } from '../src/shared/project-root.ts';
import { commandEnvironment } from '../src/infrastructure/runtime/runtime.ts';
import { copyAgentRuntime } from './agent-runtime-fixture.ts';

const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const other = '11111111-2222-3333-4444-555555555555';
const pkg = 'notebooklm-browser-mcp-cli';

// Exercise the published MCP schema and stdio server. Replace only the operation that would launch Chrome.
const server = `
import fs from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { server } from ${JSON.stringify(pathToFileURL(path.join(projectRoot, 'node_modules', pkg, 'dist/server.js')).href)};
const { NOTEBOOKLM_BROWSER_IDS: ids, NOTEBOOKLM_BROWSER_HOME: home } = process.env;
const mcp = server(new Set(ids.split(',')), async (command, args, allowed) => {
    const { notebookId, question } = args;
    const leak = Object.keys(process.env).some(k => /^(GIT_TOKEN|CONSULT_|NODE_OPTIONS|NOTEBOOK_ID)/.test(k));
    fs.appendFileSync('calls.jsonl', JSON.stringify({ command, args, ids, home, leak }) + '\\n');
    if (!allowed.has(notebookId)) throw Error('unexpected target');
    if (command === 'check') return {
        status: 'ready', notebookId, query_submitted: false,
        observation: { notebook_target_verified: true, history_policy: args.history, selected_sources: 2,
            source_selection: { reason: 'rows_match_total', title: 'do-not-emit' }, question: 'do-not-emit' }
    };
    if (question === 'close') process.exit(1);
    if (question === 'blocked') return { status: 'error', before_submit: true, category: 'browser_external_sources' };
    return {
        status: 'success', notebookId: question === 'wrong' ? '${id}' : notebookId,
        answer: '[2, 3, 5, 6] synthetic-secret', references: [{ index: 1, text: 'synthetic-secret' }],
        partial: question === 'partial',
        browser_capture: { capture_version: 1, history: { policy: args.history, cleared: question === 'cleared' },
            external_sources: { web_search: args.webSearch, google_drive: args.googleDrive, state: 'verified' } }
    };
});
await mcp.connect(new StdioServerTransport());
`;

test('manual CLI and diagnostic use MCP once, without granting history deletion or access to other targets', (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'manual mcp ')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    copyAgentRuntime(root);
    fs.cpSync(path.join(projectRoot, 'src'), path.join(root, 'src'), {
        recursive: true,
        filter: (f) => !f.endsWith('.js'),
    });
    fs.copyFileSync(path.join(projectRoot, 'package.json'), path.join(root, 'package.json'));
    const modules = path.join(root, 'node_modules');
    fs.symlinkSync(path.join(projectRoot, 'node_modules', 'zod'), path.join(modules, 'zod'), 'junction');
    fs.symlinkSync(
        path.join(projectRoot, 'node_modules', '@modelcontextprotocol'),
        path.join(modules, '@modelcontextprotocol'),
        'junction',
    );
    const dist = path.join(modules, pkg, 'dist');
    fs.mkdirSync(dist, { recursive: true });
    fs.writeFileSync(path.join(dist, 'mcp.js'), server);
    const directory = path.join(root, '.pipeline-runtime', 'consultations');
    fs.mkdirSync(directory, { recursive: true });
    const calls = () =>
        fs
            .readFileSync(path.join(root, 'calls.jsonl'), 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line));
    const env = commandEnvironment('browser', {
        NOTEBOOK_ID: id,
        CONSULT_ALLOWED_NOTEBOOK_IDS: other,
        CONSULT_BROWSER_CLEAR_HISTORY_IDS: id + ',' + other,
        CONSULT_BROWSER_HISTORY: 'fresh',
        NOTEBOOKLM_BROWSER_HOME: 'IGNORE',
        NOTEBOOKLM_BROWSER_IDS: 'IGNORE',
        GIT_TOKEN: 'synthetic-secret',
    });
    const run = (tool: string, ...args: string[]) => {
        const output = spawnSync(process.execPath, ['tools/' + tool + '.ts', ...args], {
            cwd: root,
            env,
            encoding: 'utf8',
            windowsHide: true,
            timeout: 30000,
        });
        assert.ok(output.stdout, output.stderr || String(output.error));
        assert.doesNotMatch(output.stdout + output.stderr, /synthetic-secret|do-not-emit/);
        const result = JSON.parse(output.stdout);
        assert.equal(output.status, result.status === 'BLOQUEADO' || result.failure ? 1 : 0, output.stdout);
        return result;
    };
    const check = run('consultation-browser-worker', 'check');
    assert.equal(check.provider, 'mcp');
    assert.equal(check.query_submitted, false);
    assert.equal(check.selected_sources, 2);
    assert.deepEqual(calls(), [
        {
            command: 'check',
            args: { notebookId: id, history: 'continue' },
            ids: id,
            home: path.join(root, '.pipeline-runtime', 'notebooklm-browser'),
            leak: false,
        },
    ]);

    const ask = (question: string, extra = {}) => {
        fs.writeFileSync(
            path.join(directory, question + '.json'),
            JSON.stringify({
                question,
                notebookId: other,
                history: 'fresh',
                webSearch: true,
                googleDrive: true,
                responseLength: 'longer',
                ...extra,
            }),
        );
        return run('consult-notebook', question);
    };
    const first = ask('one');
    assert.equal(first.status, 'OK', JSON.stringify(first));
    assert.equal(first.provider, 'mcp');
    assert.match(first.answer, /\[2, 3, 5, 6\]/);
    assert.equal(JSON.parse(first.evidence).references[0].index, 1);
    assert.deepEqual(run('consult-notebook', 'one'), first);
    assert.deepEqual(calls()[1], {
        command: 'query',
        args: {
            notebookId: other,
            history: 'continue',
            question: 'one',
            timeoutSeconds: 300,
            webSearch: false,
            googleDrive: false,
        },
        ids: other,
        home: calls()[0].home,
        leak: false,
    });
    assert.equal(ask('denied', { notebookId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' }).code, 'NOTEBOOK_NOT_ALLOWED');
    assert.equal(
        ask('plan', { sourcePlan: { available: ['a'], selected: ['a'], temporary: [] } }).code,
        'INVALID_REQUEST',
    );
    assert.equal(calls().length, 2);
    const sessions = path.join(directory, 'source-sessions');
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(path.join(sessions, id + '.owner'), 'reserved');
    assert.equal(ask('reserved', { notebookId: id.toUpperCase() }).code, 'EVIDENCE_SESSION');
    assert.equal(calls().length, 2);
    assert.equal(ask('partial').status, 'PARCIAL');
    assert.equal(ask('wrong').code, 'MCP_PROTOCOL');
    assert.equal(ask('cleared').code, 'MCP_PROTOCOL');
    const blocked = ask('blocked');
    assert.equal(blocked.code, 'BROWSER_EXTERNAL_SOURCES');
    assert.equal(blocked.diagnostic.submission, 'not_sent');
    const lost = ask('close');
    assert.equal(lost.code, 'MCP_TRANSPORT');
    assert.equal(lost.diagnostic.submission, 'unknown');
    assert.deepEqual(run('consult-notebook', 'close'), lost);
    assert.equal(calls().length, 7);
});
