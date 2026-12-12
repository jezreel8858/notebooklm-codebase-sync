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

test('MCP result supports structured and text envelopes, preserves references and limits output', () => {
    const payload = {
        status: 'success',
        answer: 'evidência',
        conversation_id: 'conversation',
        references: [{ source_id: 'source-1' }],
    };
    const structured = normalizeReply({ structuredContent: payload }, notebookId, (value) => value);
    assert.equal(structured.status, 'OK');
    if (structured.status !== 'OK') assert.fail('expected success');
    assert.equal(structured.answer, 'evidência');
    assert.match(structured.evidence, /source-1/);
    const textReply = { content: [{ type: 'text', text: JSON.stringify(payload) }] };
    assert.deepEqual(
        normalizeReply(textReply, notebookId, (value) => value),
        structured,
    );
    const longReply = { structuredContent: { ...payload, answer: 'x'.repeat(12001) } };
    assert.equal(normalizeReply(longReply, notebookId, (value) => value).status, 'PARCIAL');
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

test('MCP errors do not return sensitive raw diagnostics or fabricate an answer', () => {
    assert.deepEqual(
        normalizeReply(
            { isError: true, content: [{ type: 'text', text: 'Authentication expired. cookie=private' }] },
            notebookId,
            (value) => value,
        ),
        {
            status: 'BLOQUEADO',
            code: 'AUTH_REQUIRED',
            message: 'Sessão NLM inválida. O usuário deve executar npm run nlm -- login.',
            diagnostic: { phase: 'query', submission: 'reply_received' },
        },
    );
    const emptyReply = { structuredContent: { status: 'success' } };
    assert.deepEqual(
        normalizeReply(emptyReply, notebookId, (value) => value),
        {
            status: 'BLOQUEADO',
            code: 'EMPTY_ANSWER',
            message: 'O MCP não retornou uma resposta utilizável.',
            diagnostic: { phase: 'normalization', submission: 'reply_received' },
        },
    );
});

test('terminal client waits for exactly one real stdio tool call and preserves arguments', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'consultação & '));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const fixture = path.join(directory, 'server.cjs');
    const calls = path.join(directory, 'calls.jsonl');
    fs.writeFileSync(
        fixture,
        [
            "const fs = require('node:fs');",
            "const readline = require('node:readline');",
            "const send = value => console.log(JSON.stringify({jsonrpc:'2.0', ...value}));",
            "readline.createInterface({input:process.stdin}).on('line', line => {",
            '  const m = JSON.parse(line);',
            "  if (m.method === 'initialize') send({id:m.id,result:{protocolVersion:'2025-11-25',capabilities:{tools:{}}}});",
            "  else if (m.method === 'tools/call') {",
            "    fs.appendFileSync(process.argv[2], JSON.stringify(m.params)+'\\n');",
            "    setTimeout(() => send({id:m.id,result:{structuredContent:{status:'success',answer:'resposta'}}}),25);",
            '  }',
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
    assert.deepEqual(messages, [
        {
            name: 'notebook_query',
            arguments: { notebook_id: notebookId, query: question, timeout: 30, new_conversation: true },
        },
    ]);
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

test('provider errors use structured metadata in supported envelopes without leaking diagnostics or retry hints', () => {
    const cases = [
        { details: { category: 'invalid_argument' }, expected: 'QUERY_INVALID_ARGUMENT' },
        { details: { provider_code: 5 }, expected: 'NOTEBOOK_NOT_FOUND' },
        { details: { debug_code: 'query_permission_denied' }, expected: 'NOTEBOOK_ACCESS_DENIED' },
        { details: { category: 'resource_exhausted' }, expected: 'QUERY_RATE_LIMIT' },
        { details: { category: 'unavailable' }, expected: 'QUERY_PROVIDER_UNAVAILABLE' },
        { details: { provider_code: '13' }, expected: 'QUERY_PROVIDER_INTERNAL' },
        { details: { category: 'deadline_exceeded' }, expected: 'TIMEOUT' },
        { details: { provider_code: 16 }, expected: 'AUTH_REQUIRED' },
        { details: { category: 'cancelled' }, expected: 'CANCELLED' },
        { details: { category: '__proto__', provider_code: 999 }, expected: 'QUERY_FAILED' },
    ];
    for (const { details, expected } of cases) {
        const payload = {
            status: 'error',
            error: 'private-token',
            hint: 'private-token',
            error_details: { ...details, retryable: true, suggested_action: 'private-token' },
        };
        const envelopes = [
            { structuredContent: payload, isError: true },
            { structuredContent: { result: payload } },
            { content: [{ type: 'text', text: JSON.stringify(payload) }] },
        ];
        for (const envelope of envelopes) {
            const result = normalizeReply(envelope, notebookId, (text) => text);
            assert.equal(result.status, 'BLOQUEADO');
            assert('code' in result);
            assert.equal(result.code, expected);
            assert.deepEqual(result.diagnostic, { phase: 'query', submission: 'reply_received' });
            assert.doesNotMatch(JSON.stringify(result), /private-token|retryable|suggested_action/);
        }
    }
    const legacyCases = [
        { text: 'SSL: CERTIFICATE_VERIFY_FAILED private-token', expected: 'TLS_CERTIFICATE' },
        { text: 'no sources to query private-token', expected: 'EMPTY_NOTEBOOK' },
        { text: 'query timed out private-token', expected: 'TIMEOUT' },
        { text: 'unexpected failure private-token', expected: 'QUERY_FAILED' },
    ];
    for (const { text, expected } of legacyCases) {
        const result = normalizeReply({ content: [{ type: 'text', text }] }, notebookId, (value) => value);
        assert('code' in result);
        assert.equal(result.code, expected);
        assert.doesNotMatch(JSON.stringify(result), /private-token/);
    }
});

test('stdio failure distinguishes initialization from a query with unknown effect and an observed RPC reply', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'consult-diagnostic-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const fixture = path.join(directory, 'server.cjs');
    fs.writeFileSync(
        fixture,
        [
            "const readline = require('node:readline');",
            "const send = value => console.log(JSON.stringify({jsonrpc:'2.0', ...value}));",
            "readline.createInterface({input:process.stdin}).on('line', line => {",
            '  const m = JSON.parse(line);',
            "  if (m.method === 'initialize') {",
            "    if (process.argv[2] === 'initialize') { process.exit(1); }",
            "    send({id:m.id,result:{protocolVersion:'2025-11-25',capabilities:{tools:{}}}});",
            "  } else if (m.method === 'tools/call') {",
            "    if (process.argv[2] === 'query') { process.exit(1); }",
            "    send({id:m.id,error:{code:-32602,message:'private-token'}});",
            '  }',
            '});',
        ].join('\n'),
    );
    for (const [mode, phase, submission, code] of [
        ['initialize', 'initialize', 'not_sent', 'MCP_EXIT'],
        ['query', 'query', 'unknown', 'MCP_EXIT'],
        ['rpc', 'query', 'reply_received', 'MCP_INVALID_PARAMS'],
    ] as const) {
        const result = await consultNotebook(
            { notebookId, question: 'synthetic', timeoutSeconds: 30 },
            {
                executable: process.execPath,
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
    const result = normalizeReply(
        { structuredContent: { status: 'error', error_details: { category: 'permission_denied' } } },
        notebookId,
        (value) => value,
    );
    assert.deepEqual(await runConsultationOnce(directory, 'denied', async () => result), result);
    const fail = async (): Promise<ConsultationResult> => assert.fail('must not submit');
    assert.deepEqual(await runConsultationOnce(directory, 'denied', fail), result);
    const legacy = { status: 'BLOQUEADO', code: 'QUERY_FAILED', message: 'legacy' };
    fs.writeFileSync(path.join(directory, 'legacy.started'), 'RESERVED\n');
    fs.writeFileSync(path.join(directory, 'legacy.result.json'), JSON.stringify(legacy));
    assert.deepEqual(await runConsultationOnce(directory, 'legacy', fail), legacy);
    fs.writeFileSync(
        path.join(directory, 'denied.result.json'),
        JSON.stringify({ ...result, diagnostic: { phase: 'query', submission: 'unknown', raw: 'private-token' } }),
    );
    await assert.rejects(runConsultationOnce(directory, 'denied', fail));
});
