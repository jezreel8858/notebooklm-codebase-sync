import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import { limits } from '../src/application/local/retrieval.ts';
import { hashIdentity, sha256 } from '../src/shared/identity.ts';
import type { Fields } from '../tools/workflow-history.ts';
import { obj, request, workspace } from './helpers/workflow-local.ts';

function project(name: string) {
    return {
        id: sha256('id-' + name),
        name,
        repo: 'repo/' + name,
        branch: 'branch-' + name,
        snapshot: sha256('tree-' + name),
        commit: sha256('commit-' + name).slice(0, 40),
        profile: 'all',
    };
}
const front = project('front');
const back = project('back');
const storage = project('storage');
const pick = { projects: [front.id], method: 'single' };

function scenario(t: TestContext, scope: Fields = {}, extra = 0, environments = ['dev']) {
    const ws = workspace(t);
    const grant = sha256('project-grant');
    ws.configure('local', grant);
    const additions = Array.from({ length: extra }, (_, index) => project('additional-' + index));
    const projects = [front, back, storage, ...additions];
    const relations = [
        { source: front.id, targets: [back.id], resolution: 'resolved' },
        { source: back.id, targets: [storage.id], resolution: 'resolved' },
        ...additions.map((p) => ({ source: front.id, targets: [p.id], resolution: 'resolved' })),
    ];
    withWorkflowDb(ws.root, (db) => {
        for (const p of projects)
            db.prepare(
                "INSERT INTO local_generations(id,territory,generation,manifest_identity,status) VALUES (?,?,?,?,'ready')",
            ).run(p.id, p.id.slice(0, 16), p.id, p.snapshot);
        for (const environment of environments) {
            const body = { scope: grant, environment, projects, relations, partial: false, unavailable: [] };
            const id = hashIdentity(body);
            db.prepare('INSERT INTO local_catalogs VALUES (?,?,?,0,?)').run(
                id,
                grant,
                environment,
                JSON.stringify(body),
            );
            for (const p of projects) db.prepare('INSERT INTO local_members VALUES (?,?)').run(id, p.id);
        }
    });
    const first = ws.start();
    const prompt = ws.next(
        ws.complete(
            first,
            ws.make(first, {
                router: 'agent-router',
                status: 'READY',
                route_id: 'SUPPORT_NOTEBOOK',
                delivery_mode: 'CHAT',
                objective: request,
                scope: { sources: [], ...scope },
                output_requirements: {},
            }),
        ),
    );
    const resolve = (args: Fields = {}, step = prompt) =>
        ws.run('resolve_local_context', step, { terms: ['front'], ...args });
    return { ...ws, prompt, resolve };
}

test('T34 one-hop selection retains the confirmed project separately from the fixed set', (t) => {
    const { root, resolve } = scenario(t);
    assert.deepEqual(resolve().recommended, [front.id]);
    const result = resolve(pick);
    assert.equal(result.status, 'CATALOG_READY', JSON.stringify(result));
    assert.deepEqual(result.projects, [front.id, back.id]);
    assert.equal(result.method, 'single');
    withWorkflowDb(root, (db) => {
        const row = db.prepare('SELECT choice,projects FROM local_selection').get()!;
        assert.deepEqual(JSON.parse(String(row.choice)).projects, [front.id]);
        assert.deepEqual(JSON.parse(String(row.projects)), result.projects);
    });
});

test('T35 exact replay returns the same references without pinning or debiting again', (t) => {
    const { root, resolve } = scenario(t);
    const args = { ...pick, catalog_id: resolve().catalog_id };
    const selected = resolve(args);
    assert.equal(selected.status, 'CATALOG_READY');
    const time = withWorkflowDb(root, (db) => {
        db.exec("CREATE TRIGGER no_repin BEFORE INSERT ON local_pins BEGIN SELECT RAISE(ABORT, 'repin'); END");
        return db.prepare('SELECT active_ms FROM local_time_budget').get()!.active_ms;
    });
    assert.equal(JSON.stringify(resolve(args)), JSON.stringify(selected));
    withWorkflowDb(root, (db) =>
        assert.equal(db.prepare('SELECT active_ms FROM local_time_budget').get()!.active_ms, time),
    );
});

test('T36 recovery without a choice never adds a second hop', (t) => {
    const { resolve } = scenario(t);
    const selected = resolve(pick);
    assert.equal(selected.status, 'CATALOG_READY');
    assert.deepEqual(resolve({ terms: ['storage'] }), selected);
});

test('T37 a different original choice, even the expanded set, is rejected', (t) => {
    const { resolve } = scenario(t);
    const selected = resolve(pick);
    assert.equal(selected.status, 'CATALOG_READY');
    for (const projects of [[back.id], selected.projects])
        assert.equal(resolve({ ...pick, projects }).workflow_error, 'LOCAL_SELECTION');
    assert.deepEqual(resolve(), selected);
});

function noLeak(result: Fields) {
    const serialized = JSON.stringify(result);
    for (const hidden of [back, storage])
        for (const value of [hidden.name, hidden.id, hidden.branch, hidden.commit.slice(0, 12), hidden.snapshot])
            assert(!serialized.includes(value), value);
}
test('T38 environment and repository filter options, recommendations and automatic expansion', (t) => {
    const { resolve } = scenario(t, { repositories: [front.repo], environment: 'dev' }, 0, ['dev', 'qa']);
    const options = resolve({ terms: ['back'] });
    assert.equal(options.environment, 'dev');
    assert.deepEqual(options.recommended, []);
    assert(Array.isArray(options.projects) && options.projects.length === 1);
    noLeak(options);
    const selected = resolve(pick);
    assert.deepEqual(selected.projects, [front.id]);
    assert.deepEqual(selected.gaps, ['expansion_restricted']);
    noLeak(selected);
});

