import type { NotebookMode } from '../src/domain/notebook.ts';
import { existsSync } from 'node:fs';
import { readPipelineState } from '../src/infrastructure/persistence/state-repository.ts';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { STATE_VERSION, validId, type NotebookSource } from '../src/domain/publication.ts';
import { isRecord } from '../src/shared/validation.ts';
import { digestPattern, validSourceGroups } from './agent-communication.ts';
import { invalid, runtimeDirectory } from './consultation-paths.ts';
import { publishLocalExclusive, readLocalBytes, readLocalJson } from './consultation-journal.ts';
import { catalogBytes, consultationDb, insertCatalog } from './consultation-storage.ts';

const catalogLimit = 512 * 1024;
const maxSources = 1000;

export interface SourceCatalog {
    kind: 'sources';
    query_mode?: NotebookMode;
    notebook_id: string;
    title: string;
    inventory_sha256: string;
    groups: { title: string; ids: string[]; category?: 'code' | 'context'; project?: string }[];
    /** Immutable link to a confirmed publication, never a local path or write permission. */
    publications?: Record<string, string>;
}

export function fingerprint(value: unknown) {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function saveCatalog(directory: string, value: object) {
    const hash = fingerprint(value);
    const bytes = Buffer.from(JSON.stringify(value));
    if (bytes.length > catalogLimit) return invalid('Catálogo acima do limite ou divergente.');
    if (consultationDb(directory, (db) => insertCatalog(db, hash, bytes))) return hash;
    const file = path.join(runtimeDirectory(directory, ['catalogs'], true), hash + '.json');
    if (!publishLocalExclusive(file, bytes) && !readLocalBytes(file, catalogLimit).equals(bytes))
        return invalid('Catálogo acima do limite ou divergente.');
    return hash;
}

export function loadCatalog(directory: string, hash: unknown): unknown {
    if (typeof hash !== 'string' || !digestPattern.test(hash)) return invalid('Referência de catálogo inválida.');
    try {
        const bytes =
            consultationDb(directory, (db) => catalogBytes(db, hash)) ??
            readLocalBytes(path.join(runtimeDirectory(directory, ['catalogs'], false), hash + '.json'), catalogLimit);
        if (createHash('sha256').update(bytes).digest('hex') === hash) return JSON.parse(bytes.toString());
    } catch {
        /* No path or provider data in diagnostics. */
    }
    return invalid('Catálogo ausente ou alterado. Atualize a listagem.');
}

function inventory(sources: NotebookSource[]) {
    if (
        !sources.length ||
        sources.length > maxSources ||
        sources.some((s) => !validId(s.id) || s.status !== 2 || !s.title.trim()) ||
        new Set(sources.map((s) => s.id)).size !== sources.length
    )
        return invalid('A listagem precisa de 1 a 1.000 fontes prontas com IDs distintos.');
    return fingerprint(sources.map((s) => [s.id, s.title] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function checkInventory(catalog: SourceCatalog, sources: NotebookSource[]) {
    if (
        inventory(sources) !== catalog.inventory_sha256 ||
        !sameIds(
            sources.map((s) => s.id),
            catalog.groups.flatMap((g) => g.ids),
        )
    )
        return invalid('Inventário de fontes alterado. Atualize a seleção antes de consultar.');
}

export function sameIds(ids: string[], expected: string[]) {
    const unique = new Set(ids);
    return (
        ids.length === expected.length &&
        ids.length === unique.size &&
        new Set(expected).size === expected.length &&
        expected.every((id) => unique.has(id))
    );
}

/** Count all claims, including duplicate IDs in the same generation. */
export function publicationIndex(state: unknown, notebook: string) {
    const index = new Map<
        string,
        | {
              key: string;
              generation: string;
              snapshot: string;
              title: string;
              pin: string;
              digest: string;
              artifactKey: unknown;
          }
        | null
        | undefined
    >();
    for (const [key, entry] of Object.entries(isRecord(state) ? state : {})) {
        if (!isRecord(entry) || entry.notebookId !== notebook || !isRecord(entry.active)) continue;
        for (const item of Object.values(entry.active)) {
            if (!isRecord(item) || !validId(item.sourceId)) continue;
            const id = item.sourceId;
            if (index.has(id)) {
                index.set(id, null);
                continue;
            }
            const { generationId: generation, snapshotId: snapshot } = entry;
            const { displayTitle: title, digest } = item;
            if (
                entry.state_version !== STATE_VERSION ||
                entry.status !== 'OK' ||
                entry.pending ||
                item.phase !== 'confirmed' ||
                typeof generation !== 'string' ||
                !digestPattern.test(generation) ||
                typeof snapshot !== 'string' ||
                !digestPattern.test(snapshot) ||
                typeof title !== 'string' ||
                !title ||
                typeof digest !== 'string' ||
                !digestPattern.test(digest) ||
                item.generationId !== generation ||
                item.snapshotId !== snapshot
            ) {
                index.set(id, undefined);
                continue;
            }
            index.set(id, {
                key,
                digest,
                artifactKey: item.artifactKey,
                generation,
                snapshot,
                title,
                pin: fingerprint([
                    notebook,
                    id,
                    key,
                    generation,
                    snapshot,
                    title,
                    digest,
                    ...(entry.manifestSha256 ? [entry.manifestSha256, item.artifactKey] : []),
                ]),
            });
        }
    }
    return index;
}

/** Only a complete, unambiguous confirmed publication can group parts. Never infer ownership from a filename. */
export function sourceCatalog(
    notebook: string,
    title: string,
    sources: NotebookSource[],
    state: unknown,
    label: (s: string) => string,
): SourceCatalog {
    const inventory_sha256 = inventory(sources);
    const remote = new Map(sources.map((s) => [s.id, s.title]));
    const candidates: string[][] = [];
    const claims = new Map<string, number>();
    for (const entry of Object.values(isRecord(state) ? state : {})) {
        if (
            !isRecord(entry) ||
            entry.state_version !== STATE_VERSION ||
            entry.status !== 'OK' ||
            entry.pending ||
            entry.notebookId !== notebook ||
            !isRecord(entry.active)
        )
            continue;
        const items = Object.values(entry.active);
        const ids: string[] = [];
        for (const item of items) {
            if (
                !isRecord(item) ||
                item.phase !== 'confirmed' ||
                !validId(item.sourceId) ||
                !remote.has(item.sourceId) ||
                remote.get(item.sourceId) !== item.displayTitle
            )
                continue;
            ids.push(item.sourceId);
            claims.set(item.sourceId, (claims.get(item.sourceId) ?? 0) + 1);
        }
        if (ids.length > 1 && ids.length === items.length) candidates.push(ids.sort());
    }
    const publicationsById = publicationIndex(state, notebook);
    const grouped = new Set<string>();
    const groups: SourceCatalog['groups'] = [];
    for (const ids of candidates) {
        if (ids.some((id) => claims.get(id) !== 1)) continue;
        // Hybrid keys encode category and ordinal. Require the complete confirmed set.
        const first = publicationsById.get(ids[0]!);
        if (
            first &&
            ids.every((id) => {
                const p = publicationsById.get(id);
                return p && p.key === first.key && remote.get(id) === p.title;
            })
        ) {
            const byKey = new Map(ids.map((id) => [publicationsById.get(id)!.artifactKey, id]));
            const parts = (category: 'code' | 'context') => {
                const members: string[] = [];
                for (let i = 0; i < ids.length; i++) {
                    const id = byKey.get(fingerprint([category, i]));
                    if (!id) break;
                    members.push(id);
                }
                return members;
            };
            const code = parts('code'),
                context = parts('context');
            if (code.length && context.length && code.length + context.length === ids.length) {
                for (const category of ['code', 'context'] as const) {
                    const members = category === 'code' ? code : context;
                    groups.push({
                        ids: members,
                        category,
                        project: fingerprint(first.key),
                        title: label(remote.get(members[0]!)!.replace(/-parte-[a-z]+\.md$/i, '')),
                    });
                }
                for (const id of ids) grouped.add(id);
                continue;
            }
        }
        const names = new Set(ids.map((id) => remote.get(id)!.replace(/-parte-[a-z]+\.md$/i, '')));
        if (names.size !== 1) continue;
        groups.push({ title: label([...names][0]!), ids });
        for (const id of ids) grouped.add(id);
    }
    for (const { id, title } of sources) if (!grouped.has(id)) groups.push({ title: label(title), ids: [id] });
    groups.sort((a, b) => a.title.localeCompare(b.title, 'pt-BR') || a.ids[0]!.localeCompare(b.ids[0]!));
    const counts = new Map<string, number>();
    for (const group of groups) counts.set(group.title, (counts.get(group.title) ?? 0) + 1);
    for (const group of groups) if (counts.get(group.title)! > 1) group.title += ' · ' + group.ids[0]!.slice(-8);
    const publications = Object.fromEntries(
        [...publicationsById].flatMap(([id, p]) => (p && remote.get(id) === p.title ? [[id, p.pin]] : [])),
    );
    return {
        kind: 'sources',
        notebook_id: notebook,
        title,
        inventory_sha256,
        groups,
        ...(Object.keys(publications).length ? { publications } : {}),
    };
}

export function readSourceCatalog(value: unknown, notebook: string): SourceCatalog {
    if (
        !isRecord(value) ||
        value.kind !== 'sources' ||
        (value.query_mode !== undefined && value.query_mode !== 'baseline' && value.query_mode !== 'intelligent') ||
        value.notebook_id !== notebook ||
        typeof value.title !== 'string' ||
        typeof value.inventory_sha256 !== 'string' ||
        !digestPattern.test(value.inventory_sha256) ||
        !Array.isArray(value.groups) ||
        !value.groups.length ||
        !value.groups.every(
            (g) =>
                isRecord(g) &&
                typeof g.title === 'string' &&
                Array.isArray(g.ids) &&
                g.ids.length &&
                g.ids.every(validId) &&
                ((g.category === undefined && g.project === undefined) ||
                    ((g.category === 'code' || g.category === 'context') &&
                        typeof g.project === 'string' &&
                        digestPattern.test(g.project))),
        )
    )
        return invalid('Catálogo de fontes inválido ou de outro notebook.');
    const catalog = value as unknown as SourceCatalog;
    const ids = catalog.groups.flatMap((g) => g.ids);
    if (ids.length > maxSources || new Set(ids).size !== ids.length) return invalid('Catálogo de fontes ambíguo.');
    if (
        value.publications !== undefined &&
        (!isRecord(value.publications) ||
            Object.entries(value.publications).some(
                ([id, pin]) => !ids.includes(id) || typeof pin !== 'string' || !digestPattern.test(pin),
            ))
    )
        return invalid('Vínculo de publicação inválido.');
    return catalog;
}

export function resolveChoice(catalog: SourceCatalog, choice: unknown, stored = false, prior?: unknown) {
    if (
        !isRecord(choice) ||
        Object.keys(choice).length !== 3 ||
        choice.catalog_sha256 !== fingerprint(catalog) ||
        !(
            choice.method === 'ask_questions' ||
            choice.method === 'root_chat' ||
            choice.method === 'single' ||
            (stored && choice.method === 'reuse')
        )
    )
        return invalid('Informe método, catálogo e grupos selecionados.');
    const groups = choice.groups;
    const available = catalog.groups.flatMap((g) => g.ids);
    if ((choice.method === 'single' && available.length !== 1) || !validSourceGroups(groups, catalog.groups.length))
        return invalid('Selecione grupos distintos do catálogo ou todas as fontes.');
    const indexes: 'all' | number[] = groups === 'all' ? groups : [...groups].sort((a, b) => a - b);
    const picked = catalog.groups.filter((_, i) => indexes === 'all' || indexes.includes(i + 1));
    const ids = picked.flatMap((g) => g.ids).sort();
    if (
        prior !== undefined &&
        (!Array.isArray(prior) ||
            !prior.length ||
            prior.length > maxSources ||
            !prior.every(validId) ||
            new Set(prior).size !== prior.length)
    )
        return invalid('Referência de fontes anteriores inválida.');
    const previous = Array.isArray(prior) ? new Set<string>(prior) : undefined;
    const retained = ids.filter((id) => previous?.has(id)).length;
    const receipt = { catalog_sha256: choice.catalog_sha256, method: choice.method, groups: indexes };
    return {
        catalog,
        picked,
        ids,
        previous,
        receipt,
        summary: {
            ...receipt,
            notebook_title: catalog.title,
            available: available.length,
            selected: ids.length,
            selected_sha256: fingerprint(ids),
            ...(previous
                ? { changes: { retained, added: ids.length - retained, removed: previous.size - retained } }
                : {}),
        },
    };
}
export type SourceSelection = ReturnType<typeof resolveChoice>;

export function bindChoice(directory: string, notebook: string, choice: unknown, previous?: SourceSelection) {
    if (isRecord(choice) && choice.method === 'reuse') {
        if (!previous || Object.keys(choice).length !== 1 || previous.catalog.notebook_id !== notebook)
            return invalid('Reuso exige a seleção da rodada anterior verificada.');
        return resolveChoice(previous.catalog, { ...previous.receipt, method: 'reuse' }, true);
    }
    if (!isRecord(choice)) return invalid('Seleção de fontes obrigatória.');
    return resolveChoice(readSourceCatalog(loadCatalog(directory, choice.catalog_sha256), notebook), choice);
}

export function publicationState(file: string, notebook: string): unknown {
    const limit = 16 * 1024 * 1024;
    return readPipelineState(file, limit, notebook) ?? (existsSync(file) ? readLocalJson(file, limit) : undefined);
}

export function checkPublicationPins(catalog: SourceCatalog, state: unknown) {
    const index = publicationIndex(state, catalog.notebook_id);
    for (const [id, pin] of Object.entries(catalog.publications ?? {})) {
        if (index.get(id)?.pin !== pin) return invalid('Publicação alterada. Atualize o catálogo e confira a seleção.');
    }
    return index;
}
