import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { compare, permalink, relativePath } from '../../domain/paths.ts';
import { decodeFile } from '../filesystem/source-file.ts';
import type { Snapshot } from '../../domain/snapshot.ts';
import type { SelectedFile } from '../../domain/artifact.ts';
import type { GraphRelation, GraphSnapshot, GraphSymbol } from '../../domain/graph.ts';

const nodeRequired = ['id', 'name', 'kind', 'file', 'line'];
const nodeOptional = ['end_line', 'parent_id', 'qualified_name', 'scope', 'visibility', 'exported', 'role'];
const edgeRequired = ['id', 'source_id', 'target_id', 'kind'];
const edgeOptional = ['confidence', 'dynamic', 'technique', 'dynamic_kind'];
const unresolvedKinds = new Set(['eval', 'computed-key', 'reflection', 'unresolved-dynamic']);
type Row = Record<string, unknown>;
type GraphId = string | number;
const lineLabel = (line: number): string => `L${String(line).padStart(6, '0')}`;

function id(value: unknown): GraphId {
    if (typeof value !== 'string' && typeof value !== 'number') throw new Error('ID CodeGraph inválido.');
    return value;
}
function text(value: unknown): string {
    if (typeof value !== 'string') throw new Error('Campo textual CodeGraph inválido.');
    return value;
}
function nullableText(value: unknown): string | null {
    return value === null ? null : text(value);
}
function nullableNumber(value: unknown): number | null {
    if (value === null) return null;
    if (typeof value !== 'number') throw new Error('Campo numérico CodeGraph inválido.');
    return value;
}

function project(db: DatabaseSync, table: string, alias: string, required: string[], optional: string[]): string {
    const columns = new Set(
        db
            .prepare(`PRAGMA table_info(${table})`)
            .all()
            .map(({ name }) => name),
    );
    const missing = required.filter((name) => !columns.has(name));
    if (missing.length) throw new Error(`Schema CodeGraph incompatível, ${table}: ${missing.join(', ')}`);
    return [...required, ...optional]
        .map((name) => `${columns.has(name) ? `${alias}.${name}` : 'NULL'} AS ${name}`)
        .join(', ');
}

function nodePath(root: string, file: unknown): string | null {
    if (typeof file !== 'string' || !file) return null;
    try {
        return relativePath((path.isAbsolute(file) ? path.relative(root, file) : file).split(path.sep).join('/'));
    } catch {
        return null;
    }
}

