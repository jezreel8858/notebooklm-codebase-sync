import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { PublicationState } from '../src/domain/publication.ts';
import { createStateRepository, readPipelineState } from '../src/infrastructure/persistence/state-repository.ts';
import { withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import { catalogCommand } from '../tools/consultation-catalog.ts';
import { consultationTargetPolicy } from '../tools/consultation-preparation.ts';
import { loadLocalState } from '../tools/lt-evidence-core.ts';
import { initializeWorkflowDb } from '../tools/workflow-storage.ts';

const notebookId = '11111111-2222-3333-4444-555555555555';
const published: PublicationState = {
    status: 'OK',
    state_version: 2,
    notebookId,
    generationId: 'a'.repeat(64),
    snapshotId: 'b'.repeat(64),
    fingerprint: 'c'.repeat(64),
    active: {
        a: { sourceId: 'a', displayTitle: 'api-parte-a.md', phase: 'confirmed' },
        b: { sourceId: 'b', displayTitle: 'api-parte-b.md', phase: 'confirmed' },
    },
};

function setup(t: TestContext) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-state-'));
    const stateFile = path.join(root, '.pipeline-state.json');
    const repository = createStateRepository(stateFile);
    t.after(() => {
        repository.close();
        fs.rmSync(root, { recursive: true, force: true });
    });
    const activate = () => initializeWorkflowDb(root).imported?.pipeline_state;
    return { root, stateFile, repository, activate };
}

test('pipeline imports every journal once and changes only the saved task after activation', async (t) => {
    const { root, stateFile, repository, activate } = setup(t);
    const pending = {
        ...published,
        status: 'PARCIAL',
        pending: {
            generationId: published.generationId,
            baselineSourceIds: [],
            legacyOwnedIds: [],
            intents: { first: { sourceId: 'waiting' } },
        },
    };
    const initial = JSON.stringify({ api: published, other: pending, orphan: null, ['__proto__']: false });
    fs.writeFileSync(stateFile, initial);
    assert.equal(activate(), 4);
    repository.load();
    assert.equal(repository.location(), path.join(root, '.pipeline-runtime', 'workflow.db'));
    assert.deepEqual(Object.fromEntries(repository.entries()), JSON.parse(initial));
    assert.equal(repository.get('__proto__'), false);
    assert.equal(repository.get('toString'), undefined);
    withWorkflowDb(root, (db) =>
        db.exec(`
        CREATE TRIGGER no_other_update BEFORE UPDATE ON pipeline_state
        WHEN OLD.task_key = 'other' BEGIN SELECT RAISE(ABORT, 'blocked'); END;
    `),
    );
    await Promise.all([repository.save('api', { ...published, branch: 'new' }), repository.save('web', published)]);
    await assert.rejects(repository.save('other', published), /blocked/);
    assert.deepEqual(repository.get('other'), pending);
    assert.equal(fs.readFileSync(stateFile, 'utf8'), initial);
    repository.close();
    repository.load();
    assert.deepEqual(repository.get('api'), { ...published, branch: 'new' });
    assert.deepEqual(repository.get('web'), published);
    assert.deepEqual(repository.get('other'), pending);
    assert.equal(repository.entries().length, 5);
    assert.throws(() => readPipelineState(stateFile, 1), /acima do limite/);
});

test('catalog and technical evidence read the active publication records even with stale JSON', async (t) => {
    const { root, stateFile, repository, activate } = setup(t);
    assert.equal(activate(), 0);
    fs.writeFileSync(stateFile, '{invalid');
    assert.deepEqual(loadLocalState(stateFile), {});
    repository.load();
    await repository.save('api', published);
    await repository.save('other', { ...published, notebookId: 'other' });
    assert.deepEqual(loadLocalState(stateFile), Object.fromEntries(repository.entries()));
    assert.deepEqual(readPipelineState(stateFile, 8192, notebookId), { api: published });
    const directory = path.join(root, '.pipeline-runtime', 'consultations');
    fs.mkdirSync(directory, { recursive: true });
    const options = {
        directory,
        stateFile,
        policy: consultationTargetPolicy({ NOTEBOOK_ID: notebookId }),
        sanitize: (s: string) => s,
        run: async (args: string[]) => ({
            code: 0,
            stdout: JSON.stringify(
                args[0] === 'notebook'
                    ? [{ id: notebookId, title: 'Notebook', source_count: 2 }]
                    : ['a', 'b'].map((id) => ({ id, title: 'api-parte-' + id + '.md', status: 2 })),
            ),
        }),
    };
    const notebooks = await catalogCommand('list-notebooks', [], options);
    assert('catalog_sha256' in notebooks);
    const sources = await catalogCommand('list-sources', [notebooks.catalog_sha256, notebookId], options);
    assert('items' in sources);
    assert.deepEqual(sources.items, [{ group: 1, title: 'api', count: 2, label: 'Grupo 1 · api (2 fontes)' }]);
});

test('invalid legacy state aborts activation without publishing a partial database', (t) => {
    const { root, stateFile, activate } = setup(t);
    for (const bad of ['[]', '{bad', JSON.stringify({ ok: published, ['key\0extra']: published })]) {
        fs.writeFileSync(stateFile, bad);
        assert.throws(activate);
        assert.equal(fs.readFileSync(stateFile, 'utf8'), bad);
        assert.equal(fs.existsSync(path.join(root, '.pipeline-runtime', 'workflow.db')), false);
    }
});

test('legacy workspaces and custom state paths keep the JSON backend', async (t) => {
    const { root, stateFile, repository, activate } = setup(t);
    const absent = path.join(root, 'missing', '.pipeline-state.json');
    assert.equal(loadLocalState(absent), null);
    assert.equal(fs.existsSync(path.dirname(absent)), false);
    repository.load();
    assert.equal(repository.location(), stateFile);
    await repository.save('api', published);
    repository.close();
    assert.equal(activate(), 1);
    const file = path.join(root, 'custom.json');
    const custom = createStateRepository(file);
    custom.load();
    assert.equal(custom.location(), file);
    await custom.save('other', published);
    custom.close();
    assert.deepEqual(loadLocalState(file), { other: published });
    assert.deepEqual(loadLocalState(stateFile), { api: published });
});
