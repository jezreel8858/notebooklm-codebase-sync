import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { commandEnvironment } from '../src/infrastructure/runtime/runtime.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import { BrowserFailure, type BrowserChat, type BrowserSnapshot } from './consultation-browser-core.ts';
import type { ConsultationRequest } from './consultation-client.ts';

// Optional, locally installed Playwright: keep the regular pipeline and CI dependency graph unchanged.
// These are the only operations used from its public API.
interface Locator {
    count(): Promise<number>;
    click(options: { timeout: number }): Promise<void>;
    fill(value: string, options: { timeout: number }): Promise<void>;
    inputValue(options: { timeout: number }): Promise<string>;
    isChecked(options: { timeout: number }): Promise<boolean>;
    isEnabled(options: { timeout: number }): Promise<boolean>;
    waitFor(options: { state: 'visible'; timeout: number }): Promise<void>;
    evaluate<T>(fn: (element: HTMLElement) => T): Promise<T>;
    evaluate<T, A>(fn: (element: HTMLElement, arg: A) => T, arg: A): Promise<T>;
    evaluateAll<T>(fn: (elements: HTMLElement[]) => T): Promise<T>;
}

interface Page {
    goto(url: string, options: { waitUntil: 'domcontentloaded'; timeout: number }): Promise<unknown>;
    url(): string;
    locator(selector: string): Locator;
    getByRole(role: 'button' | 'checkbox' | 'menuitem', options: { name: RegExp }): Locator;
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
                headless: false;
                chromiumSandbox: true;
                acceptDownloads: false;
                timeout: number;
                env: NodeJS.ProcessEnv;
            },
        ): Promise<BrowserContext>;
    };
}

// Candidate selectors from the public UI and the May 2026 selector registry referenced in the plan.
// Never use a generic textarea, send button, or last answer from another chat as a fallback.
const ui = {
    question: 'textarea.query-box-input',
    send: 'button.submit-button',
    answers: '.to-user-container',
    userTurns: '.from-user-container',
    sources: '.single-source-container',
    newChat: /^(new chat|new conversation|nova conversa|novo chat)$/i,
    history: /^(chat history|conversation history|histórico de chat|histórico de conversas)$/i,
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

export async function openBrowser(): Promise<BrowserContext> {
    try {
        const require = createRequire(import.meta.url);
        const playwright = require(
            path.join(projectRoot, '.pipeline-tools', 'notebooklm-browser', 'node_modules', 'playwright'),
        ) as Playwright;
        return await playwright.chromium.launchPersistentContext(profileDirectory(), {
            channel: 'chrome',
            headless: false,
            chromiumSandbox: true,
            acceptDownloads: false,
            timeout: 30000,
            env: commandEnvironment('browser'),
        });
    } catch {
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
    await start.click({ timeout: actionTimeout });
    // A fresh-chat control is mandatory. Never clear/delete history to approximate it.
    const question = page.locator(ui.question);
    await uniqueVisible(question);
    if (
        (await page.locator(ui.answers).count()) !== 0 ||
        (await page.locator(ui.userTurns).count()) !== 0 ||
        (await question.inputValue({ timeout: actionTimeout })) !== ''
    ) {
        throw new BrowserFailure('browser_fresh_chat');
    }
}

async function selectedSourceCount(page: Page): Promise<number> {
    const all = page.getByRole('checkbox', { name: ui.allSources });
    if ((await all.count()) !== 1 || !(await all.isChecked({ timeout: actionTimeout }))) {
        throw new BrowserFailure('browser_sources');
    }
    const states = await page.locator(ui.sources).evaluateAll((rows) =>
        rows.map((row) => {
            const native = row.querySelector<HTMLInputElement>('input[type="checkbox"]');
            if (native) return native.checked && !native.indeterminate;
            return row.querySelector('[role="checkbox"]')?.getAttribute('aria-checked') === 'true';
        }),
    );
    if (!states.length || states.some((selected) => !selected)) throw new BrowserFailure('browser_sources');
    return states.length;
}

export function browserChat(page: Page, request: ConsultationRequest): BrowserChat {
    const question = page.locator(ui.question);
    const send = page.locator(ui.send);
    return {
        async prepare() {
            await page.goto('https://notebook.google.com/notebook/' + request.notebookId, {
                waitUntil: 'domcontentloaded',
                timeout: 30000,
            });
            checkTarget(page, request.notebookId);
            await uniqueVisible(question);
            await selectFreshChat(page);
            checkTarget(page, request.notebookId);
            const selectedSources = await selectedSourceCount(page);
            checkTarget(page, request.notebookId);
            await question.fill(request.question, { timeout: actionTimeout });
            await uniqueVisible(send);
            if ((await question.inputValue({ timeout: actionTimeout })) !== request.question) {
                throw new BrowserFailure('browser_ui');
            }
            return selectedSources;
        },
        async submit() {
            checkTarget(page, request.notebookId);
            if (
                (await page.locator(ui.answers).count()) !== 0 ||
                (await page.locator(ui.userTurns).count()) !== 0 ||
                (await question.inputValue({ timeout: actionTimeout })) !== request.question
            ) {
                throw new BrowserFailure('browser_fresh_chat');
            }
            await selectedSourceCount(page);
            checkTarget(page, request.notebookId);
            await send.click({ timeout: actionTimeout });
        },
        async snapshot(): Promise<BrowserSnapshot | null> {
            checkTarget(page, request.notebookId);
            const turns = page.locator(ui.userTurns);
            const answers = page.locator(ui.answers);
            const userCount = await turns.count();
            const answerCount = await answers.count();
            if (userCount > 1 || answerCount > 1) throw new BrowserFailure('browser_fresh_chat');
            if (userCount !== 1 || answerCount !== 1) return null;
            const observedQuestion = await turns.evaluate((turn) => {
                return turn.querySelector<HTMLElement>('.message-text-content')?.innerText;
            });
            const normalizedQuestion = (value: string): string => value.replace(/\s+/g, ' ').trim();
            if (observedQuestion === undefined || normalizedQuestion(observedQuestion) !== normalizedQuestion(request.question)) {
                throw new BrowserFailure('browser_ui');
            }
            const idle = await question.isEnabled({ timeout: actionTimeout });
            return answers.evaluate((container, inputIdle) => {
                const body = container.querySelector<HTMLElement>('.message-text-content');
                const copy = Array.from(container.querySelectorAll('button')).some((button) => {
                    const label = button.getAttribute('aria-label') ?? button.getAttribute('title') ?? '';
                    const icon = button.querySelector('mat-icon')?.textContent?.trim();
                    return (
                        !button.disabled &&
                        button.getClientRects().length > 0 &&
                        (/^(copy|copy response|copy answer|copiar|copiar resposta|copiar texto)$/i.test(label) ||
                            icon === 'content_copy')
                    );
                });
                return {
                    answer: body?.innerText ?? '',
                    codeBlocks: Array.from(body?.querySelectorAll<HTMLElement>('pre') ?? [], (block) => block.innerText),
                    references: Array.from(
                        body?.querySelectorAll<HTMLElement>('button.citation-marker, button[data-citation]') ?? [],
                        (marker) => ({ text: marker.innerText, label: marker.getAttribute('aria-label') }),
                    ),
                    complete:
                        inputIdle &&
                        copy &&
                        !container.matches('[aria-busy="true"]') &&
                        !container.querySelector('[aria-busy="true"]'),
                };
            }, idle);
        },
    };
}
