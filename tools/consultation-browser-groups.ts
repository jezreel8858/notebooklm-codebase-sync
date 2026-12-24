import { BrowserFailure } from './consultation-browser-core.ts';

const panelSelector =
    'aside, [role=complementary], [aria-label="Fontes" i], [aria-label="Sources" i], ' +
    'sources-panel, source-panel, .sources-panel, .source-panel, .source-panel-container, .sources-panel-container, .sources-list, .source-list, ' +
    '[data-testid="sources-panel"], [data-testid="source-panel"]';
const groupSelector =
    'source-group, source-folder, .source-group, .source-group-container, .source-folder, .source-group-header, [data-source-group], [data-source-group-id]';

// A group itself is not a source. Only consider alternative rows with both an
// explicit source identifier and their own checkbox, outside the legacy rows.
const identifier = ':is([data-source-id], [source-id], [data-source-uuid])';
export const sourceRows =
    '.single-source-container, ' +
    `:is(${panelSelector}, ${groupSelector}) ${identifier}:has(input[type=checkbox], [role=checkbox])` +
    `:not(.single-source-container *):not(:has(.single-source-container, ${identifier}))`;

// Playwright keeps this closure in the document. Never serialize group names or use
// their position to identify a control after a re-render.
function groupSession(
    master: HTMLElement,
    { panelSelector, groupSelector }: { panelSelector: string; groupSelector: string },
) {
    // Some layouts render a plain column with a localized heading. Stay on
    // the master's side of the page, never cross into the conversation.
    function sourcePanel() {
        for (let node = master.parentElement; node && node !== document.body; node = node.parentElement) {
            if (node.querySelector('textarea.query-box-input')) break;
            if (node.matches(panelSelector)) return node;
            const headings = node.querySelectorAll('h1, h2, h3, [role=heading], .panel-title, .panel-header');
            if ([...headings].some((heading) => /^(fontes|sources)$/i.test(heading.textContent?.trim() ?? '')))
                return node;
            if (node.querySelector(groupSelector)) return node;
        }
        return null;
    }
    const checkbox = 'input[type=checkbox], [role=checkbox]';
    const controls = 'button, [role=button], mat-expansion-panel-header';
    const icon = 'mat-icon, .material-icons, .material-symbols-outlined, .google-symbols';
    const opened = new Set<HTMLElement>();
    function expanded(button: HTMLElement) {
        const value = button.getAttribute('aria-expanded');
        if (value !== null) return value === 'true' ? true : value === 'false' ? false : null;
        const glyph = (button.matches(icon) ? button : button.querySelector(icon))?.textContent?.trim();
        if (glyph === 'chevron_right' || glyph === 'keyboard_arrow_right' || glyph === 'arrow_right') return false;
        if (glyph === 'expand_more' || glyph === 'keyboard_arrow_down' || glyph === 'arrow_drop_down') return true;
        return null;
    }
    function safe(button: HTMLElement, panel: HTMLElement) {
        return (
            master.isConnected &&
            button.isConnected &&
            button.getClientRects().length > 0 &&
            panel.contains(button) &&
            !button.closest(
                'a, label, form, [aria-haspopup], [role=checkbox], .single-source-container, [data-source-id], [source-id], [data-source-uuid], [aria-disabled=true]',
            ) &&
            !button.matches(':disabled') &&
            !button.contains(master)
        );
    }
    function eligible(button: HTMLElement, panel: HTMLElement) {
        if (!safe(button, panel)) return false;
        // Match a disclosure beside its group checkbox, never a search menu,
        // the master, an individual source or a button in the chat/studio.
        for (let row: HTMLElement | null = button; row && row !== panel; row = row.parentElement) {
            if (row.contains(master) || row.matches('body, main') || row.querySelector('textarea, input[type=search]'))
                return false;
            const boxes = row.querySelectorAll(checkbox);
            if (!boxes.length) continue;
            return (
                boxes.length === 1 &&
                !row.querySelector('.single-source-container, [data-source-id], [source-id], [data-source-uuid]')
            );
        }
        return false;
    }
    return async (restore: boolean) => {
        const panel = sourcePanel();
        if (!panel) return { opened: opened.size, ok: !opened.size };
        if (restore) {
            let ok = true;
            for (const button of [...opened].reverse()) {
                if (!safe(button, panel) || expanded(button) === null) {
                    ok = false;
                    continue;
                }
                if (expanded(button)) {
                    button.click();
                    await new Promise((resolve) => setTimeout(resolve, 50));
                }
                if (!button.isConnected || expanded(button) !== false) ok = false;
            }
            return { opened: opened.size, ok };
        }
        if (!master.isConnected) return { opened: opened.size, ok: false };
        for (const node of panel.querySelectorAll<HTMLElement>(controls + ', ' + icon)) {
            const button = node.closest<HTMLElement>(controls) ?? node;
            if (opened.has(button) || expanded(button) !== false || !eligible(button, panel)) continue;
            opened.add(button);
            button.click();
        }
        return { opened: opened.size, ok: true };
    };
}

type Session = ReturnType<typeof groupSession>;
interface GroupHandle {
    evaluate(fn: (session: Session, restore: boolean) => ReturnType<Session>, restore: boolean): ReturnType<Session>;
    dispose(): Promise<void>;
}
export interface GroupMaster {
    count(): Promise<number>;
    evaluateHandle(
        fn: typeof groupSession,
        arg: Parameters<typeof groupSession>[1],
        options: { timeout: number },
    ): Promise<GroupHandle>;
}

export function sourceGroups(master: GroupMaster, assertTarget: () => void) {
    let handle: GroupHandle | undefined;
    return {
        async expand() {
            assertTarget();
            if (!handle && (await master.count()) !== 1) return;
            handle ??= await master.evaluateHandle(groupSession, { panelSelector, groupSelector }, { timeout: 1000 });
            assertTarget();
            const result = await handle.evaluate((session, restore) => session(restore), false);
            if (!result.ok) throw new BrowserFailure('browser_sources');
        },
        async restore() {
            if (!handle) return { opened: 0, ok: true };
            try {
                assertTarget();
                return await handle.evaluate((session, restore) => session(restore), true);
            } catch {
                return { opened: null, ok: false };
            } finally {
                await handle.dispose().catch(() => {});
                handle = undefined;
            }
        },
    };
}
