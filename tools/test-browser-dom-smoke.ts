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
import { matchesBrowserInput } from './consultation-browser-core.ts';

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

test('Chromium DOM smoke: cards, unique turns, final answer and exact Mermaid', async () => {
    const playwright = require(
        path.join(projectRoot, '.pipeline-tools', 'notebooklm-browser', 'node_modules', 'playwright'),
    ) as SmokePlaywright;
    const browser = await playwright.chromium.launch({ channel: 'chrome', headless: true });
    try {
        const page = await browser.newPage();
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
