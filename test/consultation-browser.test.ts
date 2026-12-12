import assert from 'node:assert/strict';
import test from 'node:test';
import { BrowserFailure, queryBrowserChat, type BrowserSnapshot } from '../tools/consultation-browser-core.ts';
import { isNotebookTarget } from '../tools/consultation-browser-ui.ts';
import { normalizeReply } from '../tools/consultation-client.ts';

function sample(answer: string, complete: boolean): BrowserSnapshot {
    return { answer, complete, codeBlocks: [], references: [{ text: '1', label: 'Fonte 1' }] };
}

function fixture(snapshots: Array<BrowserSnapshot | null>, sources = 100) {
    let index = 0;
    let submitted = 0;
    let time = 0;
    return {
        chat: {
            prepare: async () => sources,
            submit: async () => {
                submitted++;
            },
            snapshot: async () => snapshots[Math.min(index++, snapshots.length - 1)] ?? null,
        },
        clock: {
            now: () => time,
            pause: async () => {
                time += 1000;
            },
        },
        submitted: () => submitted,
        observations: () => index,
    };
}

test('browser waits for positive completion and stable full answer; never returns thinking text', async () => {
    const final = sample('Resposta completa 🚀\n' + 'x'.repeat(12000), true);
    final.codeBlocks = ['sequenceDiagram\n A->>B: request'];
    const f = fixture([
        sample('Pensando', false),
        sample('Pensando', false),
        sample('Pensando', false),
        sample('Parcial', true),
        final,
        final,
        final,
    ]);
    const result = await queryBrowserChat(f.chat, 15000, f.clock);
    assert.equal(f.submitted(), 1);
    assert.equal(f.observations(), 7);
    assert.equal(result.answer, final.answer);
    const normalized = normalizeReply(
        { structuredContent: result },
        '11111111-2222-3333-4444-555555555555',
        (value) => value,
    );
    assert.equal(normalized.status, 'PARCIAL');
    if (!('answer' in normalized)) assert.fail('missing answer');
    assert.equal(normalized.truncated, false);
    assert.equal(normalized.answer, final.answer);
    assert.match(normalized.evidence, /sequenceDiagram/);
    assert.match(normalized.evidence, /NOT_CHECKED/);
});

test('browser times out on intermediate text and never replays a submitted request', async () => {
    const f = fixture([sample('texto intermediário', false)]);
    await assert.rejects(queryBrowserChat(f.chat, 3000, f.clock), (error: unknown) => {
        return error instanceof BrowserFailure && error.category === 'browser_timeout';
    });
    assert.equal(f.submitted(), 1);
});

test('browser does not submit with zero sources or repeat after an ambiguous submit failure', async () => {
    const empty = fixture([], 0);
    await assert.rejects(queryBrowserChat(empty.chat, 5000, empty.clock), BrowserFailure);
    assert.equal(empty.submitted(), 0);
    let attempts = 0;
    const failing = fixture([]);
    await assert.rejects(
        queryBrowserChat(
            {
                ...failing.chat,
                submit: async () => {
                    attempts++;
                    throw new Error('unknown click effect');
                },
            },
            5000,
            failing.clock,
        ),
    );
    assert.equal(attempts, 1);
    assert.equal(failing.observations(), 0);
});

test('browser target validation rejects unrelated hosts, lookalikes, and notebook paths', () => {
    const id = '11111111-2222-3333-4444-555555555555';
    assert.equal(isNotebookTarget('https://notebook.google.com/notebook/' + id, id), true);
    assert.equal(isNotebookTarget('https://notebooklm.google.com/notebook/' + id, id), true);
    for (const url of [
        'http://notebook.google.com/notebook/' + id,
        'https://notebook.google.com.evil.example/notebook/' + id,
        'https://notebook.google.com/notebook/' + id + '/other',
        'https://notebook.google.com/notebook/other',
        'https://notebook.google.com:1234/notebook/' + id,
    ]) {
        assert.equal(isNotebookTarget(url, id), false);
    }
});
