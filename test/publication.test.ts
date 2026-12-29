import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { artifactTitle, transportMarker } from '../src/application/generation/artifacts.ts';
import { hashIdentity, sha256 } from '../src/shared/identity.ts';
import { notebookClient } from '../src/infrastructure/notebooklm/client.ts';
import { createNlmCommandRunner } from '../src/infrastructure/notebooklm/resilient-runner.ts';
import { DEFAULT_NLM_READ_POLICY } from '../src/domain/nlm.ts';
import { publish, STATE_VERSION } from '../src/application/publication/publisher.ts';
import type { PublishOptions, PublicationTask } from '../src/application/publication/publisher.ts';
import type { CommandResult, NlmCommandRunner } from '../src/domain/ports.ts';
import type { PublicationState } from '../src/domain/publication.ts';
import { parseTransportIdentity } from '../src/application/publication/transport-identity.ts';
import { required } from './helpers/required.ts';

test('NLM diagnostics show stderr safely without exposing source stdout', async (t) => {
    const previous = process.env.NLM_TEST_TOKEN;
    process.env.NLM_TEST_TOKEN = 'nlm-private-credential';
    t.after(() => {
        if (previous === undefined) delete process.env.NLM_TEST_TOKEN;
        else process.env.NLM_TEST_TOKEN = previous;
    });
    const client = notebookClient(async () => ({
        code: 1,
        stdout: 'private source body',
        stderr: 'UnicodeError: execução falhou nlm-private-credential',
    }));
    await assert.rejects(client.list('notebook'), (error: unknown) => {
        assert(error instanceof Error);
        assert.match(error.message, /nlm source list falhou/);
        assert.match(error.message, /UnicodeError: execução falhou \*\*\*/);
        assert(!error.message.includes('nlm-private-credential'));
        assert(!error.message.includes('private source body'));
        return true;
    });
});

test('NLM diagnostics retain indeterminate upload semantics and do not retry', async () => {
    let calls = 0;
    const client = notebookClient(async () => {
        calls++;
        return { code: 1, stdout: '', notStarted: false, failure: 'tempo limite excedido (600000 ms)' };
    });
    await assert.rejects(client.add('notebook', 'source.md'), /resultado indeterminado.*\n.*tempo limite excedido/);
    assert.equal(calls, 1);
    const notStarted = notebookClient(async () => ({
        code: 1,
        stdout: '',
        notStarted: true,
        failure: 'executável não encontrado',
    }));
    assert.equal(await notStarted.add('notebook', 'source.md'), null);
});

interface RemoteSource {
    id: string;
    title: string;
    status: number | string;
    content?: string | undefined;
}

interface Hooks {
    list?: () => CommandResult | void | Promise<CommandResult | void>;
    add?: (source: RemoteSource) => CommandResult | void | Promise<CommandResult | void>;
    get?: (source: RemoteSource | undefined) => CommandResult | void | Promise<CommandResult | void>;
    rename?: (source: RemoteSource) => CommandResult | void | Promise<CommandResult | void>;
    delete?: () => void | Promise<void>;
}

interface FixtureOptions {
    count?: number;
    limit?: number;
    state?: unknown;
    remote?: RemoteSource[];
    resilientReads?: boolean;
}

