import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { hashIdentity, sha256 } from '../../shared/identity.ts';
import { errorMessage, isRecord } from '../../shared/validation.ts';
import { transportMarker, validateCodeCoverage } from '../generation/artifacts.ts';
import { NotebookReadTimeoutError, STATE_VERSION, validId } from '../../domain/publication.ts';
import type { TransportIdentity } from '../../domain/artifact.ts';
import type {
    ActiveSource,
    NotebookSource,
    PartialPublicationState,
    PendingPublication,
    PendingPublicationState,
    PublicationRecord,
    PublicationResult,
    StoredIntent,
    UploadIntent,
    UploadPhase,
} from '../../domain/publication.ts';
import type { NotebookClient, StateWriter, Transmit, Wait } from '../../domain/ports.ts';
import type { Logger } from '../../domain/pipeline.ts';
import { identifiesTransport } from './transport-identity.ts';
import { reconcileOwnedSources } from './reconcile-owned.ts';

export { STATE_VERSION } from '../../domain/publication.ts';

const READY_TIMEOUT_MS = 600_000;
const VISIBILITY_TIMEOUT_MS = 60_000;
const MIN_POLL_READ_MS = 10_000;
const RECOVERY_BUDGET_MS = 120_000;
const POLL_INITIAL_MS = 5_000;
const POLL_MAX_MS = 30_000;
const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export interface PublishArtifact {
    artifactKey: string;
    displayTitle: string;
    localPath: string;
    digest: string;
}

/** The publisher consumes this projection; generation owns the full artifact manifest. */
export interface PublicationManifest {
    generation_id: string;
    snapshot_id: string;
    artifacts: PublishArtifact[];
}

export interface PublicationTask {
    notebookId: string;
    sourceName: string;
    stateKey: string;
    notebookSourceLimit: number;
    uploadRetries: number;
    uploadRetryDelayMs: number;
}

export interface ReplacePendingOptions {
    task: Pick<PublicationTask, 'notebookId' | 'sourceName' | 'stateKey'>;
    record: PublicationRecord;
    manifest: PublicationManifest;
    previous: unknown;
    client: NotebookClient;
    save: StateWriter;
    signal?: AbortSignal | undefined;
    /** Present only when superseding a validated, terminally failed older generation. */
    previousManifest?: PublicationManifest | undefined;
    recoverMissingIds?: ReadonlySet<string> | undefined;
    log?: Logger | undefined;
}

export interface PublishOptions extends Omit<ReplacePendingOptions, 'task'> {
    task: PublicationTask;
    directory: string;
    staging: string;
    transmit: Transmit;
    checkTitles?: ((artifacts: PublishArtifact[]) => void) | undefined;
    /** Wall-clock timestamp for the durable upload receipt. */
    now?: (() => number) | undefined;
    /** Monotonic clock for this execution's indexing budget. */
    pollNow?: (() => number) | undefined;
    wait?: Wait | undefined;
}

const isIdList = (value: unknown): value is string[] => Array.isArray(value) && value.every(validId);

function readActive(value: unknown): Record<string, ActiveSource> {
    if (!isRecord(value)) throw new Error('Registro de fontes ativas inválido.');
    return Object.fromEntries(
        Object.entries(value).map(([key, source]) => {
            if (!isRecord(source) || !validId(source.sourceId)) throw new Error('Registro de fontes ativas inválido.');
            return [key, { ...source, sourceId: source.sourceId }];
        }),
    );
}

function isPending(value: unknown): value is PendingPublication {
    if (
        !isRecord(value) ||
        typeof value.generationId !== 'string' ||
        !isRecord(value.intents) ||
        !isIdList(value.baselineSourceIds) ||
        !isIdList(value.legacyOwnedIds) ||
        (Object.hasOwn(value, 'adoptedSourceIds') && !isIdList(value.adoptedSourceIds)) ||
        (Object.hasOwn(value, 'cleanupIds') && !isIdList(value.cleanupIds))
    )
        return false;
    return Object.values(value.intents).every(
        (intent) => isRecord(intent) && (!Object.hasOwn(intent, 'sourceId') || validId(intent.sourceId)),
    );
}

export function isPublished(previous: unknown, fingerprint: string): boolean {
    if (
        !isRecord(previous) ||
        previous.state_version !== STATE_VERSION ||
        previous.status !== 'OK' ||
        previous.pending ||
        previous.fingerprint !== fingerprint ||
        !isRecord(previous.active)
    )
        return false;
    const sources = Object.values(previous.active);
    return (
        sources.length > 0 &&
        sources.every((source) => isRecord(source) && validId(source.sourceId) && source.phase === 'confirmed')
    );
}

export function validatePendingState(state: unknown, notebookId: string): asserts state is PendingPublicationState {
    if (
        !isRecord(state) ||
        state.state_version !== STATE_VERSION ||
        state.status !== 'PARCIAL' ||
        state.notebookId !== notebookId ||
        !isRecord(state.pending) ||
        !isRecord(state.active) ||
        !Object.values(state.active).every((source) => isRecord(source) && validId(source.sourceId))
    ) {
        throw new Error('Estado de publicação pendente inválido. Fontes anteriores e estado preservados.');
    }
    const { pending } = state;
    if (
        typeof pending.generationId !== 'string' ||
        !/^[a-f0-9]{64}$/.test(pending.generationId) ||
        pending.generationId !== state.generationId
    ) {
        throw new Error('Identidade pendente inválida. Fontes anteriores e estado preservados.');
    }
    if (!isPending(pending) || typeof state.snapshotId !== 'string' || typeof state.fingerprint !== 'string') {
        throw new Error(
            `Estado de publicação pendente inválido para a geração ${pending.generationId}. Fontes anteriores e estado preservados.`,
        );
    }
}

function assertIdentity(
    intent: StoredIntent,
): asserts intent is StoredIntent & TransportIdentity & { displayTitle: string } {
    if (
        typeof intent.owner !== 'string' ||
        typeof intent.operationId !== 'string' ||
        typeof intent.artifactKey !== 'string' ||
        typeof intent.digest !== 'string' ||
        typeof intent.snapshotId !== 'string' ||
        typeof intent.generationId !== 'string' ||
        typeof intent.displayTitle !== 'string'
    )
        throw new Error('Identidade de upload pendente inválida.');
}

