import { sourceControls, sourceIdentityCheck } from './consultation-browser-sources.ts';
import { sourceGroups, sourceRows, type GroupMaster } from './consultation-browser-groups.ts';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { CONSULTATION_MAX_TRANSPORT_BYTES } from './consultation-output.ts';
import { acquireLock, commandEnvironment } from '../src/infrastructure/runtime/runtime.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import {
    BrowserFailure,
    isComposerIdle,
    verifyBrowserSources,
    waitForBrowserSources,
    waitForBrowserHistory,
    sameTurnCounts,
    correlateBrowserTranscript,
    compareBrowserQuestion,
    matchesBrowserInput,
    renderBrowserAnswer,
    isComposerGenerating,
    summarizeBrowserTranscript,
    type BrowserChat,
    type BrowserCheckboxState,
    type BrowserHistoryPolicy,
    type BrowserHistoryObservation,
    type BrowserSnapshot,
    type BrowserTranscriptTurn,
    type ComposerState,
} from './consultation-browser-core.ts';
import { hasErrorCode } from '../src/shared/validation.ts';
import { normalizeReply, type ConsultationRequest } from './consultation-client.ts';
import {
    browserChatDom,
    inspectBrowserAnswer,
    inspectBrowserTranscript,
    inspectChatLayout,
} from './consultation-browser-dom.ts';

