import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { projectRoot } from '../src/shared/project-root.ts';
import { commandEnvironment } from '../src/infrastructure/runtime/runtime.ts';
import { copyAgentRuntime } from './agent-runtime-fixture.ts';

const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const other = '11111111-2222-3333-4444-555555555555';

// Node treats "notebook" as a local script when selected as the synthetic nlm executable.
test('manual nlm obeys notebook authorization and reuses successful or uncertain reservations', (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'manual nlm ')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    copyAgentRuntime(root);
    fs.cpSync(path.join(projectRoot, 'src'), path.join(root, 'src'), {
        recursive: true,
        filter: (f) => !f.endsWith('.js'),
    });
    fs.copyFileSync(path.join(projectRoot, 'package.json'), path.join(root, 'package.json'));
    const modules = path.join(root, 'node_modules');
    fs.symlinkSync(path.join(projectRoot, 'node_modules', 'zod'), path.join(modules, 'zod'), 'junction');
    fs.writeFileSync(
        path.join(root, 'notebook'),
        [
            "import fs from 'node:fs';",
            'const question = process.argv.at(-1);',
            "fs.appendFileSync('calls.jsonl', JSON.stringify({args:process.argv.slice(2),leak:!!process.env.GIT_TOKEN})+'\\n');",
            "if(question==='close')process.exit(1);",
            "console.log(JSON.stringify({question, answer:'Referência [1]',references:[{citation_number:1,source_id:'a'}]}));",
        ].join('\n'),
    );
    const directory = path.join(root, '.pipeline-runtime', 'consultations');
    fs.mkdirSync(directory, { recursive: true });
    const calls = () =>
        fs
            .readFileSync(path.join(root, 'calls.jsonl'), 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line));
    const env = commandEnvironment('node', {
        NOTEBOOK_ID: id,
        CONSULT_ALLOWED_NOTEBOOK_IDS: other,
        NLM_BIN: process.execPath,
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
        assert.equal(
            output.status,
            args[0] === 'review-mcp' || result.status === 'BLOQUEADO' || result.failure ? 1 : 0,
            output.stdout,
        );
        return result;
    };
    const ask = (question: string, extra = {}) => {
        fs.writeFileSync(
            path.join(directory, question + '.json'),
            JSON.stringify({
                question,
                notebookId: other,
                ...extra,
            }),
        );
        return run('consult-notebook', question);
    };
    const first = ask('one', { notebookId: id.toUpperCase() });
    assert.equal(first.status, 'OK', JSON.stringify(first));
    assert.equal(first.provider, 'nlm');
    assert.equal(first.notebookId, id);
    // This isolated fixture has no publication config. The request and its binding must still match.
    assert.equal(first.review.status, 'REVIEW_UNAVAILABLE');
    assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'one.question.json'), 'utf8')).notebookId, id);
    assert.equal(JSON.parse(first.evidence).references[0].source_id, 'a');
    assert.deepEqual(run('consult-notebook', 'one'), first);
    assert.equal(run('consult-notebook', 'review-mcp', 'one').status, 'REVIEW_UNAVAILABLE');
    assert.equal(ask('one', { notebookId: other }).review.status, 'QUESTION_MISMATCH');
    assert.equal(run('consult-notebook', 'review-mcp', 'one').status, 'QUESTION_MISMATCH');
    assert.deepEqual(calls(), [{ args: ['query', '--json', '--timeout', '300', '--', id, 'one'], leak: false }]);
    assert.equal(ask('denied', { notebookId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' }).code, 'NOTEBOOK_NOT_ALLOWED');
    assert.equal(
        ask('plan', { sourcePlan: { available: ['a'], selected: ['a'], temporary: [] } }).code,
        'INVALID_REQUEST',
    );
    assert.equal(calls().length, 1);
    const sessions = path.join(directory, 'source-sessions');
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(path.join(sessions, id + '.owner'), 'reserved');
    assert.equal(ask('reserved', { notebookId: id.toUpperCase() }).code, 'EVIDENCE_SESSION');
    assert.equal(calls().length, 1);
    const lost = ask('close');
    assert.equal(lost.code, 'NLM_EXIT');
    assert.equal(lost.diagnostic.submission, 'unknown');
    assert.deepEqual(run('consult-notebook', 'close'), lost);
    assert.equal(calls().length, 2);
});
