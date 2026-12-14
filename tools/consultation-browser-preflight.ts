import { BrowserFailure, type BrowserFailureCode } from './consultation-browser-core.ts';
import { browserSettings, clearHistoryEnabled, type BrowserSettings } from './consultation-browser-settings.ts';
import { canClearNotebookHistory, consultationsDirectory } from './consultation-preparation.ts';
import { projectRoot } from '../src/shared/project-root.ts';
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
> & { clear_history_control?: boolean };

/** A history menu is only a possible route. Submission still has to prove an empty chat. */
export function browserReadiness(
    result: Observation,
    history: BrowserSettings['history'],
    linked: boolean,
    clear?: () => boolean,
) {
    const empty = result.prior_user_turns === 0 && result.prior_answers === 0;
    const mayClear =
        linked &&
        clear &&
        result.clear_history_control &&
        result.prior_user_turns === result.prior_answers &&
        result.previous_answer?.complete;
    const fresh = empty
        ? 'empty'
        : result.fresh_chat_control
          ? 'new_chat'
          : result.history_control
            ? 'menu'
            : mayClear
              ? 'clear_history'
              : null;
    let failure: BrowserFailureCode | undefined;
    if (!result.chat_layout_known) failure = 'browser_chat_layout';
    else if (!result.history_stable) failure = 'browser_history_unstable';
    else if (result.draft_present) failure = 'browser_draft_present';
    else if ((linked && history !== 'fresh') || (history === 'fresh' && !fresh)) failure = 'browser_fresh_chat';
    else if (linked ? !result.source_identity?.matched : !result.selected_sources) failure = 'browser_sources';
    else if (!result.composer_idle || result.previous_answer?.complete === false) failure = 'browser_ui';
    else if (fresh === 'clear_history' && !clear?.()) failure = 'browser_history_protected';
    return { fresh: failure ? null : fresh, failure, source_identity: result.source_identity };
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
        const clear =
            ids && clearHistoryEnabled(process.env, notebook)
                ? () => canClearNotebookHistory(consultationsDirectory(projectRoot, false), notebook)
                : undefined;
        return { observation, ...browserReadiness(observation, settings.history, ids !== undefined, clear) };
    } finally {
        await context.close();
    }
}

const sourceHints = {
    rows_missing: 'Nenhuma linha individual reconhecida. Confira os grupos e o layout do painel de fontes.',
    group_restore_failed: 'Não foi possível confirmar a restauração dos grupos. Confira o painel de fontes.',
    scan_timeout: 'O painel não terminou de carregar durante a leitura.',
    scroll_stalled: 'A rolagem do painel parou antes do fim.',
    id_missing: 'Confira os identificadores das linhas de fonte e dos checkboxes no painel.',
    id_ambiguous: 'Uma linha expõe IDs conflitantes.',
    id_duplicate: 'Um ID aparece em várias linhas simultaneamente.',
    checkbox_unavailable: 'Controle de seleção ausente, duplicado ou indisponível.',
    checkbox_unstable: 'Estado da seleção indeterminado ou alterado durante a leitura.',
    inventory_unstable: 'O inventário não se confirmou em duas leituras consecutivas.',
    count_mismatch: 'Quantidade divergente. Confira o painel e o perfil dedicado.',
    inventory_mismatch: 'Inventários com IDs diferentes. Confira o perfil e a atualização das fontes.',
};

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
    let readiness: ReturnType<typeof browserReadiness>;
    try {
        readiness = await inspect(notebook, settings, ids);
    } catch (error) {
        readiness = {
            failure: error instanceof BrowserFailure ? error.category : 'browser_ui',
            fresh: null,
            source_identity: undefined,
        };
    }
    const { fresh, failure, source_identity } = readiness;
    if (
        failure === 'browser_sources' &&
        source_identity?.reason &&
        Object.hasOwn(sourceHints, source_identity.reason)
    ) {
        const { reason, observed_count } = source_identity;
        const count = Number.isSafeInteger(observed_count) ? observed_count : 'indeterminado';
        const { missing_ids, frame_rows } = source_identity;
        const missing =
            reason === 'id_missing' && Number.isSafeInteger(missing_ids) && Number.isSafeInteger(frame_rows)
                ? `Linhas sem ID reconhecido na leitura atual = ${missing_ids} de ${frame_rows}. `
                : '';
        throw new PreparationError(
            'BROWSER_SOURCES',
            `Fontes da CLI = ${ids.length}, inventário web = ${count} (${reason}). Grupos abertos pelo adaptador = ${source_identity.groups_opened ?? 'indeterminado'}. ${missing}${sourceHints[reason]}`,
        );
    }
    if (failure) {
        const [code, message] = (failure !== 'browser_ui' && browserErrors[failure]) || [
            'BROWSER_UI',
            'Não foi possível confirmar a interface no perfil dedicado. Confira o navegador com check <uuid>.',
        ];
        throw new PreparationError(code, message);
    }
    return { history_policy: settings.history, fresh_chat: fresh, query_submitted: false };
}
