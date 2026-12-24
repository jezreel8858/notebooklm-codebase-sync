import assert from 'node:assert/strict';
import test from 'node:test';
import { transportMarker } from '../src/application/generation/artifacts.ts';
import { hashIdentity } from '../src/shared/identity.ts';
import { notebookClient } from '../src/infrastructure/notebooklm/client.ts';
import { replacePendingGeneration, STATE_VERSION } from '../src/application/publication/publisher.ts';
import type { ReplacePendingOptions } from '../src/application/publication/publisher.ts';
import type { CommandResult } from '../src/domain/ports.ts';
import type {
    PendingPublicationState,
    PublicationRecord,
    PublicationState,
    UploadIntent,
    NotebookSource,
} from '../src/domain/publication.ts';
import { required } from './helpers/required.ts';

interface RecoveryHooks {
    list?: () => CommandResult | void | Promise<CommandResult | void>;
    get?: (id: string) => CommandResult | void | Promise<CommandResult | void>;
}

function fixture() {
    const task = { notebookId: 'notebook', stateKey: 'recovery fixture', sourceName: 'repo' };
    const owner = hashIdentity(task.stateKey).slice(0, 16);
    const artifactKey = hashIdentity(['projeto', 0]);
    const intent: UploadIntent = {
        owner,
        operationId: '12345678-1234-4234-8234-123456789abc',
        artifactKey,
        displayTitle: 'repo.md',
        digest: 'c'.repeat(64),
        snapshotId: 'a'.repeat(64),
        generationId: 'b'.repeat(64),
        sourceId: 'orphan',
        phase: 'processing',
        uploadedAt: 1,
    };
    const previous: PendingPublicationState = {
        state_version: STATE_VERSION,
        status: 'PARCIAL',
        notebookId: task.notebookId,
        generationId: intent.generationId,
        snapshotId: intent.snapshotId,
        fingerprint: 'old-fingerprint',
        active: { [artifactKey]: { sourceId: 'active', displayTitle: 'repo.md', phase: 'confirmed' } },
        pending: {
            generationId: intent.generationId,
            baselineSourceIds: ['active', 'retained', 'manual', 'legacy', 'other-owner'],
            legacyOwnedIds: ['retained'],
            intents: { [artifactKey]: intent },
        },
    };
    const manifest = {
        artifact_schema_version: 2,
        naming_policy: 2,
        generation_id: 'd'.repeat(64),
        snapshot_id: 'e'.repeat(64),
        coverage_mode: 'code_only',
        coverage: { code: { enabled: true, included: 1, not_exported: 0 }, graph: { enabled: false } },
        inventory: [{ path: 'fixture.js', inclusion: 'included' }],
        artifacts: [
            {
                artifactKey,
                displayTitle: 'repo.md',
                localPath: 'repo.md',
                digest: 'f'.repeat(64),
                kind: 'projeto',
                sections: ['codigo', 'indice'],
            },
        ],
    };
    const record: PublicationRecord = {
        generationId: manifest.generation_id,
        snapshotId: manifest.snapshot_id,
        notebookId: task.notebookId,
        fingerprint: 'new-fingerprint',
    };
    const remote: (NotebookSource & { content?: string })[] = [
        { id: 'active', title: 'repo.md', status: 2 },
        { id: 'retained', title: 'older-clean-title.md', status: 2 },
        { id: 'manual', title: 'repo.md', status: 2, content: 'Manually uploaded source.' },
        { id: 'legacy', title: `repo--sync-${owner}-${'a'.repeat(32)}.md`, status: 2 },
        { id: 'other-owner', title: `repo--sync-${'0'.repeat(16)}-${'a'.repeat(32)}.md`, status: 2 },
        // The old source need not be ready or keep its original title to prove its identity.
        { id: 'orphan', title: 'renamed old source', status: 3, content: transportMarker(intent) + '\n\nOld payload.' },
    ];
    const events: [string, string][] = [];
    const saved: PublicationState[] = [];
    const hook: RecoveryHooks = {};
    const ok = (value: unknown): CommandResult => ({ code: 0, stdout: JSON.stringify(value) });
    const client = notebookClient(async (args) => {
        const command = required(args[1]);
        const id = required(args[2]);
        events.push([command, id]);
        if (command === 'list')
            return (await hook.list?.()) ?? ok(remote.map(({ content: _content, ...source }) => source));
        if (command === 'get') {
            const source = remote.find((item) => item.id === id);
            return (
                (await hook.get?.(id)) ??
                ok({
                    content: source?.content ?? '',
                    title: source?.title ?? '',
                    source_type: source ? 'Markdown' : '',
                    char_count: source?.content?.length ?? 0,
                })
            );
        }
        assert.fail(`Recovery must not mutate remote sources: ${command}`);
    });
    const save = async (value: PublicationState): Promise<void> => {
        saved.push(structuredClone(value));
    };
    const replace = (options: Partial<ReplacePendingOptions> = {}) =>
        replacePendingGeneration({
            task,
            record,
            manifest,
            previous,
            client,
            save,
            ...options,
        });
    return { task, record, manifest, previous, intent, remote, events, saved, hook, replace };
}

