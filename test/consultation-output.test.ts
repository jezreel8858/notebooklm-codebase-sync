import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { consultNotebook, consultationOutput, normalizeReply } from '../tools/consultation-client.ts';
import { readReservedConsultation, runConsultationOnce } from '../tools/consultation-journal.ts';
import { asciiJson, consultationPage } from '../tools/consultation-output.ts';

const notebookId = '11111111-2222-3333-4444-555555555555';

test('ASCII transport preserves Unicode, quotes, backslashes and literal escapes through a legacy code page', () => {
    const value = { objective: 'Integrações 🔐 — revisão', 'citação': ['linha\nseguinte', '"\\u00e7"'] };
    const serialized = asciiJson(value);
    assert.ok([...serialized].every((character) => character.charCodeAt(0) < 128));
    const legacy = Buffer.from(serialized, 'utf8').toString('latin1');
    assert.deepEqual(JSON.parse(legacy), value);
});

test('pages reconstruct both long lines and multiline Unicode without gaps or divided surrogate pairs', () => {
    const value = 'x'.repeat(1023) + '🔐' + '\nIntegrações\n'.repeat(600) + 'END';
    let offset = 0;
    const parts: string[] = [];
    for (;;) {
        const page = consultationPage(value, offset);
        assert.equal(page.start_offset, offset);
        assert.equal(page.total_chars, value.length);
        assert.ok(page.end_offset > offset);
        assert.equal(page.text, value.slice(offset, page.end_offset));
        parts.push(page.text);
        if (page.next_offset === null) break;
        assert.equal(page.next_offset, page.end_offset);
        offset = page.next_offset;
    }
    assert.equal(parts.join(''), value);
    assert.throws(() => consultationPage(value, 1024));
    assert.throws(() => consultationPage(value, -1));
    assert.throws(() => consultationPage(value, value.length + 1));
});

test('large answer and every native citation survive journal round-trip and receipt-only output', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'consult-full-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const diagram = 'sequenceDiagram\n' + '  A->>B: autenticação 🔐\n'.repeat(12000) + '  B-->>A: fim';
    const answer = '## Fluxo\n~~~mermaid\n' + diagram + '\n~~~\n## Conclusão\nFIM';
    const references = Array.from({ length: 80 }, (_, index) => ({
        source_id: 'source-' + index,
        citation_number: index + 1,
        cited_text: 'evidência '.repeat(90),
        extra: { coordinate: index },
    }));
    const sources = references.map((item) => item.source_id);
    const citations = Object.fromEntries(references.map((item) => [item.citation_number, item.source_id]));
    const payload = {
        status: 'success',
        answer,
        references,
        sources_used: sources,
        citations,
        conversation_id: 'conversation',
    };
    const result = normalizeReply({ structuredContent: payload }, notebookId, (text) => text);
    assert(result.status === 'OK');
    assert.equal(result.truncated, false);
    assert.equal(result.answer, answer);
    assert.deepEqual(JSON.parse(result.evidence), { sources_used: sources, citations, references });
    const stored = await runConsultationOnce(directory, 'large', async () => result);
    assert.deepEqual(stored, result);
    assert.ok(fs.statSync(path.join(directory, 'large.result.json')).size > 256 * 1024);
    assert.deepEqual(readReservedConsultation(directory, 'large'), result);
    assert.deepEqual(consultationOutput(result, true), {
        status: 'OK',
        truncated: false,
        answerChars: answer.length,
        evidenceChars: result.evidence.length,
    });
    const partial = normalizeReply({ structuredContent: { ...payload, truncated: true } }, notebookId, (text) => text);
    assert(partial.status === 'PARCIAL');
    assert.equal(partial.truncated, true);
    assert.equal(partial.answer, answer);
    assert.equal(partial.evidence, result.evidence);
});

test('evidence sanitization retains valid JSON and does not silently clip text', () => {
    const secret = 'secret"with\\slash';
    const sanitize = (value: string) => value.replaceAll(secret, '***');
    const result = normalizeReply(
        {
            structuredContent: {
                status: 'success',
                answer: 'answer ' + secret,
                references: [{ cited_text: 'prefix ' + secret + ' suffix' }],
            },
        },
        notebookId,
        sanitize,
    );
    assert(result.status === 'OK');
    assert.equal(result.answer, 'answer ***');
    assert.deepEqual(JSON.parse(result.evidence), {
        sources_used: [],
        citations: {},
        references: [{ cited_text: 'prefix *** suffix' }],
    });
});

test('stdio preserves Unicode across chunk boundaries and rejects malformed UTF-8', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'consult-utf8-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const fixture = path.join(directory, 'server.cjs');
    fs.writeFileSync(
        fixture,
        [
            "const readline = require('node:readline');",
            "readline.createInterface({input:process.stdin}).on('line', line => {",
            '  const m = JSON.parse(line);',
            "  if (m.method === 'initialize') console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{protocolVersion:'2025-11-25',capabilities:{tools:{}}}}));",
            "  if (m.method !== 'tools/call') return;",
            "  const bytes = Buffer.from(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{structuredContent:{status:'success',answer:'integrações 🔐'}}})+'\\n');",
            "  const position = bytes.indexOf(Buffer.from('ç'));",
            "  if (process.argv[2] === 'invalid') bytes[position] = 0xff;",
            '  process.stdout.write(bytes.subarray(0, position + 1));',
            '  setTimeout(() => process.stdout.write(bytes.subarray(position + 1)), 30);',
            '});',
        ].join('\n'),
    );
    for (const mode of ['valid', 'invalid']) {
        const result = await consultNotebook(
            { notebookId, question: 'test', timeoutSeconds: 30 },
            {
                executable: process.execPath,
                args: [fixture, mode],
                cwd: directory,
                env: process.env,
                signal: new AbortController().signal,
                sanitize: (text) => text,
            },
        );
        if (mode === 'valid') {
            assert(result.status === 'OK');
            assert.equal(result.answer, 'integrações 🔐');
        } else {
            assert('code' in result);
            assert.equal(result.code, 'MCP_ENCODING');
        }
    }
});
