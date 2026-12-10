import fs from 'node:fs';
import path from 'node:path';
import type { IntegrationProjectFacts } from '../../domain/integration.ts';
import { hashIdentity } from '../../shared/identity.ts';
import { isRecord } from '../../shared/validation.ts';
import { writeJsonAtomic } from '../runtime/runtime.ts';

/** Canonical artifact territories contain generations only; disposable caches live separately. */
export function integrationCachePath(territory: string): string {
    return path.join(path.dirname(path.dirname(territory)), '.integration-cache', `${path.basename(territory)}.json`);
}

export function readIntegrationCache(territory: string, generation: string, projectKey: string): unknown {
    try {
        const file = integrationCachePath(territory);
        if (!fs.lstatSync(path.dirname(file)).isDirectory()) return null;
        if (!fs.lstatSync(file).isFile()) return null;
        const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (
            !isRecord(raw) ||
            raw.schemaVersion !== 1 ||
            raw.generation !== generation ||
            raw.digest !== hashIdentity(raw.data)
        )
            return null;
        return isRecord(raw.data) && raw.data.projectKey === projectKey ? raw.data : null;
    } catch {
        // Cache is disposable; malformed or stale data must be extracted again.
        return null;
    }
}

export function writeIntegrationCache(territory: string, generation: string, data: IntegrationProjectFacts): void {
    const file = integrationCachePath(territory);
    const directory = path.dirname(file);
    fs.mkdirSync(directory, { recursive: true });
    if (!fs.lstatSync(directory).isDirectory()) throw new Error('Diretório do cache de integrações inválido.');
    writeJsonAtomic(file, {
        schemaVersion: 1,
        generation,
        digest: hashIdentity(data),
        data,
    });
}
