import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    consultNotebook,
    nlmQuery,
    consultationOutput,
    normalizeReply,
    parseRequest,
} from '../tools/consultation-client.ts';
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

test('nlm response preserves references and long text', () => {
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

test('nlm flags a reply citing sources outside the selected scope', () => {
    const plan = { available: ['p', 't', 'other'], selected: ['p', 't'], temporary: ['t'] };
    for (const id of ['p', 't', 'other']) {
        const result = normalizeReply({ answer: 'ok', references: [{ source_id: id }] }, notebookId, (x) => x, plan);
        assert('answer' in result);
        assert.equal(result.status, id === 'other' ? 'PARCIAL' : 'OK');
        const proof = JSON.parse(result.evidence).nlm_selection;
        assert.equal(proof.temporary_count, 1);
        assert.equal(proof.selected_source_count, 2);
        assert.equal(proof.verified, id !== 'other');
    }
});
test('nlm receives a single literal question with the default manual history', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'consultação & '));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const fixture = path.join(directory, 'server.cjs');
    const calls = path.join(directory, 'calls.jsonl');
    fs.writeFileSync(
        fixture,
        [
            "const fs = require('node:fs');",
            "fs.appendFileSync(process.argv[2],JSON.stringify(process.argv.slice(3))+'\\n');",
            "console.log(JSON.stringify({question:process.argv.at(-1),answer:'resposta'},null,2));",
        ].join('\n'),
    );
    const question = '--help ação "literal" & %PATH% $(ignored)\nsegunda linha 🚀';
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
    assert.deepEqual(messages, [['notebook', 'query', '--json', '--timeout', '30', '--', notebookId, question]]);
    const prepared = await consultNotebook(
        {
            notebookId,
            question,
            timeoutSeconds: 300,
            sourcePlan: { available: ['a', 'b', 'temp'], selected: ['b', 'temp'], temporary: ['temp'] },
        },
        {
            executable: process.execPath,
            args: [fixture, calls],
            prepared: true,
            cwd: directory,
            env: process.env,
            signal: new AbortController().signal,
            sanitize: (x) => x,
        },
    );
    assert.equal(prepared.status, 'OK');
    assert.deepEqual(JSON.parse(fs.readFileSync(calls, 'utf8').trim().split('\n')[1]!), [
        'notebook',
        'query',
        '--json',
        '--timeout',
        '300',
        '--new-conversation',
        '--source-ids',
        'b,temp',
        '--',
        notebookId,
        question,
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

test('nlm distinguishes launch failure, uncertain exit, and a mismatched reply', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'consult-diagnostic-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const fixture = path.join(directory, 'worker.cjs');
    fs.writeFileSync(
        fixture,
        [
            "console.error('private-token');",
            "if (process.argv[2] === 'reply') console.log(JSON.stringify({answer:'sample',question:'different'}));",
            "if (process.argv[2] === 'limit') process.stdout.write('x'.repeat(8*1024*1024+1));",
        ].join('\n'),
    );
    for (const [mode, phase, submission, code] of [
        ['launch', 'initialize', 'not_sent', 'NLM_START'],
        ['query', 'query', 'unknown', 'NLM_EXIT'],
        ['reply', 'normalization', 'reply_received', 'NLM_PROTOCOL'],
        ['limit', 'query', 'unknown', 'OUTPUT_LIMIT'],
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
    const result = normalizeReply({ status: 'error' }, notebookId, (value) => value);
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

test('Windows validates the exact quoted nlm command including the final NUL without changing the question or selection', async () => {
    const question = '--ação 🚀\n"caminho"\\';
    const request = { notebookId, question, timeoutSeconds: 30 };
    const launch = { executable: 'C:\\My Tools\\nlm.exe', args: ['a b\\', 'a\\"b', ''], prepared: true };
    const valid = nlmQuery(request, launch, 'win32');
    assert.deepEqual(valid.args, [
        ...launch.args,
        'notebook',
        'query',
        '--json',
        '--timeout',
        '30',
        '--new-conversation',
        '--',
        notebookId,
        question,
    ]);
    const base =
        [
            '"C:\\My Tools\\nlm.exe"',
            '"a b\\\\"',
            '"a' + '\\'.repeat(3) + '"b"',
            '""',
            'notebook',
            'query',
            '--json',
            '--timeout',
            '30',
            '--new-conversation',
            '--',
            notebookId,
            '"--ação 🚀\n\\"caminho\\"\\\\"',
        ].join(' ').length + 1;
    for (const delta of [-1, 0, 1]) {
        const padding = 'x'.repeat(32767 - base - 1 + delta);
        const result = nlmQuery(request, { ...launch, args: [...launch.args, padding] }, 'win32');
        assert.equal(result.problem, delta > 0 ? 'length' : undefined);
    }
    for (const executable of ['nlm.cmd', 'NLM.BAT']) {
        const options = { ...launch, executable };
        assert.equal(nlmQuery(request, options, 'win32').problem, 'launcher');
        assert.equal(nlmQuery(request, options, 'linux').problem, undefined);
        if (process.platform === 'win32') {
            const result = await consultNotebook(request, {
                ...options,
                cwd: os.tmpdir(),
                env: {},
                signal: new AbortController().signal,
                sanitize: (s) => s,
            });
            assert('code' in result && result.code === 'NLM_ARGUMENTS');
            assert.deepEqual(result.diagnostic, { phase: 'initialize', submission: 'not_sent' });
        }
    }
    const selected = Array.from({ length: 900 }, (_, i) => '11111111-2222-4333-8444-' + String(i).padStart(12, '0'));
    const large = { ...request, sourcePlan: { selected, available: selected, temporary: [] } };
    assert.equal(nlmQuery(large, launch, 'win32').problem, 'length');
    const { args } = nlmQuery(large, launch, 'linux');
    assert.deepEqual(args?.slice(-5), ['--source-ids', selected.join(','), '--', notebookId, question]);
    assert.equal(selected.length, 900);
});
