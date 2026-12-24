import { setTimeout as wait } from 'node:timers/promises';
import { BrowserFailure, type BrowserSourceObservation } from './consultation-browser-core.ts';
import type { BrowserSourcePlan } from './consultation-client.ts';
import { sameIds } from './consultation-selection.ts';
import { sourceRows, type sourceGroups } from './consultation-browser-groups.ts';

interface Rows {
    evaluateAll<T, A>(fn: (elements: HTMLElement[], arg: A) => T, arg: A): Promise<T>;
}

type Change = { available: string[]; selected: string[]; before: string[] } | null;

type Groups = ReturnType<typeof sourceGroups>;

function incomplete(observed: Awaited<ReturnType<typeof scanRows>>, count: number) {
    return (
        observed === 'rows_missing' ||
        (typeof observed !== 'string' && 'ids' in observed && observed.ids.length < count)
    );
}

/** Serialized into the page. Never identify a source by position, filename or a checkbox count. */
async function scanRows(
    initial: HTMLElement[],
    { change, selector, budgetMs = 10000 }: { change: Change; selector: string; budgetMs?: number },
) {
    const viewport = initial[0]?.closest<HTMLElement>('cdk-virtual-scroll-viewport, .cdk-virtual-scroll-viewport');
    const top = viewport?.scrollTop ?? 0;
    const pause = () => new Promise((resolve) => setTimeout(resolve, 70));
    const seen = new Map<string, boolean>();
    const available = new Set(change?.available);
    const desired = new Set(change?.selected);
    const before = new Set(change?.before);
    const deadline = performance.now() + Math.min(budgetMs, 10000);
    const explicit = '[data-source-id],[source-id],[data-source-uuid]';
    const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
    function identify(row: HTMLElement) {
        const identifiers = new Set<string>();
        const nodes = [row, ...row.querySelectorAll<HTMLElement>(explicit)];
        // A component may wrap the legacy row. Never borrow an ID shared
        // with another row or with a separate group checkbox.
        const owner = row.parentElement?.closest<HTMLElement>(explicit);
        if (
            owner &&
            row.matches('.single-source-container') &&
            owner.querySelectorAll('.single-source-container').length === 1 &&
            [...owner.querySelectorAll('input[type=checkbox],[role=checkbox]')].every((box) => row.contains(box))
        )
            nodes.push(owner);
        for (const node of nodes) {
            for (const key of ['data-source-id', 'source-id', 'data-source-uuid']) {
                const id = node.getAttribute(key);
                if (id) identifiers.add(id);
            }
        }
        // Only complete UUIDs on the row or its checkbox, never a label or title.
        for (const node of [row, ...row.querySelectorAll('input[type=checkbox],[role=checkbox]')]) {
            for (const key of ['id', 'data-id', 'value']) {
                const id = node.getAttribute(key)?.replace(/^source-/i, '');
                if (id && uuid.test(id)) identifiers.add(id);
            }
        }
        // In grouped sources the menu trigger can be the only element carrying the source UUID.
        for (const button of row.querySelectorAll('button[data-testid="source-item-more-button"]')) {
            const prefix = 'source-item-more-button-';
            if (!button.id.startsWith(prefix)) continue;
            const id = button.id.slice(prefix.length);
            if (uuid.test(id)) identifiers.add(id);
        }
        for (const link of row.querySelectorAll<HTMLAnchorElement>('a[href]')) {
            const url = new URL(link.href, document.baseURI);
            if (url.origin === location.origin) {
                for (const key of ['sourceId', 'source_id'])
                    for (const id of url.searchParams.getAll(key)) identifiers.add(id);
            }
        }
        if (identifiers.size === 1) identifiers.delete('');
        return identifiers;
    }
    const scroll = async (offset: number) => {
        if (!viewport || viewport.scrollTop === offset) return;
        viewport.scrollTop = offset;
        await pause();
    };
    try {
        if (viewport) await scroll(0);
        for (;;) {
            const rows = viewport ? [...viewport.querySelectorAll<HTMLElement>(selector)] : initial;
            if (!rows.length) return 'rows_missing' as const;
            if (performance.now() > deadline) return 'scan_timeout' as const;
            const frame = new Set<string>();
            for (const row of rows) {
                const identifiers = identify(row);
                if (identifiers.size > 1) return 'id_ambiguous' as const;
                const [id] = identifiers;
                if (!id) {
                    const missing_ids = rows.filter((item) => !identify(item).size).length;
                    return { reason: 'id_missing' as const, frame_rows: rows.length, missing_ids };
                }
                if (frame.has(id)) return 'id_duplicate' as const;
                if (change && !available.has(id)) return 'inventory_mismatch' as const;
                frame.add(id);
                const native = row.querySelectorAll<HTMLInputElement>('input[type=checkbox]');
                const boxes = native.length ? native : row.querySelectorAll<HTMLElement>('[role=checkbox]');
                const box = boxes[0];
                if (!box || boxes.length !== 1 || !box.isConnected) return 'checkbox_unavailable' as const;
                const aria = box.getAttribute('aria-checked');
                const checked =
                    box instanceof HTMLInputElement
                        ? box.indeterminate
                            ? null
                            : box.checked
                        : aria === 'true'
                          ? true
                          : aria === 'false'
                            ? false
                            : null;
                if (checked === null || (seen.has(id) && seen.get(id) !== checked)) return 'checkbox_unstable' as const;
                if (change && checked !== desired.has(id)) {
                    if (seen.has(id) || checked !== before.has(id) || box.matches(':disabled,[aria-disabled=true]'))
                        return 'checkbox_unavailable' as const;
                    box.click();
                    seen.set(id, !checked);
                } else seen.set(id, checked);
            }
            if (!viewport || viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 1) break;
            const previous = viewport.scrollTop;
            await scroll(previous + Math.max(1, Math.floor(viewport.clientHeight * 0.75)));
            if (viewport.scrollTop <= previous) return 'scroll_stalled' as const;
        }
        return { ids: [...seen.keys()], selected: [...seen].filter(([, v]) => v).map(([id]) => id) };
    } finally {
        await scroll(top);
    }
}

