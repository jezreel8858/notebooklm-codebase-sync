type Passage = { row: number; text: string; id?: string };
type Claim = { id: string; row: number; start: number; end: number };

// An addressable passage can contain more than one proposition. Keep table
// rows and code lines intact and don't split list numbers or inline code.
function* sentences(line: string) {
    let start = 0;
    let ticks = 0;
    for (const match of line.matchAll(/`+|[.!?]["”’')\]*_]*[ \t]+(?=\S)/gu)) {
        const token = match[0];
        if (token.startsWith('`')) {
            if (!ticks || ticks === token.length) ticks = ticks ? 0 : token.length;
            continue;
        }
        if (ticks || (start === 0 && /^\s*\d+$/.test(line.slice(0, match.index)))) continue;
        const end = match.index! + token.length;
        yield line.slice(start, end);
        start = end;
    }
    yield line.slice(start);
}

// The input has already been sanitized. Concatenating text in order restores
// it byte for byte. Offsets are zero-based UTF-16, end exclusive.
export function identifyClaims(answer: string) {
    const passages: Passage[] = [];
    const index = new Map<string, Claim>();
    let offset = 0;
    let fence = '';
    for (const [i, line] of answer.split(/(?<=\n)/).entries()) {
        const row = i + 1;
        const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
        const boundary = marker && (!fence || (marker.startsWith(fence) && line.trim() === marker));
        if (boundary) fence = fence ? '' : marker;
        const context = boundary || !line.trim() || (!fence && /^(?:#{1,6}\s|[-*_:| \t]+$)/.test(line.trim()));
        const parts = context || fence || line.trimStart().startsWith('|') ? [line] : sentences(line);
        for (const text of parts) {
            if (context) passages.push({ row, text });
            else {
                const id = 'A' + (index.size + 1);
                const start = offset + text.length - text.trimStart().length;
                index.set(id, { id, row, start, end: offset + text.trimEnd().length });
                passages.push({ id, row, text });
            }
            offset += text.length;
        }
    }
    return { passages, index };
}
