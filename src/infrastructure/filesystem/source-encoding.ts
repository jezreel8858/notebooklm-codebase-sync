import { isUtf8 } from 'node:buffer';
import { createRequire } from 'node:module';
import type * as Chardet from 'chardet';
import type * as Iconv from 'iconv-lite';

// Setup and the standalone nlm wrapper also load config before project dependencies are installed.
const load = createRequire(import.meta.url);
function codecs(): typeof Iconv {
    return load('iconv-lite');
}

function fallbackCodec(name: string): string | undefined {
    return name.startsWith('auto:') ? name.slice('auto:'.length).trim() : undefined;
}

export function sourceEncoding(value: unknown): string {
    if (value === undefined) return 'auto';
    const name = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (name === 'auto') return name;
    const fallback = fallbackCodec(name);
    const codec = fallback ?? name;
    const key = codec.replace(/:\d{4}$/, '').replace(/[^a-z0-9]/g, '');
    if (
        !codec ||
        codec.startsWith(':') ||
        /^(?:auto|hex|binary|base64|base64url)$/.test(key) ||
        !codecs().encodingExists(codec)
    ) {
        throw new Error('sourceEncoding deve ser "auto", "auto:<codec>" ou uma codificação de texto do iconv-lite.');
    }
    return fallback === undefined ? codec : `auto:${codec}`;
}

function signature(bytes: Buffer): string | undefined {
    // UTF-32LE shares the first two bytes of its signature with UTF-16LE.
    if (bytes.length >= 4) {
        const prefix = bytes.readUInt32BE();
        if (prefix === 0xfffe0000) return 'utf-32le';
        if (prefix === 0x0000feff) return 'utf-32be';
    }
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
    return undefined;
}

function detect(bytes: Buffer): string | undefined {
    const chardet: typeof Chardet = load('chardet');
    const iconv = codecs();
    const sample = bytes.subarray(0, 64 * 1024);
    const [candidate, ...rest] = chardet.analyse(sample);
    // Low scores include guesses based on a handful of bytes without a language match.
    if (!candidate || candidate.confidence < 20 || !iconv.encodingExists(candidate.name)) return undefined;
    // A tie is harmless only when the codecs agree on the complete text.
    for (const alternative of rest) {
        if (alternative.confidence !== candidate.confidence) break;
        if (
            !iconv.encodingExists(alternative.name) ||
            iconv.decode(bytes, candidate.name) !== iconv.decode(bytes, alternative.name)
        )
            return undefined;
    }
    return candidate.name.toLowerCase();
}

/** Only the analysis copy is transcoded. Keep the BOM and every physical line intact. */
export function sourceBytes(bytes: Buffer, configured = 'auto'): { encoding: string; utf8: Buffer } | null {
    const mode = signature(bytes) ?? configured;
    const fallback = fallbackCodec(mode);
    const requested = fallback ?? mode;
    const key = requested.replace(/[^a-z0-9]/g, '');
    const hasNul = bytes.includes(0);
    if (hasNul && !/^(?:utf(?:16|32)|ucs(?:2|4))/.test(key)) return null;
    if (!hasNul && (key === 'auto' || key === 'utf8' || fallback !== undefined)) {
        if (isUtf8(bytes)) return { encoding: 'utf-8', utf8: bytes };
        if (key === 'utf8') return null;
    }
    const iconv = codecs();
    const encoding = requested === 'auto' ? detect(bytes) : requested;
    if (!encoding || !iconv.encodingExists(encoding)) return null;
    const text = iconv.decode(bytes, encoding, { stripBOM: false });
    if (
        text.includes('\0') ||
        text.includes('\uFFFD') ||
        !iconv.encode(text, encoding, { addBOM: false }).equals(bytes)
    ) {
        return null;
    }
    const utf8 = Buffer.from(text, 'utf8');
    if (utf8.toString('utf8') !== text) return null;
    return { encoding, utf8 };
}
