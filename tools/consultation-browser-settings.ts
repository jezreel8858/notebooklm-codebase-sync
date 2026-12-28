import { commandEnvironment } from '../src/infrastructure/runtime/runtime.ts';
import { parseBrowserHeadless } from './consultation-browser-core.ts';
import { PreparationError } from './consultation-paths.ts';
import { isConsultationNotebookId } from './consultation-client.ts';

// Authorization to query a notebook never implies consent to erase its private chat.
export function clearHistoryEnabled(env: NodeJS.ProcessEnv, notebook: string) {
    const ids = env.CONSULT_BROWSER_CLEAR_HISTORY_IDS?.toLowerCase()
        .split(',')
        .map((id) => id.trim());
    return !!ids && ids.every(isConsultationNotebookId) && ids.includes(notebook.toLowerCase());
}

/** MCP fresh can delete history. Only the prepared worker supports guarded fresh conversations. */
export function browserSettings(env: NodeJS.ProcessEnv, mode: 'manual' | 'prepared') {
    if (mode === 'manual') return { headless: true, history: 'continue' as const };
    try {
        return { headless: parseBrowserHeadless(env.CONSULT_BROWSER_HEADLESS), history: 'fresh' as const };
    } catch {
        throw new PreparationError('INVALID_BROWSER_MODE', 'CONSULT_BROWSER_HEADLESS deve ser true ou false.');
    }
}

export type BrowserSettings = ReturnType<typeof browserSettings> & {
    clearHistory?: { notebook: string; requestId: string };
};

export function browserWorkerEnvironment(settings: BrowserSettings) {
    return commandEnvironment('browser', {
        CONSULT_BROWSER_HEADLESS: String(settings.headless),
        CONSULT_BROWSER_HISTORY: settings.history,
        ...(settings.clearHistory && settings.history === 'fresh'
            ? {
                  CONSULT_CLEAR_NOTEBOOK: settings.clearHistory.notebook,
                  CONSULT_CLEAR_REQUEST: settings.clearHistory.requestId,
              }
            : {}),
    });
}
