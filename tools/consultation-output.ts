/** Limits protect resources, not the semantic length of a successful answer. */
export const CONSULTATION_MAX_TRANSPORT_BYTES = 8 * 1024 * 1024;
export const CONSULTATION_MAX_RESULT_BYTES = 32 * 1024 * 1024;

/** JSON transport through terminals with unknown code pages; JSON.parse restores the original Unicode. */
export function asciiJson(value: object): string {
    return JSON.stringify(value, null, 2).replace(/[\u007f-\uffff]/g, (character) => {
        return '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0');
    });
}

const pageSize = 1024;

function splitsSurrogate(text: string, offset: number): boolean {
    return (
        offset > 0 &&
        offset < text.length &&
        /[\ud800-\udbff]/.test(text.charAt(offset - 1)) &&
        /[\udc00-\udfff]/.test(text.charAt(offset))
    );
}

/** Exact, contiguous UTF-16 ranges. Prefer a line boundary; never split a Unicode surrogate pair. */
export function consultationPage(text: string, offset: number) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length || splitsSurrogate(text, offset)) {
        throw new Error('Offset de leitura inválido.');
    }
    let end = Math.min(text.length, offset + pageSize);
    if (end < text.length) {
        const newline = text.lastIndexOf('\n', end - 1);
        if (newline >= offset + pageSize / 2) end = newline + 1;
        if (splitsSurrogate(text, end)) end--;
    }
    return {
        start_offset: offset,
        end_offset: end,
        next_offset: end < text.length ? end : null,
        total_chars: text.length,
        text: text.slice(offset, end),
    };
}