type Fixture = ReturnType<typeof fixture>;

test('recovery verifies the exact source ID and atomically carries ownership into the new pending generation', async () => {
    const f = fixture();
    const before = structuredClone(f.previous);
    const remoteBefore = structuredClone(f.remote);
    assert.deepEqual(await f.replace(), { verified: 1, absent: 0 });
    assert.deepEqual(f.events, [
        ['list', 'notebook'],
        ['get', 'orphan'],
    ]);
    assert.equal(f.saved.length, 1);
    const state = required(f.saved[0]);
    assert.equal(state.state_version, STATE_VERSION);
    assert.equal(state.status, 'PARCIAL');
    assert.equal(state.generationId, f.record.generationId);
    assert.equal(state.snapshotId, f.record.snapshotId);
    assert.equal(state.fingerprint, 'new-fingerprint');
    assert.deepEqual(state.active, before.active);
    assert.equal(required(state.pending).generationId, f.record.generationId);
    assert.deepEqual(required(state.pending).intents, {});
    assert.deepEqual(
        required(state.pending).baselineSourceIds,
        f.remote.map(({ id }) => id),
    );
    assert.deepEqual(new Set(required(state.pending).legacyOwnedIds), new Set(['retained', 'legacy', 'orphan']));
    assert.equal(Object.hasOwn(required(state.pending), 'cleanupIds'), false);
    assert.deepEqual(f.previous, before);
    assert.deepEqual(f.remote, remoteBefore);
});

test('absent known IDs require explicit recovery even without the previous manifest', async () => {
    const f = fixture();
    f.remote.splice(
        f.remote.findIndex(({ id }) => id === 'orphan'),
        1,
    );
    const before = structuredClone(f.previous);
    await assert.rejects(f.replace(), /--recover-missing/);
    assert.equal(f.saved.length, 0);
    assert.deepEqual(f.previous, before);
    f.events.length = 0;
    assert.deepEqual(await f.replace({ recoverMissingIds: new Set(['orphan']) }), { verified: 0, absent: 1 });
    assert.deepEqual(f.events, [
        ['list', 'notebook'],
        ['list', 'notebook'],
        ['get', 'orphan'],
        ['list', 'notebook'],
    ]);
    const state = required(f.saved[0]);
    assert.deepEqual(new Set(required(state.pending).legacyOwnedIds), new Set(['retained', 'legacy']));
    assert.equal(required(state.unresolvedUploads?.orphan).operationId, f.intent.operationId);
    assert.deepEqual(f.previous, before);
});

test('recovery carries a previously adopted baseline ID only after checking its fragmented remote marker', async () => {
    const f = fixture();
    f.previous.pending.baselineSourceIds.push('orphan');
    f.previous.pending.adoptedSourceIds = ['orphan'];
    const source = required(f.remote.find(({ id }) => id === 'orphan'));
    source.content = transportMarker(f.intent).split(' ').join('\n\n') + '\n\nOld payload.';
    const previous = structuredClone(f.previous);
    const remote = structuredClone(f.remote);

    assert.deepEqual(await f.replace(), { verified: 1, absent: 0 });
    assert.deepEqual(f.events, [
        ['list', 'notebook'],
        ['get', 'orphan'],
    ]);
    const pending = required(required(f.saved[0]).pending);
    assert(pending.legacyOwnedIds.includes('orphan'));
    assert.deepEqual(pending.intents, {});
    assert.equal(pending.adoptedSourceIds, undefined);
    assert.deepEqual(f.previous, previous);
    assert.deepEqual(f.remote, remote);
});

