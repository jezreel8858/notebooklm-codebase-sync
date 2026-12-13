import { BrowserFailure, type BrowserFailureCode } from './consultation-browser-core.ts';
import { browserSettings, type BrowserSettings } from './consultation-browser-settings.ts';
import { browserPage, checkBrowserNotebook, openBrowser } from './consultation-browser-ui.ts';
import { browserErrors } from './consultation-client.ts';
import { PreparationError } from './consultation-paths.ts';

type Observation = Pick<
    Awaited<ReturnType<typeof checkBrowserNotebook>>,
    | 'history_stable'
    | 'chat_layout_known'
    | 'draft_present'
    | 'composer_idle'
    | 'prior_user_turns'
    | 'prior_answers'
    | 'history_control'
    | 'fresh_chat_control'
    | 'selected_sources'
    | 'source_identity'
    | 'previous_answer'
>;

/** A history menu is only a possible route. Submission still has to prove an empty chat. */
export function browserReadiness(result: Observation, history: BrowserSettings['history'], linked: boolean) {
    const empty = result.prior_user_turns === 0 && result.prior_answers === 0;
    const fresh = empty ? 'empty' : result.fresh_chat_control ? 'new_chat' : result.history_control ? 'menu' : null;
    let failure: BrowserFailureCode | undefined;
    if (!result.chat_layout_known) failure = 'browser_chat_layout';
    else if (!result.history_stable) failure = 'browser_history_unstable';
    else if (result.draft_present) failure = 'browser_draft_present';
    else if ((linked && history !== 'fresh') || (history === 'fresh' && !fresh)) failure = 'browser_fresh_chat';
    else if (linked ? !result.source_identity?.matched : !result.selected_sources) failure = 'browser_sources';
    else if (!result.composer_idle || result.previous_answer?.complete === false) failure = 'browser_ui';
    return { fresh: failure ? null : fresh, failure };
}

export async function inspectBrowser(notebook: string, settings: BrowserSettings, ids?: string[]) {
    const context = await openBrowser(settings.headless);
    try {
        const observation = await checkBrowserNotebook(
            await browserPage(context),
            notebook,
            settings.history,
            undefined,
            ids,
        );
        const { fresh, failure } = browserReadiness(observation, settings.history, ids !== undefined);
        return { observation, fresh, failure };
    } finally {
        await context.close();
    }
}

/** Called only after authorization and catalog validation. No question or evidence enters Chrome. */
export async function preflightBrowser(
    notebook: string,
    ids: string[],
    inspect: (
        id: string,
        settings: BrowserSettings,
        ids: string[],
    ) => Promise<ReturnType<typeof browserReadiness>> = inspectBrowser,
) {
    const settings = browserSettings(process.env, 'prepared');
    try {
        const { fresh, failure } = await inspect(notebook, settings, ids);
        if (failure) throw new BrowserFailure(failure);
        return { history_policy: settings.history, fresh_chat: fresh, query_submitted: false };
    } catch (error) {
        const category = error instanceof BrowserFailure ? error.category : 'browser_ui';
        const [code, message] = (category !== 'browser_ui' && browserErrors[category]) || [
            'BROWSER_UI',
            'Não foi possível confirmar a interface no perfil dedicado. Confira o navegador com check <uuid>.',
        ];
        throw new PreparationError(code, message);
    }
}
