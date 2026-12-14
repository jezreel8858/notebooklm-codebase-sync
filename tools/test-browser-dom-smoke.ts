import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { projectRoot } from '../src/shared/project-root.ts';
import {
    browserChatDom,
    inspectBrowserAnswer,
    inspectBrowserTranscript,
    inspectChatLayout,
} from './consultation-browser-dom.ts';
import { compareBrowserQuestion, matchesBrowserInput, queryBrowserChat } from './consultation-browser-core.ts';
import { literal } from './evidence-content.ts';
import { sourceControls, sourceIdentityCheck } from './consultation-browser-sources.ts';
import { browserChat, checkBrowserNotebook, recoverBrowserTurn } from './consultation-browser-ui.ts';
import { browserReadiness } from './consultation-browser-preflight.ts';
import { browserSettings } from './consultation-browser-settings.ts';

interface SmokeLocator {
    fill(value: string): Promise<void>;
    inputValue(): Promise<string>;
    count(): Promise<number>;
    evaluate<T, A>(fn: (element: HTMLElement, arg: A) => T, arg: A): Promise<T>;
    evaluateAll<T, A>(fn: (elements: HTMLElement[], arg: A) => T, arg: A): Promise<T>;
}

interface SmokePage {
    setContent(html: string): Promise<void>;
    locator(selector: string): SmokeLocator;
}

interface SmokePlaywright {
    chromium: {
        launch(options: { channel: 'chrome'; headless: true }): Promise<{
            newPage(): Promise<SmokePage>;
            close(): Promise<void>;
        }>;
    };
}

const require = createRequire(import.meta.url);
const diagram = 'sequenceDiagram\n    A->>B: request\n    B-->>A: response';
const user =
    '<mat-card class="from-user-message-card-content">' +
    '<mat-card-content class="from-user-message-inner-content">' +
    '<div data-testid="chat-message-text"><h2>Tarefa</h2><p>Mapeie o fluxo.</p><button>Copiar</button></div>' +
    '</mat-card-content></mat-card>';
const answer =
    '<mat-card class="to-user-message-card-content">' +
    '<mat-card-content class="message-content to-user-message-inner-content">' +
    '<div data-testid="chat-message-text" class="message-text-content" aria-live="polite">' +
    '<labs-tailwind-doc-viewer><element-list-renderer>' +
    '<thinking-chain-view><p>EXCLUDE_ME</p><pre><code>internal</code></pre>' +
    '<button aria-label="copy response">copy</button></thinking-chain-view>' +
    '<labs-tailwind-structural-element-view-v2><paragraph-element-view><p>Resposta fundamentada</p>' +
    '<button class="citation-marker" aria-label="Fonte 1">1</button></paragraph-element-view>' +
    '</labs-tailwind-structural-element-view-v2>' +
    '<labs-tailwind-structural-element-view-v2><code-block-element-view><pre><code>' +
    diagram.replaceAll('>', '&gt;') +
    '</code></pre></code-block-element-view></labs-tailwind-structural-element-view-v2>' +
    '<p>Conclusão preservada</p></element-list-renderer></labs-tailwind-doc-viewer>' +
    '</div></mat-card-content><button aria-label="Copiar resposta">Copiar</button></mat-card>';

