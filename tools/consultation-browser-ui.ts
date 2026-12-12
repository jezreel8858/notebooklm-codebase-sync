import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { acquireLock, commandEnvironment } from '../src/infrastructure/runtime/runtime.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import {
    BrowserFailure,
    isComposerIdle,
    waitForBrowserSources,
    waitForBrowserHistory,
    sameTurnCounts,
    correlateBrowserTranscript,
    compareBrowserQuestion,
    isComposerGenerating,
    summarizeBrowserTranscript,
    type BrowserChat,
    type BrowserCheckboxState,
    type BrowserHistoryPolicy,
    type BrowserHistoryObservation,
    type BrowserSnapshot,
    type BrowserTranscriptTurn,
    type BrowserQuestionCandidate,
    type ComposerState,
} from './consultation-browser-core.ts';
import { hasErrorCode } from '../src/shared/validation.ts';
import type { ConsultationRequest } from './consultation-client.ts';

// Optional, locally installed Playwright: keep the regular pipeline and CI dependency graph unchanged.
// These are the only operations used from its public API.
interface Locator {
    count(): Promise<number>;
    nth(index: number): Locator;
    locator(selector: string): Locator;
    click(options: { timeout: number }): Promise<void>;
    fill(value: string, options: { timeout: number }): Promise<void>;
    inputValue(options: { timeout: number }): Promise<string>;
    isChecked(options: { timeout: number }): Promise<boolean>;
    isEnabled(options: { timeout: number }): Promise<boolean>;
    isVisible(): Promise<boolean>;
    waitFor(options: { state: 'visible'; timeout: number }): Promise<void>;
    evaluate<T>(fn: (element: HTMLElement) => T): Promise<T>;
    evaluate<T, A>(fn: (element: HTMLElement, arg: A) => T, arg: A): Promise<T>;
    evaluateAll<T>(fn: (elements: HTMLElement[]) => T): Promise<T>;
    evaluateAll<T, A>(fn: (elements: HTMLElement[], arg: A) => T, arg: A): Promise<T>;
}

interface Page {
    goto(url: string, options: { waitUntil: 'domcontentloaded'; timeout: number }): Promise<unknown>;
    url(): string;
    locator(selector: string): Locator;
    getByRole(role: 'button' | 'checkbox' | 'menuitem', options: { name: RegExp; includeHidden?: boolean }): Locator;
}

interface BrowserContext {
    pages(): Page[];
    newPage(): Promise<Page>;
    close(): Promise<void>;
}

interface Playwright {
    chromium: {
        launchPersistentContext(
            directory: string,
            options: {
                channel: 'chrome';
                headless: boolean;
                chromiumSandbox: true;
                acceptDownloads: false;
                timeout: number;
                viewport: { width: number; height: number };
                env: NodeJS.ProcessEnv;
            },
        ): Promise<BrowserContext>;
    };
}

// Candidate selectors from the public UI and the May 2026 selector registry referenced in the plan.
// Never use a generic textarea, send button, or last answer from another chat as a fallback.
const ui = {
    question: 'textarea.query-box-input',
    answers: '.to-user-container',
    userTurns: '.from-user-container',
    sources: '.single-source-container',
    sourceTotal: '.cover-subtitle-source-count',
    newChat: /^(new chat|new conversation|nova conversa|novo chat|iniciar nova conversa)$/i,
    history: /^(chat history|conversation history|histórico de chat|histórico de conversas|histórico da conversa)$/i,
    allSources: /^(select all|selecionar tudo|selecionar todas as fontes)$/i,
};

const actionTimeout = 15000;

function profileDirectory(): string {
    let directory = projectRoot;
    for (const segment of ['.pipeline-runtime', 'notebooklm-browser', 'profile']) {
        directory = path.join(directory, segment);
        if (!fs.existsSync(directory)) fs.mkdirSync(directory, { mode: 0o700 });
        const stat = fs.lstatSync(directory);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new BrowserFailure('browser_start');
    }
    return directory;
}

function processAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return !hasErrorCode(error, 'ESRCH');
    }
}

