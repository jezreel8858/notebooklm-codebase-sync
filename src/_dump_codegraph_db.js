'use strict';

const path = require('node:path');
const { compare, permalink, relativePath } = require('./_lib_snapshot');
const { decodeFile, lineLabel } = require('./_lib_artifacts');

const nodeRequired = ['id', 'name', 'kind', 'file', 'line'];
const nodeOptional = ['end_line', 'parent_id', 'qualified_name', 'scope', 'visibility', 'exported', 'role'];
const edgeRequired = ['id', 'source_id', 'target_id', 'kind'];
const edgeOptional = ['confidence', 'dynamic', 'technique', 'dynamic_kind'];
const unresolvedKinds = new Set(['eval', 'computed-key', 'reflection', 'unresolved-dynamic']);

function project(db, table, alias, required, optional) {
    const columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(({ name }) => name));
    const missing = required.filter((name) => !columns.has(name));
    if (missing.length) throw new Error(`Schema CodeGraph incompatível, ${table}: ${missing.join(', ')}`);
    return [...required, ...optional].map((name) => `${columns.has(name) ? `${alias}.${name}` : 'NULL'} AS ${name}`).join(', ');
}

function nodePath(root, file) {
    if (typeof file !== 'string' || !file) return null;
    try {
        return relativePath((path.isAbsolute(file) ? path.relative(root, file) : file).split(path.sep).join('/'));
    } catch {
        return null;
    }
}

function readGraph(database, snapshot, selected) {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(database, { readOnly: true });
    try {
        const nodeProjection = project(db, 'nodes', 'n', nodeRequired, nodeOptional);
        const edgeProjection = project(db, 'edges', 'e', edgeRequired, edgeOptional);
        const rows = db.prepare(`SELECT ${nodeProjection} FROM nodes n`).all();
        const edges = db.prepare(`SELECT ${edgeProjection}, s.id AS found_source, t.id AS found_target
            FROM edges e LEFT JOIN nodes s ON e.source_id = s.id LEFT JOIN nodes t ON e.target_id = t.id`).all();
        const orphanCount = edges.filter((edge) => edge.found_source === null || edge.found_target === null).length;
        if (orphanCount) throw new Error(`Integridade CodeGraph inválida: ${orphanCount} relação(ões) órfã(s).`);

        const symbolsById = new Map();
        const parents = new Map();
        const lineCounts = new Map();
        let invalid_coordinates = 0;
        for (const row of rows) {
            const file = nodePath(snapshot.root, row.file);
            const entry = snapshot.inventory.get(file);
            if (!entry || entry.reason || (selected && !selected.has(file))) continue;
            if (!lineCounts.has(file)) {
                lineCounts.set(file, selected ? selected.get(file).line_count : decodeFile(snapshot, entry).line_count);
            }
            const count = lineCounts.get(file);
            const valid = Number.isInteger(row.line) && 1 <= row.line && row.line <= count &&
                (row.end_line === null || (Number.isInteger(row.end_line) && row.line <= row.end_line && row.end_line <= count));
            if (!valid && !(row.kind === 'file' && row.line === 0)) invalid_coordinates++;
            const line = valid ? row.line : null;
            const end_line = valid ? row.end_line : null;
            const definition = line === null ? null : `${file}:${lineLabel(line)}${end_line === null ? '' : `–${lineLabel(end_line)}`}`;
            symbolsById.set(row.id, {
                name: row.kind === 'file' ? path.posix.basename(file) : row.name, kind: row.kind,
                qualified_name: row.qualified_name, file, line, end_line,
                reference: definition && (permalink(snapshot.meta, file, line, end_line ?? line) ?? definition),
                scope: row.scope, visibility: row.visibility, exported: row.exported, role: row.role,
            });
            parents.set(row.id, row.parent_id);
        }
        for (const [id, symbol] of symbolsById) {
            const parent = symbolsById.get(parents.get(id));
            symbol.parent = parent ? { name: parent.qualified_name ?? parent.name, file: parent.file, line: parent.line } : null;
        }
        const relations = [];
        for (const edge of edges) {
            const source = symbolsById.get(edge.source_id);
            const target = symbolsById.get(edge.target_id);
            if (!source || !target) continue;
            const sink = edge.kind === 'calls' && target.kind === 'file' &&
                (unresolvedKinds.has(edge.dynamic_kind) || (edge.confidence === 0 && edge.dynamic === 1));
            relations.push({
                kind: edge.kind, source, target: sink ? null : target,
                limitation: sink ? 'Chamada dinâmica sem alvo resolvido. O nó de arquivo é um destino sintético.' : null,
                analyzer_confidence: edge.confidence, dynamic: edge.dynamic, technique: edge.technique, dynamic_kind: edge.dynamic_kind,
            });
        }
        const byContent = (a, b) => compare(JSON.stringify(a), JSON.stringify(b));
        const symbols = [...symbolsById.values()].sort(byContent);
        relations.sort(byContent);
        const versionColumn = db.prepare('PRAGMA table_info(schema_version)').all().some(({ name }) => name === 'version');
        const schemaVersion = versionColumn ? db.prepare('SELECT version FROM schema_version LIMIT 1').get()?.version : null;
        return {
            symbols, relations,
            coverage: {
                enabled: true, integrity: 'valid', analyzer_files: new Set(rows.map(({ file }) => file)).size,
                published_files: lineCounts.size, symbols: symbols.length, relations: relations.length,
                omitted_nodes: rows.length - symbols.length, omitted_relations: edges.length - relations.length, invalid_coordinates,
                schema_version: schemaVersion ?? null,
            },
        };
    } finally {
        db.close();
    }
}

module.exports = { readGraph };