function setup(
    t: TestContext,
    { count = 1, limit = 50, state, remote = [], resilientReads = false }: FixtureOptions = {},
) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-fixture-'));
    const staging = path.join(directory, 'upload');
    fs.mkdirSync(staging, { recursive: true });
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const task: PublicationTask = {
        notebookId: 'notebook',
        notebookSourceLimit: limit,
        sourceName: 'repo2',
        stateKey: 'owner fixture',
        uploadRetries: 0,
        uploadRetryDelayMs: 0,
    };
    const artifacts = Array.from({ length: count }, (_, index) => {
        // A one-upload fixture isolates the code source. Larger batches add the context index.
        const context = count > 1 && index === count - 1;
        const category = context ? 'context' : 'code';
        const part = context ? 0 : index;
        const localPath = artifactTitle(`${task.sourceName}-${category}`, part, context ? 1 : Math.max(1, count - 1));
        const sections = context ? ['indice'] : ['codigo'];
        const code = sections.includes('codigo')
            ? `## Código\n\nL00000${index + 1} | const fixture${index} = true;\n\n`
            : '';
        const indexText = sections.includes('indice') ? '## Índice\n\nArquivo: fixture.js\n' : '';
        const payload = '# repo2\n\n' + code + indexText;
        fs.writeFileSync(path.join(directory, localPath), payload);
        return {
            artifactKey: hashIdentity([category, part]),
            displayTitle: localPath,
            localPath,
            digest: sha256(payload),
            kind: 'projeto',
            category,
            sections,
        };
    });
    const manifest = {
        artifact_schema_version: 2,
        naming_policy: 2,
        snapshot_id: 'a'.repeat(64),
        generation_id: 'b'.repeat(64),
        artifacts,
        coverage_mode: 'code_only',
        coverage: { code: { enabled: true, included: 1, not_exported: 0 }, graph: { enabled: false } },
        inventory: [{ path: 'fixture.js', inclusion: 'included' }],
    };
    const record = {
        fingerprint: 'fp',
        notebookId: task.notebookId,
        generationId: manifest.generation_id,
        snapshotId: manifest.snapshot_id,
    };
    const log: string[] = [];
    const events: string[][] = [];
    const retryWaits: number[] = [];
    const listBudgets: (number | undefined)[] = [];
    const hook: Hooks = {};
    let clock = 0;
    let sequence = 0;
    let saved: unknown = state;
    let published: PublicationState | undefined;
    const currentState = (): PublicationState => required(published);
    const ok = (output: unknown): CommandResult => ({ code: 0, stdout: JSON.stringify(output) });
    const run: NlmCommandRunner = async (args, readBudgetMs) => {
        const command = required(args[1]);
        const id = required(args[2]);
        events.push(args);
        if (command === 'list') {
            listBudgets.push(readBudgetMs);
            return (await hook.list?.()) ?? ok(remote.map(({ content: _content, ...source }) => source));
        }
        if (command === 'add') {
            assert.deepEqual(args.slice(0, 4), ['source', 'add', 'notebook', '--file']);
            assert.deepEqual(args.slice(5), ['--json']);
            const title = path.basename(required(args[4]));
            assert(artifacts.some(({ displayTitle }) => displayTitle === title));
            const content = fs.readFileSync(required(args[4]), 'utf8');
            const intent = required(
                Object.values(required(currentState().pending).intents).find(
                    ({ displayTitle }) => displayTitle === title,
                ),
            );
            assert.equal(typeof intent.operationId, 'string');
            assert(content.includes(String(intent.operationId)));
            assert.equal(sha256(content.slice(content.indexOf('\n\n') + 2)), intent.digest);
            const source: RemoteSource = { id: `new-${++sequence}`, title: title.slice(0, -3), content, status: 2 };
            remote.push(source);
            return (await hook.add?.(source)) ?? ok({ source_type: 'file', source_id: source.id, title: source.title });
        }
        const source = remote.find((item) => item.id === id);
        if (command === 'get') {
            return (
                (await hook.get?.(source)) ??
                ok({
                    content: source?.content ?? '',
                    title: source?.title ?? '',
                    source_type: source ? 'Markdown' : '',
                    char_count: source?.content?.length ?? 0,
                })
            );
        }
        if (command === 'rename') {
            const found = required(source);
            assert.equal(found.status, 2);
            assert.deepEqual(args.slice(4), ['--notebook', 'notebook']);
            const result = await hook.rename?.(found);
            if (result) return result;
            found.title = required(args[3]);
            return ok(null);
        }
        if (command === 'delete') {
            assert.deepEqual(args.slice(3), ['--confirm']);
            const pending = required(currentState().pending);
            const retiring = Object.values(pending.intents).some(
                (intent) => intent.sourceId === id && intent.phase === 'retiring_failed',
            );
            if (retiring) {
                assert.equal(required(source).status, 3);
                assert(!pending.baselineSourceIds.includes(id));
                assert(!Object.values(currentState().active).some(({ sourceId }) => sourceId === id));
            } else if (pending.cleanupIds?.includes(id)) {
                assert(Object.values(pending.intents).every(({ phase }) => phase === 'confirmed'));
            } else {
                assert(pending.legacyOwnedIds.includes(id));
                const identity = parseTransportIdentity(required(source?.content));
                assert(identity);
                assert(
                    remote.some((candidate) => {
                        if (candidate.id === id || candidate.status !== 2 || !candidate.content) return false;
                        const other = parseTransportIdentity(candidate.content);
                        return (
                            other?.owner === identity.owner &&
                            other.artifactKey === identity.artifactKey &&
                            other.snapshotId === identity.snapshotId &&
                            other.generationId === identity.generationId &&
                            other.digest === identity.digest
                        );
                    }),
                );
            }
            remote.splice(remote.indexOf(required(source)), 1);
            if (hook.delete) await hook.delete();
            return ok(null);
        }
        throw new Error('Unexpected command');
    };
    const commandRunner = resilientReads
        ? createNlmCommandRunner({
              run: async (args, timeoutMs) => {
                  const result = await run(args);
                  if (result.timedOut) clock += timeoutMs;
                  return result;
              },
              policy: DEFAULT_NLM_READ_POLICY,
              now: () => clock,
              wait: async (ms) => {
                  retryWaits.push(ms);
                  clock += ms;
              },
              random: () => 0.5,
              log: (message) => log.push(message),
          })
        : run;
    const send = (extra: Partial<PublishOptions> = {}) =>
        publish({
            task,
            record,
            manifest,
            directory,
            staging,
            previous: saved,
            client: notebookClient(commandRunner),
            save: async (value) => {
                published = structuredClone(value);
                saved = published;
            },
            transmit: (action) => action(),
            now: () => clock,
            pollNow: () => clock,
            wait: async (ms) => {
                clock += ms;
            },
            log: (message) => log.push(message),
            ...extra,
        });
    return {
        task,
        manifest,
        send,
        state: currentState,
        rawState: () => saved,
        remote,
        events,
        log,
        retryWaits,
        listBudgets,
        hook,
        clock: () => clock,
    };
}

function deferred<T>() {
    let resolve: ((value: T | PromiseLike<T>) => void) | undefined;
    const promise = new Promise<T>((complete) => {
        resolve = complete;
    });
    return { promise, resolve: required(resolve) };
}

type Fixture = ReturnType<typeof setup>;
const commands = (f: Fixture, name: string): string[][] => f.events.filter(([, command]) => command === name);
const readTimeoutResult = (): CommandResult => ({
    code: 1,
    stdout: '',
    timedOut: true,
    failure: 'tempo limite excedido durante a leitura do NotebookLM',
});
const owned = (task: PublicationTask, tail = ''): string =>
    `repo2${tail}--sync-${hashIdentity(task.stateKey).slice(0, 16)}-${'a'.repeat(32)}`;