export async function openBrowser(headless: boolean): Promise<BrowserContext> {
    let release: (() => void) | undefined;
    try {
        const require = createRequire(import.meta.url);
        const playwright = require(
            path.join(projectRoot, '.pipeline-tools', 'notebooklm-browser', 'node_modules', 'playwright'),
        ) as Playwright;
        const directory = profileDirectory();
        try {
            release = acquireLock(path.join(path.dirname(directory), 'profile.lock'), processAlive);
        } catch {
            throw new BrowserFailure('browser_busy');
        }
        const context = await playwright.chromium.launchPersistentContext(directory, {
            channel: 'chrome',
            headless,
            chromiumSandbox: true,
            acceptDownloads: false,
            timeout: 30000,
            viewport: { width: 1600, height: 900 },
            env: commandEnvironment('browser'),
        });
        return {
            pages: () => context.pages(),
            newPage: () => context.newPage(),
            close: async () => {
                await context.close();
                release?.();
            },
        };
    } catch (error) {
        release?.();
        if (error instanceof BrowserFailure) throw error;
        throw new BrowserFailure('browser_start');
    }
}

export async function browserPage(context: BrowserContext): Promise<Page> {
    return context.pages()[0] ?? (await context.newPage());
}

export function isNotebookTarget(url: string, notebookId: string): boolean {
    try {
        const parsed = new URL(url);
        return (
            parsed.protocol === 'https:' &&
            !parsed.username &&
            !parsed.password &&
            !parsed.port &&
            ['notebook.google.com', 'notebooklm.google.com'].includes(parsed.hostname) &&
            parsed.pathname.replace(/\/$/, '').toLowerCase() === '/notebook/' + notebookId.toLowerCase()
        );
    } catch {
        return false;
    }
}

function checkTarget(page: Page, notebookId: string): void {
    const url = page.url();
    if (url.startsWith('https://accounts.google.com/')) throw new BrowserFailure('browser_auth');
    if (!isNotebookTarget(url, notebookId)) throw new BrowserFailure('browser_target');
}

async function uniqueVisible(locator: Locator): Promise<void> {
    await locator.waitFor({ state: 'visible', timeout: actionTimeout });
    if ((await locator.count()) !== 1) throw new BrowserFailure('browser_ui');
}

async function selectFreshChat(page: Page): Promise<void> {
    let start = page.getByRole('button', { name: ui.newChat });
    if ((await start.count()) === 0) {
        const history = page.getByRole('button', { name: ui.history });
        if ((await history.count()) === 1) await history.click({ timeout: actionTimeout });
        start = page.getByRole('menuitem', { name: ui.newChat });
        if ((await start.count()) === 0) start = page.getByRole('button', { name: ui.newChat });
    }
    if ((await start.count()) !== 1) throw new BrowserFailure('browser_fresh_chat');
    // Never clear/delete history to approximate a fresh conversation.
    await start.click({ timeout: actionTimeout });
}

async function observeHistory(page: Page, question: Locator): Promise<BrowserHistoryObservation> {
    const [userTurns, answers, input] = await Promise.all([
        page.locator(ui.userTurns).count(),
        page.locator(ui.answers).count(),
        question.inputValue({ timeout: actionTimeout }),
    ]);
    return { userTurns, answers, draftPresent: input !== '' };
}

/**
 * Inspect only user-message containers. Known presentation controls are excluded in
 * additional variants; the original rendered text is still compared unchanged.
 * Return full candidates only within the local worker, never through diagnostics.
 */
