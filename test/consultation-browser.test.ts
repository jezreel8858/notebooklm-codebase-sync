import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { projectRoot } from '../src/shared/project-root.ts';
import { preflightBrowser } from '../tools/consultation-browser-preflight.ts';
import {
    browserApi,
    browserSession,
    verifyBrowserInstallation,
    failureCode,
    BrowserFailure,
} from '../tools/consultation-browser-adapter.ts';
import {
    browserSettings,
    browserWorkerEnvironment,
    clearHistoryEnabled,
} from '../tools/consultation-browser-settings.ts';
import { normalizeReply } from '../tools/consultation-client.ts';

test('prepared worker always starts fresh independently of the manual history setting', () => {
    for (const history of [undefined, 'continue', '', 'invalid', 'fresh']) {
        const env = { CONSULT_BROWSER_HISTORY: history, CONSULT_BROWSER_HEADLESS: 'false' };
        const child = browserWorkerEnvironment(browserSettings(env, 'prepared'));
        assert.equal(child.CONSULT_BROWSER_HISTORY, 'fresh');
        assert.equal(child.CONSULT_BROWSER_HEADLESS, 'false');
        assert.equal(env.CONSULT_BROWSER_HISTORY, history);
    }
    for (const history of [undefined, 'fresh', 'continue', '', 'invalid']) {
        assert.deepEqual(
            browserSettings({ CONSULT_BROWSER_HISTORY: history, CONSULT_BROWSER_HEADLESS: 'false' }, 'manual'),
            {
                history: 'continue',
                headless: true,
            },
        );
    }
    assert.throws(() => browserSettings({ CONSULT_BROWSER_HEADLESS: '1' }, 'prepared'), {
        code: 'INVALID_BROWSER_MODE',
    });
});

test('permission to query never grants deletion and manual workers never inherit notebook clearance', () => {
    const id = 'aaaaaaaa-2222-3333-4444-555555555555';
    const other = 'bbbbbbbb-2222-3333-4444-555555555555';
    for (const value of [undefined, '', '*', other, id + ',*', id + ',']) {
        assert.equal(
            clearHistoryEnabled(
                { NOTEBOOK_ID: id, CONSULT_ALLOWED_NOTEBOOK_IDS: id, CONSULT_BROWSER_CLEAR_HISTORY_IDS: value },
                id,
            ),
            false,
        );
    }
    const env = { CONSULT_BROWSER_CLEAR_HISTORY_IDS: other + ', ' + id.toUpperCase() };
    assert.equal(clearHistoryEnabled(env, id), true);
    const manual = browserWorkerEnvironment(browserSettings(env, 'manual'));
    assert.equal(manual.CONSULT_CLEAR_NOTEBOOK, undefined);
    assert.equal(manual.CONSULT_CLEAR_REQUEST, undefined);
    assert.equal(manual.CONSULT_BROWSER_CLEAR_HISTORY_IDS, undefined);
});

test('preflight presents source diagnostics without leaking identifiers or underlying errors', async () => {
    for (const reason of [
        'count_mismatch',
        'inventory_mismatch',
        'id_missing',
        'rows_missing',
        'group_restore_failed',
    ] as const) {
        const observed_count = reason === 'count_mismatch' ? 12 : reason === 'inventory_mismatch' ? 43 : null;
        const ids = Array.from({ length: 43 }, (_, i) => 'private-' + i);
        await assert.rejects(
            preflightBrowser('notebook', ids, async () => ({
                failure: 'browser_sources',
                fresh: null,
                source_identity: {
                    inventory_count: 43,
                    observed_count,
                    matched: false,
                    reason,
                    groups_opened: 9,
                    missing_ids: 41,
                    frame_rows: 43,
                },
            })),
            (error: Error) => {
                assert.match(error.message, new RegExp('43.*' + (observed_count ?? 'indeterminado') + '.*' + reason));
                assert.doesNotMatch(error.message, /private/);
                assert.equal(error.message.includes('41 de 43'), reason === 'id_missing');
                return 'code' in error && error.code === 'BROWSER_SOURCES';
            },
        );
    }
    assert.deepEqual(
        await preflightBrowser('notebook', ['one'], async (_, settings) => {
            assert.equal(settings.history, 'fresh');
            return {
                fresh: 'empty',
                failure: undefined,
                source_identity: { matched: true, inventory_count: 1, observed_count: 1 },
                private: 'hidden',
            };
        }),
        { history_policy: 'fresh', fresh_chat: 'empty', query_submitted: false },
    );
    for (const [failure, code] of [
        ['browser_fresh_chat', 'BROWSER_FRESH_CHAT'],
        ['browser_auth', 'BROWSER_AUTH_REQUIRED'],
        ['browser_start', 'BROWSER_START'],
        ['browser_history_unstable', 'BROWSER_HISTORY_UNSTABLE'],
        ['browser_draft_present', 'BROWSER_DRAFT_PRESENT'],
    ] as const) {
        await assert.rejects(
            preflightBrowser('notebook', ['one'], async () => {
                throw new BrowserFailure(failure);
            }),
            { code, diagnostic: { phase: 'preparation', submission: 'not_sent' } },
        );
    }
    await assert.rejects(
        preflightBrowser('notebook', ['source'], async () => {
            throw new Error('private');
        }),
        (error: Error) => !error.message.includes('private') && 'code' in error && error.code === 'BROWSER_UI',
    );
});

