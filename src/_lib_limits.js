'use strict';

const fs = require('fs');

// Limites oficiais do Gemini Notebook: 200 MB (decimal) e 500.000 palavras
const HARD_MAX_BYTES = 200_000_000;
const HARD_MAX_WORDS = 500_000;

// Padroes seguros abaixo do teto oficial
const DEFAULT_SAFE_MAX_BYTES = 190_000_000;
const DEFAULT_SAFE_MAX_WORDS = 490_000;

function clampPositive(value, fallback, hardMax) {
    const n = Number(value);
    const chosen = Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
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
function countWords(text) {
    if (!text) return 0;

    let wsWords = 0;
    let inWsWord = false;
    let idWords = 0;
    let inIdWord = false;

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

    return Math.max(wsWords, idWords);
}

function formatMB(bytes) {
    return (bytes / (1024 * 1024)).toFixed(2);
}

/**
 * Gatekeeper pre-upload: garante que o arquivo respeita os limites reais do NotebookLM.
 */
function validateFileForNotebookLM(filePath, { maxBytes = HARD_MAX_BYTES, maxWords = HARD_MAX_WORDS } = {}) {
    const stat = fs.statSync(filePath);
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

    const content = fs.readFileSync(filePath, 'utf8');
    const words = countWords(content);

    if (words > effectiveMaxWords) {
        return {
            ok: false,
            bytes,
            words,
            reason: `Excede limite de palavras (${words.toLocaleString('pt-BR')} > ${effectiveMaxWords.toLocaleString('pt-BR')})`,
        };
    }

    return { ok: true, bytes, words, reason: null };
}

module.exports = {
    HARD_MAX_BYTES,
    HARD_MAX_WORDS,
    SAFE_MAX_BYTES: DEFAULT_SAFE_MAX_BYTES,
    SAFE_MAX_WORDS: DEFAULT_SAFE_MAX_WORDS,
    getSafeLimits,
    countWords,
    formatMB,
    validateFileForNotebookLM,
};
