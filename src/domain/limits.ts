export interface WordCounter {
    wsWords: number;
    inWsWord: boolean;
    idWords: number;
    inIdWord: boolean;
}

// Limites oficiais do Gemini Notebook: 200 MB (decimal) e 500.000 palavras
const HARD_MAX_BYTES = 200_000_000;
const HARD_MAX_WORDS = 500_000;

// Padroes seguros abaixo do teto oficial
const DEFAULT_SAFE_MAX_BYTES = 190_000_000;
const DEFAULT_SAFE_MAX_WORDS = 490_000;

function clampPositive(value: unknown, fallback: number, hardMax: number): number {
    const n = Number(value);
    const chosen = Number.isFinite(n) && n > 0 ? Math.max(1, Math.floor(n)) : fallback;
    return Math.min(chosen, hardMax);
}

function getSafeLimits(overrides: { maxBytes?: unknown; maxWords?: unknown } = {}) {
    return {
        maxBytes: clampPositive(
            overrides.maxBytes ?? process.env.SAFE_MAX_BYTES,
            DEFAULT_SAFE_MAX_BYTES,
            HARD_MAX_BYTES,
        ),
        maxWords: clampPositive(
            overrides.maxWords ?? process.env.SAFE_MAX_WORDS,
            DEFAULT_SAFE_MAX_WORDS,
            HARD_MAX_WORDS,
        ),
    };
}

/**
 * Conta palavras de forma conservadora para codigo-fonte e JSON compacto.
 * Retorna o maximo entre tokens separados por whitespace e blocos alfanumericos.
 */
function countWordChunk(text: string, state: WordCounter): number {
    let { wsWords, inWsWord, idWords, inIdWord } = state;

    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        const isSpace = c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12 || c === 160;

        if (isSpace) {
            inWsWord = false;
        } else if (!inWsWord) {
            inWsWord = true;
            wsWords++;
        }

        const isAlphaNum =
            (c >= 48 && c <= 57) || // 0-9
            (c >= 65 && c <= 90) || // A-Z
            (c >= 97 && c <= 122) || // a-z
            c === 95 || // _
            c >= 128; // Unicode / acentos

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

function newWordCounter(): WordCounter {
    return { wsWords: 0, inWsWord: false, idWords: 0, inIdWord: false };
}

function countWords(text: string): number {
    return countWordChunk(text || '', newWordCounter());
}

function takeTextPrefix(text: string, maxBytes: number, maxWords: number): string {
    const maximumLength = Math.min(text.length, maxBytes);
    const fits = (end: number) => {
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

function formatMB(bytes: number): string {
    return (bytes / (1024 * 1024)).toFixed(2);
}

export {
    HARD_MAX_BYTES,
    HARD_MAX_WORDS,
    DEFAULT_SAFE_MAX_BYTES as SAFE_MAX_BYTES,
    DEFAULT_SAFE_MAX_WORDS as SAFE_MAX_WORDS,
    getSafeLimits,
    newWordCounter,
    countWordChunk,
    countWords,
    takeTextPrefix,
    formatMB,
};