// Optional, locally installed Playwright: keep the regular pipeline and CI dependency graph unchanged.
// These are the only operations used from its public API.
interface Locator extends GroupMaster {
    count(): Promise<number>;
    getByRole(role: 'button' | 'menuitem', options: { name: RegExp }): Locator;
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
    answers: browserChatDom.answer,
    userTurns: browserChatDom.user,
    sources: sourceRows,
    sourceTotal: '.cover-subtitle-source-count',
    newChat: /^(new chat|new conversation|nova conversa|novo chat|iniciar nova conversa)$/i,
    history: /^(chat history|conversation history|histórico de chat|histórico de conversas|histórico da conversa)$/i,
    notebookSettings:
        'nb-icon-button[fonticonname="more_vert"] button[aria-haspopup="menu"][aria-expanded="false"]:is([aria-label="Configuração do notebook" i],[aria-label="Notebook settings" i]):visible',
    historyItem:
        /^(?:Excluir histórico de conversas?(?:\s*O histórico de conversas é particular\.)?|Delete (?:chat|conversation) history(?:\s*(?:Your )?(?:chat|conversation) history is private\.)?)$/i,
    dialog: '[role="dialog"]:visible, [role="alertdialog"]:visible, mat-dialog-container:visible',
    historyTitle:
        /^(?:Excluir (?:o )?histórico (?:de|da) conversas?|Delete (?:your )?(?:chat|conversation) history)\??$/i,
    confirmClear: /^(?:Excluir|Excluir histórico(?: de conversas?)?|Delete|Delete (?:chat |conversation )?history)$/i,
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

async function selectFreshChat(page: Page, notebook: string): Promise<boolean> {
    let start = page.getByRole('button', { name: ui.newChat });
    if ((await start.count()) === 0) {
        const history = page.getByRole('button', { name: ui.history });
        if ((await history.count()) === 0) return false;
        if ((await history.count()) !== 1) throw new BrowserFailure('browser_fresh_chat');
        checkTarget(page, notebook);
        await history.click({ timeout: actionTimeout });
        start = page.getByRole('menuitem', { name: ui.newChat });
        if ((await start.count()) === 0) start = page.getByRole('button', { name: ui.newChat });
    }
    if ((await start.count()) !== 1) throw new BrowserFailure('browser_fresh_chat');
    checkTarget(page, notebook);
    await start.click({ timeout: actionTimeout });
    return true;
}

/** Only a prepared, notebook-scoped capability can reach the destructive path.
 * An unfamiliar menu, dialog or postcondition always falls back to the operator. */
async function clearHistory(
    page: Page,
    question: Locator,
    request: ConsultationRequest,
    baseline: BrowserHistoryObservation,
    allowed?: () => boolean,
) {
    const { notebookId, sourcePlan } = request;
    const fail = () => new BrowserFailure('browser_fresh_chat');
    if (!allowed || !sourcePlan || baseline.userTurns !== baseline.answers || !baseline.answers) throw fail();
    const trigger = page.locator(ui.notebookSettings);
    const dialog = page.locator(ui.dialog);
    const inTranscript = (locator: Locator) =>
        locator.evaluate((el, turns) => !!el.closest(turns), browserChatDom.turns);
    const verify = async () => {
        const current = await observeHistory(page, question);
        if (current.draftPresent) throw new BrowserFailure('browser_draft_present');
        if (!sameTurnCounts(baseline, current)) throw new BrowserFailure('browser_history_changed');
        if (
            !(await composerIdle(question)) ||
            !(await inspectAnswer(page.locator(ui.answers).nth(baseline.answers - 1), false)).complete
        )
            throw fail();
        if (!allowed()) throw new BrowserFailure('browser_history_protected');
        checkTarget(page, notebookId);
    };
    try {
        if (
            (await trigger.count()) !== 1 ||
            (await inTranscript(trigger)) ||
            (await dialog.count()) ||
            (await page.locator('.mat-mdc-menu-content:visible').count())
        )
            throw fail();
        checkTarget(page, notebookId);
        if (!(await linkedSources(page, notebookId, sourcePlan.available)).identity.matched)
            throw new BrowserFailure('browser_sources');
        const turns = await observeTranscript(page, '');
        if (
            turns.length !== baseline.answers * 2 ||
            turns.some((turn, index) => turn.role !== (index % 2 === 0 ? 'user' : 'answer'))
        )
            throw fail();
        await verify();
        await trigger.click({ timeout: 3000 });
        const item = page.locator('.mat-mdc-menu-content:visible').getByRole('menuitem', { name: ui.historyItem });
        await item.waitFor({ state: 'visible', timeout: 3000 });
        if (
            (await item.count()) !== 1 ||
            (await inTranscript(item)) ||
            (await dialog.count()) ||
            (await item.locator('.chat-history-menu-item').count()) !== 1
        )
            throw fail();
        await verify();
        await item.click({ timeout: 3000 });
        // Accept an immediate clear or a single history-specific dialog. No generic page-wide delete.
        const deadline = performance.now() + 6000;
        let confirmed = false;
        while (performance.now() < deadline) {
            checkTarget(page, notebookId);
            const dialogs = await dialog.count();
            if (!dialogs) {
                const layout = await readChatLayout(page);
                if (knownLayout(layout) && !layout.user_turns && !layout.answers) return;
            } else if (!confirmed) {
                if (dialogs !== 1 || (await inTranscript(dialog))) throw fail();
                await verify();
                const title = await dialog.evaluate((el) =>
                    (
                        el.querySelector('[mat-dialog-title],.mat-mdc-dialog-title,h1,h2,h3,[role="heading"]')
                            ?.textContent ??
                        el.getAttribute('aria-label') ??
                        ''
                    )
                        .trim()
                        .replace(/\s+/g, ' '),
                );
                const confirm = dialog.getByRole('button', { name: ui.confirmClear });
                if (!ui.historyTitle.test(title) || (await confirm.count()) !== 1) throw fail();
                checkTarget(page, notebookId);
                confirmed = true;
                await confirm.click({ timeout: 3000 });
            }
            await delay(100);
        }
        throw fail();
    } catch (error) {
        if (error instanceof BrowserFailure) throw error;
        throw fail();
    }
}

function readChatLayout(page: Page) {
    return page.locator('body').evaluate(inspectChatLayout, browserChatDom);
}

function knownLayout(layout: Awaited<ReturnType<typeof readChatLayout>>): boolean {
    return layout.unclassified_bodies === 0 && layout.ambiguous_turns === 0;
}

async function observeHistory(page: Page, question: Locator): Promise<BrowserHistoryObservation> {
    const [layout, input] = await Promise.all([readChatLayout(page), question.inputValue({ timeout: actionTimeout })]);
    return {
        userTurns: layout.user_turns,
        answers: layout.answers,
        draftPresent: input !== '',
        layoutKnown: knownLayout(layout),
    };
}

async function observeTranscriptDetails(page: Page, question: string, diagnostics = false) {
    const observed = await page.locator(browserChatDom.turns).evaluateAll(inspectBrowserTranscript, {
        selectors: browserChatDom,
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

function stableHistory(page: Page, question: Locator, expectTurns = false) {
    const read = async () => {
        const state = await observeHistory(page, question);
        if (expectTurns && state.userTurns === 0 && state.answers === 0) {
            return { ...state, layoutKnown: false };
        }
        return state;
    };
    return waitForBrowserHistory(read, 12000);
}

async function historyBaseline(
    page: Page,
    question: Locator,
    historyPolicy: BrowserHistoryPolicy,
    request: ConsultationRequest,
    allowed?: () => boolean,
) {
    let cleared = false;
    let baseline = await stableHistory(page, question);
    if (!baseline) {
        if (!knownLayout(await readChatLayout(page))) throw new BrowserFailure('browser_chat_layout');
        throw new BrowserFailure('browser_history_unstable');
    }
    if (baseline.draftPresent) throw new BrowserFailure('browser_draft_present');
    if (historyPolicy === 'fresh' && (baseline.userTurns !== 0 || baseline.answers !== 0)) {
        if (!(await selectFreshChat(page, request.notebookId))) {
            await clearHistory(page, question, request, baseline, allowed);
            cleared = true;
        }
        await uniqueVisible(question);
        baseline = await stableHistory(page, question);
        if (!baseline) throw new BrowserFailure('browser_history_unstable');
        if (baseline.draftPresent) throw new BrowserFailure('browser_draft_present');
        if (baseline.userTurns !== 0 || baseline.answers !== 0) throw new BrowserFailure('browser_fresh_chat');
    }
    checkTarget(page, request.notebookId);
    if (cleared && (await page.locator(ui.dialog).count())) throw new BrowserFailure('browser_fresh_chat');
    return { baseline, cleared };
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
    const readComposerCount = (input: HTMLElement, turnSelector: string) => {
        let parent = input.parentElement;
        for (let depth = 0; parent && parent !== document.body && depth < 8; depth++, parent = parent.parentElement) {
            if (parent.querySelector(turnSelector)) break;
            if (parent.querySelectorAll('button.submit-button').length !== 1) continue;
            const values = new Set<number>();
            for (const element of parent.querySelectorAll<HTMLElement>('span, div, button, mat-label')) {
                if (
                    !element.getClientRects().length ||
                    element.closest('.cover-subtitle-source-count') ||
                    element.querySelector('.cover-subtitle-source-count')
                )
                    continue;
                const match = /^\s*(\d+)\s+(?:fontes?|sources?)\s*$/i.exec(element.innerText);
                if (match) values.add(Number(match[1]));
            }
            if (values.size) return values.size === 1 ? ([...values][0] ?? null) : null;
        }
        return null;
    };
    const composerCount = await page.locator(ui.question).evaluate(readComposerCount, browserChatDom.turns);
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

function notebookGroups(page: Page, notebookId: string) {
    return sourceGroups(page.getByRole('checkbox', { name: ui.allSources, includeHidden: true }), () =>
        checkTarget(page, notebookId),
    );
}

async function linkedSources(page: Page, notebookId: string, expected: string[]) {
    const groups = notebookGroups(page, notebookId);
    let identity, selection, restored;
    try {
        identity = await sourceIdentityCheck(page.locator(ui.sources), expected, 12000, groups);
        selection = verifyBrowserSources(await observeSources(page));
    } finally {
        restored = await groups.restore();
    }
    identity.groups_opened = restored.opened;
    if (!restored.ok) {
        identity.matched = false;
        identity.reason = 'group_restore_failed';
    }
    return { identity, selection };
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
    const inspect = (element: HTMLElement, turnSelector: string): ComposerObservation => {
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
            if (parent.querySelector(turnSelector)) break;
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
    };
    return question.evaluate(inspect, browserChatDom.turns);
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
function inspectAnswer(answer: Locator, capture: boolean) {
    return answer.evaluate(inspectBrowserAnswer, { selectors: browserChatDom, capture });
}

/** Read only the unique, complete final pair. Content alone cannot attribute an old turn. */
async function historicalTurn(page: Page, notebookId: string, expectedQuestion: string) {
    const composer = page.locator(ui.question);
    await uniqueVisible(composer);
    const capture = async () => {
        checkTarget(page, notebookId);
        if (!knownLayout(await readChatLayout(page)) || !(await composerIdle(composer)))
            throw new BrowserFailure('browser_history_unstable');
        const turns = await observeTranscript(page, expectedQuestion);
        const { matchingUsers, latestUserMatches, latestAnswerIndex, userTurns } = summarizeBrowserTranscript(turns);
        if (matchingUsers !== 1 || !latestUserMatches || latestAnswerIndex === null)
            throw new BrowserFailure('browser_turn_correlation');
        const candidate = page.locator(ui.answers).nth(latestAnswerIndex);
        if (
            !(await page
                .locator(ui.userTurns)
                .nth(userTurns - 1)
                .isVisible()) ||
            !(await candidate.isVisible())
        )
            throw new BrowserFailure('browser_turn_correlation');
        const snapshot = await inspectAnswer(candidate, true);
        checkTarget(page, notebookId);
        if (
            !snapshot.complete ||
            JSON.stringify(await observeTranscript(page, expectedQuestion)) !== JSON.stringify(turns)
        )
            throw new BrowserFailure('browser_history_unstable');
        if (Buffer.byteLength(JSON.stringify(snapshot)) > CONSULTATION_MAX_TRANSPORT_BYTES)
            throw new BrowserFailure('browser_limit');
        return { turns, snapshot };
    };
    const first = await capture();
    for (let i = 0; i < 2; i++) {
        await delay(500);
        if (JSON.stringify(first) !== JSON.stringify(await capture()))
            throw new BrowserFailure('browser_history_unstable');
    }
    return first.snapshot;
}

export async function recoverBrowserTurn(
    page: Page,
    target: string,
    question: string,
    originalCode: string,
    confirm: () => Promise<boolean>,
    sanitize: (text: string) => string,
) {
    const candidate = await historicalTurn(page, target, question);
    if (!(await confirm())) return;
    if (!isDeepStrictEqual(candidate, await historicalTurn(page, target, question)))
        throw new BrowserFailure('browser_history_changed');
    const rendered = renderBrowserAnswer(candidate);
    const observation = normalizeReply(
        {
            status: 'success',
            partial: true,
            answer: rendered.answer,
            references: candidate.references,
            browser_capture: {
                capture_version: 1,
                capture_integrity: 'LIMITED',
                response_complete: true,
                request_attribution: 'OPERATOR_CONFIRMED',
                original_code: originalCode,
                code_blocks: candidate.codeBlocks,
                unplaced_code_blocks: rendered.unplacedBlocks,
            },
        },
        target,
        sanitize,
    );
    if (observation.status !== 'PARCIAL') throw new BrowserFailure('browser_ui');
    return { ...observation, provider: 'browser' as const };
}

/** Read-only check. No fresh-chat click, source changes, prompt, or query. */
export async function checkBrowserNotebook(
    page: Page,
    notebookId: string,
    historyPolicy: BrowserHistoryPolicy,
    expectedQuestion?: string,
    expectedSources?: string[],
) {
    await page.goto('https://notebook.google.com/notebook/' + notebookId, {
        waitUntil: 'domcontentloaded',
        timeout: 30000,
    });
    checkTarget(page, notebookId);
    const question = page.locator(ui.question);
    await uniqueVisible(question);
    // A linked check needs the inventory, even when the user has only a subset checked.
    const linked = expectedSources ? await linkedSources(page, notebookId, expectedSources) : undefined;
    const identity = linked?.identity;
    const sourceDiagnostics = linked?.selection ?? (await sourceSelection(page));
    checkTarget(page, notebookId);
    const newChat = page.getByRole('button', { name: ui.newChat });
    const history = page.getByRole('button', { name: ui.history });
    const settled = await stableHistory(page, question, expectedQuestion !== undefined);
    const chatLayout = await readChatLayout(page);
    const observed = settled ?? (await observeHistory(page, question));
    const priorUserTurns = observed.userTurns;
    const priorAnswers = observed.answers;
    const previous =
        priorAnswers > 0 ? await inspectAnswer(page.locator(ui.answers).nth(priorAnswers - 1), false) : null;
    const composer = composerDiagnostics(await observeComposer(question));
    const details =
        expectedQuestion === undefined ? null : await observeTranscriptDetails(page, expectedQuestion, true);
    const transcript = details ? summarizeBrowserTranscript(details.turns) : null;
    const matchedAnswer =
        transcript && transcript.latestAnswerIndex !== null
            ? await inspectAnswer(page.locator(ui.answers).nth(transcript.latestAnswerIndex), false)
            : null;
    return {
        notebook_target_verified: true,
        history_policy: historyPolicy,
        prior_user_turns: priorUserTurns,
        prior_answers: priorAnswers,
        history_stable: settled !== null && knownLayout(chatLayout),
        chat_layout: chatLayout,
        chat_layout_known: knownLayout(chatLayout),
        draft_present: observed.draftPresent,
        previous_answer: previous
            ? {
                  body_present: previous.body_present,
                  copy_control: previous.copy_control,
                  complete: previous.complete,
                  final_content_present: previous.final_content_present,
                  thinking_components: previous.thinking_components,
                  code_blocks: previous.code_block_count,
                  mermaid_blocks: previous.mermaid_block_count,
                  citation_markers: previous.citation_marker_count,
              }
            : null,
        composer_idle: composer.idle,
        composer,
        selected_sources: sourceDiagnostics.selected_sources,
        source_selection: sourceDiagnostics,
        ...(identity ? { source_identity: identity } : {}),
        fresh_chat_control: (await newChat.count()) === 1,
        clear_history_control: (await page.locator(ui.notebookSettings).count()) === 1,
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
                      mermaid_blocks: matchedAnswer?.mermaid_block_count ?? 0,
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
    allowClear?: () => boolean,
): BrowserChat {
    if (request.sourcePlan && historyPolicy !== 'fresh') throw new BrowserFailure('browser_fresh_chat');
    const controls = request.sourcePlan
        ? sourceControls(
              page.locator(ui.sources),
              request.sourcePlan,
              () => checkTarget(page, request.notebookId),
              () => observeSources(page),
              notebookGroups(page, request.notebookId),
          )
        : undefined;
    const question = page.locator(ui.question);
    let preparedSourceCount = 0;
    let cleared = false;
    let baseline: BrowserHistoryObservation = { userTurns: 0, answers: 0, draftPresent: false };
    let transcriptBeforeClick: BrowserTranscriptTurn[] = [];
    let activeMatchingTurnObserved = false;
    let divergentSignature = '';
    let divergentObservations = 0;
    const verifyPreparedHistory = async (): Promise<void> => {
        if (!sameTurnCounts(baseline, await observeHistory(page, question))) {
            throw new BrowserFailure('browser_history_changed');
        }
        if (!matchesBrowserInput(await question.inputValue({ timeout: actionTimeout }), request.question)) {
            throw new BrowserFailure('browser_prompt_changed');
        }
    };
    return {
        ...(controls ? { restoreSources: controls.restore } : {}),
        async prepare() {
            await page.goto('https://notebook.google.com/notebook/' + request.notebookId, {
                waitUntil: 'domcontentloaded',
                timeout: 30000,
            });
            checkTarget(page, request.notebookId);
            await uniqueVisible(question);
            ({ baseline, cleared } = await historyBaseline(page, question, historyPolicy, request, allowClear));
            preparedSourceCount = controls ? await controls.apply() : await selectedSourceCount(page);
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
            if (!controls && (await selectedSourceCount(page)) !== preparedSourceCount)
                throw new BrowserFailure('browser_sources');
            await verifyPreparedHistory();
            checkTarget(page, request.notebookId);
            await clickSend(question, page, request.notebookId, async () => {
                await verifyPreparedHistory();
                transcriptBeforeClick = await observeTranscript(page, request.question);
                const observed = summarizeBrowserTranscript(transcriptBeforeClick);
                if (observed.userTurns !== baseline.userTurns || observed.answers !== baseline.answers) {
                    throw new BrowserFailure('browser_history_changed');
                }
                if (controls) await controls.verify();
                await verifyPreparedHistory();
            });
        },
        async snapshot(): Promise<BrowserSnapshot | null> {
            checkTarget(page, request.notebookId);
            if (!knownLayout(await readChatLayout(page))) return null;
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
                        (candidate !== null && !(await inspectAnswer(answers.nth(candidate), false)).complete)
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
            const snapshot = await inspectAnswer(answers.nth(correlation.answerIndex), true);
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
                    ...(cleared ? { cleared: true } : {}),
                    previousUserTurns: baseline.userTurns,
                    previousAnswers: baseline.answers,
                },
            };
        },
    };
}
