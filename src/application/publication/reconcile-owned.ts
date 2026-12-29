import type { TransportIdentity } from '../../domain/artifact.ts';
import type { NotebookClient } from '../../domain/ports.ts';
import type { ActiveSource, NotebookSource, PendingPublication, StoredIntent } from '../../domain/publication.ts';
import type { PublicationManifest } from './publisher.ts';
import { identifiesTransport, parseTransportIdentity } from './transport-identity.ts';

interface ProvenSource {
    source: NotebookSource;
    identity: TransportIdentity;
}

export interface RedundantSource {
    duplicate: ProvenSource;
    survivor: ProvenSource;
}

interface ReconcileOptions {
    owner: string;
    sourceName: string;
    manifest: PublicationManifest;
    sources: NotebookSource[];
    active: Record<string, ActiveSource>;
    pending: PendingPublication;
    unresolvedUploads?: Record<string, StoredIntent> | undefined;
    client: Pick<NotebookClient, 'get'>;
    now: () => number;
    signal?: AbortSignal | undefined;
}

interface Reconciliation {
    intents: Record<string, StoredIntent>;
    adoptedSourceIds: string[];
    ownedSourceIds: string[];
    redundantSources: RedundantSource[];
    reused: number;
    verifiedReadyIds: Set<string>;
}

function hasIdentity(intent: StoredIntent): intent is StoredIntent & TransportIdentity {
    return [
        intent.owner,
        intent.operationId,
        intent.artifactKey,
        intent.snapshotId,
        intent.generationId,
        intent.digest,
    ].every((value) => typeof value === 'string');
}

const normalizedTitle = (title: string): string => title.normalize('NFC').toLowerCase().replace(/\.md$/, '');
const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const compareIds = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/** Discover ownership from content before deciding whether an add is necessary. */
export async function reconcileOwnedSources({
    owner,
    sourceName,
    manifest,
    sources,
    active,
    pending,
    unresolvedUploads,
    client,
    now,
    signal,
}: ReconcileOptions): Promise<Reconciliation> {
    const known = new Map<string, StoredIntent & TransportIdentity>();
    for (const intent of [
        ...Object.values(active),
        ...Object.values(pending.intents),
        ...Object.values(unresolvedUploads ?? {}),
    ]) {
        if (intent.sourceId && hasIdentity(intent)) known.set(intent.sourceId, intent);
    }
    // Part counts can change before a journal is rebuilt. A title selects candidates only.
    const namespace = new RegExp(
        `^${escapeRegex(normalizedTitle(sourceName))}(?:-(?:code|context))?(?:-parte-[a-z]+)?$`,
    );
    const currentTitles = new Set(manifest.artifacts.map(({ displayTitle }) => normalizedTitle(displayTitle)));
    const pendingIds = new Set(Object.values(pending.intents).flatMap(({ sourceId }) => (sourceId ? [sourceId] : [])));
    const proved: ProvenSource[] = [];
    const unowned: NotebookSource[] = [];
    for (const source of sources) {
        const title = normalizedTitle(source.title);
        const expected = known.get(source.id);
        if (!expected && !namespace.test(title) && !currentTitles.has(title)) continue;
        signal?.throwIfAborted();
        // A durable pending ID already reserves its artifact. Defer proof until it is ready;
        // the publisher still verifies its marker before confirming or cleaning up the batch.
        if (
            expected &&
            (pendingIds.has(source.id) || Object.hasOwn(unresolvedUploads ?? {}, source.id)) &&
            source.status !== 2
        )
            continue;
        const content = await client.get(source.id);
        if (expected && !identifiesTransport(content, expected)) {
            throw new Error(`Identidade remota divergente para a fonte gerenciada ${source.id}.`);
        }
        const identity = parseTransportIdentity(content);
        if (!identity || identity.owner !== owner) {
            unowned.push(source);
            continue;
        }
        proved.push({ source, identity });
    }

    const activeIds = new Set(Object.values(active).map(({ sourceId }) => sourceId));
    const knownRank = (id: string): number => (pendingIds.has(id) ? 0 : activeIds.has(id) ? 1 : 2);
    const rank = (left: ProvenSource, right: ProvenSource): number =>
        Number(left.source.status !== 2) - Number(right.source.status !== 2) ||
        knownRank(left.source.id) - knownRank(right.source.id) ||
        compareIds(left.source.id, right.source.id);
    const intents = { ...pending.intents };
    const adopted = new Set(pending.adoptedSourceIds ?? []);
    let reused = 0;
    for (const artifact of manifest.artifacts) {
        const matches = proved
            .filter(
                ({ identity }) =>
                    identity.artifactKey === artifact.artifactKey &&
                    identity.snapshotId === manifest.snapshot_id &&
                    identity.generationId === manifest.generation_id &&
                    identity.digest === artifact.digest,
            )
            .sort(rank);
        const selected = matches[0];
        const existing = intents[artifact.artifactKey];
        if (!selected) {
            if (
                !existing &&
                unowned.some(({ title }) => normalizedTitle(title) === normalizedTitle(artifact.displayTitle))
            ) {
                throw new Error(
                    `Colisão de título sem propriedade comprovada: ${artifact.displayTitle}. ` +
                        'Fonte preservada; renomeie a fonte manual ou configure um sourcePrefix exclusivo antes de publicar.',
                );
            }
            continue;
        }
        const sameIntent = existing?.sourceId === selected.source.id;
        const stored = sameIntent ? existing : known.get(selected.source.id);
        if (!sameIntent || pending.baselineSourceIds.includes(selected.source.id)) adopted.add(selected.source.id);
        intents[artifact.artifactKey] = {
            ...stored,
            ...selected.identity,
            displayTitle: artifact.displayTitle,
            sourceId: selected.source.id,
            uploadedAt: typeof stored?.uploadedAt === 'number' ? stored.uploadedAt : now(),
            phase: 'processing',
            remoteStatus: selected.source.status,
        };
        if (adopted.has(selected.source.id)) reused++;
    }

    const selectedIds = new Set(Object.values(intents).flatMap(({ sourceId }) => (sourceId ? [sourceId] : [])));
    const groups = new Map<string, ProvenSource[]>();
    for (const entry of proved) {
        if (entry.source.status !== 2) continue;
        const { artifactKey, snapshotId, generationId, digest } = entry.identity;
        const key = JSON.stringify([owner, artifactKey, snapshotId, generationId, digest]);
        const group = groups.get(key) ?? [];
        group.push(entry);
        groups.set(key, group);
    }
    const redundantSources: RedundantSource[] = [];
    for (const group of groups.values()) {
        group.sort(
            (left, right) =>
                Number(!selectedIds.has(left.source.id)) - Number(!selectedIds.has(right.source.id)) ||
                rank(left, right),
        );
        const survivor = group[0];
        if (!survivor) continue;
        for (const duplicate of group.slice(1)) {
            if (!selectedIds.has(duplicate.source.id)) redundantSources.push({ duplicate, survivor });
        }
    }
    return {
        intents,
        adoptedSourceIds: [...adopted].filter((id) => selectedIds.has(id)),
        ownedSourceIds: proved.map(({ source }) => source.id),
        redundantSources,
        reused,
        verifiedReadyIds: new Set(proved.filter(({ source }) => source.status === 2).map(({ source }) => source.id)),
    };
}