type SourceIdentity = {
    inventory_count: number;
    observed_count: number | null;
    matched: boolean;
    reason?:
        | Extract<Awaited<ReturnType<typeof scanRows>>, string>
        | 'id_missing'
        | 'inventory_unstable'
        | 'count_mismatch'
        | 'group_restore_failed';
    groups_opened?: number | null;
    frame_rows?: number;
    missing_ids?: number;
};

/** Re-read only the DOM while the list loads. Counts alone never establish identity. */
export async function sourceIdentityCheck(
    rows: Rows,
    expected: string[],
    timeoutMs = 0,
    groups?: Groups,
): Promise<SourceIdentity> {
    const deadline = performance.now() + timeoutMs;
    const inventory_count = expected.length;
    let matchedOnce = false;
    for (;;) {
        const budgetMs = timeoutMs ? Math.max(0, deadline - performance.now()) : 10000;
        const observed = await rows.evaluateAll(scanRows, { change: null, budgetMs, selector: sourceRows });
        const ids = typeof observed === 'string' ? undefined : observed.ids;
        const observed_count = ids?.length ?? null;
        const matched = !!ids && inventory_count > 0 && sameIds(ids, expected);
        const remaining = deadline - performance.now();
        if (matched && (!timeoutMs || (matchedOnce && remaining > 0)))
            return { inventory_count, observed_count, matched };
        if (remaining <= 250 || !inventory_count) {
            const failure = { inventory_count, observed_count, matched: false };
            if (typeof observed === 'string') return { ...failure, reason: observed };
            if (observed.reason) {
                const { reason, frame_rows, missing_ids } = observed;
                return { ...failure, reason, frame_rows, missing_ids };
            }
            const reason = matched
                ? 'inventory_unstable'
                : observed_count !== inventory_count
                  ? 'count_mismatch'
                  : 'inventory_mismatch';
            return { ...failure, reason };
        }
        if (incomplete(observed, inventory_count)) await groups?.expand();
        matchedOnce = matched;
        await wait(250);
    }
}

export function sourceControls(
    rows: Rows,
    plan: BrowserSourcePlan,
    assertTarget: () => void,
    counts: () => Promise<BrowserSourceObservation>,
    groups?: Groups,
) {
    let original: string[] | undefined;
    let touched = false;
    const fail = (): never => {
        throw new BrowserFailure('browser_sources');
    };
    async function scan(change: Change = null) {
        assertTarget();
        const current = await rows.evaluateAll(scanRows, { change, selector: sourceRows });
        assertTarget();
        if (!original && !change && incomplete(current, plan.available.length)) await groups?.expand();
        if (typeof current === 'string' || !current.ids || !sameIds(current.ids, plan.available)) return fail();
        return current.selected;
    }
    async function verify() {
        const selected = await scan();
        const observed = await counts();
        const all = selected.length === plan.available.length;
        if (!selected.length || !sameIds(selected, plan.selected)) throw new BrowserFailure('browser_sources_ids');
        // A binary "select all" stays unchecked for a subset. Only the individual IDs prove which subset.
        const masterMatches = all
            ? observed.master_state === 'checked'
            : observed.master_state === 'mixed' || observed.master_state === 'unchecked';
        if (observed.master_matches > 1 || (observed.master_matches === 1 && !masterMatches))
            throw new BrowserFailure('browser_sources_master');
        if (observed.composer_count !== null && observed.composer_count !== selected.length)
            throw new BrowserFailure('browser_sources_composer');
        if (observed.notebook_count !== null && observed.notebook_count !== plan.available.length)
            throw new BrowserFailure('browser_sources_total');
        return selected.length;
    }
    async function stable(read: () => Promise<string[]>) {
        const deadline = performance.now() + 12000;
        let last: string[] | undefined;
        let failure: BrowserFailure | undefined;
        do {
            try {
                const next = await read();
                if (last && sameIds(last, next)) return next;
                last = next;
                failure = undefined;
            } catch (error) {
                if (!(error instanceof BrowserFailure) || !error.category.startsWith('browser_sources')) throw error;
                failure = error;
                last = undefined;
            }
            await wait(150);
        } while (performance.now() < deadline);
        if (failure) throw failure;
        return fail();
    }
    async function restoreSelection() {
        if (!touched || !original) return 'UNCHANGED';
        try {
            const current = await scan();
            if (sameIds(current, original)) return 'RESTORED';
            if (!sameIds(current, plan.selected)) return 'CHECK_REQUIRED';
            await scan({ available: plan.available, selected: original, before: current });
            return sameIds(await stable(() => scan()), original) ? 'RESTORED' : 'CHECK_REQUIRED';
        } catch {
            return 'CHECK_REQUIRED';
        }
    }
    return {
        async apply() {
            original = await stable(() => scan());
            if (!sameIds(original, plan.selected)) {
                touched = true;
                await scan({ available: plan.available, selected: plan.selected, before: original });
            }
            await stable(async () => {
                await verify();
                return plan.selected;
            });
            return plan.selected.length;
        },
        verify,
        async restore() {
            const status = await restoreSelection();
            if (groups && !(await groups.restore()).ok) return 'CHECK_REQUIRED';
            return status;
        },
    };
}
