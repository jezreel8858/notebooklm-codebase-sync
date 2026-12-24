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

function generate(t: TestContext, packaging: 'consolidated' | 'hybrid', graphFormat: 'expanded' | 'compact') {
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
        limits: { rmMaxBytes: 5000, rmMaxWords: 2000, dbMaxBytes: 5000, dbMaxWords: 2000 },
        packaging,
        graphFormat,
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

for (const packaging of ['consolidated', 'hybrid'] as const) {
    for (const format of ['expanded', 'compact'] as const) {
        test(`physical local graph and code references survive ${packaging} / ${format} across parts`, (t) => {
            const { manifest, parts, index } = generate(t, packaging, format);
            const compact = format === 'compact';
            assert.equal(manifest.packaging.graphFormat, compact ? 'compact-v1' : undefined);
            assert(parts.filter(({ artifact }) => artifact.sections.includes('grafo')).length > 1);
            const { blocks, filtered } = index();
            assert(filtered);
            assert(!blocks.some((b) => b.path === hidden.file || b.symbol?.includes(hidden.name)));
            const edges = blocks.filter((b) => b.kind === 'graph');
            assert.equal(edges.length, 26);
            assert.equal(edges.filter((e) => e.path === first.file && e.symbol === 'A.ler calls ler').length, 24);
            assert(edges.some((e) => e.path === second.file && e.symbol === 'B.ler calls ler'));
            assert(edges.some((e) => e.path === second.file && e.symbol?.trim() === 'B.ler calls'));
            assert(
                blocks.some((b) => b.kind === 'symbol' && b.symbol === isolated.name && b.first === 0 && b.last === 0),
            );
            assert(blocks.some((b) => b.kind === 'code' && b.path === first.file));
            for (const { ref, ...b } of blocks) {
                const { artifact, bytes } = parts.find((p) => p.artifact.artifactKey === b.artifact)!;
                const raw = bytes.subarray(b.offset, b.offset + b.size);
                assert.equal(sha256(raw), b.digest);
                assert.equal(hashIdentity(b), ref);
                if (b.kind === 'graph') {
                    assert.equal(b.first, 2);
                    assert.equal(b.last, 3);
                    assert.match(raw.toString(), compact ? /^Relação \{"source":"S\d+ / : /^Relação \{"source":\{/);
                    if (packaging === 'hybrid') assert.equal(artifact.category, 'context');
                }
                if (b.kind === 'code') {
                    const e = manifest.evidence.find((row) => row.id === b.id)!;
                    assert.deepEqual([b.artifact, b.path, b.first, b.last], [e.artifactKey, e.path, e.first, e.last]);
                    if (packaging === 'hybrid') assert.equal(artifact.category, 'code');
                }
            }
        });
    }
}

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
    for (const packaging of ['consolidated', 'hybrid'] as const) {
        const expanded = generate(t, packaging, 'expanded').index();
        const compact = generate(t, packaging, 'compact').index();
        assert.deepEqual(logical(compact.blocks), logical(expanded.blocks));
    }
});

test('compact references cannot escape their part, conflict with another definition or override the manifest', (t) => {
    const { index, parts, manifest } = generate(t, 'consolidated', 'compact');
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
    delete manifest.packaging.graphFormat;
    assert.throws(() => index(), /LOCAL_ARTIFACT_INTEGRITY/);
    Object.assign(manifest.packaging, { graphFormat: 'unknown' });
    assert.throws(() => index(), /LOCAL_ARTIFACT_INTEGRITY/);
});