test('Chromium DOM smoke: exact source selection and submit guard, cards, unique turns, final answer and Mermaid', async () => {
    const playwright = require(
        path.join(projectRoot, '.pipeline-tools', 'notebooklm-browser', 'node_modules', 'playwright'),
    ) as SmokePlaywright;
    const browser = await playwright.chromium.launch({ channel: 'chrome', headless: true });
    try {
        const page = await browser.newPage();
        await verifySelection(page);
        await verifySubmitSelection(page);
        await verifyGroupedSources(page);
        await page.setContent('<textarea></textarea>');
        const field = page.locator('textarea');
        const windowsQuestion = '## Tarefa\r\n    A -> B\r\n\r\nFim';
        await field.fill(windowsQuestion);
        const value = await field.inputValue();
        assert.equal(value, '## Tarefa\n    A -> B\n\nFim');
        assert(matchesBrowserInput(value, windowsQuestion));
        assert(!matchesBrowserInput(value.slice(0, -1), windowsQuestion));
        assert(!matchesBrowserInput(value.replace('    ', ' '), windowsQuestion));
        const selectors = browserChatDom;
        const layout = () => page.locator('body').evaluate(inspectChatLayout, selectors);
        const capture = (enabled: boolean) =>
            page.locator(selectors.answer).evaluate(inspectBrowserAnswer, { selectors, capture: enabled });
        for (const html of [
            user + answer,
            '<div class="from-user-container">' + user + '</div><div class="to-user-container">' + answer + '</div>',
            user.replace('from-user-message-card-content', 'unclassified') +
                answer.replace('to-user-message-card-content', 'unclassified'),
        ]) {
            await page.setContent(html);
            const observed = await layout();
            assert.equal(observed.user_turns, 1);
            assert.equal(observed.answers, 1);
            assert.equal(observed.unclassified_bodies, 0);
            assert.equal(observed.ambiguous_turns, 0);
            assert.equal(await page.locator(selectors.turns).count(), 2);
            const transcript = await page.locator(selectors.turns).evaluateAll(inspectBrowserTranscript, {
                selectors,
                question: '## Tarefa\nMapeie o fluxo.',
                diagnostics: false,
            });
            assert.deepEqual(transcript.turns, [
                { role: 'user', matchesQuestion: true },
                { role: 'answer', matchesQuestion: false },
            ]);
            assert.deepEqual(transcript.latestCandidates, []);
            const result = await capture(true);
            // The inner-content-only layout has no scoped final copy control.
            if (html.includes('class="unclassified"')) assert.equal(result.complete, false);
            else assert.equal(result.complete, true);
            assert.equal(result.thinking_components, 1);
            assert.equal(result.mermaid_block_count, 1);
            assert.equal(result.citation_marker_count, 1);
            assert.deepEqual(result.codeBlocks, [diagram]);
            assert(!result.answer.includes('EXCLUDE_ME'));
            assert(result.answer.includes('Conclusão preservada'));
            assert.equal((await capture(false)).answer, '');
        }
        await page.setContent(
            '<div class="new-user-message"><div data-testid="chat-message-text">PRIVATE_TEST_CONTENT</div></div>',
        );
        const unknown = await layout();
        assert.equal(unknown.unclassified_bodies, 1);
        assert.equal(unknown.unclassified_body_ancestors[0]?.[1]?.classes[0], 'new-user-message');
        assert(!JSON.stringify(unknown).includes('PRIVATE_TEST_CONTENT'));
        await page.setContent(user + answer.replace('<button aria-label="Copiar resposta">Copiar</button>', ''));
        assert.equal((await capture(true)).complete, false);
        await page.setContent('<div class="to-user-container">' + answer + answer + '</div>');
        assert.equal((await layout()).ambiguous_turns, 1);
        assert.equal((await capture(true)).complete, false);
    } finally {
        await browser.close();
    }
});

// The user card contains Markdown rendered by the site, including the three
// fenced literals emitted for a text-only investigation with an omitted item.
const inlineQuestion = [
    '## Tarefa\nInvestigue.',
    '# Investigação TEST-123',
    '## Solicitação',
    literal('Verifique TEST-123.'),
    '## Contexto',
    literal('A ~~~ B\n    C < D'),
    '## Lacunas',
    literal('ATT01 omitido.'),
]
    .join('\n\n')
    .replaceAll('\n', '\r\n');
const inlineCard = user.replace(
    '<h2>Tarefa</h2><p>Mapeie o fluxo.</p>',
    '<div class="md3-body-text" role="heading" aria-level="3"><h2>Tarefa</h2><p>Investigue.</p>' +
        '<h1>Investigação TEST-123</h1><h2>Solicitação</h2><pre><code>Verifique TEST-123.\n</code></pre>' +
        '<h2>Contexto</h2><pre><code>A ~~~ B\n    C &lt; D\n</code></pre>' +
        '<h2>Lacunas</h2><pre><code>ATT01 omitido.</code></pre></div>',
);

