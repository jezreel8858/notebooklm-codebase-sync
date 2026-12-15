import fs from 'node:fs';
import path from 'node:path';

export interface EnvLoadResult {
    loadedPath: string | null;
    keys: string[];
    secrets: string[];
}

const SECRET_KEY_PATTERN = /(TOKEN|SECRET|PASSWORD|PASS|KEY|AUTH|COOKIE)/i;

/** These NLM settings describe paths, storage modes and bounded read policy, never authentication material. */
export function isPublicNlmConfigurationKey(key: string): boolean {
    return /^(?:NLM_DATA_DIR|NOTEBOOKLM_MCP_CLI_PATH|NLM_AUTH_STORAGE|NLM_READ_(?:TIMEOUT_MS|MAX_ATTEMPTS|RETRY_DELAY_MS|RETRY_MAX_DELAY_MS|TOTAL_TIMEOUT_MS))$/i.test(
        key,
    );
}

/**
 * Remove comentarios inline fora de aspas.
 */
function stripInlineComment(rawValue: string): string {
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
            if (i === 0 || /\s/.test(rawValue[i - 1] ?? '')) {
                return rawValue.slice(0, i).trim();
            }
        }
    }
    return rawValue.trim();
}

function unquote(value: string): string {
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
export function loadEnvFile(
    envPath: string,
    { override = false, env = process.env }: { override?: boolean; env?: NodeJS.ProcessEnv } = {},
): EnvLoadResult {
    const resolved = path.resolve(envPath);
    const loadedKeys: string[] = [];
    const secrets: string[] = [];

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

        if (override || env[key] === undefined) {
            env[key] = value;
            loadedKeys.push(key);
        }

        const currentValue = env[key];
        if (SECRET_KEY_PATTERN.test(key) && !isPublicNlmConfigurationKey(key) && currentValue) {
            secrets.push(currentValue);
        }
    }

    return { loadedPath: resolved, keys: loadedKeys, secrets };
}

/**
 * Interpola expressoes ${VAR} e ${VAR:-default} (suporta aninhamento simples).
 */
export function interpolateString(str: string, env: NodeJS.ProcessEnv = process.env): string {
    if (typeof str !== 'string' || !str.includes('${')) return str;

    let current = str;
    // Ate 5 passes para resolver expressoes aninhadas como ${A:-${B}}
    for (let pass = 0; pass < 5; pass++) {
        let changed = false;
        const next = current.replace(
            /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^{}]*))?\}/g,
            (_: string, varName: string, fallback: string | undefined) => {
                changed = true;
                const val = env[varName];
                if (val !== undefined && val !== '') return String(val);
                if (fallback !== undefined) return fallback;
                return '';
            },
        );
        current = next;
        if (!changed || !current.includes('${')) break;
    }

    return current;
}

export function interpolateDeep(value: unknown, env: NodeJS.ProcessEnv = process.env): unknown {
    if (typeof value === 'string') {
        return interpolateString(value, env);
    }
    if (Array.isArray(value)) {
        return value.map((item) => interpolateDeep(item, env));
    }
    if (value && typeof value === 'object') {
        const result: Record<string, unknown> = {};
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
export function maskSecrets(text: string, extraSecrets: readonly (string | undefined)[] = []): string {
    if (!text) return text;
    let out = String(text);

    // Mascara Basic Auth em headers ou URLs http(s)://user:pass@host
    out = out.replace(/(Authorization:\s*Basic\s+)[A-Za-z0-9+/=]+/gi, '$1***');
    out = out.replace(/(https?:\/\/)[^/@\s]+@/gi, '$1***@');

    for (const secret of extraSecrets) {
        if (typeof secret === 'string' && secret.length >= 4) {
            out = out.split(secret).join('***');
        }
    }
    return out;
}

export function parseBool(val: unknown, fallback = false): boolean {
    if (typeof val === 'boolean') return val;
    if (typeof val === 'number') return val !== 0;
    if (typeof val === 'string') {
        const lower = val.trim().toLowerCase();
        if (['1', 'true', 'yes', 'y', 'on'].includes(lower)) return true;
        if (['0', 'false', 'no', 'n', 'off'].includes(lower)) return false;
    }
    return fallback;
}

export function parseIntSafe(val: unknown, fallback: number): number {
    if (val === undefined || val === null || val === '') return fallback;
    const n = Number(val);
    return Number.isFinite(n) ? Math.floor(n) : fallback;
}