async function observeTranscriptDetails(page: Page, question: string, diagnostics = false) {
    const inspect = (elements: HTMLElement[], options: { question: string; diagnostics: boolean }) => {
        const normalize = (value: string): string => value.normalize('NFC').replace(/\s+/g, ' ').trim();
        const expected = normalize(options.question);
        let lastUser = -1;
        for (let index = elements.length - 1; index >= 0; index--) {
            if (elements[index]?.matches('.from-user-container')) {
                lastUser = index;
                break;
            }
        }
        const collect = (root: HTMLElement, prefix: string): BrowserQuestionCandidate[] => {
            const candidates: BrowserQuestionCandidate[] = [];
            const add = (kind: string, text: string | null | undefined) => {
                if (typeof text === 'string' && text.length <= 16384) candidates.push({ kind: prefix + kind, text });
            };
            add('_visible', root.innerText);
            add('_text', root.textContent);
            const clone = root.cloneNode(true) as HTMLElement;
            clone
                .querySelectorAll('button, [role="button"], mat-icon, svg, script, style')
                .forEach((node) => node.remove());
            add('_without_controls', clone.textContent);
            // TextContent alone loses boundaries between adjacent rendered paragraphs.
            const render = (node: Node, markdown: boolean): string => {
                if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
                if (node.nodeType !== Node.ELEMENT_NODE) return '';
                const element = node as HTMLElement;
                const tag = element.tagName.toLowerCase();
                if (tag === 'br') return '\n';
                const content = Array.from(element.childNodes, (child) => render(child, markdown)).join('');
                if (/^h[1-6]$/.test(tag)) {
                    const heading = markdown ? '#'.repeat(Number(tag[1])) + ' ' : '';
                    return '\n' + heading + content + '\n';
                }
                if (markdown && /^(strong|b)$/.test(tag)) return '**' + content + '**';
                if (markdown && /^(em|i)$/.test(tag)) return '*' + content + '*';
                if (markdown && tag === 'code' && !element.closest('pre')) return '\x60' + content + '\x60';
                if (/^(p|div|section|article|li|ul|ol|pre|blockquote)$/.test(tag)) {
                    const marker = markdown && tag === 'li' && element.parentElement?.tagName === 'UL' ? '- ' : '';
                    return '\n' + marker + content + '\n';
                }
                return content;
            };
            add('_structured_text', render(clone, false));
            add('_structured_markdown', render(clone, true));
            return candidates;
        };
        let latestCandidates: BrowserQuestionCandidate[] = [];
        type QuestionStructure = { body_present: boolean; controls: number; expand_control: boolean };
        let latestQuestionStructure: QuestionStructure | null = null;
        const turns = elements.map((node, index): BrowserTranscriptTurn => {
            if (!node.matches('.from-user-container')) return { role: 'answer', matchesQuestion: false };
            const body = node.querySelector<HTMLElement>('.message-text-content');
            const candidates = [...(body ? collect(body, 'body') : []), ...collect(node, 'container')];
            if (options.diagnostics && index === lastUser) {
                latestCandidates = candidates;
                const controls = Array.from(node.querySelectorAll('button, [role="button"]'));
                const expandControl = controls.some((control) => {
                    const label =
                        control.getAttribute('aria-label') ??
                        control.getAttribute('title') ??
                        control.textContent ??
                        '';
                    return /^(show more|read more|expand|ver mais|mostrar mais|ler mais|expandir)$/i.test(label.trim());
                });
                latestQuestionStructure = {
                    body_present: body !== null,
                    controls: controls.length,
                    expand_control: expandControl,
                };
            }
            return {
                role: 'user',
                matchesQuestion: expected.length > 0 && candidates.some(({ text }) => normalize(text) === expected),
            };
        });
        return { turns, latestCandidates, latestQuestionStructure };
    };
    const observed = await page.locator(ui.userTurns + ', ' + ui.answers).evaluateAll(inspect, {
        question,
        diagnostics,
    });
    return {
        turns: observed.turns,
        latestQuestionComparison: diagnostics ? compareBrowserQuestion(question, observed.latestCandidates) : null,
        latestQuestionStructure: observed.latestQuestionStructure,
    };
}

async function observeTranscript(page: Page, question: string): Promise<BrowserTranscriptTurn[]> {
    return (await observeTranscriptDetails(page, question)).turns;
}

function stableHistory(page: Page, question: Locator) {
    return waitForBrowserHistory(() => observeHistory(page, question), 12000);
}