async function verifyInlineQuestion(page: SmokePage) {
    const selectors = browserChatDom;
    const inspect = (question: string) =>
        page.locator(selectors.turns).evaluateAll(inspectBrowserTranscript, { selectors, question, diagnostics: true });
    const observed = await inspect(inlineQuestion);
    assert.equal(observed.latestQuestionStructure?.code_blocks, 3);
    const comparison = compareBrowserQuestion(inlineQuestion, observed.latestCandidates);
    assert(comparison.matching_variants.includes('body_fenced_markdown'));
    assert(!JSON.stringify(comparison).includes('TEST-123'));
    for (const different of [
        inlineQuestion.replace('ATT01', 'ATT02'),
        inlineQuestion.replace('    C', ' C'),
        inlineQuestion.replace(/Verifique TEST-123\.|ATT01 omitido\./g, (s) =>
            s.startsWith('ATT') ? 'Verifique TEST-123.' : 'ATT01 omitido.',
        ),
        inlineQuestion.replace('## Contexto', '## Outro'),
        inlineQuestion.slice(0, -8),
        inlineQuestion + '\nExtra',
    ])
        assert.equal((await inspect(different)).turns[0]?.matchesQuestion, false);
    await page.setContent(inlineCard.replace('<pre><code>ATT01 omitido.</code></pre>', '<p>ATT01 omitido.</p>'));
    assert.equal((await inspect(inlineQuestion)).turns[0]?.matchesQuestion, false);
    await page.setContent(inlineCard.replace('<code>ATT01', '<code class="language-ts">ATT01'));
    const mixed = inlineQuestion.replace(/~~~\r\nATT01 omitido\.\r\n~~~$/, '```ts\nATT01 omitido.\n```');
    assert.equal((await inspect(mixed)).turns[0]?.matchesQuestion, true);
    assert.equal((await inspect(inlineQuestion)).turns[0]?.matchesQuestion, false);
}