function addOldCopies(f: Fixture): { survivors: RemoteSource[]; duplicates: RemoteSource[] } {
    const survivors: RemoteSource[] = [];
    const duplicates: RemoteSource[] = [];
    for (const [index, artifact] of f.manifest.artifacts.entries()) {
        const body = `Previous generation, artifact ${index}`;
        const identity = {
            owner: hashIdentity(f.task.stateKey).slice(0, 16),
            artifactKey: artifact.artifactKey,
            snapshotId: 'c'.repeat(64),
            generationId: 'd'.repeat(64),
            digest: sha256(body),
        };
        const receipt = (prefix: string) =>
            transportMarker({
                ...identity,
                operationId: `${prefix}0000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
            }) + `\n\n${body}`;
        const survivor = { id: `old-base-${index}`, title: artifact.displayTitle, status: 2, content: receipt('1') };
        const duplicate = { id: `old-copy-${index}`, title: artifact.displayTitle, status: 2, content: receipt('2') };
        survivors.push(survivor);
        duplicates.push(duplicate);
        f.remote.push(survivor, duplicate);
    }
    return { survivors, duplicates };
}

test('rejects empty code coverage before remote publication', async (t) => {
    const previous = {
        state_version: STATE_VERSION,
        status: 'OK',
        active: { prior: { sourceId: 'old', phase: 'confirmed' } },
    };
    const f = setup(t, { state: previous });
    f.manifest.coverage.code = { enabled: true, included: 0, not_exported: 1 };
    required(f.manifest.inventory[0]).inclusion = 'not_exported';
    let saved = false;
    assert.deepEqual(
        await f.send({
            save: async () => {
                saved = true;
            },
        }),
        { status: 'PARCIAL', uploaded: 0, removed: 0 },
    );
    assert.deepEqual(f.events, []);
    assert.equal(saved, false);
    assert.equal(f.rawState(), previous);
    assert.match(f.log.join('\n'), /EMPTY_CODE_COVERAGE/);
});

test('clean basename, persist ID before polling, batch readiness 1/5/2 then rename and confirm by ID', async (t) => {
    const f = setup(t, { count: 3 });
    let listing = 0;
    f.hook.add = (source) => {
        source.status = 1;
    };
    f.hook.list = () => {
        const status = [1, 5, 2][listing++ - 1];
        if (!f.remote.length) return;
        assert.equal(Object.values(required(f.state().pending).intents).filter(({ sourceId }) => sourceId).length, 3);
        if (status) for (const source of f.remote) source.status = status;
    };
    assert.deepEqual(await f.send(), { status: 'OK', uploaded: 3, removed: 0 });
    assert.equal(f.clock(), 10_000);
    assert.equal(commands(f, 'add').length, 3);
    assert.deepEqual(
        commands(f, 'add').map((args) => path.basename(required(args[4]))),
        ['repo2-code-parte-a.md', 'repo2-code-parte-b.md', 'repo2-context.md'],
    );
    assert.equal(commands(f, 'rename').length, 3);
    assert.equal(commands(f, 'get').length, 3);
    assert(
        Object.values(f.state().active).every(({ sourceId, phase }) => /^new-/.test(sourceId) && phase === 'confirmed'),
    );
    assert.equal(f.state().state_version, STATE_VERSION);
});

test('read resilience retries a transient list failure and publishes the artifact only once', async (t) => {
    const f = setup(t, { resilientReads: true });
    let attempts = 0;
    f.hook.list = () => (++attempts === 1 ? readTimeoutResult() : undefined);

    assert.deepEqual(await f.send(), { status: 'OK', uploaded: 1, removed: 0 });
    assert.equal(f.retryWaits.length, 1);
    assert.deepEqual(
        f.events.slice(0, 2).map(([, command]) => command),
        ['list', 'list'],
    );
    assert.equal(commands(f, 'add').length, 1);
    assert.equal(commands(f, 'delete').length, 0);
    assert.equal(f.remote.length, 1);
    assert.equal(required(Object.values(f.state().active)[0]).sourceId, 'new-1');
    assert.equal(f.state().pending, undefined);
});

test('read resilience exhausts list attempts without changing pending uploads or existing sources', async (t) => {
    const f = setup(t, {
        resilientReads: true,
        state: { state_version: STATE_VERSION, active: { old: { sourceId: 'old' } } },
        remote: [{ id: 'old', title: 'old.md', status: 2 }],
    });
    f.hook.rename = () => ({ code: 1, stdout: '' });
    assert.equal((await f.send()).status, 'PARCIAL');
    assert.equal(commands(f, 'add').length, 1);
    delete f.hook.rename;
    const active = structuredClone(f.state().active);
    const pending = structuredClone(required(f.state().pending));
    const remote = structuredClone(f.remote);
    f.events.length = 0;
    f.retryWaits.length = 0;
    f.hook.list = readTimeoutResult;

    assert.deepEqual(await f.send(), { status: 'PARCIAL', uploaded: 0, removed: 0 });
    assert.equal(commands(f, 'list').length, DEFAULT_NLM_READ_POLICY.readMaxAttempts);
    assert.equal(f.retryWaits.length, DEFAULT_NLM_READ_POLICY.readMaxAttempts - 1);
    assert(f.events.every(([, command]) => command === 'list'));
    assert.deepEqual(f.state().active, active);
    assert.deepEqual(f.state().pending, pending);
    assert.deepEqual(f.remote, remote);
});

test('read resilience preserves a created source through get timeouts and resumes without another add', async (t) => {
    for (const lostResponse of [false, true]) {
        await t.test(
            lostResponse ? 'recover an indeterminate creation' : 'confirm a persisted source ID',
            async (child) => {
                const f = setup(child, {
                    resilientReads: true,
                    state: { state_version: STATE_VERSION, active: { old: { sourceId: 'old' } } },
                    remote: [{ id: 'old', title: 'old.md', status: 2 }],
                });
                f.task.uploadRetries = 5;
                if (lostResponse) {
                    f.hook.add = readTimeoutResult;
                    assert.equal((await f.send()).status, 'PARCIAL');
                    assert.equal(commands(f, 'add').length, 1);
                    assert.equal(required(Object.values(required(f.state().pending).intents)[0]).sourceId, undefined);
                    delete f.hook.add;
                }
                f.hook.get = (source) => {
                    assert.equal(source?.id, 'new-1');
                    const intent = required(Object.values(required(f.state().pending).intents)[0]);
                    assert.equal(intent.sourceId, lostResponse ? undefined : 'new-1');
                    return readTimeoutResult();
                };

                assert.deepEqual(await f.send(), { status: 'PARCIAL', uploaded: 0, removed: 0 });
                assert.equal(commands(f, 'get').length, DEFAULT_NLM_READ_POLICY.readMaxAttempts);
                assert.equal(commands(f, 'add').length, 1);
                assert.equal(commands(f, 'delete').length, 0);
                assert.deepEqual(
                    f.remote.map(({ id }) => id),
                    ['old', 'new-1'],
                );
                const pending = required(Object.values(required(f.state().pending).intents)[0]);
                assert.equal(pending.sourceId, lostResponse ? undefined : 'new-1');

                delete f.hook.get;
                assert.equal((await f.send()).status, 'OK');
                assert.equal(commands(f, 'add').length, 1);
                assert.equal(commands(f, 'delete').length, 1);
                assert.deepEqual(
                    f.remote.map(({ id }) => id),
                    ['new-1'],
                );
                const active = required(Object.values(f.state().active)[0]);
                assert.equal(active.sourceId, 'new-1');
                assert.equal(active.operationId, pending.operationId);
                assert.equal(active.phase, 'confirmed');
                assert.equal(f.state().pending, undefined);
            },
        );
    }
});

test('failed, missing and unknown processing states preserve previous sources', async (t) => {
    for (const status of [3, 1, 5, 17, 'missing']) {
        const f = setup(t);
        f.remote.push({ id: 'old', title: owned(f.task, '.1') + '.md', status: 2 });
        f.hook.add = (source) => {
            source.status = status;
        };
        if (status === 'missing')
            f.hook.list = () => {
                const index = f.remote.findIndex(({ id }) => id === 'new-1');
                if (index !== -1) f.remote.splice(index, 1);
            };
        assert.equal((await f.send()).status, 'PARCIAL');
        assert.equal(
            required(required(f.state().pending).intents[required(f.manifest.artifacts[0]).artifactKey]).sourceId,
            'new-1',
        );
        assert(f.remote.some(({ id }) => id === 'old'));
        assert.equal(commands(f, 'delete').length, 0);
        assert.equal(f.clock(), status === 3 ? 0 : status === 'missing' ? 60_000 : 600_000);
        const diagnostics = f.log.join('\n');
        if (status === 'missing') {
            assert.match(diagnostics, /ausentes=1/);
            assert.match(diagnostics, /id=new-1, status=ausente/);
        } else if (status === 1) {
            assert.match(diagnostics, /processando=1/);
        } else if (status === 5) {
            assert.match(diagnostics, /preparando=1/);
        } else if (status === 17) {
            assert.match(diagnostics, /status desconhecido=1/);
        }
    }
});

test('explicit recovery preserves absent upload receipts and healthy siblings', async (t) => {
    const f = setup(t, {
        count: 2,
        state: { state_version: STATE_VERSION, active: { old: { sourceId: 'old' } } },
        remote: [{ id: 'old', title: 'old.md', status: 2 }],
    });
    let lost: RemoteSource | undefined;
    f.hook.list = () => {
        const source = f.remote.find(({ id }) => id === 'new-1');
        if (source) {
            lost = { ...source };
            f.remote.splice(f.remote.indexOf(source), 1);
        }
    };
    assert.equal((await f.send()).status, 'PARCIAL');
    assert.equal(f.clock(), 60_000);
    const receipt = required(
        Object.values(required(f.state().pending).intents).find(({ sourceId }) => sourceId === 'new-1'),
    );
    assert.equal(receipt.phase, 'visibility_timeout');
    assert.equal(typeof receipt.firstMissingAt, 'number');
    assert.equal(commands(f, 'add').length, 2);
    delete f.hook.list;

    const before = f.clock();
    assert.equal((await f.send()).status, 'PARCIAL');
    assert.equal(f.clock(), before);
    assert.equal(commands(f, 'add').length, 2);
    assert.equal(commands(f, 'delete').length, 0);
    assert.match(f.log.join(), /--recover-missing/);

    assert.deepEqual(await f.send({ recoverMissingIds: new Set(['new-1']) }), {
        status: 'OK',
        uploaded: 2,
        removed: 1,
    });
    assert.equal(commands(f, 'add').length, 3);
    assert.equal(required(f.state().unresolvedUploads?.['new-1']).operationId, receipt.operationId);
    assert(!commands(f, 'delete').some(([, , id]) => id === 'new-1'));
    assert.deepEqual(f.remote.map(({ id }) => id).sort(), ['new-2', 'new-3']);

    // A late source may reappear with a different title. Its stored marker must be
    // verified before it becomes eligible for cleanup, after the replacement is confirmed.
    f.remote.push({ ...required(lost), title: 'late-source.md' });
    const start = f.events.length;
    assert.equal((await f.send()).status, 'OK');
    assert.equal(commands(f, 'add').length, 3);
    assert.equal(f.state().unresolvedUploads, undefined);
    const events = f.events.slice(start);
    const proof = events.findIndex(([, action, id]) => action === 'get' && id === 'new-1');
    const deletion = events.findIndex(([, action, id]) => action === 'delete' && id === 'new-1');
    assert(proof >= 0 && deletion > proof);
});

test('a temporarily absent ID becomes ready within the visibility window without replay', async (t) => {
    const f = setup(t);
    let hidden = false;
    f.hook.list = () => {
        if (f.remote.length && !hidden) {
            hidden = true;
            return { code: 0, stdout: '[]' };
        }
        return undefined;
    };
    assert.equal((await f.send()).status, 'OK');
    assert.equal(f.clock(), 5000);
    assert.equal(commands(f, 'add').length, 1);
    assert.equal(f.state().unresolvedUploads, undefined);
});

test('an ID hidden from the list but still readable directly cannot be replaced', async (t) => {
    const f = setup(t);
    f.hook.list = () => ({ code: 0, stdout: '[]' });
    assert.equal((await f.send()).status, 'PARCIAL');
    assert.equal(f.clock(), 60_000);
    assert.equal((await f.send({ recoverMissingIds: new Set(['new-1']) })).status, 'PARCIAL');
    assert.match(f.log.join(), /ainda possui metadados\/conteúdo remoto/);
    assert.equal(commands(f, 'add').length, 1);
    assert.equal(commands(f, 'delete').length, 0);
    assert.equal(f.state().unresolvedUploads, undefined);
});

test('a visible equivalent marker with a different ID is adopted without an override', async (t) => {
    const f = setup(t);
    f.hook.list = () => ({ code: 0, stdout: '[]' });
    assert.equal((await f.send()).status, 'PARCIAL');
    delete f.hook.list;
    const source = required(f.remote[0]);
    source.id = 'visible-id';
    assert.equal((await f.send()).status, 'OK');
    assert.equal(commands(f, 'add').length, 1);
    assert.equal(required(Object.values(f.state().active)[0]).sourceId, 'visible-id');
    assert.equal(required(f.state().unresolvedUploads?.['new-1']).sourceId, 'new-1');
});

test('an invalid direct probe cannot authorize replay of an absent upload', async (t) => {
    const f = setup(t);
    f.hook.list = () => ({ code: 0, stdout: '[]' });
    assert.equal((await f.send()).status, 'PARCIAL');
    f.hook.get = () => ({ code: 0, stdout: '{}' });
    assert.equal((await f.send({ recoverMissingIds: new Set(['new-1']) })).status, 'PARCIAL');
    assert.match(f.log.join(), /conferência de fonte inválida/);
    assert.equal(commands(f, 'add').length, 1);
    assert.equal(commands(f, 'delete').length, 0);
});

test('a terminally failed upload is replaced on resume without repeating its healthy sibling', async (t) => {
    const f = setup(t, {
        count: 2,
        state: { state_version: STATE_VERSION, active: { old: { sourceId: 'old' } } },
        remote: [{ id: 'old', title: 'old.md', status: 2 }],
    });
    f.hook.add = (source) => {
        if (source.id === 'new-1') {
            source.status = 3;
            source.content = '';
        }
    };
    assert.equal((await f.send()).status, 'PARCIAL');
    assert.match(f.log.join(), /status 3.*new-1/);
    assert.equal(commands(f, 'delete').length, 0);
    delete f.hook.add;
    f.hook.get = (source) => {
        assert.notEqual(source?.id, 'new-1');
    };
    const start = f.events.length;
    assert.deepEqual(await f.send(), { status: 'OK', uploaded: 2, removed: 2 });
    assert.equal(commands(f, 'add').length, 3);
    const events = f.events.slice(start);
    assert(events.some(([, command, id]) => command === 'delete' && id === 'new-1'));
    const confirmation = events.findIndex(([, command, id]) => command === 'get' && id === 'new-3');
    assert(confirmation >= 0);
    assert(confirmation < events.findIndex(([, command, id]) => command === 'delete' && id === 'old'));
    assert.deepEqual(f.remote.map(({ id }) => id).sort(), ['new-2', 'new-3']);
});

test('a failed receipt is retained until its deletion is confirmed and survives interruption', async (t) => {
    const f = setup(t);
    f.hook.add = (source) => {
        source.status = 3;
        source.content = '';
    };
    assert.equal((await f.send()).status, 'PARCIAL');
    delete f.hook.add;
    f.hook.delete = () => {
        throw new Error('interrupted after remote deletion');
    };
    assert.equal((await f.send()).status, 'PARCIAL');
    assert.equal(required(Object.values(required(f.state().pending).intents)[0]).phase, 'retiring_failed');
    assert.equal(f.remote.length, 0);
    delete f.hook.delete;
    assert.deepEqual(await f.send(), { status: 'OK', uploaded: 1, removed: 0 });
    assert.equal(commands(f, 'delete').length, 1);
    assert.equal(commands(f, 'add').length, 2);
    assert.equal(required(f.remote[0]).id, 'new-2');
});

test('failed uploads with protected IDs or changed titles are never discarded', async (t) => {
    for (const protection of ['baseline', 'active', 'title']) {
        const f = setup(t);
        f.hook.add = (source) => {
            source.status = 3;
        };
        assert.equal((await f.send()).status, 'PARCIAL');
        const state = structuredClone(f.state());
        const pending = required(state.pending);
        const intent = required(Object.values(pending.intents)[0]);
        if (protection === 'baseline') {
            pending.baselineSourceIds.push('new-1');
            pending.adoptedSourceIds = ['new-1'];
        }
        if (protection === 'active') state.active.protected = { sourceId: 'new-1' };
        if (protection === 'title') required(f.remote[0]).title = 'manual';
        assert.equal((await f.send({ previous: state })).status, 'PARCIAL');
        assert.equal(commands(f, 'delete').length, 0);
        assert.equal(commands(f, 'add').length, 1);
        assert.equal(required(f.remote[0]).id, intent.sourceId);
    }
});

test('a recovered status on the fresh listing cancels failed-source retirement', async (t) => {
    const f = setup(t);
    f.hook.add = (source) => {
        source.status = 3;
    };
    assert.equal((await f.send()).status, 'PARCIAL');
    let listings = 0;
    f.hook.list = () => {
        if (++listings === 2) required(f.remote[0]).status = 2;
    };
    assert.deepEqual(await f.send(), { status: 'OK', uploaded: 1, removed: 0 });
    assert.equal(commands(f, 'delete').length, 0);
    assert.equal(commands(f, 'add').length, 1);
});

test('polling backs off without progress and stops at the original attempt deadline', async (t) => {
    const f = setup(t);
    f.hook.add = (source) => {
        source.status = 1;
    };
    assert.equal((await f.send()).status, 'PARCIAL');
    assert.equal(f.clock(), 600_000);
    assert(commands(f, 'list').length < 30);
    assert(f.listBudgets.every((budget) => budget === undefined || budget >= 10_000));
    assert.match(f.log.join(), /Indexação: 0\/1.*prazo restante/);
    assert.equal(commands(f, 'delete').length, 0);
});

test('expired upload receipts get a new bounded indexing window on resume', async (t) => {
    const f = setup(t);
    f.hook.add = (source) => {
        source.status = 1;
    };
    assert.equal((await f.send()).status, 'PARCIAL');
    assert.equal(f.clock(), 600_000);
    const receipt = required(Object.values(required(f.state().pending).intents)[0]);
    assert.equal(receipt.phase, 'processing_timeout');
    let listings = 0;
    f.hook.list = () => {
        if (++listings === 3) required(f.remote[0]).status = 2;
    };
    assert.deepEqual(await f.send(), { status: 'OK', uploaded: 1, removed: 0 });
    assert.equal(f.clock(), 605_000);
    assert.equal(commands(f, 'add').length, 1);
    const active = required(Object.values(f.state().active)[0]);
    assert.equal(active.sourceId, receipt.sourceId);
    assert.equal(active.uploadedAt, receipt.uploadedAt);
    assert.equal(active.operationId, receipt.operationId);
});

test('pending ID resumes after readiness and still requires ownership proof', async (t) => {
    for (const divergent of [false, true]) {
        const name = divergent ? 'divergent marker' : 'valid marker';
        await t.test(name, async (child) => {
            const f = setup(child, {
                state: { state_version: STATE_VERSION, active: { old: { sourceId: 'old' } } },
                remote: [{ id: 'old', title: 'old.md', status: 2 }],
            });
            f.hook.add = (source) => {
                source.status = 1;
            };
            assert.equal((await f.send()).status, 'PARCIAL');
            const source = required(f.remote.find(({ id }) => id === 'new-1'));
            let listings = 0;
            f.hook.list = () => {
                if (++listings === 2) {
                    source.status = 2;
                    if (divergent) source.content = 'unrelated content';
                }
            };
            f.hook.get = (candidate) => {
                if (candidate?.id === source.id) assert.equal(candidate.status, 2);
            };
            const result = await f.send();
            assert.equal(result.status, divergent ? 'PARCIAL' : 'OK');
            assert.equal(commands(f, 'add').length, 1);
            assert.equal(commands(f, 'delete').length, divergent ? 0 : 1);
            assert.equal(
                f.remote.some(({ id }) => id === 'old'),
                divergent,
            );
        });
    }
});

test('rename exit failure and unchanged title are resumed without repeating add', async (t) => {
    for (const code of [0, 1]) {
        const f = setup(t);
        f.hook.rename = () => ({ code, stdout: '' });
        assert.equal((await f.send()).status, 'PARCIAL');
        assert.equal(commands(f, 'add').length, 1);
        assert.equal(required(f.remote[0]).title, 'repo2-code');
        delete f.hook.rename;
        assert.equal((await f.send()).status, 'OK');
        assert.equal(commands(f, 'add').length, 1);
        assert.equal(required(f.remote[0]).title, 'repo2-code.md');
    }
});

test('migration deletes only exact namespace and keeps homonyms and unproven legacy IDs', async (t) => {
    const f = setup(t, { state: { status: 'PARCIAL', legacyIds: ['manual', 'bare', 'other-owner'] } });
    assert.equal((await f.send()).status, 'OK');
    f.remote.push(
        { id: 'manual', title: 'repo2-codigo.md', status: 2 },
        { id: 'bare', title: 'repo2-code.md', status: 2, content: 'manual source' },
        { id: 'other-owner', title: `repo2--sync-${'0'.repeat(16)}-${'a'.repeat(32)}.md`, status: 2 },
        { id: 'wrong-prefix', title: 'other-' + owned(f.task) + '.md', status: 2 },
        { id: 'wrong-extension', title: owned(f.task) + '.txt', status: 2 },
        { id: 'legacy-code', title: owned(f.task, '.1'), status: 2 },
        { id: 'legacy-graph', title: owned(f.task, '-graph-2') + '.txt', status: 2 },
    );
    assert.equal((await f.send()).removed, 2);
    assert.deepEqual(
        commands(f, 'delete').map(([, , id]) => id),
        ['legacy-code', 'legacy-graph'],
    );
    assert.equal(f.remote.filter(({ title }) => title === 'repo2-code.md').length, 2);
    assert(f.remote.some(({ id, title }) => id === 'manual' && title === 'repo2-codigo.md'));
    assert(f.log.some((message) => message.includes('preservada')));
});

test('lost creation response recovers the existing ID by marker after restart', async (t) => {
    const f = setup(t);
    f.hook.add = () => {
        throw new Error('interrupted after creation');
    };
    assert.equal((await f.send()).status, 'PARCIAL');
    const intent = required(Object.values(required(f.state().pending).intents)[0]);
    assert.equal(intent.sourceId, undefined);
    f.remote.push({ id: 'manual', title: 'repo2-code', status: 2, content: 'arquivo manual' });
    assert.equal((await f.send()).status, 'OK');
    assert.equal(required(Object.values(f.state().active)[0]).sourceId, 'new-1');
    assert.equal(commands(f, 'add').length, 1);
    assert.equal(commands(f, 'delete').length, 0);
});

test('multiple ready copies of the same lost operation recover one ID without repeating add', async (t) => {
    const f = setup(t);
    f.hook.add = () => ({ code: 0, stdout: JSON.stringify({ source_id: 'console-only' }) });
    assert.equal((await f.send()).status, 'PARCIAL');
    f.remote.push({ ...required(f.remote[0]), id: 'identical-copy' });
    assert.deepEqual(await f.send(), { status: 'OK', uploaded: 1, removed: 1 });
    assert.equal(required(Object.values(f.state().active)[0]).sourceId, 'identical-copy');
    assert.equal(commands(f, 'add').length, 1);
    assert.equal(f.remote.length, 1);
});

test('unready ambiguous or unavailable recovery stays partial without deleting candidates', async (t) => {
    for (const unavailable of [false, true]) {
        const f = setup(t);
        f.remote.push({ id: 'old', title: owned(f.task), status: 2 });
        f.hook.add = () => ({ code: 0, stdout: JSON.stringify({ source_id: 'console-only' }) });
        assert.equal((await f.send()).status, 'PARCIAL');
        f.remote.push({
            ...required(f.remote.at(-1)),
            id: 'ambiguous',
            content: unavailable ? '' : required(f.remote.at(-1)).content,
        });
        if (!unavailable) {
            for (const source of f.remote) if (source.id !== 'old') source.status = 1;
        }
        assert.equal((await f.send()).status, 'PARCIAL');
        assert.equal(commands(f, 'add').length, 1);
        assert.equal(commands(f, 'delete').length, 0);
        assert.equal(f.remote.length, 3);
    }
});

test('crash after delete is reconciled by confirming absence; active IDs remain durable', async (t) => {
    const f = setup(t, {
        count: 2,
        state: { state_version: STATE_VERSION, active: { old: { sourceId: 'old' } } },
        remote: [{ id: 'old', title: 'old.md', status: 2 }],
    });
    f.hook.delete = () => {
        throw new Error('interrupted after deletion');
    };
    assert.equal((await f.send()).status, 'PARCIAL');
    assert.deepEqual(required(f.state().pending).cleanupIds, ['old']);
    delete f.hook.delete;
    assert.equal((await f.send()).status, 'OK');
    assert.equal(commands(f, 'delete').length, 1);
    assert.equal(commands(f, 'add').length, 2);
    assert.equal(Object.keys(f.state().active).length, 2);
});

test('capacity counts the entire new batch and leaves existing sources untouched', async (t) => {
    const f = setup(t, { count: 3, limit: 3, remote: [{ id: 'old', title: 'old.md', status: 2 }] });
    assert.equal((await f.send()).status, 'PARCIAL');
    assert.deepEqual(commands(f, 'add'), []);
    assert.match(f.log.join(), /atuais=1, pico=4, limite=3/);
    assert.equal(f.remote.length, 1);
});

test('capacity permits 49 existing plus one new source and blocks at 50 existing', async (t) => {
    for (const existing of [49, 50]) {
        const remote = Array.from({ length: existing }, (_, index) => ({
            id: `old-${index}`,
            title: `file-${index}.md`,
            status: 2,
        }));
        const active = { prior: { sourceId: required(remote[0]).id, phase: 'confirmed' } };
        const f = setup(t, { state: { state_version: STATE_VERSION, active }, remote });
        const result = await f.send();
        if (existing === 49) {
            assert.deepEqual(result, { status: 'OK', uploaded: 1, removed: 1 });
            assert.equal(commands(f, 'add').length, 1);
            assert.deepEqual(
                commands(f, 'delete').map(([, , id]) => id),
                ['old-0'],
            );
            assert.equal(f.remote.length, 49);
        } else {
            assert.deepEqual(result, { status: 'PARCIAL', uploaded: 0, removed: 0 });
            assert.deepEqual(commands(f, 'add'), []);
            assert.deepEqual(commands(f, 'delete'), []);
            assert.deepEqual(f.state().active, active);
            assert.deepEqual(required(f.state().pending).intents, {});
            assert.match(f.log.join(), /atuais=50, pico=51, limite=50/);
        }
    }
});

test('concurrent adds persist each result before the other transmissions complete', async (t) => {
    const f = setup(t, { count: 2 });
    const unblock = deferred<void>();
    const firstSaved = deferred<PublicationState>();
    f.hook.add = async ({ id }) => {
        if (id === 'new-2') await unblock.promise;
    };
    const run = f.send({
        save: async (state) => {
            if (Object.values(state.pending?.intents ?? {}).some(({ sourceId }) => sourceId === 'new-1'))
                firstSaved.resolve(state);
        },
        client: notebookClient(async (args) => {
            const command = args[1];
            if (command === 'list') return { code: 0, stdout: JSON.stringify(f.remote) };
            if (command === 'add') {
                const file = required(args[4]);
                const id = `new-${f.remote.length + 1}`;
                const title = path.basename(file);
                f.remote.push({ id, title, status: 2, content: fs.readFileSync(file, 'utf8') });
                await f.hook.add?.({ id, title, status: 2 });
                return { code: 0, stdout: JSON.stringify({ source_type: 'file', source_id: id, title }) };
            }
            return { code: 0, stdout: JSON.stringify(f.remote.find(({ id }) => id === args[2])) };
        }),
    });
    const partial = await firstSaved.promise;
    assert.equal(Object.values(required(partial.pending).intents).filter(({ sourceId }) => sourceId).length, 1);
    unblock.resolve();
    assert.deepEqual(await run, { status: 'OK', uploaded: 2, removed: 0 });
});

test('a repeated generation reuses confirmed source IDs without uploading or deleting them', async (t) => {
    const f = setup(t, { count: 2, limit: 2 });
    assert.equal((await f.send()).status, 'OK');
    const ids = f.remote.map(({ id }) => id);
    const reads = commands(f, 'get').length;
    assert.deepEqual(await f.send(), { status: 'OK', uploaded: 0, removed: 0 });
    assert.equal(commands(f, 'get').length - reads, 2);
    assert.deepEqual(
        f.remote.map(({ id }) => id),
        ids,
    );
    assert.equal(commands(f, 'add').length, 2);
    assert.equal(commands(f, 'delete').length, 0);
});

test('a lost journal adopts marked sources and removes only proved identical copies', async (t) => {
    const f = setup(t, { count: 2 });
    assert.equal((await f.send()).status, 'OK');
    const original = required(f.remote[0]);
    f.remote.push({ ...original, id: 'duplicate' });
    f.remote.push({ id: 'manual', title: original.title, status: 2, content: 'manual source without ownership' });
    assert.deepEqual(await f.send({ previous: undefined }), { status: 'OK', uploaded: 0, removed: 1 });
    assert.equal(commands(f, 'add').length, 2);
    assert.equal(f.remote.length, 3);
    assert(f.remote.some(({ id }) => id === 'manual'));
    assert.equal(Object.keys(f.state().active).length, 2);
});

test('after journal loss, a smaller hybrid batch retires only proven code and context parts', async (t) => {
    const f = setup(t, { count: 2 });
    const oldIds = [];
    for (const category of ['code', 'context']) {
        for (const part of [0, 1]) {
            const id = `old-${category}-${part}`;
            const marker = transportMarker({
                owner: hashIdentity(f.task.stateKey).slice(0, 16),
                artifactKey: hashIdentity([category, part]),
                snapshotId: 'c'.repeat(64),
                generationId: 'd'.repeat(64),
                digest: sha256(id),
                operationId: `10000000-0000-4000-8000-${String(oldIds.length).padStart(12, '0')}`,
            });
            const title = artifactTitle(`repo2-${category}`, part, 2);
            f.remote.push({ id, title, status: 2, content: `${marker}\n\n${id}` });
            oldIds.push(id);
        }
    }
    const manual = { id: 'manual', title: 'repo2-code-parte-a.md', status: 2, content: 'manual' };
    const unrelated = { id: 'unrelated', title: 'repo2-contextual-parte-b.md', status: 2 };
    f.remote.push(manual, unrelated);
    assert.deepEqual(await f.send({ previous: undefined }), { status: 'OK', uploaded: 2, removed: 4 });
    assert.deepEqual(
        commands(f, 'delete')
            .map(([, , id]) => id)
            .sort(),
        oldIds.sort(),
    );
    assert(f.remote.includes(manual) && f.remote.includes(unrelated));
    assert.deepEqual(
        f.remote.filter(({ id }) => id.startsWith('new-')).map(({ title }) => title),
        ['repo2-code.md', 'repo2-context.md'],
    );
});

test('an unreadable source in the publication namespace prevents a replacement upload', async (t) => {
    const f = setup(t, { remote: [{ id: 'unreadable', title: 'repo2-code.md', status: 2 }] });
    assert.equal((await f.send()).status, 'PARCIAL');
    assert.equal(commands(f, 'add').length, 0);
    assert.equal(commands(f, 'delete').length, 0);
});

test('an unowned homonym blocks an upload instead of introducing another equal title', async (t) => {
    const f = setup(t, {
        remote: [{ id: 'manual', title: 'repo2-code.md', status: 2, content: 'a manually maintained document' }],
    });
    assert.equal((await f.send()).status, 'PARCIAL');
    assert.equal(commands(f, 'add').length, 0);
    assert.equal(commands(f, 'delete').length, 0);
    assert.match(f.log.join('\n'), /colisão|colisao/i);
});

test('48 sources with nine proved duplicate copies can publish nine replacements within a limit of 50', async (t) => {
    const f = setup(t, { count: 9, limit: 50 });
    const { survivors, duplicates } = addOldCopies(f);
    for (let index = 0; index < 30; index++) {
        f.remote.push({ id: `manual-${index}`, title: `unrelated-${index}.md`, status: 2 });
    }
    assert.equal(f.remote.length, 48);
    f.hook.add = () => {
        assert(survivors.every(({ id }) => f.remote.some((source) => source.id === id)));
        assert(duplicates.every(({ id }) => !f.remote.some((source) => source.id === id)));
        assert(f.remote.length <= 50);
    };
    assert.deepEqual(await f.send(), { status: 'OK', uploaded: 9, removed: 18 });
    const firstAdd = f.events.findIndex(([, command]) => command === 'add');
    assert.equal(f.events.slice(0, firstAdd).filter(([, command]) => command === 'delete').length, 9);
    assert.equal(commands(f, 'add').length, 9);
    assert.equal(f.remote.length, 39);
    assert.equal(f.remote.filter(({ id }) => id.startsWith('manual-')).length, 30);
});

test('insufficient capacity after removing every duplicate leaves all sources untouched', async (t) => {
    const f = setup(t, { count: 2, limit: 3 });
    addOldCopies(f);
    assert.equal((await f.send()).status, 'PARCIAL');
    assert.equal(f.remote.length, 4);
    assert.equal(commands(f, 'add').length, 0);
    assert.equal(commands(f, 'delete').length, 0);
});

test('pre-upload deduplication refuses stale or unready proof for the survivor and duplicate', async (t) => {
    for (const change of ['survivor absent', 'survivor content', 'survivor processing', 'duplicate processing']) {
        await t.test(change, async (child) => {
            const f = setup(child, { limit: 2 });
            const { survivors, duplicates } = addOldCopies(f);
            const survivor = required(survivors[0]);
            const duplicate = required(duplicates[0]);
            let listings = 0;
            f.hook.list = () => {
                if (++listings !== 2) return;
                if (change === 'survivor absent') f.remote.splice(f.remote.indexOf(survivor), 1);
                if (change === 'survivor content') survivor.content = 'replaced by manual content';
                if (change === 'survivor processing') survivor.status = 1;
                if (change === 'duplicate processing') duplicate.status = 1;
            };
            assert.equal((await f.send()).status, 'PARCIAL');
            assert.equal(commands(f, 'delete').length, 0);
            assert.equal(commands(f, 'add').length, 0);
            assert(f.remote.some(({ id }) => id === duplicate.id));
        });
    }
});

test('a crash after redundant deletion preserves the survivor and resumes without deleting the last backup', async (t) => {
    const f = setup(t, { limit: 2 });
    const { survivors, duplicates } = addOldCopies(f);
    const survivor = required(survivors[0]);
    f.hook.delete = () => {
        throw new Error('interrupted after redundant deletion');
    };
    assert.equal((await f.send()).status, 'PARCIAL');
    assert.equal(commands(f, 'add').length, 0);
    assert.deepEqual(
        f.remote.map(({ id }) => id),
        [survivor.id],
    );
    assert(required(f.state().pending).legacyOwnedIds.includes(survivor.id));
    assert(required(f.state().pending).legacyOwnedIds.includes(required(duplicates[0]).id));
    delete f.hook.delete;
    f.hook.add = () => assert(f.remote.some(({ id }) => id === survivor.id));
    assert.deepEqual(await f.send(), { status: 'OK', uploaded: 1, removed: 1 });
    assert.deepEqual(
        f.remote.map(({ id }) => id),
        ['new-1'],
    );
    assert.equal(commands(f, 'add').length, 1);
});

test('a marked current source still processing after journal loss is adopted instead of uploaded again', async (t) => {
    const f = setup(t);
    assert.equal((await f.send()).status, 'OK');
    const source = required(f.remote[0]);
    source.status = 1;
    let listings = 0;
    f.hook.list = () => {
        if (++listings === 3) source.status = 2;
    };
    assert.deepEqual(await f.send({ previous: undefined }), { status: 'OK', uploaded: 0, removed: 0 });
    assert.equal(commands(f, 'add').length, 1);
    assert.equal(f.clock(), 5000);
});

test('an adopted source remains protected from stale cleanup IDs after an interrupted confirmation', async (t) => {
    const f = setup(t);
    assert.equal((await f.send()).status, 'OK');
    const source = required(f.remote[0]);
    const active = required(Object.values(f.state().active)[0]);
    const previous = {
        ...f.state(),
        status: 'PARCIAL',
        pending: {
            generationId: f.manifest.generation_id,
            baselineSourceIds: [source.id],
            legacyOwnedIds: [source.id],
            adoptedSourceIds: [source.id],
            intents: { [required(f.manifest.artifacts[0]).artifactKey]: active },
            cleanupIds: [source.id],
        },
    };
    assert.deepEqual(await f.send({ previous }), { status: 'OK', uploaded: 0, removed: 0 });
    assert.equal(commands(f, 'add').length, 1);
    assert.equal(commands(f, 'delete').length, 0);
    assert.equal(f.remote[0]?.id, source.id);
});