export function readGraph(
    database: string,
    snapshot: Snapshot,
    selected?: Map<string, SelectedFile> | null,
): GraphSnapshot {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
        const nodeProjection = project(db, 'nodes', 'n', nodeRequired, nodeOptional);
        const edgeProjection = project(db, 'edges', 'e', edgeRequired, edgeOptional);
        const rows: Row[] = db.prepare(`SELECT ${nodeProjection} FROM nodes n`).all();
        const edges: Row[] = db
            .prepare(
                `SELECT ${edgeProjection}, s.id AS found_source, t.id AS found_target
            FROM edges e LEFT JOIN nodes s ON e.source_id = s.id LEFT JOIN nodes t ON e.target_id = t.id`,
            )
            .all();
        const orphanCount = edges.filter(
            (edge) => edge['found_source'] === null || edge['found_target'] === null,
        ).length;
        if (orphanCount) throw new Error(`Integridade CodeGraph inválida: ${orphanCount} relação(ões) órfã(s).`);

        const symbolsById = new Map<GraphId, GraphSymbol>();
        const parents = new Map<GraphId, GraphId | null>();
        const lineCounts = new Map<string, number>();
        let invalid_coordinates = 0;
        for (const row of rows) {
            const file = nodePath(snapshot.root, row['file']);
            if (file === null) continue;
            const entry = snapshot.inventory.get(file);
            if (!entry || entry.reason || (selected && !selected.has(file))) continue;
            if (!lineCounts.has(file)) {
                lineCounts.set(
                    file,
                    selected ? selected.get(file)!.line_count : decodeFile(snapshot, entry).line_count,
                );
            }
            const count = lineCounts.get(file)!;
            const startLine = row['line'];
            const endLine = row['end_line'];
            const valid =
                typeof startLine === 'number' &&
                Number.isInteger(startLine) &&
                1 <= startLine &&
                startLine <= count &&
                (endLine === null ||
                    (typeof endLine === 'number' &&
                        Number.isInteger(endLine) &&
                        startLine <= endLine &&
                        endLine <= count));
            if (!valid && !(row['kind'] === 'file' && startLine === 0)) invalid_coordinates++;
            const line = valid ? startLine : null;
            const end_line = valid ? endLine : null;
            const definition =
                line === null
                    ? null
                    : `${file}:${lineLabel(line)}${end_line === null ? '' : `–${lineLabel(end_line)}`}`;
            symbolsById.set(id(row['id']), {
                name: row['kind'] === 'file' ? path.posix.basename(file) : text(row['name']),
                kind: text(row['kind']),
                qualified_name: nullableText(row['qualified_name']),
                file,
                line,
                end_line,
                reference: definition && (permalink(snapshot.meta, file, line!, end_line ?? line!) ?? definition),
                scope: nullableText(row['scope']),
                visibility: nullableText(row['visibility']),
                exported: nullableNumber(row['exported']),
                role: nullableText(row['role']),
            });
            parents.set(id(row['id']), row['parent_id'] === null ? null : id(row['parent_id']));
        }
        for (const [symbolId, symbol] of symbolsById) {
            const parentId = parents.get(symbolId);
            const parent = parentId == null ? undefined : symbolsById.get(parentId);
            symbol.parent = parent
                ? { name: parent.qualified_name ?? parent.name, file: parent.file, line: parent.line }
                : null;
        }
        const relations: GraphRelation[] = [];
        for (const edge of edges) {
            const source = symbolsById.get(id(edge['source_id']));
            const target = symbolsById.get(id(edge['target_id']));
            if (!source || !target) continue;
            const dynamicKind = nullableText(edge['dynamic_kind']);
            const sink =
                edge['kind'] === 'calls' &&
                target.kind === 'file' &&
                ((dynamicKind !== null && unresolvedKinds.has(dynamicKind)) ||
                    (edge['confidence'] === 0 && edge['dynamic'] === 1));
            relations.push({
                kind: text(edge['kind']),
                source,
                target: sink ? null : target,
                limitation: sink
                    ? 'Chamada dinâmica sem alvo resolvido. O nó de arquivo é um destino sintético.'
                    : null,
                analyzer_confidence: nullableNumber(edge['confidence']),
                dynamic: nullableNumber(edge['dynamic']),
                technique: nullableText(edge['technique']),
                dynamic_kind: dynamicKind,
            });
        }
        const byContent = (a: unknown, b: unknown): number => compare(JSON.stringify(a), JSON.stringify(b));
        const symbols = [...symbolsById.values()].sort(byContent);
        relations.sort(byContent);
        const versionColumn = db
            .prepare('PRAGMA table_info(schema_version)')
            .all()
            .some(({ name }) => name === 'version');
        const schemaVersion = versionColumn
            ? db.prepare('SELECT version FROM schema_version LIMIT 1').get()?.['version']
            : null;
        if (schemaVersion != null && typeof schemaVersion !== 'string' && typeof schemaVersion !== 'number') {
            throw new Error('Versão de schema CodeGraph inválida.');
        }
        return {
            symbols,
            relations,
            coverage: {
                enabled: true,
                integrity: 'valid',
                analyzer_files: new Set(rows.map(({ file }) => file)).size,
                published_files: lineCounts.size,
                symbols: symbols.length,
                relations: relations.length,
                omitted_nodes: rows.length - symbols.length,
                omitted_relations: edges.length - relations.length,
                invalid_coordinates,
                schema_version: schemaVersion ?? null,
            },
        };
    } finally {
        db.close();
    }
}
