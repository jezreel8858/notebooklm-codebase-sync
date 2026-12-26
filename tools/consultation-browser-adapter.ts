// This is the host boundary. No browser selectors, credentials or stored prompts belong here.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { projectRoot } from '../src/shared/project-root.ts';
import { browserErrors, type ConsultationRequest } from './consultation-client.ts';
import type { BrowserSettings } from './consultation-browser-settings.ts';

export class BrowserFailure extends Error {
    readonly category: string;
    constructor(category: string) {
        super(category);
        this.category = category;
    }
}

export function failureCode(error: unknown) {
    if (
        error &&
        typeof error === 'object' &&
        'category' in error &&
        typeof error.category === 'string' &&
        Object.hasOwn(browserErrors, error.category)
    )
        return error.category;
    return 'browser_ui';
}

type Identity = {
    inventory_count: number;
    observed_count: number | null;
    matched: boolean;
    reason?: string;
    groups_opened?: number | null;
    missing_ids?: number;
    frame_rows?: number;
};

export interface Readiness {
    fresh: string | null;
    failure: string | undefined;
    source_identity: Identity | undefined;
}

type Session = Pick<BrowserSettings, 'headless' | 'history'> & { home: string };
interface BrowserApi {
    apiVersion: 1;
    login(wait: () => Promise<void>, session: Session): Promise<void>;
    check(
        id: string,
        session: Session,
        ids?: string[],
        allowClear?: () => boolean,
    ): Promise<Readiness & { observation: Record<string, unknown> }>;
    query(input: ConsultationRequest, session: Session, allowClear?: () => boolean): Promise<object>;
    inspect(id: string, session: Session, ids?: string[], expectedQuestion?: string): Promise<Record<string, unknown>>;
    recover(
        id: string,
        question: string,
        code: string,
        locate: () => Promise<void>,
        confirm: () => Promise<boolean>,
        session: Session,
    ): Promise<object | undefined>;
}

export function browserSession(settings: Pick<BrowserSettings, 'headless' | 'history'>): Session {
    return {
        headless: settings.headless,
        history: settings.history,
        home: path.join(projectRoot, '.pipeline-runtime', 'notebooklm-browser'),
    };
}

const name = 'notebooklm-browser-mcp-cli';
const lockFile = path.join(projectRoot, 'tools', 'consultation-browser-package.json');

// The lock is part of the workflow fingerprint. Installation is optional, verification is mandatory on use.
export function verifyBrowserInstallation(directory: string) {
    const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
    if (
        manifest.name !== name ||
        manifest.version !== lock.version ||
        manifest.type !== 'module' ||
        !lock.files?.['index.js'] ||
        !lock.files?.['ui.js'] ||
        lock.apiVersion !== 1
    )
        throw new BrowserFailure('browser_start');
    const dist = path.join(directory, 'dist');
    if (
        fs.lstatSync(directory).isSymbolicLink() ||
        fs.lstatSync(dist).isSymbolicLink() ||
        fs.existsSync(path.join(dist, 'package.json'))
    )
        throw new BrowserFailure('browser_start');
    for (const [file, digest] of Object.entries(lock.files)) {
        const target = path.join(dist, file);
        if (
            !/^[a-z]+\.js$/.test(file) ||
            !fs.lstatSync(target).isFile() ||
            createHash('sha256').update(fs.readFileSync(target)).digest('hex') !== digest
        )
            throw new BrowserFailure('browser_start');
    }
    return path.join(dist, 'index.js');
}

export async function browserApi(): Promise<BrowserApi> {
    try {
        const runtime = path.join(projectRoot, '.pipeline-runtime');
        if (fs.existsSync(runtime) && fs.lstatSync(runtime).isSymbolicLink()) throw new BrowserFailure('browser_start');
        const root = path.join(projectRoot, '.pipeline-tools', 'notebooklm-browser', 'node_modules', name);
        const entry = verifyBrowserInstallation(root);
        const resolved = createRequire(entry).resolve('playwright/package.json');
        const playwright = JSON.parse(fs.readFileSync(resolved, 'utf8'));
        const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        if (playwright.name !== 'playwright' || playwright.version !== lock.playwright)
            throw new BrowserFailure('browser_start');
        const api = (await import(pathToFileURL(entry).href)) as BrowserApi;
        if (api.apiVersion !== 1) throw new BrowserFailure('browser_start');
        return api;
    } catch {
        throw new BrowserFailure('browser_start');
    }
}
