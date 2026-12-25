import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { generateArtifacts, generationMetadata, transportMarker } from '../src/application/generation/artifacts.ts';
import { maxContainsTargets } from '../src/application/generation/compact-graph.ts';
import type { GenerationTask } from '../src/domain/artifact.ts';
import type { GraphRelation, GraphSnapshot, GraphSymbol } from '../src/domain/graph.ts';
import { countWords } from '../src/domain/limits.ts';
import type { Snapshot } from '../src/domain/snapshot.ts';

function fixture(): GraphSnapshot {
    const method = (file: string): GraphSymbol => ({
        file,
        name: 'processar',
        kind: 'method',
        qualified_name: 'Pedido.processar',
        line: 12,
        end_line: 17,
        parent: { name: 'Pedido', file, line: 3 },
        reference: `${file}:L000012–L000017`,
        visibility: 'public',
        exported: 1,
    });
    const first = method('src/emissão/Pedido.ts');
    const second = method('src/consulta/Pedido.ts');
    const entry = { name: 'main.ts', file: 'src/main.ts', kind: 'file', line: null };
    const isolated = { name: 'ajuda', file: 'src/util.ts', line: 7 };
    const symbols = [first, second, entry, isolated];
    const call: GraphRelation = {
        kind: 'calls',
        source: first,
        target: second,
        limitation: null,
        analyzer_confidence: 0.95,
        dynamic: 0,
        technique: 'static',
        dynamic_kind: null,
    };
    const relations: GraphRelation[] = [
        { ...call, source: entry, kind: 'imports', analyzer_confidence: null },
        { ...call, target: first },
        {
            ...call,
            target: null,
            limitation: 'Chamada dinâmica sem alvo resolvido.',
            analyzer_confidence: 0,
            dynamic: 1,
            technique: null,
            dynamic_kind: 'computed',
        },
        ...Array.from({ length: 60 }, (_, i) => (i % 2 ? call : { ...call, source: second, target: first })),
    ];
    return { symbols, relations, coverage: { enabled: true, symbols: symbols.length, relations: relations.length } };
}

function generate(
    t: TestContext,
    graph: GraphSnapshot,
    options: Pick<GenerationTask, 'graphFormat' | 'packaging'> = {},
    limits = { dbMaxBytes: 8000, dbMaxWords: 10_000 },
) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-graph-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const task: GenerationTask = {
        sourceName: 'pedidos',
        profile: 'fixture',
        enableRepomix: false,
        enableCodegraph: true,
        ...options,
        moduleRoots: [],
        limits: { rmMaxBytes: 8000, rmMaxWords: 1200, ...limits },
    };
    const snapshot: Snapshot = {
        root: directory,
        inventory: new Map(graph.symbols.map(({ file }) => [file, { path: file, reason: null }])),
        meta: { repo_identity: 'pedidos', branch: 'main', snapshot_type: 'local', snapshot_id: 'a'.repeat(64) },
    };
    const meta = generationMetadata(snapshot, task, {}, {}, 'generator');
    const manifest = generateArtifacts({ directory, task, snapshot, meta, graph, selected: new Map() });
    const parts = manifest.artifacts.map((artifact) => {
        const body = fs.readFileSync(path.join(directory, artifact.localPath), 'utf8');
        const marker = transportMarker({
            owner: 'a'.repeat(16),
            operationId: '00000000-0000-4000-8000-000000000000',
            snapshotId: meta.snapshot_id,
            generationId: meta.generation_id,
            ...artifact,
        });
        const payload = marker + '\n\n' + body;
        assert.equal(artifact.uploadBytes, Buffer.byteLength(payload));
        assert.equal(artifact.uploadWords, countWords(payload));
        assert(artifact.uploadBytes <= meta.packaging.maxBytes);
        assert(artifact.uploadWords <= meta.packaging.maxWords);
        return body;
    });
    return { manifest, parts };
}

