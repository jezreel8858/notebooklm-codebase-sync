import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { generateArtifacts, generationMetadata } from '../src/application/generation/artifacts.ts';
import { blockIndex, type LocalBlock } from '../src/application/local/blocks.ts';
import type { GenerationTask } from '../src/domain/artifact.ts';
import type { GraphRelation } from '../src/domain/graph.ts';
import { hashIdentity, sha256 } from '../src/shared/identity.ts';
import { integrationFixture } from './helpers/integration-fixture.ts';

const first = {
    name: 'ler',
    qualified_name: 'A.ler',
    file: 'src/ação/Item.ts',
    line: 2,
    end_line: 3,
    parent: { name: 'A', file: 'src/ação/Item.ts', line: 1 },
};
const second = {
    ...first,
    qualified_name: 'B.ler',
    file: 'ação/Item.ts',
    parent: { name: 'B', file: 'ação/Item.ts', line: 1 },
};
const isolated = { name: 'inativo', file: 'src/outro.ts', line: null };
const hidden = { name: 'oculto', file: 'interno/credentials.json', line: 1 };
const source = 'class A {\n  ler() {\n  }\n}';

function generate(t: TestContext, maxBytes = 5000, contains = false) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'local-graph-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const { snapshot, selected } = integrationFixture({
        [first.file]: source,
        [second.file]: source.replace('class A', 'class B'),
        [isolated.file]: 'const inativo = 0;',
        [hidden.file]: '{}',
    });
    const task: GenerationTask = {
        sourceName: 'fixture',
        profile: 'local',
        moduleRoots: [],
        enableCodegraph: true,
        enableRepomix: true,
        limits: { rmMaxBytes: maxBytes, rmMaxWords: 2000, dbMaxBytes: maxBytes, dbMaxWords: 2000 },
    };
    const call: GraphRelation = {
        source: first,
        target: second,
        kind: 'calls',
        analyzer_confidence: 0.7,
        dynamic: 0,
        dynamic_kind: null,
        limitation: null,
        technique: 'static',
    };
    const relations: GraphRelation[] = [
        ...Array<GraphRelation>(24).fill(call),
        { ...call, source: second, target: second },
        { ...call, source: second, target: null, dynamic: 1, limitation: 'unresolved' },
        { ...call, target: hidden },
    ];
    if (contains) {
        const edge = { ...call, kind: 'contains' };
        relations.push(
            edge,
            edge,
            { ...edge, target: first },
            { ...edge, target: null, limitation: 'indisponível' },
            { ...edge, target: hidden },
            { ...edge, technique: 'password=synthetic-only' },
        );
    }
    const symbols = [first, second, isolated, hidden];
    const graph = {
        symbols,
        relations,
        coverage: { enabled: true, symbols: symbols.length, relations: relations.length },
    };
    const meta = generationMetadata(snapshot, task, {}, {}, 'fixture');
    const manifest = generateArtifacts({ task, directory, meta, snapshot, selected, graph });
    const parts = manifest.artifacts.map((artifact) => ({
        artifact,
        bytes: fs.readFileSync(path.join(directory, artifact.localPath)),
    }));
    function index(transform?: (text: string, part: number) => string) {
        const builder = blockIndex('fixture', manifest);
        for (const [part, { artifact, bytes }] of parts.entries()) {
            builder.index(artifact.artifactKey, transform ? Buffer.from(transform(bytes.toString(), part)) : bytes);
        }
        return builder.finish();
    }
    return { manifest, parts, index };
}