function operationalIntent(intent: StoredIntent): UploadIntent {
    assertIdentity(intent);
    const phases: ReadonlySet<unknown> = new Set<UploadPhase>([
        'creating',
        'processing',
        'processing_failed',
        'retiring_failed',
        'processing_timeout',
        'visibility_timeout',
        'ready',
        'title_pending',
        'content_pending',
        'confirmed',
    ]);
    if (
        !phases.has(intent.phase) ||
        (intent.uploadedAt !== undefined && typeof intent.uploadedAt !== 'number') ||
        (intent.firstMissingAt !== undefined &&
            (typeof intent.firstMissingAt !== 'number' || !Number.isFinite(intent.firstMissingAt)))
    ) {
        throw new Error('Fase de upload pendente inválida.');
    }
    // The complete serialized shape has now been checked at the journal boundary.
    return intent as UploadIntent;
}

function uploadedIntent(intent: StoredIntent | undefined): UploadIntent & { sourceId: string; uploadedAt: number } {
    if (!intent) throw new Error('Intenção de upload ausente.');
    const operational = operationalIntent(intent);
    if (!validId(operational.sourceId) || typeof operational.uploadedAt !== 'number') {
        throw new Error('IDs de upload inválidos, duplicados ou presentes no baseline.');
    }
    return { ...operational, sourceId: operational.sourceId, uploadedAt: operational.uploadedAt };
}

function previouslyMissing(intent: StoredIntent): boolean {
    return (
        intent.phase === 'visibility_timeout' ||
        ((intent.phase === 'processing' || intent.phase === 'processing_timeout') && intent.remoteStatus === null)
    );
}

function readUnresolved(value: unknown, owner: string): Record<string, StoredIntent> {
    if (value === undefined) return {};
    if (!isRecord(value)) throw new Error('Recibos de uploads ausentes inválidos.');
    return Object.fromEntries(
        Object.entries(value).map(([id, raw]) => {
            if (!isRecord(raw) || !validId(id) || raw.sourceId !== id) {
                throw new Error('Recibo de upload ausente inválido.');
            }
            const intent = uploadedIntent(raw as StoredIntent);
            if (intent.owner !== owner) throw new Error('Proprietário divergente em recibo de upload ausente.');
            return [id, intent];
        }),
    );
}

function missingDiagnostic(ids: string[]): string {
    return (
        `IDs pendentes ausentes da listagem: ${ids.join(', ')}. ` +
        'Não há prova de exclusão; recibos preservados. Confira o notebook/perfil e, após inspeção, ' +
        'autorize somente os IDs ausentes com --recover-missing <ids> e --repo ou --group.'
    );
}

interface MissingRecoveryOptions {
    task: Pick<PublicationTask, 'notebookId' | 'stateKey'>;
    state: PartialPublicationState;
    sources: NotebookSource[];
    client: NotebookClient;
    authorized?: ReadonlySet<string> | undefined;
    manifest?: PublicationManifest | undefined;
    signal?: AbortSignal | undefined;
    checkLocal?: (artifact: PublishArtifact) => void;
    requireAll?: boolean;
    log?: Logger;
    pollNow?: () => number;
}

/**
 * A missing list entry is not deletion evidence. Only an explicit, exact-ID recovery may
 * supersede the receipt, and even then it is retained separately until proven ownership.
 * No remote mutation occurs here.
 */