async function historyBaseline(
    page: Page,
    question: Locator,
    historyPolicy: BrowserHistoryPolicy,
): Promise<BrowserHistoryObservation> {
    let baseline = await stableHistory(page, question);
    if (!baseline) throw new BrowserFailure('browser_history_unstable');
    if (baseline.draftPresent) throw new BrowserFailure('browser_draft_present');
    if (historyPolicy === 'fresh' && (baseline.userTurns !== 0 || baseline.answers !== 0)) {
        await selectFreshChat(page);
        await uniqueVisible(question);
        baseline = await stableHistory(page, question);
        if (!baseline) throw new BrowserFailure('browser_history_unstable');
        if (baseline.draftPresent) throw new BrowserFailure('browser_draft_present');
        if (baseline.userTurns !== 0 || baseline.answers !== 0) throw new BrowserFailure('browser_fresh_chat');
    }
    return baseline;
}

/** Serialized by Playwright: keep this callback independent of Node and other functions. */
function observeCheckboxes(elements: HTMLElement[]): BrowserCheckboxState[] {
    return elements.map((element) => {
        const native = element.matches('input[type="checkbox"]')
            ? (element as HTMLInputElement)
            : element.querySelector<HTMLInputElement>('input[type="checkbox"]');
        if (native) return native.indeterminate ? 'mixed' : native.checked ? 'checked' : 'unchecked';
        const role = element.matches('[role="checkbox"]') ? element : element.querySelector('[role="checkbox"]');
        const state = role?.getAttribute('aria-checked');
        if (state === 'mixed') return 'mixed';
        if (state === 'true') return 'checked';
        if (state === 'false') return 'unchecked';
        return 'unknown';
    });
}

async function observeSources(page: Page) {
    // includeHidden handles a collapsed panel whose actual checkbox remains mounted.
    const master = page.getByRole('checkbox', { name: ui.allSources, includeHidden: true });
    const masters = await master.evaluateAll(observeCheckboxes);
    const rows = await page.locator(ui.sources).evaluateAll(observeCheckboxes);
    const notebookCount = await page.locator(ui.sourceTotal).evaluateAll((elements) => {
        const values = new Set<number>();
        for (const element of elements) {
            const match = /^\s*(\d+)\s+(?:fontes?|sources?)\s*$/i.exec(element.textContent ?? '');
            if (match) values.add(Number(match[1]));
        }
        return values.size === 1 ? ([...values][0] ?? null) : null;
    });
    // The actual UI shows e.g. "43 fontes" beside the send control. Search only
    // the composer, never answer prose, source names or arbitrary page content.
    const composerCount = await page.locator(ui.question).evaluate((input) => {
        let parent = input.parentElement;
        for (let depth = 0; parent && depth < 8; depth++, parent = parent.parentElement) {
            if (parent.querySelector('.to-user-container, .from-user-container')) break;
            if (parent.querySelectorAll('button.submit-button').length !== 1) continue;
            const values = new Set<number>();
            for (const element of parent.querySelectorAll<HTMLElement>('span, div, button, mat-label')) {
                if (!element.getClientRects().length) continue;
                const match = /^\s*(\d+)\s+(?:fontes?|sources?)\s*$/i.exec(element.innerText);
                if (match) values.add(Number(match[1]));
            }
            if (values.size) return values.size === 1 ? ([...values][0] ?? null) : null;
        }
        return null;
    });
    return {
        master_matches: masters.length,
        master_state: masters.length === 1 ? (masters[0] ?? 'unknown') : ('unknown' as const),
        rows_checked: rows.filter((state) => state === 'checked').length,
        rows_unchecked: rows.filter((state) => state === 'unchecked').length,
        rows_mixed: rows.filter((state) => state === 'mixed').length,
        rows_unknown: rows.filter((state) => state === 'unknown').length,
        composer_count: composerCount,
        notebook_count: notebookCount,
    };
}

function sourceSelection(page: Page) {
    return waitForBrowserSources(() => observeSources(page), 12000);
}

async function selectedSourceCount(page: Page): Promise<number> {
    const selection = await sourceSelection(page);
    if (selection.selected_sources === null) throw new BrowserFailure('browser_sources');
    return selection.selected_sources;
}

