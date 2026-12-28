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
function identifyPassages(input: string, prefix: 'A' | 'R') {
    const passages: Passage[] = [];
    const index = new Map<string, Claim>();
    let offset = 0;
    let fence = '';
    for (const [i, line] of input.split(/(?<=\n)/).entries()) {
        const row = i + 1;
        const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
        const boundary = marker && (!fence || (marker.startsWith(fence) && line.trim() === marker));
        if (boundary) fence = fence ? '' : marker;
        // A question may itself be a heading. Fenced examples in a question
        // remain visible without creating one obligation per line of code.
        const context =
            boundary ||
            !line.trim() ||
            (prefix === 'R'
                ? fence || /^[-*_:| \t]+$/.test(line.trim())
                : !fence && /^(?:#{1,6}\s|[-*_:| \t]+$)/.test(line.trim()));
        const parts = context || fence || line.trimStart().startsWith('|') ? [line] : sentences(line);
        for (const text of parts) {
            if (context) passages.push({ row, text });
            else {
                const id = prefix + (index.size + 1);
                const start = offset + text.length - text.trimStart().length;
                index.set(id, { id, row, start, end: offset + text.trimEnd().length });
                passages.push({ id, row, text });
            }
            offset += text.length;
        }
    }
    return { passages, index };
}

export const identifyClaims = (answer: string) => identifyPassages(answer, 'A');
export const identifyRequirements = (question: string) => identifyPassages(question, 'R');