async function verifySubmitSelection(page: SmokePage) {
    const request = {
        notebookId: '11111111-2222-3333-4444-555555555555',
        question: inlineQuestion,
        timeoutSeconds: 30,
        sourcePlan: { available: ['one', 'two'], selected: ['one'], temporary: [] },
    };
    const html =
        '<div class="single-source-container" data-source-id="one"><input type="checkbox" checked></div>' +
        '<div class="single-source-container" data-source-id="two"><input type="checkbox" checked></div>' +
        '<div><textarea class="query-box-input" placeholder="Faça uma pergunta ou crie algo"></textarea>' +
        '<button class="submit-button" aria-label="Enviar" onclick="this.dataset.submitted=1">Enviar</button></div>';
    // Only navigation is replaced. The adapter uses actual Chromium locators, fill and click.
    type Page = Parameters<typeof browserChat>[0];
    const chromium: Page = page as Page & SmokePage;
    const local: Page = {
        goto: () => page.setContent(html),
        url: () => 'https://notebook.google.com/notebook/' + request.notebookId,
        locator: (selector) => chromium.locator(selector),
        getByRole: (role, options) => chromium.getByRole(role, options),
    };
    const submitted = () => page.locator('button[data-submitted]').count();
    const { history } = browserSettings({ CONSULT_BROWSER_HISTORY: 'continue' }, 'prepared');
    const prior = {
        ...local,
        goto: () => page.setContent(user + answer + '<div class="cover-subtitle-source-count">2 fontes</div>' + html),
    };
    const observed = await checkBrowserNotebook(
        prior,
        request.notebookId,
        history,
        undefined,
        request.sourcePlan.available,
    );
    assert.equal(observed.source_identity?.matched, true);
    assert.equal(browserReadiness(observed, history, true).failure, 'browser_fresh_chat');
    assert.equal(observed.query_submitted, false);
    assert.equal(await submitted(), 0);
    await assert.rejects(browserChat(prior, request, history).prepare(), /browser_fresh_chat/);
    assert.equal(await page.locator('input:checked').count(), 2);
    assert.equal(await page.locator('textarea').inputValue(), '');
    assert.equal(await page.locator('.from-user-message-card-content').count(), 1);
    assert.equal(await submitted(), 0);
    // The notebook settings menu, not the overflow menu of a source or a response.
    const clear = 'document.querySelector("#prior")?.remove();document.body.dataset.cleared="1"';
    const menu =
        '<nb-icon-button fonticonname="more_vert" aria-label="Configuração do notebook">' +
        '<button aria-haspopup="menu" aria-expanded="false" aria-label="Configuração do notebook" onclick="document.querySelector(\'#menu\').hidden=false">⋮</button></nb-icon-button>' +
        '<div class="mat-mdc-menu-content" hidden id="menu"><button role="menuitem">Copiar notebook</button>' +
        '<button mat-menu-item role="menuitem" onclick="this.parentElement.hidden=true;document.querySelector(\'#confirm\').hidden=false">' +
        '<mat-icon aria-hidden="true">delete</mat-icon><span class="mat-mdc-menu-item-text"><div class="chat-history-menu-item">' +
        '<span>Excluir histórico de conversa</span><span class="chat-history-menu-item-subtitle">O histórico de conversas é particular.</span>' +
        '</div></span></button></div>' +
        '<div id="confirm" hidden role="dialog"><h2>Excluir histórico de conversa?</h2><button>Cancelar</button>' +
        "<button onclick='this.parentElement.hidden=true;" +
        clear +
        "'>Excluir</button></div>" +
        '<button onclick="document.body.dataset.wrong=1">Excluir</button>';
    const withMenu = (options = menu) => ({
        ...local,
        goto: () =>
            page.setContent(
                '<div id="prior">' +
                    user +
                    answer +
                    '</div>' +
                    options +
                    '<div class="cover-subtitle-source-count">2 fontes</div>' +
                    html,
            ),
    });
    const capable = await checkBrowserNotebook(
        withMenu(),
        request.notebookId,
        history,
        undefined,
        request.sourcePlan.available,
    );
    assert.equal(capable.clear_history_control, true);
    assert.equal(browserReadiness(capable, history, true).failure, 'browser_fresh_chat');
    assert.equal(browserReadiness(capable, history, true, () => false).failure, 'browser_history_protected');
    assert.equal(browserReadiness(capable, history, true, () => true).fresh, 'clear_history');
    assert.equal(await page.locator('#menu:visible, body[data-cleared]').count(), 0);
    await assert.rejects(browserChat(withMenu(), request, history).prepare(), /browser_fresh_chat/);
    await assert.rejects(browserChat(withMenu(), request, history, () => false).prepare(), /browser_history_protected/);
    for (const unsafe of [
        menu
            .replace('Excluir histórico de conversa?', 'Excluir notebook?')
            .replace(
                '</span><span class="chat-history-menu-item-subtitle">',
                '</span> <span class="chat-history-menu-item-subtitle">',
            ),
        menu.replace('<button>Cancelar</button>', '<button>Excluir</button>'),
        menu.replace(
            'this.parentElement.hidden=true;document',
            "document.querySelector('textarea').value='draft';this.parentElement.hidden=true;document",
        ),
    ]) {
        await assert.rejects(
            browserChat(withMenu(unsafe), request, history, () => true).prepare(),
            /browser_fresh_chat|browser_draft_present/,
        );
        assert.equal(await page.locator('#prior').count(), 1);
        assert.equal(await page.locator('#confirm:visible').count(), 1);
        assert.equal(await page.locator('body[data-cleared],body[data-wrong],button[data-submitted]').count(), 0);
    }
    const newChat = browserChat(
        withMenu(menu + '<button onclick="document.querySelector(\'#prior\').remove()">Nova conversa</button>'),
        request,
        history,
        () => assert.fail(),
    );
    assert.equal(await newChat.prepare(), 1);
    assert.equal(await page.locator('body[data-cleared],#menu:visible').count(), 0);
    assert.equal(await newChat.restoreSources?.(), 'RESTORED');
    const immediate = browserChat(
        withMenu(menu.replace("document.querySelector('#confirm').hidden=false", clear.replaceAll('"', "'"))),
        request,
        history,
        () => true,
    );
    assert.equal(await immediate.prepare(), 1);
    assert.equal(await page.locator('body[data-cleared]').count(), 1);
    assert.equal(await submitted(), 0);
    assert.equal(await immediate.restoreSources?.(), 'RESTORED');
    const chat = browserChat(withMenu(), request, 'fresh', () => true);
    const result = await queryBrowserChat(
        {
            ...chat,
            async submit() {
                await chat.submit();
                await page.locator('textarea').fill('');
                const reply = answer.replace(
                    'Resposta fundamentada',
                    'TEST-123<button class="citation-marker"><span aria-label="2: Fonte">2</span></button>' +
                        '<button class="citation-marker"><mat-icon aria-hidden="true">more_horiz</mat-icon></button> verificado.',
                );
                await page
                    .locator('body')
                    .evaluate((body, pair) => body.insertAdjacentHTML('afterbegin', pair), inlineCard + reply);
            },
        },
        60_000,
    );
    assert.equal(await submitted(), 1);
    assert.equal(result.browser_capture.selected_source_count, 1);
    assert.equal(result.browser_capture.history?.cleared, true);
    assert.equal(await page.locator('body[data-cleared]:not([data-wrong])').count(), 1);
    assert.equal(result.partial, false);
    assert(result.answer.includes('TEST-123 [2] verificado.'));
    assert(!result.answer.includes('more_horiz'));
    assert(result.answer.includes(diagram));
    assert.deepEqual(result.references, [
        { text: '2', label: '2: Fonte' },
        { text: '1', label: 'Fonte 1' },
    ]);
    assert.equal(await chat.restoreSources?.(), 'RESTORED');
    const recover = (confirm = async () => true, target = request.notebookId, question = request.question) =>
        recoverBrowserTurn(local, target, question, 'BROWSER_TURN_QUESTION', confirm, (s) =>
            s.replace('verificado.', 'sanitizado.'),
        );
    const historical = await recover();
    assert(historical);
    assert.equal(historical.status, 'PARCIAL');
    assert.equal(historical.answer.includes('TEST-123 [2] sanitizado.'), true);
    assert.deepEqual(JSON.parse(historical.evidence).references, result.references);
    assert.equal(JSON.parse(historical.evidence).browser_capture.request_attribution, 'OPERATOR_CONFIRMED');
    assert.equal(await recover(async () => false), undefined);
    assert.equal(await submitted(), 1);
    await assert.rejects(recover(undefined, 'another'), /browser_target/);
    await assert.rejects(recover(undefined, request.notebookId, request.question + '!'), /browser_turn_correlation/);
    await assert.rejects(
        recover(async () => {
            await page.setContent(inlineCard + answer + html);
            return true;
        }),
        /browser_history_changed/,
    );
    for (const invalid of [
        inlineCard + answer + inlineCard + answer,
        inlineCard + answer + answer,
        inlineCard + answer + user,
        inlineCard,
    ]) {
        await page.setContent(invalid + html);
        await assert.rejects(recover(), /browser_turn_correlation/);
        assert.equal(await submitted(), 0);
    }
    await page.setContent(inlineCard + answer + html);
    await page.locator('textarea').fill('rascunho');
    await assert.rejects(recover(), /browser_history_unstable/);
    assert.equal(await page.locator('textarea').inputValue(), 'rascunho');
    assert.equal(await submitted(), 0);
    await verifyInlineQuestion(page);
    const changed = browserChat(local, request, 'fresh');
    await changed.prepare();
    await page.locator('input').evaluateAll((elements) => elements.forEach((item) => item.click()), null);
    await assert.rejects(changed.submit(), /browser_sources/);
    assert.equal(await submitted(), 0);
    assert.equal(await changed.restoreSources?.(), 'CHECK_REQUIRED');
}

