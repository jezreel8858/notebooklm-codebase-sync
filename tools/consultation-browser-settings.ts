import { commandEnvironment } from '../src/infrastructure/runtime/runtime.ts';

import { PreparationError } from './consultation-paths.ts';
import { isConsultationNotebookId } from './consultation-client.ts';

// Authorization to query a notebook never implies consent to erase its private chat.
export function clearHistoryEnabled(env: NodeJS.ProcessEnv, notebook: string) {
    const ids = env.CONSULT_BROWSER_CLEAR_HISTORY_IDS?.toLowerCase()
        .split(',')
        .map((id) => id.trim());
    return !!ids && ids.every(isConsultationNotebookId) && ids.includes(notebook.toLowerCase());
}

/** The MCP preserves history. Only the prepared worker can request a guarded fresh conversation. */
export function browserSettings(env: NodeJS.ProcessEnv, mode: 'manual' | 'prepared') {
    if (mode === 'manual') return { headless: true, history: 'continue' as const };
    const headless = env.CONSULT_BROWSER_HEADLESS ?? 'true';
    if (headless !== 'true' && headless !== 'false')
        throw new PreparationError('INVALID_BROWSER_MODE', 'CONSULT_BROWSER_HEADLESS deve ser true ou false.');
    return { headless: headless === 'true', history: 'fresh' as const };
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
