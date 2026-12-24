import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { consultNotebook, consultationOutput, normalizeReply, parseRequest } from '../tools/consultation-client.ts';
import type { ConsultationResult } from '../tools/consultation-client.ts';
import { runConsultationOnce } from '../tools/consultation-journal.ts';

const notebookId = '11111111-2222-3333-4444-555555555555';

test('consultation validates notebook scope, prompt length and deadline', () => {
    assert.deepEqual(parseRequest({ question: '  fluxo  ' }, notebookId), {
        notebookId,
        question: 'fluxo',
        timeoutSeconds: 300,
    });
    for (const invalid of [
        { question: '' },
        { question: 'x'.repeat(3501) },
        { question: 'x', notebookId: '../other' },
        { question: 'x', timeoutSeconds: 601 },
        { question: 'x', timeoutSeconds: 1 },
    ]) {
        assert.throws(() => parseRequest(invalid, notebookId));
    }
});

test('browser response preserves references and long text', () => {
    const payload = {
        status: 'success',
        answer: 'evidência',
        conversation_id: 'conversation',
        references: [{ source_id: 'source-1' }],
    };
    const result = normalizeReply(payload, notebookId, (value) => value);
    assert.equal(result.status, 'OK');
    assert.equal(result.answer, 'evidência');
    assert.match(result.evidence, /source-1/);
    assert.equal(normalizeReply({ ...payload, answer: 'x'.repeat(12001) }, notebookId, (value) => value).status, 'OK');
});

test('receipt-only output preserves status and omissions without returning the stored answer or evidence', () => {
    const result: ConsultationResult = {
        status: 'PARCIAL',
        notebookId,
        answer: 'private answer',
        conversationId: 'conversation',
        evidence: 'private evidence',
        truncated: true,
    };
    assert.deepEqual(consultationOutput(result, true), {
        status: 'PARCIAL',
        truncated: true,
        answerChars: result.answer.length,
        evidenceChars: result.evidence.length,
    });
    assert.deepEqual(consultationOutput(result, false), result);
    assert.equal(result.answer, 'private answer');
    for (const status of ['BLOQUEADO', 'PENDENTE'] as const) {
        const failure: ConsultationResult = { status, code: 'TEST', message: 'limited diagnostic' };
        assert.deepEqual(consultationOutput(failure, true), failure);
    }
});

test('browser failures expose only known diagnostics and never fabricate an answer', () => {
    for (const [category, code] of [
        ['browser_auth', 'BROWSER_AUTH_REQUIRED'],
        ['browser_sources_ids', 'BROWSER_SOURCES'],
        ['browser_sources_master', 'BROWSER_SOURCES'],
        ['browser_sources_composer', 'BROWSER_SOURCES'],
        ['browser_sources_total', 'BROWSER_SOURCES'],
        ['browser_limit', 'OUTPUT_LIMIT'],
        ['__proto__', 'BROWSER_UI'],
        ['private-token', 'BROWSER_UI'],
    ]) {
        const result = normalizeReply(
            { status: 'error', category, message: 'private-token' },
            notebookId,
            (text) => text,
        );
        assert('code' in result);
        assert.equal(result.code, code);
        assert.deepEqual(result.diagnostic, { phase: 'query', submission: 'reply_received' });
        assert.doesNotMatch(JSON.stringify(result), /private-token/);
    }
    for (const check_sources of [true, false]) {
        const response = normalizeReply(
            { status: 'error', category: 'browser_auth', before_submit: true, check_sources },
            notebookId,
            (v) => v,
        );
        assert(response.status === 'BLOQUEADO');
        assert.equal(response.diagnostic?.submission, check_sources ? 'reply_received' : 'not_sent');
    }
    const empty = normalizeReply({ status: 'success' }, notebookId, (value) => value);
    assert('code' in empty);
    assert.equal(empty.code, 'EMPTY_ANSWER');
    assert.deepEqual(empty.diagnostic, { phase: 'normalization', submission: 'reply_received' });
});

test('terminal client waits for exactly one stdio request and preserves arguments', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'consultação & '));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const fixture = path.join(directory, 'server.cjs');
    const calls = path.join(directory, 'calls.jsonl');
    fs.writeFileSync(
        fixture,
        [
            "const fs = require('node:fs');",
            "const readline = require('node:readline');",
            "readline.createInterface({input:process.stdin}).on('line', line => {",
            "  fs.appendFileSync(process.argv[2], line+'\\n');",
            "  setTimeout(() => console.log(JSON.stringify({status:'success',answer:'resposta'})),25);",
            '});',
        ].join('\n'),
    );
    const question = 'ação "literal" & %PATH% $(ignored)';
    const result = await consultNotebook(
        { notebookId, question, timeoutSeconds: 30 },
        {
            executable: process.execPath,
            args: [fixture, calls],
            cwd: directory,
            env: process.env,
            signal: new AbortController().signal,
            sanitize: (value) => value,
        },
    );
    assert.equal(result.status, 'OK');
    const lines = fs.readFileSync(calls, 'utf8').trim().split('\n');
    const messages = lines.map((line) => JSON.parse(line));
    assert.deepEqual(messages, [{ notebookId, question, timeoutSeconds: 30 }]);
});