async function recoverMissingUploads({
    task,
    state,
    sources,
    client,
    authorized,
    manifest,
    signal,
    checkLocal,
    requireAll = false,
    log = () => {},
    pollNow = () => performance.now(),
}: MissingRecoveryOptions): Promise<NotebookSource[]> {
    const pending = state.pending;
    if (!pending) return sources;
    const missing = Object.entries(pending.intents).filter(
        (entry): entry is [string, StoredIntent & { sourceId: string }] =>
            validId(entry[1].sourceId) &&
            entry[1].phase !== 'retiring_failed' &&
            !sources.some(({ id }) => id === entry[1].sourceId),
    );
    if (!missing.length) return sources;
    const requested = missing.filter(([, intent]) => authorized?.has(intent.sourceId));
    if (!requested.length && !requireAll) return sources;
    if (Object.hasOwn(pending, 'cleanupIds')) {
        throw new Error('Limpeza já iniciada; recuperação de upload ausente não autorizada nesta fase.');
    }
    const owner = hashIdentity(task.stateKey).slice(0, 16);
    const protectedIds = new Set([
        ...pending.baselineSourceIds,
        ...(pending.adoptedSourceIds ?? []),
        ...Object.values(state.active).map(({ sourceId }) => sourceId),
    ]);
    const knownIds = new Set([
        ...protectedIds,
        ...pending.legacyOwnedIds,
        ...Object.values(pending.intents).flatMap(({ sourceId }) => (sourceId ? [sourceId] : [])),
    ]);
    const deadline = pollNow() + RECOVERY_BUDGET_MS + 30_000 * missing.length;
    const budget = (): number => {
        signal?.throwIfAborted();
        const remaining = Math.floor(deadline - pollNow());
        if (remaining < MIN_POLL_READ_MS) throw new Error('Orçamento de conferência de uploads ausentes esgotado.');
        return remaining;
    };
    sources = await client.list(task.notebookId, budget());
    const unresolved = readUnresolved(state.unresolvedUploads, owner);
    const normalizedTitle = (title: string): string => title.normalize('NFC').toLowerCase().replace(/\.md$/, '');
    type MissingReceipt = { key: string; intent: UploadIntent & { sourceId: string; uploadedAt: number } };
    const retired: MissingReceipt[] = [];
    const adopted: (MissingReceipt & { source: NotebookSource })[] = [];
    for (const [key, stored] of missing) {
        const id = stored.sourceId;
        if (sources.some((source) => source.id === id)) continue;
        if (!requireAll && !authorized?.has(id)) continue;
        const intent = uploadedIntent(stored);
        const artifact = manifest?.artifacts.find(({ artifactKey }) => artifactKey === key);
        if (
            intent.owner !== owner ||
            intent.artifactKey !== key ||
            intent.generationId !== pending.generationId ||
            intent.snapshotId !== state.snapshotId ||
            !/^[a-f0-9]{64}$/.test(intent.artifactKey) ||
            !/^[a-f0-9]{64}$/.test(intent.digest) ||
            !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(intent.operationId) ||
            !Number.isFinite(intent.uploadedAt) ||
            intent.uploadedAt < 0 ||
            protectedIds.has(id) ||
            Object.values(pending.intents).filter(({ sourceId }) => sourceId === id).length !== 1 ||
            (manifest &&
                (!artifact || artifact.digest !== intent.digest || artifact.displayTitle !== intent.displayTitle))
        ) {
            throw new Error(`Recibo insuficiente ou protegido para recuperação do ID ${id}.`);
        }
        if (artifact) checkLocal?.(artifact);
        // The ordinary publisher reconciles by marker before recovery. In the older-generation
        // path, an unfamiliar candidate must also be reconciled before authorizing a replacement.
        const candidates = sources.filter(
            (source) =>
                !knownIds.has(source.id) && normalizedTitle(source.title) === normalizedTitle(intent.displayTitle),
        );
        // A fresh ID with the exact old operation marker is safe to recover without an override.
        // Restrict discovery to the old receipt's title namespace and never adopt from title alone.
        const matches: NotebookSource[] = [];
        for (const candidate of candidates) {
            if (candidate.status !== 2) continue;
            if (identifiesTransport(await client.get(candidate.id, Math.min(30_000, budget())), intent)) {
                matches.push(candidate);
            }
        }
        const replacement = matches.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
        if (replacement) {
            knownIds.add(replacement.id);
            adopted.push({ key, intent, source: replacement });
            continue;
        }
        if (candidates.length) {
            throw new Error(
                `Fonte candidata sem identidade comprovada para ${intent.displayTitle}; ID ${id} preservado.`,
            );
        }
        if (!authorized?.has(id)) {
            if (requireAll) throw new Error(missingDiagnostic([id]));
            continue;
        }
        if ((await client.probe(id, Math.min(30_000, budget()))) !== 'unobservable') {
            throw new Error(`ID ${id} ainda possui metadados/conteúdo remoto; substituição bloqueada.`);
        }
        retired.push({ key, intent });
    }
    if (!retired.length && !adopted.length) return sources;
    // An observation can change during a direct probe. Check again before changing the journal.
    sources = await client.list(task.notebookId, budget());
    for (const { intent } of retired) {
        if (
            sources.some(
                (source) =>
                    source.id === intent.sourceId ||
                    (!knownIds.has(source.id) &&
                        normalizedTitle(source.title) === normalizedTitle(intent.displayTitle)),
            )
        ) {
            throw new Error(`ID ou candidato reapareceu para ${intent.displayTitle}; recibo preservado.`);
        }
    }
    for (const { intent, source } of adopted) {
        if (
            sources.some(({ id }) => id === intent.sourceId) ||
            sources.find(({ id }) => id === source.id)?.status !== 2
        ) {
            throw new Error(
                `Correspondência mudou durante a reconciliação de ${intent.displayTitle}; recibo preservado.`,
            );
        }
    }
    for (const { key, intent, source } of adopted) {
        unresolved[intent.sourceId] = { ...intent, phase: 'visibility_timeout' };
        pending.intents[key] = {
            ...intent,
            sourceId: source.id,
            phase: 'ready',
            remoteStatus: 2,
        };
        pending.adoptedSourceIds = [...new Set([...(pending.adoptedSourceIds ?? []), source.id])];
        pending.legacyOwnedIds = pending.legacyOwnedIds.filter((id) => id !== intent.sourceId);
        log(`ID de upload reconciliado por marcador: ${intent.sourceId} -> ${source.id}.`, 'INFO');
    }
    for (const { key, intent } of retired) {
        unresolved[intent.sourceId] = { ...intent, phase: 'visibility_timeout' };
        delete pending.intents[key];
        pending.legacyOwnedIds = pending.legacyOwnedIds.filter((id) => id !== intent.sourceId);
        log(
            `Recuperação autorizada de upload ausente: ${intent.displayTitle} (${intent.sourceId}); recibo preservado.`,
            'AVISO',
        );
    }
    state.unresolvedUploads = unresolved;
    return sources;
}

function legacyTitles(sourceName: string, receipt: string): RegExp {
    const prefix = escapeRegex(sourceName);
    return new RegExp(
        `^(?:${prefix}(?:\\.\\d+)?${receipt}(?:\\.md)?|` + `${prefix}-graph(?:-\\d+)?${receipt}(?:\\.txt)?)$`,
        'i',
    );
}

function legacyIds(sources: NotebookSource[], sourceName: string, owner: string): string[] {
    const owned = legacyTitles(sourceName, `--sync-${owner}-[a-f0-9]{32}`);
    return sources.filter((source) => owned.test(source.title)).map(({ id }) => id);
}

interface RetireFailedOptions {
    task: Pick<PublicationTask, 'notebookId' | 'stateKey'>;
    state: PartialPublicationState;
    manifest: PublicationManifest;
    sources: NotebookSource[];
    client: NotebookClient;
    save: StateWriter;
    signal?: AbortSignal | undefined;
    keepReceipts?: boolean;
    checkLocal?: (artifact: PublishArtifact) => void;
    log?: Logger;
}

