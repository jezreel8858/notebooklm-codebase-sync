import assert from 'node:assert/strict';
import test from 'node:test';
import {
    BrowserFailure,
    isComposerIdle,
    parseBrowserHeadless,
    parseBrowserHistory,
    queryBrowserChat,
    renderBrowserAnswer,
    verifyBrowserSources,
    waitForBrowserSources,
    waitForBrowserHistory,
    classifyNewTurn,
    correlateBrowserTranscript,
    compareBrowserQuestion,
    matchesBrowserInput,
    isComposerGenerating,
    summarizeBrowserTranscript,
    type BrowserTranscriptTurn,
    sameTurnCounts,
    type BrowserSnapshot,
    type BrowserSourceObservation,
} from '../tools/consultation-browser-core.ts';
import { isNotebookTarget } from '../tools/consultation-browser-ui.ts';
import { sourceControls } from '../tools/consultation-browser-sources.ts';
import { browserReadiness, preflightBrowser } from '../tools/consultation-browser-preflight.ts';
import {
    browserSettings,
    browserWorkerEnvironment,
    clearHistoryEnabled,
} from '../tools/consultation-browser-settings.ts';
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
    const code = 'sequenceDiagram\n    A->>B: request\n    B-->>A: response';
    const final = sample('Resposta completa 🚀\n' + 'x'.repeat(12000) + '\n' + code + '\nConclusão', true);
    final.codeBlocks = [code];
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
    assert.equal(result.answer, renderBrowserAnswer(final).answer);
    assert.ok(result.answer.includes('```mermaid\n' + code + '\n```'));
    assert.ok(result.answer.endsWith('Conclusão'));
    const normalized = normalizeReply(result, '11111111-2222-3333-4444-555555555555', (value) => value);
    assert.equal(normalized.status, 'OK');
    if (!('answer' in normalized)) assert.fail('missing answer');
    assert.equal(normalized.truncated, false);
    assert.equal(normalized.answer, result.answer);
    assert.match(normalized.evidence, /sequenceDiagram/);
    assert.match(normalized.evidence, /NOT_CHECKED/);
    assert.equal(JSON.parse(normalized.evidence).browser_capture.capture_integrity, 'NO_DETECTED_LOSS');
    assert.equal(JSON.parse(normalized.evidence).browser_capture.answer_sanitized, false);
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

test('headless is default, explicit diagnostic mode is opt-in, and invalid settings fail closed', () => {
    assert.equal(parseBrowserHeadless(undefined), true);
    assert.equal(parseBrowserHeadless('true'), true);
    assert.equal(parseBrowserHeadless('false'), false);
    assert.throws(() => parseBrowserHeadless('1'));
    assert.equal(parseBrowserHistory(undefined), 'fresh');
    assert.equal(parseBrowserHistory('continue'), 'continue');
    assert.throws(() => parseBrowserHistory('delete'));
});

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

