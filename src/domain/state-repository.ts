import type { PublicationState } from './publication.ts';

/** Existing journals are untrusted until their publication boundary validates them. */
export interface StateRepository {
    load(): void;
    get(key: string): unknown;
    entries(): Array<[string, unknown]>;
    save(key: string, state: PublicationState): Promise<void>;
}