/** A failed, never-active upload can be discarded using its durable creation receipt and fresh remote status. */
async function retireFailedUploads({
    task,
    state,
    manifest,
    sources,
    client,
    save,
    signal,
    keepReceipts = false,
    checkLocal,
    log = () => {},
}: RetireFailedOptions): Promise<{ sources: NotebookSource[]; removed: number }> {
    const pending = state.pending;
    if (!pending || Object.hasOwn(pending, 'cleanupIds')) return { sources, removed: 0 };
    const candidates = Object.entries(pending.intents).filter(([, intent]) => {
        if (intent.phase !== 'processing_failed' && intent.phase !== 'retiring_failed') return false;
        const source = sources.find(({ id }) => id === intent.sourceId);
        return source?.status === 3 || (!source && intent.phase === 'retiring_failed');
    });
    if (!candidates.length) return { sources, removed: 0 };
    if (
        state.notebookId !== task.notebookId ||
        state.generationId !== manifest.generation_id ||
        state.snapshotId !== manifest.snapshot_id ||
        pending.generationId !== manifest.generation_id
    ) {
        throw new Error('Geração divergente na recuperação de upload com falha.');
    }

    const owner = hashIdentity(task.stateKey).slice(0, 16);
    const protectedIds = new Set([
        ...pending.baselineSourceIds,
        ...(pending.adoptedSourceIds ?? []),
        ...Object.values(state.active).map(({ sourceId }) => sourceId),
    ]);
    const receipts = candidates.map(([key, stored]) => {
        const intent = uploadedIntent(stored);
        const artifact = manifest.artifacts.find(({ artifactKey }) => artifactKey === key);
        if (
            !artifact ||
            intent.owner !== owner ||
            intent.artifactKey !== key ||
            intent.digest !== artifact.digest ||
            intent.displayTitle !== artifact.displayTitle ||
            intent.generationId !== manifest.generation_id ||
            intent.snapshotId !== manifest.snapshot_id ||
            !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(intent.operationId) ||
            !Number.isFinite(intent.uploadedAt) ||
            intent.uploadedAt < 0 ||
            intent.remoteStatus !== 3 ||
            protectedIds.has(intent.sourceId) ||
            Object.values(pending.intents).filter(({ sourceId }) => sourceId === intent.sourceId).length !== 1
        ) {
            throw new Error(
                `Recibo insuficiente para descartar upload com falha: ${intent.displayTitle}. Fonte preservada.`,
            );
        }
        checkLocal?.(artifact);
        return { key, intent };
    });

    // Never act on a status captured before the preceding reconciliation or on the journal alone.
    signal?.throwIfAborted();
    sources = await client.list(task.notebookId);
    let removed = 0;
    const normalizedTitle = (title: string): string => title.normalize('NFC').toLowerCase().replace(/\.md$/, '');
    for (const { key, intent } of receipts) {
        signal?.throwIfAborted();
        const source = sources.find(({ id }) => id === intent.sourceId);
        if (source) {
            if (source.status !== 3) continue;
            if (normalizedTitle(source.title) !== normalizedTitle(intent.displayTitle)) {
                throw new Error(`Título divergente no upload com falha ${intent.sourceId}; fonte preservada.`);
            }
            // This ID was returned by creation/recovered with a marker, is not in the baseline,
            // is not active or adopted, and still has terminal document status. Its body may be unreadable.
            intent.phase = 'retiring_failed';
            pending.intents[key] = intent;
            await save(structuredClone(state));
            signal?.throwIfAborted();
            await client.delete(intent.sourceId);
            sources = await client.list(task.notebookId);
            if (sources.some(({ id }) => id === intent.sourceId)) {
                throw new Error(`Descarte do upload com falha ainda não confirmado: ${intent.displayTitle}.`);
            }
            removed++;
            log(`Upload com falha descartado por ID confirmado: ${intent.displayTitle} (${intent.sourceId}).`, 'INFO');
        } else if (intent.phase !== 'retiring_failed') {
            // Missing is not equivalent to failed or deleted: do not replay an indeterminate creation.
            continue;
        }
        pending.legacyOwnedIds = pending.legacyOwnedIds.filter((id) => id !== intent.sourceId);
        if (!keepReceipts) delete pending.intents[key];
        await save(structuredClone(state));
    }
    return { sources, removed };
}

export async function replacePendingGeneration({
    task,
    record,
    manifest,
    previous,
    client,
    save,
    signal,
    previousManifest,
    recoverMissingIds,
    log,
}: ReplacePendingOptions): Promise<{ verified: number; absent: number; removed?: number }> {
    validatePendingState(previous, task.notebookId);
    validateCodeCoverage(manifest);
    const retirementState = structuredClone(previous);
    const { pending } = retirementState;
    const hex64 = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
    if (Object.hasOwn(pending, 'cleanupIds')) throw new Error('Limpeza anterior exige o manifesto para retomada.');
    if (
        !hex64(manifest.generation_id) ||
        !hex64(manifest.snapshot_id) ||
        record.generationId !== manifest.generation_id ||
        record.snapshotId !== manifest.snapshot_id ||
        record.notebookId !== task.notebookId ||
        pending.generationId === manifest.generation_id
    ) {
        throw new Error('Identidade da geração substituta inválida.');
    }
    const owner = hashIdentity(task.stateKey).slice(0, 16);
    const unresolved = readUnresolved(previous.unresolvedUploads, owner);
    if (Object.keys(unresolved).length) retirementState.unresolvedUploads = unresolved;
    const ids = new Set<string>();
    for (const [key, intent] of Object.entries(pending.intents)) {
        if (!validId(intent.sourceId)) throw new Error('Criação indeterminada sem ID: manifesto anterior necessário.');
        if (
            !hex64(key) ||
            key !== intent.artifactKey ||
            intent.owner !== owner ||
            !hex64(intent.snapshotId) ||
            intent.snapshotId !== previous.snapshotId ||
            intent.generationId !== pending.generationId ||
            !hex64(intent.digest) ||
            typeof intent.operationId !== 'string' ||
            !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(intent.operationId) ||
            typeof intent.displayTitle !== 'string' ||
            !intent.displayTitle.trim() ||
            ids.has(intent.sourceId) ||
            (pending.baselineSourceIds.includes(intent.sourceId) &&
                !pending.adoptedSourceIds?.includes(intent.sourceId))
        ) {
            throw new Error('Identidade de upload pendente inválida para recuperação sem manifesto.');
        }
        assertIdentity(intent);
        ids.add(intent.sourceId);
    }
    signal?.throwIfAborted();
    let sources = await client.list(task.notebookId);
    let removed = 0;
    if (previousManifest) {
        validateCodeCoverage(previousManifest);
        if (
            previousManifest.generation_id !== previous.generationId ||
            previousManifest.snapshot_id !== previous.snapshotId ||
            Object.entries(pending.intents).some(
                ([key, intent]) =>
                    !previousManifest.artifacts.some(
                        (artifact) =>
                            artifact.artifactKey === key &&
                            artifact.digest === intent.digest &&
                            artifact.displayTitle === intent.displayTitle,
                    ),
            )
        ) {
            throw new Error('Manifesto anterior divergente na recuperação de upload com falha.');
        }
        const retired = await retireFailedUploads({
            task,
            state: retirementState,
            manifest: previousManifest,
            sources,
            client,
            save,
            signal,
            keepReceipts: true,
            ...(log ? { log } : {}),
        });
        sources = retired.sources;
        removed = retired.removed;
    }
    sources = await recoverMissingUploads({
        task,
        state: retirementState,
        sources,
        client,
        authorized: recoverMissingIds,
        manifest: previousManifest,
        signal,
        requireAll: true,
        ...(log ? { log } : {}),
    });
    const present = new Set(sources.map(({ id }) => id));
    const verified: string[] = [];
    for (const intent of Object.values(pending.intents)) {
        signal?.throwIfAborted();
        assertIdentity(intent);
        if (!validId(intent.sourceId)) throw new Error('ID de upload pendente inválido.');
        if (!present.has(intent.sourceId)) {
            if (intent.phase === 'retiring_failed') continue;
            throw new Error(missingDiagnostic([intent.sourceId]));
        }
        if (!identifiesTransport(await client.get(intent.sourceId), intent)) {
            throw new Error(`Marcador remoto divergente para o ID pendente ${intent.sourceId}.`);
        }
        verified.push(intent.sourceId);
    }
    signal?.throwIfAborted();
    // Keep the ownership journal across generations, including capacity-only retries.
    // These IDs are cleaned by publish() only after the replacement batch is confirmed.
    const legacyOwnedIds = [
        ...new Set([...pending.legacyOwnedIds, ...legacyIds(sources, task.sourceName, owner), ...verified]),
    ].filter((id) => !Object.hasOwn(retirementState.unresolvedUploads ?? {}, id) || verified.includes(id));
    await save({
        ...record,
        state_version: STATE_VERSION,
        status: 'PARCIAL',
        active: structuredClone(previous.active),
        ...(retirementState.unresolvedUploads ? { unresolvedUploads: retirementState.unresolvedUploads } : {}),
        pending: {
            generationId: manifest.generation_id,
            baselineSourceIds: sources.map(({ id }) => id),
            legacyOwnedIds,
            intents: {},
        },
    });
    return { verified: verified.length, absent: ids.size - verified.length, ...(removed ? { removed } : {}) };
}