test('browser preflight distinguishes history capability, identity, layout and drafts without sending', async () => {
    const ready = {
        history_stable: true,
        chat_layout_known: true,
        draft_present: false,
        composer_idle: true,
        prior_user_turns: 0,
        prior_answers: 0,
        history_control: false,
        fresh_chat_control: false,
        selected_sources: null,
        source_identity: { inventory_count: 3, observed_count: 3, matched: true },
        previous_answer: null,
    };
    const prior = { ...ready, prior_user_turns: 1, prior_answers: 1 };
    assert.equal(browserReadiness(ready, 'fresh', true).fresh, 'empty');
    assert.equal(browserReadiness(prior, 'fresh', true).failure, 'browser_fresh_chat');
    assert.equal(browserReadiness({ ...prior, history_control: true }, 'fresh', true).fresh, 'menu');
    assert.equal(browserReadiness({ ...prior, fresh_chat_control: true }, 'fresh', true).fresh, 'new_chat');
    assert.equal(browserReadiness({ ...prior, selected_sources: 3 }, 'continue', false).failure, undefined);
    assert.equal(browserReadiness(ready, 'continue', true).failure, 'browser_fresh_chat');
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
            preflightBrowser('notebook', ids, async () =>
                browserReadiness(
                    {
                        ...ready,
                        source_identity: {
                            inventory_count: 43,
                            observed_count,
                            matched: false,
                            reason,
                            groups_opened: 9,
                            missing_ids: 41,
                            frame_rows: 43,
                        },
                    },
                    'fresh',
                    true,
                ),
            ),
            (error: Error) => {
                assert.match(error.message, new RegExp('43.*' + (observed_count ?? 'indeterminado') + '.*' + reason));
                assert.doesNotMatch(error.message, /private/);
                assert.equal(error.message.includes('41 de 43'), reason === 'id_missing');
                return 'code' in error && error.code === 'BROWSER_SOURCES';
            },
        );
    }
    assert.deepEqual(
        await preflightBrowser('notebook', ['one', 'two', 'three'], async (_, settings) => ({
            ...browserReadiness(ready, settings.history, true),
            private: 'hidden',
        })),
        { history_policy: 'fresh', fresh_chat: 'empty', query_submitted: false },
    );
    for (const [patch, code] of [
        [{ chat_layout_known: false }, 'BROWSER_CHAT_LAYOUT'],
        [{ history_stable: false }, 'BROWSER_HISTORY_UNSTABLE'],
        [{ draft_present: true }, 'BROWSER_DRAFT_PRESENT'],
        [{ composer_idle: false }, 'BROWSER_UI'],
        [{ source_identity: { ...ready.source_identity, matched: false } }, 'BROWSER_SOURCES'],
        [prior, 'BROWSER_FRESH_CHAT'],
    ] as const) {
        await assert.rejects(
            preflightBrowser('notebook', ['source'], async (_, settings) => {
                assert.equal(settings.history, 'fresh');
                return browserReadiness({ ...ready, ...patch }, settings.history, true);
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

test('composer requires a visible send state and vetoes stop, busy placeholder, and disabled input', () => {
    const idle = {
        inputReady: true,
        placeholder: 'Faça uma pergunta ou crie algo',
        buttonVisible: true,
        buttonLabel: 'Enviar',
        icon: 'arrow_upward',
        stopVisible: false,
    };
    assert.equal(isComposerIdle(idle), true);
    const emptySubmit = {
        ...idle,
        buttonLabel: '',
        icon: '',
        inputEmpty: true,
        buttonDisabled: true,
        submitControl: true,
    };
    assert.equal(isComposerIdle(emptySubmit), true);
    assert.equal(isComposerIdle({ ...emptySubmit, stopVisible: true }), false);
    assert.equal(isComposerIdle({ ...emptySubmit, placeholder: 'Respondendo...' }), false);
    assert.equal(isComposerIdle({ ...emptySubmit, submitControl: false }), false);
    for (const busy of [
        { stopVisible: true },
        { placeholder: 'Respondendo...' },
        { icon: 'stop', buttonLabel: 'Parar' },
        { inputReady: false },
        { buttonVisible: false },
        { icon: 'unknown', buttonLabel: '' },
    ]) {
        assert.equal(isComposerIdle({ ...idle, ...busy }), false);
    }
});

test('rendered answer retains prose and exact Mermaid indentation without an OS clipboard', () => {
    const code = 'sequenceDiagram\n    A->>B: pedido\n    alt Falha\n        B-->>A: erro\n    end';
    const snapshot = sample('Introdução\n' + code + '\nEvidência 1', true);
    snapshot.codeBlocks = [code];
    const rendered = renderBrowserAnswer(snapshot);
    assert.equal(rendered.unplacedBlocks, 0);
    assert.ok(rendered.answer.includes('```mermaid\n' + code + '\n```'));
    assert.ok(rendered.answer.startsWith('Introdução'));
    assert.ok(rendered.answer.endsWith('Evidência 1'));
    const unmatched = renderBrowserAnswer({ ...snapshot, answer: 'Introdução', codeDisplayTexts: ['different'] });
    assert.equal(unmatched.unplacedBlocks, 1);
    assert.ok(unmatched.answer.includes(code));
});

const allSources: BrowserSourceObservation = {
    master_matches: 1,
    master_state: 'checked',
    rows_checked: 43,
    rows_unchecked: 0,
    rows_mixed: 0,
    rows_unknown: 0,
    composer_count: 43,
    notebook_count: 43,
};

test('partial selection accepts binary or mixed Select all only with the exact source IDs and consistent counts', async () => {
    const available = Array.from({ length: 43 }, (_, i) => 'source-' + i);
    const selected = available.slice(0, 14);
    const partial: BrowserSourceObservation = {
        ...allSources,
        master_state: 'unchecked',
        rows_checked: 14,
        rows_unchecked: 29,
        composer_count: 14,
    };
    const verify = (changes: Partial<BrowserSourceObservation>, marked = selected, expected = selected) =>
        sourceControls(
            { evaluateAll: async <T>() => ({ ids: available, selected: marked }) as T },
            { available, selected: expected, temporary: [] },
            () => {},
            async () => ({ ...partial, ...changes }),
        ).verify();
    assert.equal(await verify({}), 14);
    assert.equal(await verify({ master_state: 'mixed' }), 14);
    await assert.rejects(verify({}, available.slice(1, 15)), /browser_sources_ids/);
    await assert.rejects(verify({ master_state: 'checked' }), /browser_sources_master/);
    await assert.rejects(verify({ master_state: 'unknown' }), /browser_sources_master/);
    await assert.rejects(verify({ master_matches: 2 }), /browser_sources_master/);
    await assert.rejects(verify({ composer_count: 13 }), /browser_sources_composer/);
    await assert.rejects(verify({ notebook_count: 42 }), /browser_sources_total/);
    await assert.rejects(
        verify({ ...allSources, master_state: 'unchecked' }, available, available),
        /browser_sources_master/,
    );
    assert.equal(verifyBrowserSources(partial).selected_sources, null);
});

test('source guard accepts independently corroborated counts in collapsed and virtualized layouts', () => {
    const collapsed: BrowserSourceObservation = {
        ...allSources,
        master_matches: 0,
        master_state: 'unknown',
        rows_checked: 0,
    };
    assert.equal(verifyBrowserSources(collapsed).selected_sources, 43);
    const observedByOperator: BrowserSourceObservation = {
        ...allSources,
        rows_checked: 0,
        composer_count: null,
    };
    assert.equal(verifyBrowserSources(observedByOperator).selected_sources, 43);
    assert.equal(verifyBrowserSources(observedByOperator).reason, 'master_and_total');
    assert.equal(verifyBrowserSources({ ...observedByOperator, composer_count: 42 }).selected_sources, null);
    assert.equal(verifyBrowserSources({ ...observedByOperator, rows_unchecked: 1 }).selected_sources, null);
    assert.equal(verifyBrowserSources({ ...observedByOperator, master_state: 'unchecked' }).selected_sources, null);
    assert.equal(verifyBrowserSources({ ...observedByOperator, notebook_count: null }).selected_sources, null);
    const virtualized = { ...allSources, rows_checked: 5, notebook_count: null };
    assert.equal(verifyBrowserSources(virtualized).selected_sources, 43);
    assert.equal(verifyBrowserSources({ ...collapsed, notebook_count: null }).selected_sources, null);
    assert.equal(verifyBrowserSources({ ...allSources, composer_count: 42 }).reason, 'count_mismatch');
    assert.equal(verifyBrowserSources({ ...allSources, master_state: 'mixed' }).reason, 'not_all_selected');
    assert.equal(verifyBrowserSources({ ...allSources, rows_checked: 42, rows_unchecked: 1 }).selected_sources, null);
    assert.equal(verifyBrowserSources({ ...allSources, master_matches: 2 }).reason, 'ambiguous_master');
});

test('source guard waits for hydration and refuses unstable or contradictory selections without submitting', async () => {
    let time = 0;
    const clock = {
        now: () => time,
        pause: async () => {
            time += 1000;
        },
    };
    let reads = 0;
    const loading = {
        ...allSources,
        master_matches: 0,
        master_state: 'unknown' as const,
        rows_checked: 0,
        composer_count: null,
        notebook_count: null,
    };
    const recovered = await waitForBrowserSources(async () => (reads++ < 2 ? loading : allSources), 5000, clock);
    assert.equal(recovered.selected_sources, 43);
    assert.equal(reads, 4);
    const changed = await waitForBrowserSources(
        async () => (reads++ % 2 ? { ...allSources, composer_count: 42 } : allSources),
        4000,
        clock,
    );
    assert.equal(changed.selected_sources, null);
});

test('history settles after delayed hydration, then anchors exactly one appended turn', async () => {
    let time = 0;
    let reads = 0;
    const clock = {
        now: () => time,
        pause: async () => {
            time += 1000;
        },
    };
    const before = { userTurns: 1, answers: 1, draftPresent: false };
    const hydrated = { userTurns: 2, answers: 2, draftPresent: false };
    const stable = await waitForBrowserHistory(async () => (reads++ < 2 ? before : hydrated), 8000, clock);
    assert.deepEqual(stable, hydrated);
    assert.equal(reads, 5);
    assert.equal(sameTurnCounts(hydrated, { ...hydrated, draftPresent: true }), true);
    assert.equal(classifyNewTurn(hydrated, { ...hydrated, userTurns: 3 }), 'pending');
    assert.equal(classifyNewTurn(hydrated, { ...hydrated, userTurns: 3, answers: 3 }), 'appended');
    assert.equal(classifyNewTurn(hydrated, { ...hydrated, answers: 1 }), 'divergent');
    assert.equal(classifyNewTurn(hydrated, { ...hydrated, userTurns: 4, answers: 3 }), 'divergent');
});

test('history readiness rejects repeated hydration changes rather than anchoring an unstable count', async () => {
    let time = 0;
    let count = 0;
    const clock = {
        now: () => time,
        pause: async () => {
            time += 1000;
        },
    };
    const result = await waitForBrowserHistory(
        async () => ({ userTurns: ++count, answers: count, draftPresent: false }),
        5000,
        clock,
    );
    assert.equal(result, null);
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

test('ordered transcript pairs the exact new question and rejects old or ambiguous answers', () => {
    const older: BrowserTranscriptTurn[] = [
        { role: 'user', matchesQuestion: false },
        { role: 'answer', matchesQuestion: false },
    ];
    const query: BrowserTranscriptTurn = { role: 'user', matchesQuestion: true };
    const reply: BrowserTranscriptTurn = { role: 'answer', matchesQuestion: false };
    const current = [...older, query, reply];
    assert.deepEqual(correlateBrowserTranscript(older, current, false), { answerIndex: 1, reason: 'matched' });
    assert.equal(correlateBrowserTranscript(current, current, true).reason, 'newness');
    assert.equal(correlateBrowserTranscript(older, [...older, query, reply, reply], true).reason, 'order');
    assert.equal(correlateBrowserTranscript(older, [...older, ...older], false).reason, 'question');
    assert.equal(summarizeBrowserTranscript(current).matchingUsers, 1);
});

test('late history hydration needs positive generation evidence for the matching question', () => {
    const user: BrowserTranscriptTurn = { role: 'user', matchesQuestion: false };
    const match: BrowserTranscriptTurn = { role: 'user', matchesQuestion: true };
    const reply: BrowserTranscriptTurn = { role: 'answer', matchesQuestion: false };
    const hydrated = [user, reply, user, reply, match, reply];
    assert.equal(correlateBrowserTranscript([], hydrated, false).reason, 'newness');
    assert.deepEqual(correlateBrowserTranscript([], hydrated, true), { answerIndex: 2, reason: 'matched' });
    assert.equal(correlateBrowserTranscript([], [match, reply, match, reply], true).reason, 'newness');
    assert.equal(correlateBrowserTranscript([match, reply], [user, reply, match, reply], true).reason, 'newness');
});

test('generation is observed only from positive busy indicators, not arbitrary disabled controls', () => {
    const idle = {
        inputReady: true,
        placeholder: 'Faça uma pergunta ou crie algo',
        buttonVisible: true,
        buttonLabel: 'Enviar',
        icon: 'arrow_upward',
        stopVisible: false,
    };
    assert.equal(isComposerGenerating({ ...idle, inputReady: false }), false);
    assert.equal(isComposerGenerating({ ...idle, placeholder: 'Respondendo...' }), true);
    assert.equal(isComposerGenerating({ ...idle, stopVisible: true }), true);
});

test('pre-click input accepts only textarea line-ending conversion', () => {
    const original = 'A\r\n\r    B\nC';
    assert(matchesBrowserInput('A\n\n    B\nC', original));
    assert(!matchesBrowserInput('A\n    B\nC', original));
    assert(!matchesBrowserInput('A\n\n    B\nD', original));
    assert(!matchesBrowserInput('A\n\n    B\nC ', original));
});

test('question comparison accepts complete presentation variants, never prefixes or unrelated messages', () => {
    const expected = '## Tarefa\nMapeie o fluxo.\n\n## Contexto\nUse as fontes.';
    const comparison = compareBrowserQuestion(expected, [
        { kind: 'visible', text: '## Tarefa Mapeie o fluxo. ## Contexto Use as fontes. copy' },
        { kind: 'structured_markdown', text: expected.replace(/\n/g, '\r\n') },
        { kind: 'prefix', text: '## Tarefa\nMapeie o fluxo.' },
    ]);
    assert.equal(comparison.matchesQuestion, true);
    assert.deepEqual(comparison.matching_variants, ['structured_markdown']);
    assert.equal(comparison.candidates[2]?.prefix_only, true);
    assert.equal(compareBrowserQuestion(expected, [{ kind: 'prefix', text: '## Tarefa' }]).matchesQuestion, false);
    assert.equal(
        compareBrowserQuestion(expected, [{ kind: 'different', text: expected.replace('fluxo', 'outro fluxo') }])
            .matchesQuestion,
        false,
    );
    assert.equal(JSON.stringify(comparison).includes('Mapeie o fluxo'), false);
});

test('unknown chat layout never certifies empty or stable history', async () => {
    let time = 0;
    const clock = {
        now: () => time,
        pause: async () => {
            time += 1000;
        },
    };
    const state = { userTurns: 0, answers: 0, draftPresent: false, layoutKnown: false };
    assert.equal(sameTurnCounts(state, state), false);
    const result = await waitForBrowserHistory(async () => state, 5000, clock);
    assert.equal(result, null);
});

test('unplaced code remains intact but makes browser capture operationally partial', async () => {
    const snapshot = sample('Introdução e conclusão.', true);
    snapshot.codeBlocks = ['sequenceDiagram\n    A->>B: pedido'];
    const fixtureResult = fixture([snapshot]);
    const reply = await queryBrowserChat(fixtureResult.chat, 5000, fixtureResult.clock);
    assert.equal(reply.partial, true);
    assert.equal(reply.browser_capture.unplaced_code_blocks, 1);
    assert.equal(reply.browser_capture.capture_integrity, 'LIMITED');
    assert.ok(reply.answer.includes(snapshot.codeBlocks[0]!));
    const result = normalizeReply(reply, '11111111-2222-3333-4444-555555555555', (s) => s);
    assert.equal(result.status, 'PARCIAL');
});

test('duplicate rendered code positions are not silently replaced or treated as fully placed', () => {
    const code = 'sequenceDiagram\n    A->>B: request';
    const snapshot = sample(code + '\n\n' + code, true);
    snapshot.codeBlocks = [code];
    const rendered = renderBrowserAnswer(snapshot);
    assert.equal(rendered.unplacedBlocks, 1);
    assert.ok(rendered.answer.startsWith(snapshot.answer));
    assert.ok(rendered.answer.includes('```mermaid\n' + code + '\n```'));
});