test('T39 the origin commit is applicable before the automatic dependency is considered', (t) => {
    const { resolve } = scenario(t, { revision: front.commit });
    const options = resolve();
    assert.deepEqual(options.recommended, [front.id]);
    noLeak(options);
    assert.equal(resolve(pick).status, 'CATALOG_READY');
});

test('T40 a revision mismatch omits the dependency and preserves the gap on replay', (t) => {
    const { resolve } = scenario(t, { revision: front.commit.slice(0, 12) });
    const selected = resolve(pick);
    assert.deepEqual(selected.projects, [front.id]);
    assert.deepEqual(selected.gaps, ['expansion_restricted']);
    noLeak(selected);
    assert.deepEqual(resolve(pick), selected);
    assert.deepEqual(resolve(), selected);
});

test('T41 an explicit out-of-scope project is refused before pinning', (t) => {
    const { root, resolve } = scenario(t, { revision: front.commit });
    for (const projects of [[back.id], [front.id, back.id]]) {
        const result = resolve({ ...pick, projects });
        assert.equal(result.workflow_error, 'LOCAL_PROJECT');
        noLeak(result);
    }
    withWorkflowDb(root, (db) => assert.equal(db.prepare('SELECT count(*) n FROM local_pins').get()!.n, 0));
});

test('T42 the original answer, method, page, terms and digest remain bound after confirmation', (t) => {
    const { resolve } = scenario(t);
    const page = resolve();
    const input = {
        method: 'ask_questions',
        projects: [front.id],
        catalog_sha256: page.catalog_sha256,
        user_answer: '1',
    };
    const selected = resolve(input);
    assert.equal(selected.status, 'CATALOG_READY');
    assert.deepEqual(resolve(input), selected);
    for (const change of [
        { user_answer: '2' },
        { method: 'root_chat' },
        { catalog_sha256: sha256('other') },
        { page: 1 },
        { terms: ['back'] },
    ])
        assert.equal(resolve({ ...input, ...change }).workflow_error, 'LOCAL_SELECTION');
});

test('T42 root_chat replay binds the observed answer from the clarification', (t) => {
    const { resolve, prompt, next, make, complete } = scenario(t);
    const page = resolve();
    const waiting = complete(
        prompt,
        make(
            prompt,
            {
                status: 'NEEDS_CLARIFICATION',
                question: null,
                clarification: page.clarification,
            },
            'pending',
        ),
    );
    const resumed = next(waiting, { resolution: 'Projeto escolhido', payload: { user_answer: '1' } });
    const input = { method: 'root_chat', projects: [front.id], catalog_sha256: page.catalog_sha256 };
    const selected = resolve(input, resumed);
    assert.equal(selected.status, 'CATALOG_READY');
    assert.deepEqual(resolve(input, resumed), selected);
    assert.equal(resolve({ ...input, user_answer: '1' }, resumed).workflow_error, 'LOCAL_SELECTION');
});

test('T43 expansion stays within the project limit and never follows a second hop', (t) => {
    const { resolve } = scenario(t, {}, limits.projects);
    const selected = resolve(pick);
    assert(Array.isArray(selected.projects) && selected.projects.length === limits.projects);
    assert(!selected.projects.includes(storage.id));
    assert.deepEqual(selected.gaps, ['expansion_limit']);
    assert.deepEqual(resolve(pick), selected);
});

test('T44 a restarted server reuses the durable selection and detects corrupted choices', (t) => {
    const { root, resolve, restart } = scenario(t);
    const selected = resolve(pick);
    assert.equal(selected.status, 'CATALOG_READY');
    restart();
    assert.deepEqual(resolve(pick), selected);
    assert.deepEqual(resolve(), selected);
    withWorkflowDb(root, (db) => {
        const choice = obj(JSON.parse(String(db.prepare('SELECT choice FROM local_selection').get()!.choice)));
        db.prepare('UPDATE local_selection SET choice=?').run(JSON.stringify({ ...choice, projects: [back.id] }));
    });
    assert.equal(resolve().workflow_error, 'LOCAL_SELECTION');
});

test('T44 a legacy selection without an original choice only recovers the fixed set', (t) => {
    const { root, resolve } = scenario(t);
    const selected = resolve(pick);
    assert.equal(selected.status, 'CATALOG_READY');
    withWorkflowDb(root, (db) => db.exec('UPDATE local_selection SET choice=NULL'));
    assert.equal(resolve(pick).workflow_error, 'LOCAL_SELECTION_LEGACY');
    const recovered = resolve();
    assert.deepEqual(recovered.projects, selected.projects);
    assert.deepEqual(recovered.gaps, ['LOCAL_SELECTION_LEGACY']);
});

test('T45 revoked scope blocks both replay and recovery', (t) => {
    const { resolve, configure } = scenario(t);
    assert.equal(resolve(pick).status, 'CATALOG_READY');
    configure('local');
    for (const input of [pick, {}]) assert.equal(resolve(input).workflow_error, 'LOCAL_SCOPE_DENIED');
});