test('hybrid and compact defaults produce the same generation as explicit settings', (t) => {
    const graph = fixture();
    const baseline = generate(t, graph);
    assert.equal(baseline.manifest.packaging.policy, 'hybrid');
    assert.equal(baseline.manifest.packaging.graphFormat, 'compact-v2');
    assert(baseline.parts.length > 1);
    assert(baseline.parts.every((part) => !part.includes(`Relação ${JSON.stringify(graph.relations[0])}`)));
    assert.deepEqual(generate(t, fixture(), { graphFormat: 'compact', packaging: 'hybrid' }), baseline);
});

test('each compact graph part resolves every endpoint locally and preserves the complete graph', (t) => {
    const graph = fixture();
    graph.relations.push(...graph.relations.map((edge) => ({ ...edge, kind: 'contains' })));
    graph.coverage.relations = graph.relations.length;
    const original = structuredClone(graph);
    const { parts, manifest } = generate(
        t,
        graph,
        { graphFormat: 'compact', packaging: 'hybrid' },
        { dbMaxBytes: 100_000, dbMaxWords: 1050 },
    );
    assert(manifest.artifacts.every((part) => part.category === 'context'));
    const definitions = new Map<string, GraphSymbol>();
    const relations: GraphRelation[] = [];
    let partsWithRelations = 0;
    for (const part of parts) {
        const local = new Map<string, GraphSymbol>();
        const resolve = (label: unknown) => {
            assert(typeof label === 'string');
            const [id] = label.split(' ');
            assert(id);
            const symbol = local.get(id);
            assert(symbol, `Undefined endpoint in this part: ${label}`);
            assert(label.includes(symbol.parent ? `${symbol.parent.name}.${symbol.name}` : symbol.name));
            if (symbol.parent)
                assert(
                    label.includes(' ' + symbol.file.slice('src/'.length) + ' ') ||
                        label.includes(' ' + symbol.file + ' '),
                );
            if (symbol.line === null) assert.doesNotMatch(label, / L(?:\d+|null|undefined)$/);
            else assert(label.endsWith(` L${symbol.line}`));
            return symbol;
        };
        const previous = relations.length;
        for (const line of part.split('\n')) {
            const match = /^Símbolo (S\d+) (\{.*\})$/.exec(line);
            if (match) {
                const [, id, json] = match;
                assert(id && json);
                const symbol: GraphSymbol = JSON.parse(json);
                assert(!local.has(id), `Duplicate definition in this part: ${id}`);
                if (definitions.has(id)) assert.deepEqual(symbol, definitions.get(id));
                definitions.set(id, symbol);
                local.set(id, symbol);
            } else if (line.startsWith('Relação ')) {
                const { source, kind, targets, ...single } = JSON.parse(line.slice('Relação '.length));
                if (targets) {
                    assert.equal(kind, 'contains');
                    assert.deepEqual(single, {});
                    assert(targets.length > 1 && targets.length <= maxContainsTargets);
                    assert.match(part, /cada item de targets herda source e kind/);
                }
                for (const { target, ...fields } of targets ?? [single]) {
                    for (const key of ['limitation', 'technique', 'dynamic_kind']) {
                        assert.notEqual(fields[key], null);
                        fields[key] ??= null;
                    }
                    relations.push({
                        ...fields,
                        kind,
                        source: resolve(source),
                        target: target === null ? null : resolve(target),
                    });
                }
            }
        }
        if (relations.length > previous) {
            assert.match(part, /Cada ID S identifica uma definição nesta parte/);
            assert.match(part, /limitation, technique e dynamic_kind ausentes equivalem a null/);
            partsWithRelations++;
        }
    }
    assert(partsWithRelations > 1);
    assert.deepEqual(graph, original);
    const edges = (items: GraphRelation[]) =>
        items
            .map(({ source, target, ...fields }) => JSON.stringify([Object.entries(fields).sort(), source, target]))
            .sort();
    assert.deepEqual(edges(relations), edges(original.relations));
    assert.equal(definitions.size, graph.symbols.length);
    assert.deepEqual(new Set(definitions.values()), new Set(graph.symbols));
});