async function verifyGroupedSources(page: SmokePage) {
    const notebookId = '11111111-2222-3333-4444-555555555555';
    const available = Array.from({ length: 43 }, (_, i) => '11111111-2222-4333-8444-' + String(i).padStart(12, '0'));
    const selected = available.slice(4, 18);
    const request = {
        notebookId,
        question: 'Teste de grupos',
        timeoutSeconds: 30,
        sourcePlan: { available, selected, temporary: [] },
    };
    type Page = Parameters<typeof browserChat>[0];
    const chromium = page as Page & SmokePage;
    const local: Page = {
        url: () => 'https://notebook.google.com/notebook/' + notebookId,
        locator: (selector) => chromium.locator(selector),
        getByRole: (role, options) => chromium.getByRole(role, options),
        goto: async () => {
            await page.setContent(
                '<aside><input id="master" type="checkbox" aria-label="Selecionar tudo" checked>' +
                    '<button aria-haspopup="menu" aria-expanded="false" onclick="this.dataset.unexpected=1">Menu</button></aside>' +
                    '<div><button aria-expanded="false" onclick="this.dataset.unexpected=1">Outro</button><input type="checkbox"></div>' +
                    '<div class="cover-subtitle-source-count">43 fontes</div>' +
                    '<div><textarea class="query-box-input" placeholder="Faça uma pergunta ou crie algo"></textarea><span id="selected">43 fontes</span>' +
                    '<button class="submit-button" aria-label="Enviar" onclick="this.dataset.submitted=1">Enviar</button></div>',
            );
            await page.locator('aside').evaluate((panel, ids) => {
                const master = panel.querySelector<HTMLInputElement>('#master')!;
                for (let i = 0; i < 9; i++) {
                    const group = document.createElement('section');
                    group.innerHTML =
                        '<button aria-expanded="false">Grupo</button><input type="checkbox" checked><div></div>';
                    const button = group.querySelector('button')!;
                    if (i === 8) {
                        button.removeAttribute('aria-expanded');
                        button.innerHTML = '<mat-icon>chevron_right</mat-icon>';
                    }
                    const list = group.querySelector('div')!;
                    group.querySelector('input')!.onclick = () => {
                        group.dataset.unexpected = '1';
                    };
                    button.onclick = () => {
                        const icon = button.querySelector('mat-icon');
                        const open = icon
                            ? icon.textContent === 'chevron_right'
                            : button.getAttribute('aria-expanded') === 'false';
                        if (icon) icon.textContent = open ? 'expand_more' : 'chevron_right';
                        else button.setAttribute('aria-expanded', String(open));
                        if (!open) {
                            if (list.querySelector('input:not(:checked)')) group.dataset.unexpected = '1';
                            list.replaceChildren();
                            return;
                        }
                        setTimeout(() => {
                            for (const id of ids.slice(i * 5, i * 5 + 5)) {
                                const row = document.createElement('div');
                                row.className = i === 8 ? 'test-alternative' : 'single-source-container';
                                // Some source components own the ID outside the clickable row.
                                const owner = i % 2 ? document.createElement('source-item') : row;
                                row.dataset.testKey = id;
                                if (owner !== row) owner.append(row);
                                if (i === 2) {
                                    row.dataset.testid = 'source-item';
                                    row.innerHTML =
                                        '<div><button data-testid="source-item-more-button" aria-label="Mais" aria-haspopup="menu" aria-expanded="false" id="source-item-more-button-' +
                                        id +
                                        '" onclick="this.dataset.unexpected=1"></button></div>' +
                                        '<mat-checkbox><input type="checkbox" id="mat-mdc-checkbox-' +
                                        id.slice(-2) +
                                        '-input" checked></mat-checkbox>';
                                } else {
                                    owner.dataset.sourceId = id;
                                    row.innerHTML = '<input type="checkbox" checked>';
                                }
                                row.onchange = () => {
                                    const count = panel.querySelectorAll('[data-test-key] input:checked').length;
                                    // A binary "select all" is empty for a subset.
                                    master.checked = count === ids.length;
                                    document.querySelector('#selected')!.textContent = count + ' fontes';
                                };
                                list.append(owner);
                            }
                        }, 45);
                    };
                    panel.append(group);
                }
            }, available);
        },
    };
    const open = () =>
        page.locator('aside section button[aria-expanded=true], mat-icon:text-is("expand_more")').count();
    const check = await checkBrowserNotebook(local, notebookId, 'fresh', undefined, available);
    assert.deepEqual(check.source_identity, {
        inventory_count: 43,
        observed_count: 43,
        matched: true,
        groups_opened: 9,
    });
    assert.equal(check.source_selection.rows_checked, 43);
    assert.equal(check.query_submitted, false);
    assert.equal(await open(), 0);
    assert.equal(await page.locator('[data-unexpected],[data-submitted]').count(), 0);

    const interrupted = {
        ...local,
        goto: async () => {
            await local.goto(local.url(), { waitUntil: 'domcontentloaded', timeout: 1000 });
            await page.locator('section:first-of-type button').evaluate((button) => {
                button.addEventListener('click', () => button.replaceWith(button.cloneNode(true)), { once: true });
            }, null);
        },
    };
    const failed = await checkBrowserNotebook(interrupted, notebookId, 'fresh', undefined, available);
    assert.equal(failed.source_identity?.reason, 'group_restore_failed');
    assert.equal(browserReadiness(failed, 'fresh', true).failure, 'browser_sources');
    assert.equal(await open(), 1);
    assert.equal(await page.locator('[data-unexpected],[data-submitted]').count(), 0);

    const partial = {
        ...local,
        goto: async () => {
            await local.goto(local.url(), { waitUntil: 'domcontentloaded', timeout: 1000 });
            await page.locator('section:first-of-type button').evaluate((button) => button.click(), null);
        },
    };
    const chat = browserChat(partial, request, 'fresh');
    assert.equal(await chat.prepare(), 14);
    assert.equal(await page.locator('#master:checked').count(), 0);
    assert.equal(await open(), 9);
    assert.deepEqual(
        await page
            .locator('[data-test-key] input:checked')
            .evaluateAll(
                (boxes) => boxes.map((box) => box.closest<HTMLElement>('[data-test-key]')!.dataset.testKey),
                null,
            ),
        selected,
    );
    await chat.submit();
    assert.equal(await page.locator('[data-submitted]').count(), 1);
    assert.equal(await chat.restoreSources?.(), 'RESTORED');
    assert.equal(await open(), 1);
    assert.equal(await page.locator('section:first-of-type button[aria-expanded=true]').count(), 1);
    assert.equal(await page.locator('[data-unexpected]').count(), 0);

    const changed = browserChat(
        local,
        { ...request, sourcePlan: { ...request.sourcePlan, selected: available } },
        'fresh',
    );
    assert.equal(await changed.prepare(), 43);
    await page
        .locator('section:first-of-type button')
        .evaluate((button) => button.replaceWith(button.cloneNode(true)), null);
    assert.equal(await changed.restoreSources?.(), 'CHECK_REQUIRED');
    assert.equal(await open(), 1);
    assert.equal(await page.locator('[data-unexpected],[data-submitted]').count(), 0);
}