async function recoverIntent(
    client: NotebookClient,
    sources: NotebookSource[],
    pending: PendingPublication,
    intent: UploadIntent,
    now: () => number,
): Promise<void> {
    const baseline = new Set(pending.baselineSourceIds);
    const title = intent.displayTitle.toLowerCase();
    const candidates = sources.filter(
        (source) => !baseline.has(source.id) && [title, title.slice(0, -3)].includes(source.title.toLowerCase()),
    );
    const matches: NotebookSource[] = [];
    for (const candidate of candidates) {
        if (identifiesTransport(await client.get(candidate.id), intent)) matches.push(candidate);
    }
    const recovered =
        matches.length === 1
            ? matches[0]
            : matches
                  .filter(({ status }) => status === 2)
                  .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))[0];
    if (!recovered)
        throw new Error(`Criação indeterminada de ${intent.displayTitle}: ${matches.length} correspondência(s).`);
    intent.sourceId = recovered.id;
    intent.uploadedAt = now();
    intent.phase = 'processing';
}

export async function publish({
    task,
    record,
    manifest,
    directory,
    staging,
    previous,
    client,
    save,
    transmit,
    signal,
    checkTitles,
    recoverMissingIds,
    now = Date.now,
    pollNow = () => performance.now(),
    wait = delay,
    log = () => {},
}: PublishOptions): Promise<PublicationResult> {
    try {
        validateCodeCoverage(manifest);
    } catch (error) {
        log(errorMessage(error));
        return { status: 'PARCIAL', uploaded: 0, removed: 0 };
    }
    const notebook = task.notebookId;
    const owner = hashIdentity(task.stateKey).slice(0, 16);
    const prior = isRecord(previous) && previous.state_version === STATE_VERSION ? previous : null;
    const active = readActive(prior?.active ?? {});
    const unresolved = readUnresolved(prior?.unresolvedUploads, owner);
    if (Object.keys(unresolved).length && prior?.notebookId !== notebook) {
        throw new Error('Notebook divergente dos recibos ausentes.');
    }
    const oldPending = prior?.pending;
    if (oldPending !== undefined && !isPending(oldPending)) throw new Error('Estado de publicação pendente inválido.');
    const state: PartialPublicationState = {
        ...record,
        state_version: STATE_VERSION,
        status: 'PARCIAL',
        active,
        ...(Object.keys(unresolved).length ? { unresolvedUploads: unresolved } : {}),
        pending: oldPending ? structuredClone(oldPending) : undefined,
    };
    const persist = () => save(structuredClone(state));
    let removed = 0;
    let uploaded = 0;
    try {
        let sources = await client.list(notebook);
        const list = async (readBudgetMs?: number) => {
            signal?.throwIfAborted();
            return client.list(notebook, readBudgetMs);
        };
        signal?.throwIfAborted();
        if (state.pending && state.pending.generationId !== manifest.generation_id) {
            throw new Error('A publicação pendente deve ser retomada antes de iniciar outra geração.');
        }
        const pending = (state.pending ??= {
            generationId: manifest.generation_id,
            baselineSourceIds: sources.map(({ id }) => id),
            legacyOwnedIds: legacyIds(sources, task.sourceName, owner),
            intents: {},
        });
        const intents = pending.intents;
        const priorMissingIds = new Set(
            Object.values(intents).flatMap((intent) =>
                previouslyMissing(intent) && validId(intent.sourceId) ? [intent.sourceId] : [],
            ),
        );
        checkTitles?.(manifest.artifacts);
        await persist();

        for (const [key, stored] of Object.entries(intents)) {
            signal?.throwIfAborted();
            const intent = operationalIntent(stored);
            const artifact = manifest.artifacts.find(({ artifactKey }) => artifactKey === key);
            if (
                !artifact ||
                intent.owner !== owner ||
                intent.artifactKey !== key ||
                intent.snapshotId !== manifest.snapshot_id ||
                intent.generationId !== manifest.generation_id ||
                intent.digest !== artifact.digest
            ) {
                throw new Error('Identidade de upload pendente divergente do manifesto atual.');
            }
            if (intent.sourceId) continue;
            await recoverIntent(client, sources, pending, intent, now);
            await persist();
        }
        const checkLocal = (artifact: PublishArtifact): void => {
            const filename = path.join(directory, artifact.localPath);
            if (!fs.lstatSync(filename).isFile() || sha256(fs.readFileSync(filename)) !== artifact.digest) {
                throw new Error(`Digest local divergente: ${artifact.displayTitle}.`);
            }
        };
        const retired = await retireFailedUploads({
            task,
            state,
            manifest,
            sources,
            client,
            save,
            signal,
            checkLocal,
            log,
        });
        sources = retired.sources;
        removed += retired.removed;
        const reconciled = await reconcileOwnedSources({
            owner,
            sourceName: task.sourceName,
            manifest,
            sources,
            active: state.active,
            pending,
            unresolvedUploads: state.unresolvedUploads,
            client,
            now,
            signal,
        });
        // Keep displaced, unobservable receipts even when another ID proves the same artifact.
        for (const [key, old] of Object.entries(intents)) {
            if (
                validId(old.sourceId) &&
                reconciled.intents[key]?.sourceId !== old.sourceId &&
                !sources.some(({ id }) => id === old.sourceId) &&
                !pending.baselineSourceIds.includes(old.sourceId) &&
                !Object.values(state.active).some(({ sourceId }) => sourceId === old.sourceId)
            ) {
                (state.unresolvedUploads ??= {})[old.sourceId] = {
                    ...uploadedIntent(old),
                    phase: 'visibility_timeout',
                };
            }
        }
        Object.assign(intents, reconciled.intents);
        pending.adoptedSourceIds = reconciled.adoptedSourceIds;
        pending.legacyOwnedIds = [...new Set([...pending.legacyOwnedIds, ...reconciled.ownedSourceIds])].filter(
            (id) => !Object.hasOwn(state.unresolvedUploads ?? {}, id) || reconciled.verifiedReadyIds.has(id),
        );
        await persist();
        if (reconciled.reused)
            log(`${reconciled.reused} fonte(s) existente(s) reutilizada(s) por identidade comprovada.`);
        const unprovenTitle = legacyTitles(task.sourceName, '');
        const manual = sources.filter(
            ({ id, title }) =>
                !pending.legacyOwnedIds.includes(id) &&
                !Object.values(state.active).some(({ sourceId }) => sourceId === id) &&
                !Object.values(intents).some(({ sourceId }) => sourceId === id) &&
                (manifest.artifacts.some(({ displayTitle }) => displayTitle.toLowerCase() === title.toLowerCase()) ||
                    unprovenTitle.test(title) ||
                    (isRecord(previous) && isIdList(previous.legacyIds) && previous.legacyIds.includes(id))),
        );
        if (manual.length) log(`${manual.length} fonte(s) sem propriedade comprovada preservada(s).`);
        sources = await recoverMissingUploads({
            task,
            state,
            sources,
            client,
            authorized: recoverMissingIds,
            manifest,
            signal,
            checkLocal,
            log,
            pollNow,
        });
        await persist();
        // Do not start additional effects in a batch already known to have an unobservable receipt.
        const stale = Object.values(intents).filter(
            (intent) =>
                validId(intent.sourceId) &&
                priorMissingIds.has(intent.sourceId) &&
                !sources.some(({ id }) => id === intent.sourceId),
        );
        if (stale.length) {
            sources = await list(30_000);
            const stillMissing = stale.filter((intent) => !sources.some(({ id }) => id === intent.sourceId));
            if (stillMissing.length) {
                for (const intent of stillMissing) {
                    intent.phase = 'visibility_timeout';
                    intent.firstMissingAt ??= now();
                }
                const missingIds = stillMissing.flatMap(({ sourceId }) => (sourceId ? [sourceId] : []));
                throw new Error(missingDiagnostic(missingIds));
            }
        }
        const pendingUploads = manifest.artifacts.filter(({ artifactKey }) => !Object.hasOwn(intents, artifactKey));
        log(
            `Publicação geração=${manifest.generation_id}: fontes listadas=${sources.length}; ` +
                `intents retomadas=${Object.keys(intents).length}; uploads novos=${pendingUploads.length}.`,
            'INFO',
        );
        let peak = sources.length + pendingUploads.length;
        if (
            pendingUploads.length &&
            peak > task.notebookSourceLimit &&
            peak - reconciled.redundantSources.length <= task.notebookSourceLimit
        ) {
            // These copies are redundant before the new generation exists: keep and recheck a ready survivor.
            // The IDs, including every survivor, were durably recorded above before deleting anything.
            for (const { duplicate, survivor } of reconciled.redundantSources) {
                sources = await list();
                if (!sources.some(({ id }) => id === duplicate.source.id)) continue;
                if (
                    sources.find(({ id }) => id === survivor.source.id)?.status !== 2 ||
                    sources.find(({ id }) => id === duplicate.source.id)?.status !== 2 ||
                    !identifiesTransport(await client.get(survivor.source.id), survivor.identity) ||
                    !identifiesTransport(await client.get(duplicate.source.id), duplicate.identity)
                ) {
                    throw new Error('Redundância não confirmada; cópias preservadas antes de iniciar novos uploads.');
                }
                signal?.throwIfAborted();
                await client.delete(duplicate.source.id);
                sources = await list();
                if (sources.some(({ id }) => id === duplicate.source.id)) {
                    throw new Error(`Remoção da cópia redundante pendente para o ID ${duplicate.source.id}.`);
                }
                removed++;
                await persist();
                log(`Cópia redundante removida; fonte pronta preservada: ${survivor.source.id}.`);
            }
            peak = sources.length + pendingUploads.length;
        }
        if (pendingUploads.length && peak > task.notebookSourceLimit) {
            throw new Error(
                `Capacidade insuficiente: atuais=${sources.length}, pico=${peak}, limite=${task.notebookSourceLimit}.`,
            );
        }
        for (const artifact of pendingUploads) checkLocal(artifact);
        const results = await Promise.allSettled(
            pendingUploads.map((artifact) =>
                transmit(async () => {
                    for (let attempt = 0; attempt <= task.uploadRetries; attempt++) {
                        signal?.throwIfAborted();
                        const { artifactKey, displayTitle, digest, localPath } = artifact;
                        const intent: UploadIntent = {
                            owner,
                            operationId: randomUUID(),
                            artifactKey,
                            displayTitle,
                            digest,
                            snapshotId: manifest.snapshot_id,
                            generationId: manifest.generation_id,
                            phase: 'creating',
                        };
                        const file = path.join(staging, displayTitle);
                        const payload = fs.readFileSync(path.join(directory, localPath));
                        if (sha256(payload) !== digest) throw new Error(`Digest local divergente: ${displayTitle}.`);
                        fs.writeFileSync(
                            file,
                            Buffer.concat([Buffer.from(transportMarker(intent) + '\n\n'), payload]),
                            { mode: 0o600 },
                        );
                        intents[artifactKey] = intent;
                        await persist();
                        const uploadStart = pollNow();
                        const sourceId = await client.add(notebook, file);
                        if (sourceId !== null) {
                            intent.sourceId = sourceId;
                            intent.uploadedAt = now();
                            intent.phase = 'processing';
                            await persist();
                            const duration = Math.round(pollNow() - uploadStart);
                            log(`Upload recebeu ID: ${displayTitle} (${sourceId}); duração=${duration}ms.`, 'INFO');
                            return;
                        }
                        // Only a launcher failure before spawning proves that creation never ran.
                        delete intents[artifactKey];
                        await persist();
                        if (attempt < task.uploadRetries) await wait(task.uploadRetryDelayMs, undefined, { signal });
                    }
                    throw new Error(`Falha ao iniciar upload de ${artifact.displayTitle}.`);
                }),
            ),
        );
        const uploadError = results.find((result) => result.status === 'rejected');
        if (uploadError?.status === 'rejected') throw uploadError.reason;

        const batch = manifest.artifacts.map(({ artifactKey }) => {
            const intent = uploadedIntent(intents[artifactKey]);
            intents[artifactKey] = intent;
            return intent;
        });
        const ids = new Set(batch.map(({ sourceId }) => sourceId));
        if (
            ids.size !== batch.length ||
            [...ids].some(
                (id) =>
                    !validId(id) || (pending.baselineSourceIds.includes(id) && !pending.adoptedSourceIds?.includes(id)),
            )
        ) {
            throw new Error('IDs de upload inválidos, duplicados ou presentes no baseline.');
        }
        // A recovered upload keeps its original receipt timestamp, not its expired polling deadline.
        const until = pollNow() + READY_TIMEOUT_MS;
        let interval = POLL_INITIAL_MS;
        let lastStatuses = '';
        let lastProgress = -Infinity;
        const visibilityDeadlines = new Map<string, number>();
        let readDeadlineReached = false;
        const needsReadinessRefresh =
            pendingUploads.length > 0 ||
            batch.some(({ sourceId }) => sources.find(({ id }) => id === sourceId)?.status !== 2);
        if (needsReadinessRefresh) {
            sources = await list(Math.max(0, Math.floor(until - pollNow())));
        }
        for (;;) {
            const byId = new Map(sources.map((source) => [source.id, source]));
            let changed = false;
            const observedAt = pollNow();
            for (const intent of batch) {
                if (byId.has(intent.sourceId)) {
                    visibilityDeadlines.delete(intent.sourceId);
                    priorMissingIds.delete(intent.sourceId);
                } else if (!visibilityDeadlines.has(intent.sourceId)) {
                    visibilityDeadlines.set(
                        intent.sourceId,
                        priorMissingIds.has(intent.sourceId) ? observedAt : observedAt + VISIBILITY_TIMEOUT_MS,
                    );
                }
                if (byId.has(intent.sourceId)) {
                    if (intent.firstMissingAt !== undefined) {
                        delete intent.firstMissingAt;
                        changed = true;
                    }
                } else if (intent.firstMissingAt === undefined) {
                    intent.firstMissingAt = now();
                    changed = true;
                }
                const status = byId.get(intent.sourceId)?.status ?? null;
                const phase = status === 3 ? 'processing_failed' : status === 2 ? 'ready' : 'processing';
                if (intent.remoteStatus === status && intent.phase === phase) continue;
                intent.remoteStatus = status;
                intent.phase = phase;
                changed = true;
            }
            if (changed) await persist();
            const waiting = batch.filter((intent) => byId.get(intent.sourceId)?.status !== 2);
            if (!waiting.length) break;
            const failed = waiting.filter((intent) => byId.get(intent.sourceId)?.status === 3);
            if (failed.length) {
                const details = failed.map(({ displayTitle, sourceId }) => `${displayTitle} (${sourceId})`).join(', ');
                throw new Error(
                    `Falha de indexação no NotebookLM (status 3): ${details}. Recibos preservados para recuperação.`,
                );
            }
            // A present source without a status is different from an ID missing from this notebook.
            const statuses = JSON.stringify(
                batch.map(({ sourceId }) => {
                    const source = byId.get(sourceId);
                    return source ? [source.status ?? null] : null;
                }),
            );
            const progress = statuses !== lastStatuses;
            interval = progress ? POLL_INITIAL_MS : Math.min(POLL_MAX_MS, interval * 2);
            lastStatuses = statuses;
            const tick = pollNow();
            const deadline = Math.min(until, ...visibilityDeadlines.values());
            const remaining = deadline - tick;
            if (progress || tick - lastProgress >= 60_000) {
                const seconds = Math.max(0, Math.ceil(remaining / 1000));
                const ready = batch.length - waiting.length;
                let processing = 0;
                let preparing = 0;
                let missing = 0;
                let unknown = 0;
                for (const { sourceId } of waiting) {
                    const source = byId.get(sourceId);
                    if (!source) missing++;
                    else if (source.status === 1) processing++;
                    else if (source.status === 5) preparing++;
                    else unknown++;
                }
                log(
                    `Indexação: ${ready}/${batch.length} fonte(s) pronta(s); prazo restante=${seconds}s; ` +
                        `processando=${processing}; preparando=${preparing}; ` +
                        `ausentes=${missing}; status desconhecido=${unknown}; ` +
                        `fontes listadas=${sources.length}; fase=${deadline < until ? 'visibilidade' : 'prontidão'}.`,
                    'INFO',
                );
                lastProgress = tick;
            }
            if (remaining <= 0 || readDeadlineReached) {
                const absent = waiting.filter(({ sourceId }) => !byId.has(sourceId));
                for (const intent of waiting) {
                    if (!byId.has(intent.sourceId)) intent.phase = 'visibility_timeout';
                    else if (deadline === until) intent.phase = 'processing_timeout';
                }
                if (absent.length) log(missingDiagnostic(absent.map(({ sourceId }) => sourceId)), 'AVISO');
                const details = waiting
                    .map(({ displayTitle, sourceId, remoteStatus, firstMissingAt }) => {
                        const status = !byId.has(sourceId)
                            ? 'ausente'
                            : typeof remoteStatus === 'number'
                              ? remoteStatus
                              : 'indisponível';
                        const age =
                            firstMissingAt === undefined
                                ? ''
                                : `, ausência observada há ${Math.max(0, now() - firstMissingAt)}ms`;
                        return `${displayTitle} (id=${sourceId}, status=${status}${age})`;
                    })
                    .join(', ');
                throw new Error(`Tempo de indexação esgotado ou ID/status ainda indisponível: ${details}.`);
            }
            // Do not start a Python/RPC read when the remaining time cannot accommodate a useful attempt.
            const pause = remaining <= interval + MIN_POLL_READ_MS ? remaining : interval;
            await wait(pause, undefined, { signal });
            const readBudget = Math.floor(deadline - pollNow());
            if (readBudget < MIN_POLL_READ_MS) {
                readDeadlineReached = true;
                continue;
            }
            try {
                sources = await list(readBudget);
            } catch (error) {
                // Preserve the last valid observation when the polling budget itself expires.
                if (!(error instanceof NotebookReadTimeoutError) || deadline - pollNow() >= MIN_POLL_READ_MS)
                    throw error;
                log(`Leitura final da indexação interrompida: ${errorMessage(error)}`, 'AVISO');
                readDeadlineReached = true;
            }
        }
        let verifyTitles = false;
        for (const intent of batch) {
            intent.phase = 'ready';
            if (sources.find(({ id }) => id === intent.sourceId)?.title !== intent.displayTitle) {
                signal?.throwIfAborted();
                intent.phase = 'title_pending';
                await persist();
                if (!(await client.rename(notebook, intent.sourceId, intent.displayTitle))) {
                    throw new Error(`Renomeação pendente: ${intent.displayTitle}.`);
                }
                verifyTitles = true;
            }
        }
        if (verifyTitles) sources = await list();
        for (const intent of batch) {
            signal?.throwIfAborted();
            const source = sources.find(({ id }) => id === intent.sourceId);
            if (source?.title !== intent.displayTitle || source?.status !== 2) {
                throw new Error(`Título ou prontidão divergente por ID: ${intent.displayTitle}.`);
            }
            intent.phase = 'content_pending';
            await persist();
            const alreadyVerified =
                !needsReadinessRefresh &&
                !verifyTitles &&
                removed === 0 &&
                reconciled.verifiedReadyIds.has(intent.sourceId);
            if (!alreadyVerified && !identifiesTransport(await client.get(intent.sourceId), intent)) {
                throw new Error(`Marcador remoto divergente: ${intent.displayTitle}.`);
            }
            intent.phase = 'confirmed';
        }
        uploaded = batch.filter(({ sourceId }) => !pending.adoptedSourceIds?.includes(sourceId)).length;
        pending.cleanupIds = [
            ...new Set([
                ...(pending.cleanupIds ?? []),
                ...Object.values(state.active).map(({ sourceId }) => sourceId),
                ...pending.legacyOwnedIds,
            ]),
        ].filter((id) => validId(id) && !ids.has(id));
        await persist();
        for (const id of [...pending.cleanupIds]) {
            signal?.throwIfAborted();
            if (sources.some((source) => source.id === id)) {
                if (Object.hasOwn(state.unresolvedUploads ?? {}, id)) {
                    const receipt = state.unresolvedUploads?.[id];
                    if (!receipt || !reconciled.verifiedReadyIds.has(id)) {
                        throw new Error(`Upload ausente reapareceu sem prova atual de propriedade: ${id}.`);
                    }
                    assertIdentity(receipt);
                    sources = await list();
                    const source = sources.find((item) => item.id === id);
                    if (!source) {
                        pending.cleanupIds = pending.cleanupIds.filter((remaining) => remaining !== id);
                        await persist();
                        continue;
                    }
                    if (source.status !== 2 || !identifiesTransport(await client.get(id), receipt)) {
                        throw new Error(`Identidade ou prontidão divergente antes da limpeza do ID ${id}.`);
                    }
                    signal?.throwIfAborted();
                }
                await client.delete(id);
                sources = await list();
                if (sources.some((source) => source.id === id)) throw new Error(`Limpeza pendente para o ID ${id}.`);
                removed++;
                if (state.unresolvedUploads) delete state.unresolvedUploads[id];
            }
            pending.cleanupIds = pending.cleanupIds.filter((remaining) => remaining !== id);
            await persist();
        }
        signal?.throwIfAborted();
        const active = Object.fromEntries(batch.map((intent) => [intent.artifactKey, intent]));
        if (state.unresolvedUploads) {
            for (const { sourceId } of batch) delete state.unresolvedUploads[sourceId];
            const count = Object.keys(state.unresolvedUploads).length;
            if (count)
                log(`Geração confirmada; ${count} recibo(s) ausente(s) preservado(s) para reconciliação.`, 'AVISO');
            else delete state.unresolvedUploads;
        }
        await save({ ...state, active, pending: undefined, status: 'OK' });
        return { status: 'OK', uploaded, removed };
    } catch (error) {
        await persist();
        log(error instanceof SyntaxError ? 'Resposta JSON inválida do NotebookLM.' : errorMessage(error));
        return { status: 'PARCIAL', uploaded, removed };
    }
}
