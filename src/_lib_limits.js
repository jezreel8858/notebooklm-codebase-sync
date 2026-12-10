'use strict';

const fs = require('fs');
const { createHash } = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');

// Limites oficiais do Gemini Notebook: 200 MB (decimal) e 500.000 palavras
const HARD_MAX_BYTES = 200_000_000;
const HARD_MAX_WORDS = 500_000;

// Padroes seguros abaixo do teto oficial
const DEFAULT_SAFE_MAX_BYTES = 190_000_000;
const DEFAULT_SAFE_MAX_WORDS = 490_000;

function clampPositive(value, fallback, hardMax) {
    const n = Number(value);
    const chosen = Number.isFinite(n) && n > 0 ? Math.max(1, Math.floor(n)) : fallback;
    return Math.min(chosen, hardMax);
}

function getSafeLimits(overrides = {}) {
    return {
        maxBytes: clampPositive(
            overrides.maxBytes ?? process.env.SAFE_MAX_BYTES,
            DEFAULT_SAFE_MAX_BYTES,
            HARD_MAX_BYTES
        ),
        maxWords: clampPositive(
            overrides.maxWords ?? process.env.SAFE_MAX_WORDS,
            DEFAULT_SAFE_MAX_WORDS,
            HARD_MAX_WORDS
        ),
    };
}

/**
 * Conta palavras de forma conservadora para codigo-fonte e JSON compacto.
 * Retorna o maximo entre tokens separados por whitespace e blocos alfanumericos.
 */
function countWordChunk(text, state) {
    let { wsWords, inWsWord, idWords, inIdWord } = state;

    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        const isSpace =
            c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12 || c === 160;

        if (isSpace) {
            inWsWord = false;
        } else if (!inWsWord) {
            inWsWord = true;
            wsWords++;
        }

        const isAlphaNum =
            (c >= 48 && c <= 57) ||   // 0-9
            (c >= 65 && c <= 90) ||   // A-Z
            (c >= 97 && c <= 122) ||  // a-z
            c === 95 ||               // _
            c >= 128;                 // Unicode / acentos

        if (!isAlphaNum) {
            inIdWord = false;
        } else if (!inIdWord) {
            inIdWord = true;
            idWords++;
        }
    }

    Object.assign(state, { wsWords, inWsWord, idWords, inIdWord });
    return Math.max(wsWords, idWords);
}

function newWordCounter() {
    return { wsWords: 0, inWsWord: false, idWords: 0, inIdWord: false };
}

function countWords(text) {
    return countWordChunk(text || '', newWordCounter());
}

function takeTextPrefix(text, maxBytes, maxWords) {
    const maximumLength = Math.min(text.length, maxBytes);
    const fits = (end) => {
        const prefix = text.slice(0, end);
        return Buffer.byteLength(prefix, 'utf8') <= maxBytes && countWords(prefix) <= maxWords;
    };
    let low = 0;
    let high = Math.min(64, maximumLength);
    while (high < maximumLength && fits(high)) {
        low = high;
        high = Math.min(high * 2, maximumLength);
    }
    while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (fits(middle)) low = middle;
        else high = middle - 1;
    }
    if (low > 0 && /[\uDC00-\uDFFF]/.test(text[low] || '')) low--;
    if (!low) throw new Error('Os limites da parte não comportam um caractere e os cabeçalhos.');
    return text.slice(0, low);
}

function formatMB(bytes) {
    return (bytes / (1024 * 1024)).toFixed(2);
}

/**
 * Gatekeeper pre-upload: garante que o arquivo respeita os limites reais do NotebookLM.
 */
async function validateFileForNotebookLM(filePath, { maxBytes = HARD_MAX_BYTES, maxWords = HARD_MAX_WORDS, checksum = false } = {}) {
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
        hash?.update(chunk);
        words = countWordChunk(decoder.write(chunk), counter);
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

module.exports = {
    HARD_MAX_BYTES,
    HARD_MAX_WORDS,
    SAFE_MAX_BYTES: DEFAULT_SAFE_MAX_BYTES,
    SAFE_MAX_WORDS: DEFAULT_SAFE_MAX_WORDS,
    getSafeLimits,
    newWordCounter,
    countWordChunk,
    countWords,
    takeTextPrefix,
    formatMB,
    validateFileForNotebookLM,
};
