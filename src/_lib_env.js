'use strict';

const fs = require('fs');
const path = require('path');

const SECRET_KEY_PATTERN = /(TOKEN|SECRET|PASSWORD|PASS|KEY|AUTH|COOKIE)/i;

/**
 * Remove comentarios inline fora de aspas.
 */
function stripInlineComment(rawValue) {
    let inSingle = false;
    let inDouble = false;
    let escaped = false;

    for (let i = 0; i < rawValue.length; i++) {
        const ch = rawValue[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (ch === '\\' && inDouble) {
            escaped = true;
            continue;
        }
        if (ch === "'" && !inDouble) {
            inSingle = !inSingle;
            continue;
        }
        if (ch === '"' && !inSingle) {
            inDouble = !inDouble;
            continue;
        }
        if (ch === '#' && !inSingle && !inDouble) {
            if (i === 0 || /\s/.test(rawValue[i - 1])) {
                return rawValue.slice(0, i).trim();
            }
        }
    }
    return rawValue.trim();
}

function unquote(value) {
    if (value.length >= 2) {
        if (value.startsWith('"') && value.endsWith('"')) {
            return value
                .slice(1, -1)
                .replace(/\\n/g, '\n')
                .replace(/\\r/g, '\r')
                .replace(/\\t/g, '\t')
                .replace(/\\"/g, '"')
                .replace(/\\\\/g, '\\');
        }
        if (value.startsWith("'") && value.endsWith("'")) {
            return value.slice(1, -1);
        }
    }
    return value;
}

/**
 * Carrega arquivo .env sem dependencias externas.
 * Nao sobrescreve variaveis ja definidas no ambiente, salvo se override=true.
 */
function loadEnvFile(envPath, { override = false } = {}) {
    const resolved = path.resolve(envPath);
    const loadedKeys = [];
    const secrets = [];

    if (!fs.existsSync(resolved)) {
        return { loadedPath: null, keys: loadedKeys, secrets };
    }

    const content = fs.readFileSync(resolved, 'utf8');
    const lines = content.split(/\r?\n/);

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;

        const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
        const eqIdx = cleaned.indexOf('=');
        if (eqIdx <= 0) continue;

        const key = cleaned.slice(0, eqIdx).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

        const rawVal = stripInlineComment(cleaned.slice(eqIdx + 1));
        const value = unquote(rawVal);

        if (override || process.env[key] === undefined) {
            process.env[key] = value;
            loadedKeys.push(key);
        }

        if (SECRET_KEY_PATTERN.test(key) && process.env[key]) {
            secrets.push(process.env[key]);
        }
    }

    return { loadedPath: resolved, keys: loadedKeys, secrets };
}

/**
 * Interpola expressoes ${VAR} e ${VAR:-default} (suporta aninhamento simples).
 */
function interpolateString(str, env = process.env) {
    if (typeof str !== 'string' || !str.includes('${')) return str;

    let current = str;
    // Ate 5 passes para resolver expressoes aninhadas como ${A:-${B}}
    for (let pass = 0; pass < 5; pass++) {
        let changed = false;
        const next = current.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^{}]*))?\}/g, (_, varName, fallback) => {
            changed = true;
            const val = env[varName];
            if (val !== undefined && val !== '') return String(val);
            if (fallback !== undefined) return fallback;
            return '';
        });
        current = next;
        if (!changed || !current.includes('${')) break;
    }

    return current;
}

function interpolateDeep(value, env = process.env) {
    if (typeof value === 'string') {
        return interpolateString(value, env);
    }
    if (Array.isArray(value)) {
        return value.map((item) => interpolateDeep(item, env));
    }
    if (value && typeof value === 'object') {
        const result = {};
        for (const [k, v] of Object.entries(value)) {
            result[k] = interpolateDeep(v, env);
        }
        return result;
    }
    return value;
}

/**
 * Mascara segredos conhecidos e credenciais em URLs/headers antes de gravar em log.
 */
function maskSecrets(text, extraSecrets = []) {
    if (!text) return text;
    let out = String(text);

    // Mascara Basic Auth em headers ou URLs http(s)://user:pass@host
    out = out.replace(/(Authorization:\s*Basic\s+)[A-Za-z0-9+/=]+/gi, '$1***');
    out = out.replace(/(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, '$1$2:***@');

    for (const secret of extraSecrets) {
        if (typeof secret === 'string' && secret.length >= 4) {
            out = out.split(secret).join('***');
        }
    }
    return out;
}

function parseBool(val, fallback = false) {
    if (typeof val === 'boolean') return val;
    if (typeof val === 'number') return val !== 0;
    if (typeof val === 'string') {
        const lower = val.trim().toLowerCase();
        if (['1', 'true', 'yes', 'y', 'on'].includes(lower)) return true;
        if (['0', 'false', 'no', 'n', 'off'].includes(lower)) return false;
    }
    return fallback;
}

function parseIntSafe(val, fallback) {
    if (val === undefined || val === null || val === '') return fallback;
    const n = Number(val);
    return Number.isFinite(n) ? Math.floor(n) : fallback;
}

module.exports = {
    loadEnvFile,
    interpolateString,
    interpolateDeep,
    maskSecrets,
    parseBool,
    parseIntSafe,
};