test('calls and imports stay adjacent before contains, independent of traversal order', (t) => {
    const graph = fixture();
    const call = graph.relations[1]!;
    graph.relations = [
        { ...call, kind: 'contains' },
        { ...call, kind: 'imports' },
        { ...call, kind: 'contains', dynamic: null },
        { ...call, target: graph.symbols[1]! },
        { ...call, technique: '', limitation: '', dynamic_kind: '' },
        call,
    ];
    graph.coverage.relations = graph.relations.length;
    const { parts } = generate(t, graph);
    graph.relations.reverse();
    assert.deepEqual(generate(t, graph).parts, parts);
    const records = parts
        .join('')
        .split('\n')
        .filter((line) => line.startsWith('Relação '))
        .map((line) => JSON.parse(line.slice(8)));
    assert.deepEqual(
        records.map((r) => r.kind),
        ['calls', 'calls', 'calls', 'imports', 'contains'],
    );
    assert.match(records[0].target, /src\/consulta\/Pedido.ts L12$/);
    assert(records.slice(0, 4).every((edge) => edge.source.includes('src/emissão/Pedido.ts L12')));
    assert(records.some((r) => r.technique === '' && r.limitation === '' && r.dynamic_kind === ''));
    assert(records[4].targets.some((item: GraphRelation) => item.dynamic === null));
});

test('contains subgroups respect the dictionary, byte and word budgets and fall back to one edge', (t) => {
    const origin = { name: 'container', file: 'src/module.ts', line: 1 };
    const graph = fixture();
    const targets = Array.from({ length: maxContainsTargets + 3 }, (_, i) => ({
        ...origin,
        name: 'member' + i,
        line: i + 2,
        signature: 'value '.repeat(300),
    }));
    graph.symbols = [origin, ...targets];
    graph.relations = targets.map((target) => ({ ...graph.relations[0]!, kind: 'contains', source: origin, target }));
    graph.coverage = { enabled: true, symbols: graph.symbols.length, relations: targets.length };
    for (const limits of [
        { dbMaxBytes: 100_000, dbMaxWords: 100_000 },
        { dbMaxBytes: 100_000, dbMaxWords: 1200 },
        { dbMaxBytes: 4800, dbMaxWords: 100_000 },
    ]) {
        const { parts } = generate(t, graph, {}, limits);
        const names: string[] = [];
        const sizes: number[] = [];
        for (const part of parts) {
            for (const line of part.split('\n').filter((line) => line.startsWith('Relação '))) {
                const edge = JSON.parse(line.slice(8));
                const items = edge.targets ?? [edge];
                sizes.push(items.length);
                assert(part.includes('Símbolo S1 '));
                for (const { target } of items) {
                    const [id, name] = target.split(' ');
                    assert(part.includes('Símbolo ' + id + ' '));
                    names.push(name);
                }
            }
        }
        assert.deepEqual(
            names,
            targets.map((node) => node.name),
        );
        if (limits.dbMaxBytes === 4800) assert(sizes.every((size) => size === 1));
        else if (limits.dbMaxWords === 1200) assert(Math.max(...sizes) < maxContainsTargets && Math.max(...sizes) > 1);
        else assert.deepEqual(sizes, [maxContainsTargets, 3]);
    }
});

test('compact graph preserves duplicate definitions and disambiguates root paths and detached endpoints', (t) => {
    const graph = fixture();
    const first = graph.symbols[0]!;
    const duplicate = structuredClone(first);
    const root = { name: 'root', file: 'main.ts', line: 1 };
    graph.symbols.push(duplicate, root);
    const edge = graph.relations[0]!;
    graph.relations = [{ ...edge, source: duplicate, target: { ...root } }, edge];
    const { parts } = generate(t, graph, { graphFormat: 'compact' });
    const body = parts.join('');
    assert.match(body, /"source":"S5 Pedido\.processar src\/emissão\/Pedido.ts L12"/);
    assert.match(body, /"target":"S6 root \.\/main.ts L1"/);
    assert.match(body, /"source":"S3 main.ts src\/main.ts"/);
    assert(body.includes('Símbolo S1 ' + JSON.stringify(first)));
    for (const source of [{ ...first }, { ...first, line: 88 }]) {
        graph.relations = [{ ...edge, source }];
        assert.throws(() => generate(t, graph, { graphFormat: 'compact' }), /definição ausente ou ambígua/);
    }
});