test('an adoption recorded in the journal cannot replace fresh remote identity proof during recovery', async () => {
    const f = fixture();
    f.previous.pending.baselineSourceIds.push('orphan');
    f.previous.pending.adoptedSourceIds = ['orphan'];
    required(f.remote.find(({ id }) => id === 'orphan')).content = transportMarker({
        ...f.intent,
        digest: '0'.repeat(64),
    });
    const previous = structuredClone(f.previous);
    const remote = structuredClone(f.remote);

    await assert.rejects(f.replace(), /Marcador remoto divergente/);
    assert.equal(f.saved.length, 0);
    assert.deepEqual(f.events, [
        ['list', 'notebook'],
        ['get', 'orphan'],
    ]);
    assert.deepEqual(f.previous, previous);
    assert.deepEqual(f.remote, remote);
});

test('replacing an empty pending generation retains previously recovered IDs', async () => {
    const f = fixture();
    f.previous.pending.intents = {};
    f.previous.pending.legacyOwnedIds.push('orphan', 'retained');
    assert.deepEqual(await f.replace(), { verified: 0, absent: 0 });
    assert.deepEqual(f.events, [['list', 'notebook']]);
    assert.deepEqual(
        new Set(required(required(f.saved[0]).pending).legacyOwnedIds),
        new Set(['retained', 'orphan', 'legacy']),
    );
    assert.equal(required(required(f.saved[0]).pending).legacyOwnedIds.length, 3);
});

test('incomplete or inconsistent upload identities are rejected before remote calls or state writes', async (t) => {
    const cases: [string, (f: Fixture) => void][] = [
        [
            'missing source ID',
            (f) => {
                delete f.intent.sourceId;
            },
        ],
        [
            'foreign owner',
            (f) => {
                f.intent.owner = '0'.repeat(16);
            },
        ],
        [
            'artifact key mismatch',
            (f) => {
                f.intent.artifactKey = 'f'.repeat(64);
            },
        ],
        [
            'snapshot mismatch',
            (f) => {
                f.intent.snapshotId = 'f'.repeat(64);
            },
        ],
        [
            'generation mismatch',
            (f) => {
                f.intent.generationId = 'f'.repeat(64);
            },
        ],
        [
            'invalid digest',
            (f) => {
                f.intent.digest = 'truncated';
            },
        ],
        [
            'invalid operation UUID',
            (f) => {
                f.intent.operationId = 'not-an-operation';
            },
        ],
        [
            'empty title',
            (f) => {
                f.intent.displayTitle = '';
            },
        ],
        [
            'source ID in the prior baseline',
            (f) => {
                f.previous.pending.baselineSourceIds.push('orphan');
            },
        ],
        [
            'duplicate source IDs',
            (f) => {
                const artifactKey = hashIdentity(['projeto', 1]);
                f.previous.pending.intents[artifactKey] = { ...f.intent, artifactKey };
            },
        ],
    ];
    for (const [name, mutate] of cases)
        await t.test(name, async () => {
            const f = fixture();
            mutate(f);
            const before = structuredClone(f.previous);
            await assert.rejects(f.replace());
            assert.deepEqual(f.events, []);
            assert.deepEqual(f.saved, []);
            assert.deepEqual(f.previous, before);
        });
});