test('reservation prevents concurrent and subsequent submissions and preserves the final result', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'consult-journal-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const result: ConsultationResult = {
        status: 'OK',
        notebookId,
        answer: 'answer',
        conversationId: null,
        evidence: '{}',
        truncated: false,
    };
    let calls = 0;
    let release: (value: ConsultationResult) => void = () => assert.fail('gate not initialized');
    const gate = new Promise<ConsultationResult>((resolve) => {
        release = resolve;
    });
    const first = runConsultationOnce(directory, 'request', () => {
        calls++;
        return gate;
    });
    const duplicate = await runConsultationOnce(directory, 'request', async () => {
        calls++;
        return result;
    });
    assert.equal(duplicate.status, 'PENDENTE');
    release(result);
    assert.deepEqual(await first, result);
    const replay = await runConsultationOnce(directory, 'request', async () => {
        calls++;
        return result;
    });
    assert.deepEqual(replay, result);
    assert.equal(calls, 1);
    fs.writeFileSync(path.join(directory, 'request.result.json'), 'corrupted');
    await assert.rejects(runConsultationOnce(directory, 'request', async () => result));
    assert.equal(calls, 1);
});

test('lost response and local errors do not permit a replay of the same request', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'consult-lost-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    fs.writeFileSync(path.join(directory, 'interrupted.started'), 'RESERVED\n');
    const pending = await runConsultationOnce(directory, 'interrupted', async () => assert.fail('must not submit'));
    assert.equal(pending.status, 'PENDENTE');
    const failure = await runConsultationOnce(directory, 'failed', async () => {
        throw new Error('private-token');
    });
    assert.equal(failure.status, 'BLOQUEADO');
    assert.doesNotMatch(JSON.stringify(failure), /private-token/);
    const replay = await runConsultationOnce(directory, 'failed', async () => assert.fail('must not submit'));
    assert.deepEqual(replay, failure);
});

test('stdio distinguishes launch failure, missing result and an observed browser reply', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'consult-diagnostic-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const fixture = path.join(directory, 'worker.cjs');
    fs.writeFileSync(
        fixture,
        [
            "const readline = require('node:readline');",
            "readline.createInterface({input:process.stdin}).once('line', () => {",
            "  console.error('private-token');",
            "  if (process.argv[2] === 'reply') console.log(JSON.stringify({status:'error',category:'browser_target'}));",
            '});',
        ].join('\n'),
    );
    for (const [mode, phase, submission, code] of [
        ['launch', 'initialize', 'not_sent', 'BROWSER_START'],
        ['query', 'query', 'unknown', 'BROWSER_WORKER_EXIT'],
        ['reply', 'query', 'reply_received', 'BROWSER_TARGET'],
    ] as const) {
        const result = await consultNotebook(
            { notebookId, question: 'synthetic', timeoutSeconds: 30 },
            {
                executable: mode === 'launch' ? path.join(directory, 'absent-executable') : process.execPath,
                args: [fixture, mode],
                cwd: directory,
                env: process.env,
                signal: new AbortController().signal,
                sanitize: (text) => text,
            },
        );
        assert('code' in result);
        assert.equal(result.code, code);
        assert.deepEqual(result.diagnostic, { phase, submission });
        assert.doesNotMatch(JSON.stringify(result), /private-token/);
    }
});

test('journal preserves new diagnostics, accepts legacy failures and never replays on recovery', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'consult-diagnostic-journal-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const result = normalizeReply({ status: 'error', category: 'browser_target' }, notebookId, (value) => value);
    assert.deepEqual(await runConsultationOnce(directory, 'denied', async () => result), result);
    const fail = async (): Promise<ConsultationResult> => assert.fail('must not submit');
    assert.deepEqual(await runConsultationOnce(directory, 'denied', fail), result);
    const legacy = { status: 'BLOQUEADO', code: 'QUERY_FAILED', message: 'legacy', provider: 'mcp' };
    fs.writeFileSync(path.join(directory, 'legacy.started'), 'RESERVED\n');
    fs.writeFileSync(path.join(directory, 'legacy.result.json'), JSON.stringify(legacy));
    assert.deepEqual(await runConsultationOnce(directory, 'legacy', fail), legacy);
    fs.writeFileSync(
        path.join(directory, 'denied.result.json'),
        JSON.stringify({ ...result, diagnostic: { phase: 'query', submission: 'unknown', raw: 'private-token' } }),
    );
    await assert.rejects(runConsultationOnce(directory, 'denied', fail));
});
