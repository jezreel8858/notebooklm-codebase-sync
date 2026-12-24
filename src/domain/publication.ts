import type { TransportIdentity } from './artifact.ts';

export const STATE_VERSION = 2;

/** A list failed because its read deadline expired, not because a source was proven absent. */
export class NotebookReadTimeoutError extends Error {}
export const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,255}$/i.test(id);

/** Accept explicit notebook IDs and CLI aliases, including spaces, but never options or unresolved placeholders. */
export function validNotebookTarget(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        value.length > 0 &&
        value === value.trim() &&
        !value.startsWith('-') &&
        !value.includes('${') &&
        !/[\x00-\x1f\x7f]/.test(value)
    );
}

export type UploadPhase =
    | 'creating'
    | 'processing'
    | 'processing_failed'
    | 'retiring_failed'
    | 'processing_timeout'
    | 'visibility_timeout'
    | 'ready'
    | 'title_pending'
    | 'content_pending'
    | 'confirmed';

/** Data restored from the journal must be checked before it becomes an upload intent. */
export interface StoredIntent {
    owner?: unknown;
    operationId?: unknown;
    artifactKey?: unknown;
    displayTitle?: unknown;
    digest?: unknown;
    snapshotId?: unknown;
    generationId?: unknown;
    phase?: unknown;
    sourceId?: string;
    uploadedAt?: unknown;
    remoteStatus?: unknown;
    firstMissingAt?: unknown;
}

export interface UploadIntent extends TransportIdentity {
    displayTitle: string;
    phase: UploadPhase;
    sourceId?: string;
    uploadedAt?: number;
    remoteStatus?: unknown;
    firstMissingAt?: number;
}

/** Older journals can retain only an ID for an already managed source. */
export interface ActiveSource extends StoredIntent {
    sourceId: string;
}

export interface PendingPublication {
    generationId: string;
    baselineSourceIds: string[];
    legacyOwnedIds: string[];
    intents: Record<string, StoredIntent>;
    /** IDs reused after checking their remote transport identity; permits verified baseline adoption. */
    adoptedSourceIds?: string[];
    cleanupIds?: string[];
}

export interface PublicationRecord {
    manifestSha256?: string;
    generationId: string;
    snapshotId: string;
    notebookId: string;
    fingerprint: string;
    commit?: string | null | undefined;
    branch?: string | undefined;
    profile?: string | undefined;
}

interface PublicationStateBase extends PublicationRecord {
    state_version: typeof STATE_VERSION;
    active: Record<string, ActiveSource>;
    /** Receipts of explicitly superseded uploads still unobservable remotely; never deletion authority alone. */
    unresolvedUploads?: Record<string, StoredIntent> | undefined;
}

export interface PartialPublicationState extends PublicationStateBase {
    status: 'PARCIAL';
    pending?: PendingPublication | undefined;
}

export interface PublishedState extends PublicationStateBase {
    status: 'OK';
    pending?: undefined;
}

export type PublicationState = PartialPublicationState | PublishedState;
export type PendingPublicationState = PartialPublicationState & { pending: PendingPublication };

export interface PublicationResult {
    status: 'OK' | 'PARCIAL';
    uploaded: number;
    removed: number;
}

export interface NotebookSource {
    id: string;
    title: string;
    /** Provider states are intentionally checked at runtime, including unknown values. */
    status?: unknown;
}