test('recovery refuses cleanup records and mismatched replacement identities', async (t) => {
    const cases: [string, (f: Fixture) => void][] = [
        [
            'empty cleanup queue',
            (f) => {
                f.previous.pending.cleanupIds = [];
            },
        ],
        [
            'remaining cleanup queue',
            (f) => {
                f.previous.pending.cleanupIds = ['active'];
            },
        ],
        [
            'same generation',
            (f) => {
                f.manifest.generation_id = f.record.generationId = f.previous.generationId;
            },
        ],
        [
            'generation mismatch in new record',
            (f) => {
                f.record.generationId = 'f'.repeat(64);
            },
        ],
        [
            'snapshot mismatch in new record',
            (f) => {
                f.record.snapshotId = 'f'.repeat(64);
            },
        ],
        [
            'different notebook',
            (f) => {
                f.record.notebookId = 'another-notebook';
            },
        ],
        [
            'empty new coverage',
            (f) => {
                f.manifest.coverage.code.included = 0;
            },
        ],
    ];
    for (const [name, mutate] of cases)
        await t.test(name, async () => {
            const f = fixture();
            mutate(f);
            const before = structuredClone(f.previous);
            await assert.rejects(f.replace());
            assert.deepEqual(f.events, []);
            assert.deepEqual(f.saved, []);
            assert.deepEqual(f.previous, before);
        });
});

test('failed or invalid remote evidence leaves the original publication journal unchanged', async (t) => {
    const cases: [string, (f: Fixture) => void][] = [
        [
            'list failure',
            (f) => {
                f.hook.list = () => ({ code: 1, stdout: '' });
            },
        ],
        [
            'malformed list',
            (f) => {
                f.hook.list = () => ({ code: 0, stdout: '{}' });
            },
        ],
        [
            'get failure',
            (f) => {
                f.hook.get = () => ({ code: 1, stdout: '' });
            },
        ],
        [
            'unavailable content',
            (f) => {
                required(f.remote.at(-1)).content = '';
            },
        ],
        [
            'different marker',
            (f) => {
                required(f.remote.at(-1)).content = transportMarker({ ...f.intent, digest: 'f'.repeat(64) });
            },
        ],
    ];
    for (const [name, mutate] of cases)
        await t.test(name, async () => {
            const f = fixture();
            mutate(f);
            const before = structuredClone(f.previous);
            const remoteBefore = structuredClone(f.remote);
            await assert.rejects(f.replace());
            assert.deepEqual(f.saved, []);
            assert.deepEqual(f.previous, before);
            assert.deepEqual(f.remote, remoteBefore);
            assert(f.events.every(([command]) => ['list', 'get'].includes(command)));
        });
});

test('a later marker failure does not save partially reconciled IDs', async () => {
    const f = fixture();
    const artifactKey = hashIdentity(['projeto', 1]);
    f.previous.pending.intents[artifactKey] = { ...f.intent, artifactKey, sourceId: 'other-orphan' };
    f.remote.push({ id: 'other-orphan', title: 'repo-parte-b.md', status: 2, content: 'A different upload.' });
    const before = structuredClone(f.previous);
    await assert.rejects(f.replace());
    assert.deepEqual(f.events, [
        ['list', 'notebook'],
        ['get', 'orphan'],
        ['get', 'other-orphan'],
    ]);
    assert.deepEqual(f.saved, []);
    assert.deepEqual(f.previous, before);
});

test('aborting before reads or after verification does not replace the pending journal', async (t) => {
    for (const timing of ['before reads', 'after verification'])
        await t.test(timing, async () => {
            const f = fixture();
            const before = structuredClone(f.previous);
            const controller = new AbortController();
            if (timing === 'before reads') controller.abort(new Error('stop recovery'));
            else
                f.hook.get = () => {
                    controller.abort(new Error('stop recovery'));
                };
            await assert.rejects(f.replace({ signal: controller.signal }), /stop recovery/);
            if (timing === 'before reads') assert.deepEqual(f.events, []);
            assert.deepEqual(f.saved, []);
            assert.deepEqual(f.previous, before);
        });
});

test('a failed state write leaves the old pending object intact and can be retried', async () => {
    const f = fixture();
    const before = structuredClone(f.previous);
    await assert.rejects(
        f.replace({
            save: async () => {
                throw new Error('state write failed');
            },
        }),
        /state write failed/,
    );
    assert.deepEqual(f.previous, before);
    assert.deepEqual(f.saved, []);
    assert.deepEqual(await f.replace(), { verified: 1, absent: 0 });
    assert.equal(f.saved.length, 1);
    assert.deepEqual(f.previous, before);
});