test('physical local graph and code references survive hybrid / compact across parts by default', (t) => {
    const { manifest, parts, index } = generate(t);
    assert.equal(manifest.packaging.policy, 'hybrid');
    assert.equal(manifest.packaging.graphFormat, 'compact-v1');
    assert(parts.filter(({ artifact }) => artifact.sections.includes('grafo')).length > 1);
    const { blocks, filtered } = index();
    assert(filtered);
    assert(!blocks.some((b) => b.path === hidden.file || b.symbol?.includes(hidden.name)));
    const edges = blocks.filter((b) => b.kind === 'graph');
    assert.equal(edges.length, 26);
    assert.equal(edges.filter((e) => e.path === first.file && e.symbol === 'A.ler calls ler').length, 24);
    assert(edges.some((e) => e.path === second.file && e.symbol === 'B.ler calls ler'));
    assert(edges.some((e) => e.path === second.file && e.symbol?.trim() === 'B.ler calls'));
    assert(blocks.some((b) => b.kind === 'symbol' && b.symbol === isolated.name && b.first === 0 && b.last === 0));
    assert(blocks.some((b) => b.kind === 'code' && b.path === first.file));
    for (const { ref, ...b } of blocks) {
        const { artifact, bytes } = parts.find((p) => p.artifact.artifactKey === b.artifact)!;
        const raw = bytes.subarray(b.offset, b.offset + b.size);
        assert.equal(sha256(raw), b.digest);
        assert.equal(hashIdentity(b), ref);
        if (b.kind === 'graph') {
            assert.equal(b.first, 2);
            assert.equal(b.last, 3);
            assert.match(raw.toString(), /^Relação \{"source":"S\d+ /);
            assert.equal(artifact.category, 'context');
        }
        if (b.kind === 'code') {
            const e = manifest.evidence.find((row) => row.id === b.id)!;
            assert.deepEqual([b.artifact, b.path, b.first, b.last], [e.artifactKey, e.path, e.first, e.last]);
            assert.equal(artifact.category, 'code');
        }
    }
});

test('each contains edge has its own record and cannot expose private targets or neighbours', (t) => {
    const { parts, index } = generate(t, 50000, true);
    const { blocks, filtered } = index();
    const edges = blocks.filter((b) => b.kind === 'graph' && b.symbol?.startsWith('A.ler contains'));
    assert(filtered);
    assert.equal(edges.length, 4);
    assert.equal(new Set(edges.map((e) => e.ref)).size, 4);
    const items = edges.map((b) => {
        const { bytes } = parts.find((p) => p.artifact.artifactKey === b.artifact)!;
        assert.equal(b.path, first.file);
        assert.equal(b.first, first.line);
        const raw = bytes.subarray(b.offset, b.offset + b.size);
        assert.equal(sha256(raw), b.digest);
        assert.doesNotMatch(raw.toString(), /oculto|credentials|synthetic-only/);
        assert.match(raw.toString(), /^Relação /);
        const relation = JSON.parse(raw.toString().slice('Relação '.length));
        assert.equal(relation.kind, 'contains');
        assert.match(relation.source, /^S1 A\.ler /);
        assert(!('targets' in relation));
        return relation;
    });
    assert.equal(items.filter((item) => item.target?.startsWith('S2 B.ler ')).length, 2);
    assert(items.some((item) => item.target?.startsWith('S1 A.ler ')));
    assert(items.some((item) => item.target === null && item.limitation === 'indisponível'));
});

test('unexpected grouped targets, invalid endpoints and malformed relation fields fail closed', (t) => {
    const { index } = generate(t, 50000, true);
    for (const field of [
        { targets: [{ target: null }, { target: null }] },
        { target: 'S99 missing' },
        { target: 42 },
        { dynamic: 'unknown' },
        { limitation: false },
        { target: undefined },
    ]) {
        assert.throws(
            () =>
                index((text) =>
                    text.replace(
                        /^Relação (.*"kind":"contains".*)$/m,
                        (_, record) => 'Relação ' + JSON.stringify({ ...JSON.parse(record), ...field }),
                    ),
                ),
            /LOCAL_ARTIFACT_INTEGRITY/,
        );
    }
});

test('graph packing preserves logical coordinates, parallel edges and evidence IDs', (t) => {
    function logical(blocks: LocalBlock[]) {
        // Only definitions may repeat when the generator makes each graph part self-contained.
        const definitions = new Set<string>();
        const remaining = [];
        for (const { kind, path, first, last, symbol, id } of blocks) {
            const key = JSON.stringify([kind, path, first, last, symbol, id]);
            if (kind === 'symbol') definitions.add(key);
            else remaining.push(key);
        }
        return { definitions, remaining: remaining.sort() };
    }
    const split = generate(t);
    const single = generate(t, 50000);
    assert.equal(single.parts.filter(({ artifact }) => artifact.sections.includes('grafo')).length, 1);
    assert.deepEqual(logical(split.index().blocks), logical(single.index().blocks));
});

test('compact references cannot escape their part, conflict with another definition or override the manifest', (t) => {
    const { index, parts, manifest } = generate(t);
    const repeated = parts.map(({ bytes }, i) => (bytes.includes('Símbolo S1 ') ? i : -1)).filter((i) => i >= 0);
    assert(repeated.length > 1);
    const corrupt = (edit: (text: string) => string) => {
        assert.throws(
            () => index((text, part) => (part === repeated[1] ? edit(text) : text)),
            /LOCAL_ARTIFACT_INTEGRITY/,
        );
    };
    corrupt((s) => s.replace(/Símbolo S1 .*?\n\n/, ''));
    corrupt((s) => s.replace('Símbolo S1 ', 'Símbolo '));
    corrupt((s) => s.replace(/Símbolo S1 .*?\n\n/, '$&$&'));
    corrupt((s) => s.replace('"qualified_name":"A.ler"', '"qualified_name":"outro"'));
    corrupt((s) => s.replace('"source":"S1 ', '"source":"S99 '));
    corrupt((s) => s.replace('"target":"S2 ', '"target":"S1 '));
    corrupt((s) => s.replace('"target":"S2 ', '"target":"'));
    corrupt((s) => s.replace('"line":2', '"line":-1'));
    corrupt((s) => s.replace('Relação {', 'Relação ['));
    const context = parts[repeated[0]!]!.artifact;
    context.category = 'code';
    assert.throws(() => index(), /LOCAL_ARTIFACT_INTEGRITY/);
    context.category = 'context';
    Object.assign(manifest.packaging, { policy: 'unknown' });
    assert.throws(() => index(), /LOCAL_ARTIFACT_INTEGRITY/);
    manifest.packaging.policy = 'hybrid';
    delete manifest.packaging.graphFormat;
    assert.throws(() => index(), /LOCAL_ARTIFACT_INTEGRITY/);
    Object.assign(manifest.packaging, { graphFormat: 'unknown' });
    assert.throws(() => index(), /LOCAL_ARTIFACT_INTEGRITY/);
});