interface ComposerObservation {
    state: ComposerState;
    depth: number | null;
    index: number | null;
    candidate_count: number;
    controls: Array<{
        submit_class: boolean;
        submit_type: boolean;
        send_label: boolean;
        send_icon: boolean;
        stop_label: boolean;
        stop_icon: boolean;
        disabled: boolean;
    }>;
}

/** Find the nearest composer scope. Never search or click controls in the chat transcript. */
async function observeComposer(question: Locator): Promise<ComposerObservation> {
    return question.evaluate((element) => {
        const field = element as HTMLTextAreaElement;
        const inputReady = !field.disabled && !field.readOnly && field.getAttribute('aria-busy') !== 'true';
        const empty = field.value === '';
        const visible = (button: HTMLElement) => {
            const style = getComputedStyle(button);
            return button.getClientRects().length > 0 && style.visibility !== 'hidden' && style.display !== 'none';
        };
        const describe = (button: HTMLButtonElement, index: number) => {
            const label =
                button.getAttribute('aria-label') ??
                button.getAttribute('title') ??
                button.getAttribute('mattooltip') ??
                '';
            const material = button.querySelector('mat-icon');
            const svg = button.querySelector('svg');
            const icon = (
                material?.getAttribute('data-mat-icon-name') ??
                material?.getAttribute('svgicon') ??
                material?.textContent?.trim() ??
                svg?.getAttribute('data-icon') ??
                svg?.getAttribute('aria-label') ??
                ''
            ).trim();
            return {
                index,
                label,
                icon,
                visible: visible(button),
                submit_class: button.classList.contains('submit-button'),
                submit_type: button.getAttribute('type') === 'submit',
                send_label: /^(send|enviar)(?:\s|$)/i.test(label),
                send_icon: /^(arrow_upward|arrow_upward_alt|send|arrow_up|lucide-arrow-up)$/i.test(icon),
                stop_label: /^(stop|parar|interromper|cancelar)(?:\s|$)/i.test(label),
                stop_icon: /^(stop|stop_circle|square|cancel)$/i.test(icon),
                disabled: button.disabled || button.getAttribute('aria-disabled') === 'true',
            };
        };
        const observation: ComposerObservation = {
            state: {
                inputReady,
                placeholder: field.placeholder,
                inputEmpty: empty,
                buttonVisible: false,
                buttonLabel: '',
                icon: '',
                stopVisible: false,
            },
            depth: null,
            index: null,
            candidate_count: 0,
            controls: [],
        };
        let parent = field.parentElement;
        for (let depth = 1; parent && depth <= 10; depth++, parent = parent.parentElement) {
            if (parent.querySelector('.to-user-container, .from-user-container')) break;
            if (parent.querySelectorAll('textarea').length !== 1) break;
            const buttons = Array.from(parent.querySelectorAll<HTMLButtonElement>('button'), describe).filter(
                (item) => item.visible,
            );
            observation.controls = buttons.map((item) => ({
                submit_class: item.submit_class,
                submit_type: item.submit_type,
                send_label: item.send_label,
                send_icon: item.send_icon,
                stop_label: item.stop_label,
                stop_icon: item.stop_icon,
                disabled: item.disabled,
            }));
            const candidates = buttons.filter(
                (item) =>
                    item.submit_class ||
                    item.submit_type ||
                    item.send_label ||
                    item.send_icon ||
                    item.stop_label ||
                    item.stop_icon,
            );
            observation.candidate_count = candidates.length;
            observation.state.stopVisible = buttons.some((item) => item.stop_label || item.stop_icon);
            if (!candidates.length) continue;
            if (candidates.length !== 1) return observation;
            const candidate = candidates[0];
            if (!candidate) return observation;
            observation.depth = depth;
            observation.index = candidate.index;
            observation.state = {
                ...observation.state,
                buttonVisible: true,
                buttonLabel: candidate.label,
                icon: candidate.icon,
                buttonDisabled: candidate.disabled,
                submitControl: candidate.submit_class || candidate.submit_type,
            };
            return observation;
        }
        return observation;
    });
}

