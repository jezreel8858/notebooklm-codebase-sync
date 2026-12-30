import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from '../../shared/identity.ts';
import type { Snapshot, InventoryEntry } from '../../domain/snapshot.ts';
import type { DecodedFile } from '../../domain/artifact.ts';
import { sourceBytes } from './source-encoding.ts';

export function decodeFile(
    snapshot: Pick<Snapshot, 'root' | 'projections'>,
    entry: InventoryEntry,
    originalEncoding?: string,
): DecodedFile {
    const bytes = fs.readFileSync(path.join(snapshot.root, entry.path));
    const projection = snapshot.projections?.get(entry.path);
    if (sha256(bytes) !== (projection?.utf8Sha256 ?? entry.raw_sha256)) {
        throw new Error(`Bytes do snapshot alterados: ${entry.path}`);
    }
    const source =
        projection === undefined ? sourceBytes(bytes, originalEncoding) : projection && { ...projection, utf8: bytes };
    if (!source) {
        throw new Error(`Encoding não suportado ou conteúdo inválido: ${entry.path}. Confira sourceEncoding.`);
    }
    const decoded = source.utf8.toString('utf8');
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
        encoding: source.encoding,
        bom,
        newline: crlf && lf ? 'mixed' : crlf ? 'CRLF' : lf ? 'LF' : 'none',
        terminal_newline,
        line_count: lines.length,
        repomixText: text.trim(),
    };
}