async function verifySelection(page: SmokePage) {
    const row = (id: string, checked = true) =>
        '<div class="single-source-container" data-source-id="' +
        id +
        '"><input type="checkbox" ' +
        (checked ? 'checked' : '') +
        '></div>';
    await page.setContent(row('one') + row('two') + row('attachment'));
    const rows = page.locator('.single-source-container');
    const plan = {
        available: ['attachment', 'one', 'two'],
        selected: ['one', 'attachment'],
        temporary: ['attachment'],
    };
    const settings = {
        master_matches: 1,
        master_state: 'mixed' as const,
        composer_count: 2,
        notebook_count: 3,
        rows_checked: 2,
        rows_mixed: 0,
        rows_unchecked: 1,
        rows_unknown: 0,
    };
    assert.deepEqual(await sourceIdentityCheck(rows, plan.available), {
        inventory_count: 3,
        observed_count: 3,
        matched: true,
    });
    assert.equal((await sourceIdentityCheck(rows, ['one', 'two', 'different'])).reason, 'inventory_mismatch');
    const ids = Array.from({ length: 43 }, (_, index) => 'sample-' + index);
    const partial = ids
        .slice(0, 12)
        .map((id) => row(id))
        .join('');
    await page.setContent(partial);
    assert.equal((await sourceIdentityCheck(rows, ids)).reason, 'count_mismatch');
    let scans = 0;
    const loading: SmokeLocator['evaluateAll'] = async (fn, arg) => {
        if (++scans === 2) await page.setContent(ids.map((id) => row(id, false)).join(''));
        return rows.evaluateAll(fn, arg);
    };
    assert.equal((await sourceIdentityCheck({ evaluateAll: loading }, ids, 5000)).matched, true);
    assert.equal(scans, 3);
    assert.equal(await page.locator('input:checked').count(), 0);
    const uuid = '11111111-2222-4333-8444-555555555555';
    const menuRow = (id: string) =>
        row('').replace(
            '<input',
            '<button data-testid="source-item-more-button" id="source-item-more-button-' + id + '"></button><input',
        );
    const menuIds = Array.from({ length: 43 }, (_, i) => uuid.slice(0, -2) + String(i).padStart(2, '0'));
    await page.setContent(menuIds.map(menuRow).join(''));
    assert.deepEqual(await sourceIdentityCheck(rows, menuIds), {
        inventory_count: 43,
        observed_count: 43,
        matched: true,
    });
    for (const [content, expected] of [
        [row('').replace('<div ', '<div id="source-' + uuid + '" '), uuid],
        [row('').replace('<div ', '<div data-id="' + uuid + '" '), uuid],
        [row('').replace('<input ', '<input value="' + uuid + '" '), uuid],
        ['<source-item data-source-id="one">' + row('') + '</source-item>', 'one'],
    ] as const) {
        await page.setContent(content);
        assert.equal((await sourceIdentityCheck(rows, [expected])).matched, true);
        assert.equal((await sourceIdentityCheck(rows, ['different'])).reason, 'inventory_mismatch');
    }
    await page.setContent(row('one') + row('').replace('<input ', '<input aria-label="' + uuid + '" '));
    assert.deepEqual(await sourceIdentityCheck(rows, ['one', uuid]), {
        inventory_count: 2,
        observed_count: null,
        matched: false,
        reason: 'id_missing',
        frame_rows: 2,
        missing_ids: 1,
    });
    for (const [content, reason] of [
        ['', 'rows_missing'],
        [row(''), 'id_missing'],
        [menuRow('source-' + uuid), 'id_missing'],
        [menuRow(uuid + '-extra'), 'id_missing'],
        [menuRow(uuid).replace('data-testid="source-item-more-button"', 'data-testid="other"'), 'id_missing'],
        [menuRow(uuid).replace('<input', '<input source-id="other"'), 'id_ambiguous'],
        [menuRow(uuid) + menuRow(uuid), 'id_duplicate'],
        ['<section data-source-id="one">' + row('') + row('two') + '</section>', 'id_missing'],
        ['<section data-source-id="one"><input type="checkbox">' + row('') + '</section>', 'id_missing'],
        ['<source-item data-source-id="two">' + row('one') + '</source-item>', 'id_ambiguous'],
        [row('one').replace('<input ', '<input value="' + uuid + '" '), 'id_ambiguous'],
        [row('one') + row('one'), 'id_duplicate'],
        [row('one').replace('<input', '<input source-id="two"'), 'id_ambiguous'],
        [row('one').replace('checkbox', 'text'), 'checkbox_unavailable'],
    ] as const) {
        await page.setContent(content);
        assert.equal((await sourceIdentityCheck(rows, plan.available)).reason, reason);
    }
    await page.setContent(row('one') + row('two') + row('attachment'));
    const controls = sourceControls(
        rows,
        plan,
        () => {},
        async () => settings,
    );
    const selected = () =>
        rows.evaluateAll(
            (els) => els.filter((e) => e.querySelector('input')!.checked).map((e) => e.dataset.sourceId),
            null,
        );
    assert.equal(await controls.apply(), 2);
    assert.deepEqual(await selected(), ['one', 'attachment']);
    await page.setContent(row('two') + row('one', false) + row('attachment'));
    await assert.rejects(controls.verify(), /browser_sources/);
    assert.equal(await controls.restore(), 'CHECK_REQUIRED');
    await page.setContent(row('two', false) + row('one') + row('attachment'));
    assert.equal(await controls.verify(), 2);
    settings.composer_count = 1;
    await assert.rejects(controls.verify(), /browser_sources/);
    settings.composer_count = 2;
    assert.equal(await controls.restore(), 'RESTORED');
    assert.deepEqual(await selected(), ['two', 'one', 'attachment']);
    for (const html of [
        row('one') + row('one') + row('attachment'),
        row('one') + row('attachment'),
        row('one') + row('two', false) + row(''),
        row('one') + row('two', false) + row('other'),
    ]) {
        await page.setContent(html);
        await assert.rejects(controls.verify(), /browser_sources/);
    }
    // Only two of the three rows exist at a time. IDs, not the recycled DOM position, are authoritative.
    await page.setContent(
        '<cdk-virtual-scroll-viewport style="display:block;height:40px;overflow:auto"><div style="height:100px"></div></cdk-virtual-scroll-viewport>',
    );
    await page.locator('cdk-virtual-scroll-viewport').evaluate(
        (viewport, html) => {
            const render = () => {
                viewport.firstElementChild!.innerHTML = viewport.scrollTop > 20 ? html.tail : html.start;
            };
            viewport.addEventListener('scroll', render);
            render();
        },
        { start: row('one') + row('two', false), tail: row('two', false) + row('attachment') },
    );
    assert.equal(await controls.verify(), 2);
}