test('browser history diagnostics distinguish pre-click rejection from post-click correlation failure', () => {
    for (const [category, code] of [
        ['browser_draft_present', 'BROWSER_DRAFT_PRESENT'],
        ['browser_history_changed', 'BROWSER_HISTORY_CHANGED'],
        ['browser_prompt_changed', 'BROWSER_PROMPT_CHANGED'],
        ['browser_turn_correlation', 'BROWSER_TURN_CORRELATION'],
        ['browser_turn_question', 'BROWSER_TURN_QUESTION'],
    ]) {
        const result = normalizeReply(
            { status: 'error', category },
            '11111111-2222-3333-4444-555555555555',
            (value) => value,
        );
        assert.equal(result.status, 'BLOQUEADO');
        if (result.status !== 'BLOQUEADO') assert.fail('expected blocked');
        assert.equal(result.code, code);
        if (code === 'BROWSER_TURN_QUESTION') assert.match(result.message, /inspect-turn.*sem reenviar/);
        assert.equal(result.diagnostic?.submission, 'reply_received');
    }
});

test('host supplies the existing profile path and only known failure codes', () => {
    const settings = browserSettings({}, 'prepared');
    assert.deepEqual(browserSession(settings), {
        home: path.join(projectRoot, '.pipeline-runtime', 'notebooklm-browser'),
        headless: true,
        history: 'fresh',
    });
    assert.equal(failureCode({ category: 'private' }), 'browser_ui');
    assert.equal(failureCode({ category: 'browser_target' }), 'browser_target');
});
test('the locked browser package receives a prepared source plan without submitting a turn', async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-plan-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const owner = 'PID=' + process.pid + '\n';
    const lock = path.join(home, 'profile.lock');
    fs.writeFileSync(lock, owner, { flag: 'wx' });
    const api = await browserApi();
    const request = {
        notebookId: '11111111-2222-3333-4444-555555555555',
        timeoutSeconds: 30,
        question: 'synthetic',
        sourcePlan: { available: ['a', 'b'], selected: ['b'], temporary: [] },
    };
    const prepared = { ...browserSession(browserSettings({ CONSULT_BROWSER_HISTORY: 'continue' }, 'prepared')), home };
    const denied = await api.query(request, { ...prepared, history: 'continue' });
    assert.equal(failureCode(denied), 'browser_fresh_chat');
    const busy = await api.query(request, prepared);
    assert.equal(failureCode(busy), 'browser_busy');
    assert.ok('before_submit' in busy && busy.before_submit === true);
    assert.equal(fs.readFileSync(lock, 'utf8'), owner);
});

test('Pin rejects partial installs, replaced modules and incompatible versions', (t) => {
    const pkg = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-package-'));
    t.after(() => fs.rmSync(pkg, { recursive: true, force: true }));
    const dist = path.join(pkg, 'dist');
    fs.mkdirSync(dist);
    const body = 'export const apiVersion=1;';
    const pin = JSON.stringify({
        version: '0.1.0',
        apiVersion: 1,
        files: {
            'index.js': createHash('sha256').update(body).digest('hex'),
            'ui.js': createHash('sha256').update(body).digest('hex'),
        },
    });
    const read = fs.readFileSync;
    t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) =>
        args[0] === path.join(projectRoot, 'tools', 'consultation-browser-package.json') ? pin : read(...args),
    );
    const manifest = (version: string) =>
        fs.writeFileSync(
            path.join(pkg, 'package.json'),
            JSON.stringify({ name: 'notebooklm-browser-mcp-cli', version, type: 'module' }),
        );
    manifest('0.1.0');
    assert.throws(() => verifyBrowserInstallation(pkg));
    const entry = path.join(dist, 'index.js');
    fs.writeFileSync(entry, body);
    fs.writeFileSync(path.join(dist, 'ui.js'), body);
    assert.equal(verifyBrowserInstallation(pkg), entry);
    manifest('0.1.1');
    assert.throws(() => verifyBrowserInstallation(pkg), /browser_start/);
    manifest('0.1.0');
    fs.writeFileSync(entry, body + '//modified');
    assert.throws(() => verifyBrowserInstallation(pkg), /browser_start/);
});

test('captures keep the full text, references, partial status and sanitizer on recovery', () => {
    const id = '11111111-2222-3333-4444-555555555555';
    const answer = 'x'.repeat(16000) + ' 🚀\nsecret';
    for (const partial of [true, false]) {
        const reply = normalizeReply(
            {
                status: 'success',
                partial,
                answer,
                references: [{ text: '1', label: 'secret' }],
                browser_capture: { capture_version: 1, code_blocks: ['secret'] },
            },
            id,
            (s) => s.replaceAll('secret', '***'),
        );
        if (!('answer' in reply)) assert.fail('No answer');
        assert.equal(reply.status, partial ? 'PARCIAL' : 'OK');
        assert.equal(reply.answer, answer.replace('secret', '***'));
        assert.equal(reply.truncated, false);
        const evidence = JSON.parse(reply.evidence);
        assert.equal(evidence.browser_capture.answer_sanitized, true);
        assert.deepEqual(evidence.browser_capture.code_blocks, ['***']);
        assert.equal(evidence.references[0].label, '***');
    }
});
