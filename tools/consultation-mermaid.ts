import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { commandEnvironment } from '../src/infrastructure/runtime/runtime.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import type { MermaidSyntax } from './consultation-validation.ts';

export const MERMAID_VERSION = '12.4.1';
const maxCodeBytes = 64 * 1024;
const maxDiagrams = 12;

interface ParserPage {
    route(pattern: string, handler: (route: { abort(): Promise<void> }) => Promise<void>): Promise<void>;
    setContent(html: string, options: { timeout: number }): Promise<void>;
    addScriptTag(options: { path: string }): Promise<unknown>;
    evaluate<T, A>(fn: (arg: A) => T | Promise<T>, arg: A): Promise<T>;
}

interface ParserBrowser {
    newPage(options: { offline: boolean; acceptDownloads: boolean; serviceWorkers: 'block' }): Promise<ParserPage>;
    close(): Promise<void>;
}

interface ParserPlaywright {
    chromium: {
        launch(options: {
            channel: 'chrome';
            headless: true;
            chromiumSandbox: true;
            timeout: number;
            env: NodeJS.ProcessEnv;
        }): Promise<ParserBrowser>;
    };
}

interface MermaidApi {
    initialize(options: { startOnLoad: false; securityLevel: 'strict'; maxTextSize: number }): void;
    parse(code: string, options: { suppressErrors: true }): Promise<false | { diagramType: string }>;
}

/** Optional local parser: no Google session, rendering, network, or installation at query time. */
export async function validateMermaid(codes: readonly string[]): Promise<MermaidSyntax[]> {
    const results: MermaidSyntax[] = codes.map((code) =>
        code.trim()
            ? { status: 'NOT_CHECKED', reason: 'PARSER_LIMIT' }
            : { status: 'REJECTED', reason: 'EMPTY_DIAGRAM' },
    );
    const selected = codes
        .map((code, index) => ({ code, index }))
        .filter(({ code }) => Buffer.byteLength(code, 'utf8') <= maxCodeBytes && code.trim())
        .slice(0, maxDiagrams);
    if (!selected.length) return results;
    const unavailable = (reason: string): MermaidSyntax[] => {
        for (const { index } of selected) results[index] = { status: 'NOT_CHECKED', reason };
        return results;
    };
    let browser: ParserBrowser | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const base = path.join(projectRoot, '.pipeline-tools', 'notebooklm-validation', 'node_modules', 'mermaid');
        const bundle = path.join(base, 'dist', 'mermaid.min.js');
        if (!fs.existsSync(bundle)) return unavailable('PARSER_NOT_INSTALLED');
        const pkg = JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8')) as { version?: string };
        if (pkg.version !== MERMAID_VERSION) return unavailable('PARSER_VERSION_MISMATCH');
        const require = createRequire(import.meta.url);
        const playwright = require(
            path.join(projectRoot, '.pipeline-tools', 'notebooklm-validation', 'node_modules', 'playwright'),
        ) as ParserPlaywright;
        browser = await playwright.chromium.launch({
            channel: 'chrome',
            headless: true,
            chromiumSandbox: true,
            timeout: 8000,
            env: commandEnvironment('browser'),
        });
        const active = browser;
        const parse = async () => {
            const page = await active.newPage({ offline: true, acceptDownloads: false, serviceWorkers: 'block' });
            await page.route('**/*', (route) => route.abort());
            await page.setContent('<!doctype html><html><body></body></html>', { timeout: 3000 });
            await page.addScriptTag({ path: bundle });
            return page.evaluate(
                async (items) => {
                    const api = (globalThis as typeof globalThis & { mermaid?: MermaidApi | { default: MermaidApi } })
                        .mermaid;
                    const mermaid = api && 'default' in api ? api.default : api;
                    if (!mermaid?.parse) throw new Error('PARSER_UNAVAILABLE');
                    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', maxTextSize: 65536 });
                    // Calibrate the parser before classifying any user-supplied diagram.
                    if (!(await mermaid.parse('sequenceDiagram\n A->>B: test', { suppressErrors: true }))) {
                        throw new Error('PARSER_UNAVAILABLE');
                    }
                    const checked: MermaidSyntax[] = [];
                    for (const code of items) {
                        // Do not let untrusted frontmatter or directives configure even the isolated parser.
                        if (/^\s*---(?:\r?\n|$)|%%\{/m.test(code)) {
                            checked.push({ status: 'NOT_CHECKED', reason: 'DIAGRAM_DIRECTIVES' });
                            continue;
                        }
                        try {
                            mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', maxTextSize: 65536 });
                            const parsed = await mermaid.parse(code, { suppressErrors: true });
                            checked.push({ status: parsed ? 'VALID' : 'REJECTED' });
                        } catch {
                            checked.push({ status: 'NOT_CHECKED', reason: 'PARSER_ERROR' });
                        }
                    }
                    return checked;
                },
                selected.map(({ code }) => code),
            );
        };
        const deadline = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('PARSER_TIMEOUT')), 12000);
        });
        const checked = await Promise.race([parse(), deadline]);
        for (const [position, item] of selected.entries()) {
            results[item.index] = checked[position] ?? { status: 'NOT_CHECKED', reason: 'PARSER_ERROR' };
        }
        return results;
    } catch {
        return unavailable('PARSER_UNAVAILABLE');
    } finally {
        if (timer) clearTimeout(timer);
        if (browser) await browser.close().catch(() => undefined);
    }
}