function composerDiagnostics(observation: ComposerObservation) {
    const { state } = observation;
    return {
        idle: state.inputEmpty === true && isComposerIdle(state),
        input_ready: state.inputReady,
        idle_placeholder: /^(faça uma pergunta|pergunte|ask a question|ask anything|ask or create)/i.test(
            state.placeholder,
        ),
        input_empty: state.inputEmpty,
        button_visible: state.buttonVisible,
        button_disabled: state.buttonDisabled ?? null,
        stop_visible: state.stopVisible,
        candidate_count: observation.candidate_count,
        scope_depth: observation.depth,
        controls: observation.controls,
    };
}

async function composerIdle(question: Locator): Promise<boolean> {
    const { state } = await observeComposer(question);
    return state.inputEmpty === true && isComposerIdle(state);
}

async function clickSend(
    question: Locator,
    page: Page,
    notebookId: string,
    verifyBeforeClick: () => Promise<void>,
): Promise<void> {
    const observation = await observeComposer(question);
    const { state, depth, index } = observation;
    if (!isComposerIdle(state) || state.inputEmpty || state.buttonDisabled || depth === null || index === null) {
        throw new BrowserFailure('browser_ui');
    }
    let scope = question;
    for (let i = 0; i < depth; i++) scope = scope.locator('xpath=..');
    const send = scope.locator('button').nth(index);
    // Recheck the live candidate before using its scoped locator.
    const confirmed = await observeComposer(question);
    if (
        confirmed.depth !== depth ||
        confirmed.index !== index ||
        confirmed.state.inputEmpty ||
        confirmed.state.buttonDisabled ||
        !isComposerIdle(confirmed.state) ||
        !(await send.isEnabled({ timeout: actionTimeout }))
    ) {
        throw new BrowserFailure('browser_ui');
    }
    await verifyBeforeClick();
    checkTarget(page, notebookId);
    await send.click({ timeout: actionTimeout });
}

/** The same DOM observation serves read-only diagnostics and final-answer capture. */
function inspectAnswer(container: HTMLElement, capture: boolean) {
    const body = container.querySelector<HTMLElement>('.message-text-content');
    const copy = Array.from(container.querySelectorAll('button')).some((button) => {
        const label =
            button.getAttribute('aria-label') ??
            button.getAttribute('title') ??
            button.getAttribute('mattooltip') ??
            '';
        const material = button.querySelector('mat-icon');
        const svg = button.querySelector('svg');
        const icon = (
            material?.getAttribute('data-mat-icon-name') ??
            material?.getAttribute('svgicon') ??
            material?.textContent ??
            svg?.getAttribute('data-icon') ??
            ''
        ).trim();
        return (
            !button.disabled &&
            !button.closest('pre, code') &&
            button.getClientRects().length > 0 &&
            (/^(copy response|copy answer|copiar resposta)$/i.test(label) ||
                (!body?.contains(button) &&
                    (/^(copy|copiar|copiar texto)$/i.test(label) || /^(content_copy|file_copy|copy)$/i.test(icon))))
        );
    });
    const busy = container.matches('[aria-busy="true"]') || container.querySelector('[aria-busy="true"]') !== null;
    const complete = body !== null && copy && !busy;
    const code = Array.from(body?.querySelectorAll<HTMLElement>('pre') ?? []);
    const citations = Array.from(
        body?.querySelectorAll<HTMLElement>('button.citation-marker, button[data-citation]') ?? [],
    );
    return {
        body_present: body !== null,
        copy_control: copy,
        code_block_count: code.length,
        citation_marker_count: citations.length,
        answer: capture ? (body?.innerText ?? '') : '',
        codeBlocks: capture
            ? code.map((block) => block.querySelector('code')?.textContent ?? block.textContent ?? '')
            : [],
        codeDisplayTexts: capture ? code.map((block) => block.innerText) : [],
        references: capture
            ? citations.map((marker) => ({ text: marker.innerText, label: marker.getAttribute('aria-label') }))
            : [],
        complete,
    };
}

