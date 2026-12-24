import { createHash } from 'node:crypto';

export function hashIdentity(value: unknown): string {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new Error('Identity must be JSON serializable.');
    return createHash('sha256').update(serialized).digest('hex');
}

export function sha256(value: string | Uint8Array): string {
    return createHash('sha256').update(value).digest('hex');
}
