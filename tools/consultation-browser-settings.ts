import { commandEnvironment } from '../src/infrastructure/runtime/runtime.ts';
import { parseBrowserHeadless, parseBrowserHistory } from './consultation-browser-core.ts';
import { PreparationError } from './consultation-paths.ts';

/** The manual preference must never determine the conversation used by a prepared request. */
export function browserSettings(env: NodeJS.ProcessEnv, mode: 'manual' | 'prepared') {
    let headless: boolean;
    try {
        headless = parseBrowserHeadless(env.CONSULT_BROWSER_HEADLESS);
    } catch {
        throw new PreparationError('INVALID_BROWSER_MODE', 'CONSULT_BROWSER_HEADLESS deve ser true ou false.');
    }
    try {
        return { headless, history: parseBrowserHistory(mode === 'prepared' ? 'fresh' : env.CONSULT_BROWSER_HISTORY) };
    } catch {
        throw new PreparationError('INVALID_BROWSER_HISTORY', 'CONSULT_BROWSER_HISTORY deve ser fresh ou continue.');
    }
}

export type BrowserSettings = ReturnType<typeof browserSettings>;

export function browserWorkerEnvironment(settings: BrowserSettings) {
    return commandEnvironment('browser', {
        CONSULT_BROWSER_HEADLESS: String(settings.headless),
        CONSULT_BROWSER_HISTORY: settings.history,
    });
}