/** Operator-only read-only check. No fresh-chat click, prompt, or query is issued. */
export async function checkBrowserNotebook(
    page: Page,
    notebookId: string,
    historyPolicy: BrowserHistoryPolicy,
    expectedQuestion?: string,
) {
    await page.goto('https://notebook.google.com/notebook/' + notebookId, {
        waitUntil: 'domcontentloaded',
        timeout: 30000,
    });
    checkTarget(page, notebookId);
    const question = page.locator(ui.question);
    await uniqueVisible(question);
    const sourceDiagnostics = await sourceSelection(page);
    const newChat = page.getByRole('button', { name: ui.newChat });
    const history = page.getByRole('button', { name: ui.history });
    const settled = await stableHistory(page, question);
    const observed = settled ?? (await observeHistory(page, question));
    const priorUserTurns = observed.userTurns;
    const priorAnswers = observed.answers;
    const previous =
        priorAnswers > 0 ? await page.locator(ui.answers).nth(priorAnswers - 1).evaluate(inspectAnswer, false) : null;
    const composer = composerDiagnostics(await observeComposer(question));
    const details =
        expectedQuestion === undefined ? null : await observeTranscriptDetails(page, expectedQuestion, true);
    const transcript = details ? summarizeBrowserTranscript(details.turns) : null;
    const matchedAnswer =
        transcript && transcript.latestAnswerIndex !== null
            ? await page.locator(ui.answers).nth(transcript.latestAnswerIndex).evaluate(inspectAnswer, false)
            : null;
    return {
        notebook_target_verified: true,
        history_policy: historyPolicy,
        prior_user_turns: priorUserTurns,
        prior_answers: priorAnswers,
        history_stable: settled !== null,
        draft_present: observed.draftPresent,
        previous_answer: previous
            ? {
                  body_present: previous.body_present,
                  copy_control: previous.copy_control,
                  complete: previous.complete,
                  code_blocks: previous.code_block_count,
                  citation_markers: previous.citation_marker_count,
              }
            : null,
        composer_idle: composer.idle,
        composer,
        selected_sources: sourceDiagnostics.selected_sources,
        source_selection: sourceDiagnostics,
        fresh_chat_control: (await newChat.count()) === 1,
        history_control: (await history.count()) === 1,
        query_submitted: false,
        ...(transcript
            ? {
                  inspected_turn: {
                      matching_questions: transcript.matchingUsers,
                      latest_question_matches: transcript.latestUserMatches,
                      answers_after_latest_question: transcript.answersAfterLatestUser,
                      answer_body_present: matchedAnswer?.body_present ?? false,
                      answer_complete: matchedAnswer?.complete ?? false,
                      code_blocks: matchedAnswer?.code_block_count ?? 0,
                      citation_markers: matchedAnswer?.citation_marker_count ?? 0,
                      request_attribution: 'NOT_VERIFIED',
                      question_structure: details?.latestQuestionStructure ?? null,
                      question_comparison: details?.latestQuestionComparison ?? null,
                  },
              }
            : {}),
    };
}

