import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from '../../shared/identity.ts';
import type { Snapshot, InventoryEntry } from '../../domain/snapshot.ts';
import type { DecodedFile } from '../../domain/artifact.ts';
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function decodeFile(snapshot: Pick<Snapshot, 'root'>, entry: InventoryEntry): DecodedFile {
    const bytes = fs.readFileSync(path.join(snapshot.root, entry.path));
    if (sha256(bytes) !== entry.raw_sha256) throw new Error(`Bytes do snapshot alterados: ${entry.path}`);
    let decoded;
    try {
        decoded = decoder.decode(bytes);
    } catch {
        throw new Error(`Encoding não suportado (esperado UTF-8): ${entry.path}`);
    }
    const bom = decoded.startsWith('\uFEFF');
    const text = bom ? decoded.slice(1) : decoded;
    const terminal_newline = text.endsWith('\n');
    const lines = text ? text.split('\n') : [];
    if (terminal_newline) lines.pop();
    let crlf = 0;
    let lf = 0;
    for (let i = 0; i < lines.length - Number(!terminal_newline); i++) {
        if (lines[i]!.endsWith('\r')) {
            crlf++;
            lines[i] = lines[i]!.slice(0, -1);
        } else {
            lf++;
        }
    }
    return {
        lines,
        encoding: 'utf-8',
        bom,
        newline: crlf && lf ? 'mixed' : crlf ? 'CRLF' : lf ? 'LF' : 'none',
        terminal_newline,
        line_count: lines.length,
        repomixText: text.trim(),
    };
}
