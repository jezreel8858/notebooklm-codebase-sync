import fs from 'node:fs';
import path from 'node:path';
import type { StateRepository } from '../../domain/state-repository.ts';
import { createKeyedMutex } from '../../shared/concurrency.ts';
import { errorMessage, isRecord } from '../../shared/validation.ts';
import { writeJsonAtomic } from '../runtime/runtime.ts';

export function createStateRepository(file: string): StateRepository {
    let records: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    const mutex = createKeyedMutex();
    return {
        load() {
            try {
                if (!fs.existsSync(file)) return;
                const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
                if (!isRecord(parsed)) throw new Error('estado invalido');
                records = parsed;
            } catch (error) {
                throw new Error(
                    `Falha ao ler o estado de publicação: ${error instanceof SyntaxError ? 'JSON inválido' : errorMessage(error)}`,
                    { cause: error },
                );
            }
        },
        get: (key) => records[key],
        entries: () => Object.entries(records),
        async save(key, state) {
            await mutex('state-file', async () => {
                const updated = { ...records, [key]: state };
                fs.mkdirSync(path.dirname(file), { recursive: true });
                writeJsonAtomic(file, updated);
                records = updated;
            });
        },
    };
}