export function browserChat(
    page: Page,
    request: ConsultationRequest,
    historyPolicy: BrowserHistoryPolicy,
): BrowserChat {
    const question = page.locator(ui.question);
    let preparedSourceCount = 0;
    let baseline: BrowserHistoryObservation = { userTurns: 0, answers: 0, draftPresent: false };
    let transcriptBeforeClick: BrowserTranscriptTurn[] = [];
    let activeMatchingTurnObserved = false;
    let divergentSignature = '';
    let divergentObservations = 0;
    const verifyPreparedHistory = async (): Promise<void> => {
        if (!sameTurnCounts(baseline, await observeHistory(page, question))) {
            throw new BrowserFailure('browser_history_changed');
        }
        if ((await question.inputValue({ timeout: actionTimeout })) !== request.question) {
            throw new BrowserFailure('browser_prompt_changed');
        }
    };
    return {
        async prepare() {
            await page.goto('https://notebook.google.com/notebook/' + request.notebookId, {
                waitUntil: 'domcontentloaded',
                timeout: 30000,
            });
            checkTarget(page, request.notebookId);
            await uniqueVisible(question);
            preparedSourceCount = await selectedSourceCount(page);
            baseline = await historyBaseline(page, question, historyPolicy);
            checkTarget(page, request.notebookId);
            if (!(await composerIdle(question))) throw new BrowserFailure('browser_ui');
            // Recheck immediately before filling; hydration must not silently change the anchor.
            const beforeFill = await observeHistory(page, question);
            if (beforeFill.draftPresent) throw new BrowserFailure('browser_draft_present');
            if (!sameTurnCounts(baseline, beforeFill)) throw new BrowserFailure('browser_history_changed');
            await question.fill(request.question, { timeout: actionTimeout });
            await verifyPreparedHistory();
            return preparedSourceCount;
        },
        async submit() {
            checkTarget(page, request.notebookId);
            if ((await selectedSourceCount(page)) !== preparedSourceCount) throw new BrowserFailure('browser_sources');
            await verifyPreparedHistory();
            checkTarget(page, request.notebookId);
            await clickSend(question, page, request.notebookId, async () => {
                await verifyPreparedHistory();
                transcriptBeforeClick = await observeTranscript(page, request.question);
                const observed = summarizeBrowserTranscript(transcriptBeforeClick);
                if (observed.userTurns !== baseline.userTurns || observed.answers !== baseline.answers) {
                    throw new BrowserFailure('browser_history_changed');
                }
                await verifyPreparedHistory();
            });
        },
        async snapshot(): Promise<BrowserSnapshot | null> {
            checkTarget(page, request.notebookId);
            const { state } = await observeComposer(question);
            const transcript = await observeTranscript(page, request.question);
            const current = summarizeBrowserTranscript(transcript);
            const prior = summarizeBrowserTranscript(transcriptBeforeClick);
            const answers = page.locator(ui.answers);
            if (isComposerGenerating(state)) {
                // Hydration/reordering requires positive evidence of this question during generation.
                if (current.latestUserMatches && current.matchingUsers === prior.matchingUsers + 1) {
                    const candidate = current.latestAnswerIndex;
                    if (
                        current.answersAfterLatestUser === 0 ||
                        (candidate !== null && !(await answers.nth(candidate).evaluate(inspectAnswer, false)).complete)
                    ) {
                        activeMatchingTurnObserved = true;
                    }
                }
                divergentSignature = '';
                divergentObservations = 0;
                return null;
            }
            if (state.inputEmpty !== true || !isComposerIdle(state)) return null;
            const correlation = correlateBrowserTranscript(
                transcriptBeforeClick,
                transcript,
                activeMatchingTurnObserved,
            );
            if (correlation.answerIndex === null) {
                // Do not immediately fail a transient redraw.
                const signature = JSON.stringify(transcript);
                if (current.answers > 0 && signature !== JSON.stringify(transcriptBeforeClick)) {
                    divergentObservations = signature === divergentSignature ? divergentObservations + 1 : 1;
                    divergentSignature = signature;
                    if (divergentObservations >= 3) {
                        if (correlation.reason === 'question') throw new BrowserFailure('browser_turn_question');
                        if (correlation.reason === 'order') throw new BrowserFailure('browser_turn_order');
                        throw new BrowserFailure('browser_turn_newness');
                    }
                }
                return null;
            }
            divergentSignature = '';
            divergentObservations = 0;
            const snapshot = await answers.nth(correlation.answerIndex).evaluate(inspectAnswer, true);
            const afterCapture = await observeTranscript(page, request.question);
            if (JSON.stringify(afterCapture) !== JSON.stringify(transcript)) return null;
            return {
                answer: snapshot.answer,
                codeBlocks: snapshot.codeBlocks,
                codeDisplayTexts: snapshot.codeDisplayTexts,
                references: snapshot.references,
                complete: snapshot.complete,
                history: {
                    policy: historyPolicy,
                    previousUserTurns: baseline.userTurns,
                    previousAnswers: baseline.answers,
                },
            };
        },
    };
}
