import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { generationMetadata } from '../src/application/generation/artifacts.ts';
import type { GenerationTask } from '../src/domain/artifact.ts';
import type { SnapshotMetadata } from '../src/domain/snapshot.ts';
import { generatorFingerprint } from '../src/infrastructure/runtime/generator-fingerprint.ts';
import { hashIdentity } from '../src/shared/identity.ts';

test('changing an integration extractor invalidates the generation without changing the repository snapshot', (t) => {
    const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'generator fingerprint '));
    t.after(() => fs.rmSync(sourceRoot, { recursive: true, force: true }));
    const extractor = path.join(sourceRoot, 'infrastructure', 'integration', 'soap.ts');
    fs.mkdirSync(path.dirname(extractor), { recursive: true });
    fs.writeFileSync(extractor, 'export const supportedProtocols = ["http", "amqp"];\n');
    const meta: SnapshotMetadata = {
        repo_identity: 'fixture/orders',
        branch: 'develop',
        snapshot_type: 'git',
        snapshot_id: hashIdentity('unchanged-tree'),
        commit: 'a'.repeat(40),
        tree: 'b'.repeat(40),
    };
    const task: GenerationTask = {
        sourceName: 'orders',
        profile: 'springboot',
        enableRepomix: true,
        enableCodegraph: false,
        moduleRoots: [],
        limits: { rmMaxBytes: 1_000_000, rmMaxWords: 100_000 },
    };
    const generate = () => generationMetadata({ meta }, task, {}, {}, generatorFingerprint(sourceRoot));
    const initial = generate();
    assert.deepEqual(generate(), initial);
    fs.writeFileSync(extractor, 'export const supportedProtocols = ["http", "amqp", "soap"];\n');
    const updated = generate();
    assert.notEqual(updated.generator, initial.generator);
    assert.notEqual(updated.generation_id, initial.generation_id);
    assert.equal(updated.snapshot_id, initial.snapshot_id);
    assert.equal(updated.commit, initial.commit);
    assert.equal(updated.tree, initial.tree);
    assert.deepEqual(generate(), updated);
});
