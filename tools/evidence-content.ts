import { createHash } from 'node:crypto';
import { isRecord } from '../src/shared/validation.ts';

export const maxAttachment = 32 * 1024 * 1024;
export const maxTotal = 64 * 1024 * 1024;
export const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

export function check(ok: unknown, message = 'Dados de evidência inválidos.'): asserts ok {
    if (!ok) throw Object.assign(new Error(message), { name: 'EvidenceError' });
}

export function fields(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
    check(isRecord(value) && Object.keys(value).every((k) => keys.includes(k)));
}

const sensitive =
    /pass(word|wd)?|senha|segredo|secret|token|cookie|authorization|api[-_]?key|credential|private[-_]?key|cpf|cnpj|email|telefone|phone|endereco|address|session[-_]?id/i;
const hidden = '[REMOVIDO]';

export function sanitizer(mask: (s: string) => string) {
    return (text: string) => {
        check(
            !/-----BEGIN [^\n-]*PRIVATE KEY-----/i.test(text),
            'Chave privada detectada. Remova o material antes de continuar.',
        );
        return mask(text)
            .replace(/\b(?:Basic|Bearer)\s+[^\s,;"]+/gi, hidden)
            .replace(/\b(?:https?|postgres(?:ql)?|mysql):\/\/[^\s/@]+@/gi, '[REMOVIDO]@')
            .replace(
                /((?:^|[\s,;?&{])["']?[\w.-]{0,64}(?:password|passwd|senha|segredo|secret|token|cookie|authorization|api[-_]?key|credential|cpf|cnpj|email|telefone|phone|session[-_]?id)[\w.-]{0,64}["']?\s*[:=]\s*)[^\r\n]*/gim,
                '$1' + hidden,
            )
            .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, hidden)
            .replace(/[\w.+-]{1,96}@[\w.-]{1,255}\.[a-z]{2,}/gi, hidden)
            .replace(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g, hidden);
    };
}

function cleanValue(value: unknown, clean: (s: string) => string, depth = 0): unknown {
    check(depth <= 60, 'JSON muito profundo.');
    if (typeof value === 'string') {
        if (/^\s*[[{]/.test(value)) {
            let nested: unknown;
            try {
                nested = JSON.parse(value);
            } catch {
                return clean(value);
            }
            return JSON.stringify(cleanValue(nested, clean, depth + 1));
        }
        return clean(value);
    }
    if (Array.isArray(value)) return value.map((v) => cleanValue(v, clean, depth + 1));
    if (isRecord(value)) {
        const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
        for (const [k, v] of Object.entries(value)) {
            const key = clean(k);
            check(!Object.hasOwn(out, key), 'Colisão após sanitização de chave JSON.');
            out[key] = sensitive.test(k) ? hidden : cleanValue(v, clean, depth + 1);
        }
        return out;
    }
    check(
        typeof value !== 'number' ||
            (Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))),
        'Número JSON sem representação exata. Use IDs textuais.',
    );
    return value;
}

export function literal(text: string) {
    let size = 3;
    for (const m of text.matchAll(/~+/g)) size = Math.max(size, m[0].length + 1);
    const fence = '~'.repeat(size);
    return fence + '\n' + text + '\n' + fence;
}

export function imageType(bytes: Buffer) {
    if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png';
    if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'jpg';
    if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return 'webp';
    throw new Error('Imagem sem assinatura reconhecida.');
}

export function extractText(bytes: Buffer, ext: string, clean: (s: string) => string, range: unknown) {
    const input = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    check(input.trim() && !input.includes('\0'), 'Texto vazio ou binário.');
    check(!/-----BEGIN [^\n-]*PRIVATE KEY-----/i.test(input), 'Chave privada detectada.');
    const lines = ext === 'json' ? [] : input.split(/\r?\n/);
    const limit = ext === 'json' ? 1 : lines.length;
    let start = 1,
        end = limit;
    if (range !== undefined) {
        check(ext !== 'json' && Array.isArray(range) && range.length === 2 && range.every(Number.isSafeInteger));
        start = range[0] as number;
        end = range[1] as number;
        check(start >= 1 && end >= start && end <= limit, 'Recorte fora do arquivo.');
    }
    const timeline: { time: string; at: string; trace: string }[] = [];
    let events = 0;
    function track(s: string, at: string) {
        const time = s.match(/\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)/)?.[0];
        if (!time || !Number.isFinite(Date.parse(time.replace(',', '.')))) return;
        events++;
        if (timeline.length < 200)
            timeline.push({
                time,
                at,
                trace: s.match(/(?:trace[_-]?id|correlation[_-]?id)["'\s:=]+([\w.-]{1,128})/i)?.[1] ?? '—',
            });
    }
    function json(s: string) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(s);
        } catch {
            throw new Error('JSON inválido. Confira o formato ou use NDJSON.');
        }
        return cleanValue(parsed, clean);
    }
    let text: string;
    if (ext === 'json') {
        const value = json(input);
        const records = Array.isArray(value)
            ? value
            : isRecord(value) && isRecord(value.hits) && Array.isArray(value.hits.hits)
              ? value.hits.hits
              : isRecord(value) && Array.isArray(value.data)
                ? value.data
                : [value];
        records.forEach((v, i) => track(JSON.stringify(v), 'item ' + (i + 1)));
        text = bytes.length > 1024 * 1024 ? JSON.stringify(value) : JSON.stringify(value, null, 2);
    } else {
        text = lines
            .slice(start - 1, end)
            .map((line, i) => {
                let safe: string;
                if ((ext === 'jsonl' || ext === 'ndjson') && line.trim()) safe = JSON.stringify(json(line));
                else if (ext === 'log' && /^\s*\{.*\}\s*$/.test(line)) {
                    let parsed: unknown;
                    try {
                        parsed = JSON.parse(line);
                    } catch {
                        parsed = null;
                    }
                    safe = isRecord(parsed) ? JSON.stringify(cleanValue(parsed, clean)) : clean(line);
                } else safe = clean(line);
                track(safe, 'L' + (i + start));
                return safe;
            })
            .join('\n');
    }
    check(text.trim(), 'Recorte vazio.');
    return {
        text,
        events,
        timeline,
        coverage: start !== 1 || end !== limit ? 'PARCIAL' : 'SANITIZADO',
        location: ext === 'json' ? 'JSON' : 'L' + start + '–' + end + ' de ' + limit,
    };
}
