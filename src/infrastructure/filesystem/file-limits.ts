import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { HARD_MAX_BYTES, HARD_MAX_WORDS, countWordChunk, newWordCounter, formatMB } from '../../domain/limits.ts';

export interface FileValidation {
    ok: boolean;
    bytes: number;
    words: number | null;
    reason: string | null;
    checksum?: string | undefined;
}

/**
 * Gatekeeper pre-upload: garante que o arquivo respeita os limites reais do NotebookLM.
 */
export async function validateFileForNotebookLM(
    filePath: string,
    {
        maxBytes = HARD_MAX_BYTES,
        maxWords = HARD_MAX_WORDS,
        checksum = false,
    }: { maxBytes?: number; maxWords?: number; checksum?: boolean } = {},
): Promise<FileValidation> {
    const stat = await fs.promises.lstat(filePath);
    if (!stat.isFile()) return { ok: false, bytes: 0, words: null, reason: 'Esperado um arquivo regular' };
    const bytes = stat.size;
    const effectiveMaxBytes = Math.min(maxBytes, HARD_MAX_BYTES);
    const effectiveMaxWords = Math.min(maxWords, HARD_MAX_WORDS);

    if (bytes === 0) {
        return { ok: false, bytes, words: 0, reason: 'Arquivo vazio (0 bytes)' };
    }
    if (bytes > effectiveMaxBytes) {
        return {
            ok: false,
            bytes,
            words: null,
            reason: `Excede limite de tamanho (${formatMB(bytes)} MB > ${formatMB(effectiveMaxBytes)} MB)`,
        };
    }

    const hash = checksum ? createHash('sha256') : null;
    const decoder = new StringDecoder('utf8');
    const counter = newWordCounter();
    let words = 0;
    for await (const chunk of fs.createReadStream(filePath)) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        hash?.update(bytes);
        words = countWordChunk(decoder.write(bytes), counter);
        if (words > effectiveMaxWords) break;
    }
    if (words <= effectiveMaxWords) words = countWordChunk(decoder.end(), counter);

    if (words > effectiveMaxWords) {
        return {
            ok: false,
            bytes,
            words,
            reason: `Excede limite de palavras (${words.toLocaleString('pt-BR')} > ${effectiveMaxWords.toLocaleString('pt-BR')})`,
        };
    }

    return { ok: true, bytes, words, reason: null, checksum: hash?.digest('hex') };
}
