import { browserApi, browserSession, failureCode, type Readiness } from './consultation-browser-adapter.ts';
import { browserSettings, clearHistoryEnabled, type BrowserSettings } from './consultation-browser-settings.ts';
import { canClearNotebookHistory, consultationsDirectory } from './consultation-preparation.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import { browserErrors } from './consultation-client.ts';
import { PreparationError } from './consultation-paths.ts';

export async function inspectBrowser(notebook: string, settings: BrowserSettings, ids?: string[]) {
    const clear =
        ids && clearHistoryEnabled(process.env, notebook)
            ? () => canClearNotebookHistory(consultationsDirectory(projectRoot, false), notebook)
            : undefined;
    return (await browserApi()).check(notebook, browserSession(settings), ids, clear);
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
    inspect: (id: string, settings: BrowserSettings, ids: string[]) => Promise<Readiness> = inspectBrowser,
) {
    const settings = browserSettings(process.env, 'prepared');
    let readiness: Readiness;
    try {
        readiness = await inspect(notebook, settings, ids);
    } catch (error) {
        readiness = {
            failure: failureCode(error),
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
            `Fontes da CLI = ${ids.length}, inventário web = ${count} (${reason}). Grupos abertos pelo adaptador = ${source_identity.groups_opened ?? 'indeterminado'}. ${missing}${sourceHints[reason as keyof typeof sourceHints]}`,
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
