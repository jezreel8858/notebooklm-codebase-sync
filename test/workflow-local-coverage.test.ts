import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { generateArtifacts, generationMetadata } from '../src/application/generation/artifacts.ts';
import { collectIntegrationFacts } from '../src/application/integration/collect.ts';
import { reconcileIntegrations } from '../src/application/integration/reconcile.ts';
import { localCatalog, registerLocalCatalog } from '../src/application/local/catalog.ts';
import { activeTimeLimitMs } from '../src/application/local/retrieval.ts';
import { loadPipelineConfig } from '../src/infrastructure/config/config.ts';
import { withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import { hashIdentity, sha256 } from '../src/shared/identity.ts';
import type { Fields } from '../tools/workflow-history.ts';
import { canonical, hash } from '../tools/workflow-packet.ts';
import { migrateWorkflowDb } from '../tools/workflow-storage.ts';
import { integrationFixture } from './helpers/integration-fixture.ts';
import { flow, obj, ref, workspace } from './helpers/workflow-local.ts';

async function fixture(t: TestContext) {
    const ws = workspace(t);
    const config = path.join(ws.root, 'projects.json');
    const repos = ['front', 'back'].map((name) => ({
        name,
        url: 'https://example.invalid/' + name,
        integrations: { serviceId: name, httpBaseUrls: name === 'back' ? ['https://api.invalid'] : [] },
    }));
    fs.writeFileSync(
        config,
        JSON.stringify({
            defaults: { enableCodegraph: false, enableUpload: false },
            profiles: { springboot: {} },
            groups: [{ id: 'orders', repos }],
        }),
    );
    const { tasks } = await loadPipelineConfig(config);
    const sources = tasks.map((task) => {
        const code =
            task.repoSlug === 'front'
                ? {
                      'client.ts': [
                          "import { HttpClient } from '@angular/common/http';",
                          'export class Client {',
                          'constructor(private http: HttpClient) {}',
                          'approve(total: number) { return total >= 10; }',
                          "send() { return this.http.post('https://api.invalid/orders', {}); }",
                          '}',
                      ].join('\n'),
                  }
                : {
                      'Server.java': [
                          'import org.springframework.web.bind.annotation.*;',
                          '@RestController',
                          'class Server {',
                          '@PostMapping("/orders")',
                          'public void submit() {}',
                          '}',
                      ].join('\n'),
                  };
        const input = integrationFixture(code, task.integrations);
        const tree = sha256(task.stateKey).slice(0, 40);
        Object.assign(input, { projectKey: task.stateKey, sourceName: task.sourceName, notebookId: task.notebookId });
        Object.assign(input.snapshot.meta, {
            repo_identity: task.url,
            branch: task.branch,
            tree,
            commit: sha256(tree).slice(0, 40),
            snapshot_id: hashIdentity(['git-tree', tree]),
        });
        return { task, input, facts: { ...collectIntegrationFacts(input), localGroupId: task.groupId } };
    });
    const { projections } = reconcileIntegrations(sources.map((p) => p.facts));
    const generations = sources.map(({ task, input: { snapshot, selected } }) => {
        const integrations = projections.get(task.stateKey)!;
        const meta = generationMetadata(snapshot, task, {}, {}, 'fixture', integrations);
        const directory = path.join(
            ws.root,
            'repos',
            '.artifacts',
            hashIdentity(task.stateKey).slice(0, 16),
            meta.generation_id,
        );
        fs.mkdirSync(directory, { recursive: true });
        const manifest = generateArtifacts({ directory, task, snapshot, selected, meta, integrations });
        return { task, directory, manifestSha256: hashIdentity(manifest) };
    });
    const catalog = withWorkflowDb(ws.root, (db) => {
        const [id] = registerLocalCatalog(db, ws.root, tasks, generations, false);
        return localCatalog(db, id!);
    })!;
    const front = catalog.projects.find((p) => p.name === 'front')!;
    const back = catalog.projects.find((p) => p.name === 'back')!;
    assert.equal(catalog.relations[0]?.resolution, 'resolved');
    assert.equal(catalog.relations[0]?.source, front.id);
    assert.deepEqual(catalog.relations[0]?.targets, [back.id]);
    ws.configure('local', catalog.scope);
    function preparePrompt(scope: Fields, mode: string, parent?: Fields) {
        const question =
            mode === 'method'
                ? 'Explique o método approve de front.'
                : 'Como front envia o pedido ao serviço de destino?';
        const router = ws.start({
            payload: { request: question },
            ...(parent && { parent_workflow_id: flow(parent).workflow_id }),
        });
        const prompt = ws.next(
            ws.complete(
                router,
                ws.make(router, {
                    router: 'agent-router',
                    status: 'READY',
                    route_id: 'SUPPORT_NOTEBOOK',
                    delivery_mode: 'CHAT',
                    objective: question,
                    scope: { sources: [], ...scope },
                    output_requirements: {},
                }),
            ),
        );
        const terms = ['front'];
        const selection = { terms, ...(!parent && { method: 'single', projects: [front.id] }) };
        const selected = ws.run('resolve_local_context', prompt, selection);
        assert.equal(selected.status, 'CATALOG_READY', JSON.stringify(selected));
        assert.deepEqual(ws.run('resolve_local_context', prompt, selection), selected);
        const prepare = { question, mode, requirements: [question], diagram_required: false };
        const prepared = ws.run('prepare_local_consultation', prompt, prepare);
        assert(prepared.receipt, JSON.stringify(prepared));
        return { selected, prepared, prompt };
    }
    function prepareRound(scope: Fields, mode: string, parent?: Fields) {
        const { selected, prepared, prompt } = preparePrompt(scope, mode, parent);
        const consultant = ws.next(ws.complete(prompt, prepared.receipt));
        ws.restart();
        const recovered = ws.run('prepare_local_consultation', consultant);
        assert.deepEqual(recovered.prepared_ref, prepared.prepared_ref);
        assert.deepEqual(recovered.preparation, prepared.preparation);
        return { selected, prepared, recovered, consultant, prompt };
    }
    function evidence(consultant: Fields) {
        const search = ws.run('search_local_evidence', consultant, { terms: ['client.ts'] });
        assert(Array.isArray(search.hits), JSON.stringify(search));
        const evidence_ref = obj(search.hits.find((h) => obj(h).kind === 'code')).evidence_ref;
        const read = ws.run('read_local_evidence', consultant, { evidence_ref });
        assert.match(String(read.text), /approve/);
        const answer = {
            status: 'OK',
            conclusion: 'O cliente exige um total de pelo menos 10.',
            evidence: [evidence_ref],
            limitations: [],
            findings: [{ text: 'approve compara o total com 10.', support: 'supported', refs: [evidence_ref] }],
        };
        const finalize = (changes: Fields = {}) =>
            ws.run('finalize_local_report', consultant, { result: { ...answer, ...changes } });
        const recover = () => ws.run('recover_local_report', consultant);
        return { search, read, finalize, recover };
    }
    function begin(scope: Fields, mode: string, parent?: Fields) {
        const round = prepareRound(scope, mode, parent);
        return { ...round, ...evidence(round.consultant) };
    }
    function deliver(consultant: Fields, saved: Fields) {
        const gate = ws.complete(consultant, saved.receipt);
        assert.equal(obj(gate.history).status, 'AWAITING_USER_DECISION');
        const done = ws.call('record_workflow', {
            ...flow(gate),
            checkpoint: obj(gate.history).checkpoint,
            review_decision: 'DELIVER',
        });
        assert.equal(obj(done.history).status, 'END', JSON.stringify(done));
        return done;
    }
    return { ...ws, begin, preparePrompt, prepareRound, evidence, deliver, front, back };
}

test('a real HTTP projection carries the selected gap through preparation, recovery and G11', async (t) => {
    const f = await fixture(t);
    const scope = { revision: f.front.commit, discover_integrations: true };
    const round = f.begin(scope, 'integration');
    assert.deepEqual(round.selected.projects, [f.front.id]);
    assert.deepEqual(round.selected.gaps, ['expansion_restricted']);
    assert.deepEqual(obj(round.recovered.preparation).selection_gaps, round.selected.gaps);
    const packet = f.call('read_workflow_context', obj(obj(round.consultant.dispatch).context_ref));
    assert.match(JSON.stringify(packet), /expansion_restricted/);
    assert.equal(round.finalize().workflow_error, 'LOCAL_INCOMPLETE_COVERAGE');
    assert.equal(
        round.finalize({ scope_justification: 'Apenas um método.' }).workflow_error,
        'LOCAL_SCOPE_JUSTIFICATION',
    );
    assert.equal(round.finalize({ coverage: { partial: false, gaps: [] } }).decision, 'INVALID_WORKFLOW');
    assert.equal(
        f.run('prepare_local_consultation', round.consultant, { selection_gaps: [] }).decision,
        'INVALID_WORKFLOW',
    );
    const saved = round.finalize({ status: 'PARCIAL', limitations: ['Sem comprovação do processamento no destino.'] });
    assert(saved.receipt, JSON.stringify(saved));
    const report = round.recover();
    assert.deepEqual(report.receipt, saved.receipt);
    const result = obj(obj(saved.receipt).result);
    assert.deepEqual(obj(result.coverage).gaps, ['expansion_restricted']);
    assert.equal(obj(result.coverage).partial, true);
    assert.equal(obj(result.coverage).catalog_partial, false);
    assert.match(String(report.markdown), /expansion_restricted/);
    const visible = JSON.stringify([round, report, packet]);
    for (const forbidden of [
        f.back.name,
        f.back.id,
        f.back.repo,
        f.back.snapshot,
        f.back.manifest,
        f.back.commit!,
        f.back.generation,
        'Server.java',
    ])
        assert(!visible.includes(forbidden), forbidden);
    const delivered = f.deliver(round.consultant, saved);
    const child = f.begin(scope, 'integration', delivered);
    assert.deepEqual(child.selected.projects, round.selected.projects);
    assert.deepEqual(obj(child.recovered.preparation).selection_gaps, round.selected.gaps);
    assert.deepEqual(round.recover(), { ...report, next_action: 'COMPLETE' });
});

test('a strictly local method can justify a peripheral expansion restriction without hiding it', async (t) => {
    const f = await fixture(t);
    const round = f.begin({ repositories: ['front'], discover_integrations: false }, 'method');
    assert.deepEqual(round.selected.gaps, ['expansion_restricted']);
    assert.equal(round.finalize().workflow_error, 'LOCAL_INCOMPLETE_COVERAGE');
    const scope_justification = 'A comparação no método approve é local e independe da resposta HTTP.';
    const saved = round.finalize({ scope_justification });
    assert(saved.receipt, JSON.stringify(saved));
    const report = round.recover();
    const result = obj(obj(report.receipt).result);
    assert.equal(result.status, 'OK');
    assert.equal(obj(result.coverage).partial, false);
    assert.deepEqual(obj(result.coverage).gaps, ['expansion_restricted']);
    assert.match(String(report.markdown), /expansion_restricted/);
    assert(String(report.markdown).includes(scope_justification));
});

test('an interruption belongs to the child attempt and still permits an honest searched abstention', async (t) => {
    const f = await fixture(t);
    const parent = f.begin({}, 'integration');
    assert.deepEqual(parent.selected.projects, [f.front.id, f.back.id]);
    assert.deepEqual(parent.selected.gaps, []);
    assert.deepEqual(obj(parent.prepared.preparation).selection_gaps, []);
    const saved = parent.finalize();
    assert(saved.receipt, JSON.stringify(saved));
    const delivered = f.deliver(parent.consultant, saved);
    const original = parent.recover();
    const completed = obj(obj(original.receipt).result);
    assert.equal(completed.status, 'OK');
    assert.equal(obj(completed.coverage).selection_known, true);
    assert.equal(obj(completed.coverage).partial, false);
    assert.equal(obj(completed.coverage).budget_exhausted, false);
    const child = f.prepareRound({}, 'integration', delivered);
    const fresh = f.prepareRound({}, 'integration');
    const lookup = (step: Fields, query: string) => f.run('search_local_evidence', step, { terms: [query] });
    assert.deepEqual(lookup(child.consultant, 'no-such-symbol').hits, []);
    let now = 0;
    t.mock.method(performance, 'now', () => (now += activeTimeLimitMs));
    const abstain = (step: Fields) =>
        f.run('finalize_local_report', step, {
            result: {
                status: 'PARCIAL',
                abstention: true,
                evidence: [],
                findings: [],
                limitations: ['Evidência insuficiente.'],
            },
        });
    assert.equal(lookup(fresh.consultant, 'client.ts').workflow_error, 'LOCAL_TIME_BUDGET');
    assert.equal(abstain(fresh.consultant).workflow_error, 'LOCAL_SEARCH_REQUIRED');
    assert.equal(lookup(child.consultant, 'approve').workflow_error, 'LOCAL_TIME_BUDGET');
    f.restart();
    const partial = abstain(child.consultant);
    assert(partial.receipt, JSON.stringify(partial));
    const result = obj(obj(partial.receipt).result);
    assert.equal(obj(result.coverage).budget_exhausted, true);
    assert.equal(result.abstention, true);
    assert.equal(obj(result.verification).references, 'NOT_APPLICABLE');
    const gate = f.complete(child.consultant, partial.receipt);
    const recovered = f.run('recover_local_report', child.consultant);
    assert.equal(recovered.next_action, 'PRESENT_REPORT');
    assert.equal(obj(recovered.presentation).round, 2);
    assert.equal(obj(recovered.presentation).checkpoint, obj(gate.history).checkpoint);
    assert.deepEqual(recovered.receipt, partial.receipt);
    assert.deepEqual(parent.recover(), original);
    withWorkflowDb(f.root, (db) =>
        db
            .prepare('UPDATE investigations SET parent_id=? WHERE id=?')
            .run(String(flow(fresh.consultant).workflow_id), String(flow(child.consultant).workflow_id)),
    );
    assert.equal(f.run('recover_local_report', child.consultant).workflow_error, 'LOCAL_REVIEW_INTEGRITY');
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
const previous = 'fecb7d5bdb23d6e07537e0e5a69f63a0ea69bbd98496f47121f03aaa39a79881';

// Model the sealed v5 body before accepting the preparation receipt. Keep the original choice and digest.
function historical(f: Fixture, scope: Fields, mode = 'integration') {
    const { prompt, prepared } = f.preparePrompt(scope, mode);
    const { selection_gaps: _, local_method: _method, ...body } = obj(prepared.preparation);
    withWorkflowDb(f.root, (db) =>
        db
            .prepare('UPDATE local_preparations SET body=?,digest=? WHERE workflow_id=?')
            .run(canonical(body), hash(body), String(flow(prompt).workflow_id)),
    );
    const original = f.run('prepare_local_consultation', prompt);
    assert.deepEqual(original.preparation, body);
    const ready = f.complete(prompt, original.receipt);
    return { original, ready };
}

function migrate(f: Fixture, step: Fields) {
    const { workflow_id } = flow(step);
    withWorkflowDb(f.root, (db) => {
        db.prepare('UPDATE investigations SET contract_sha256=? WHERE id=?').run(previous, String(workflow_id));
        db.exec('DROP TABLE local_interruptions; PRAGMA user_version=5');
    });
    const upgraded = migrateWorkflowDb(f.root);
    assert('backup' in upgraded && upgraded.previous_schema === 5 && upgraded.schema === 6);
    assert.deepEqual(migrateWorkflowDb(f.root), { storage: 'sqlite', upgraded: false, schema: 6 });
    f.restart();
    const resumed = f.call('resume_workflow', { workflow_id });
    assert.equal(resumed.can_dispatch, false);
    const offer = obj(resumed.contract_upgrade);
    assert.equal(offer.from_sha256, previous);
    const updated = f.call('prepare_workflow', offer);
    assert.equal(updated.decision, 'UPGRADED', JSON.stringify(updated));
    assert.equal(updated.can_dispatch, false);
    assert.deepEqual(flow(updated), flow(step));
    return updated;
}

function payload(f: Fixture, consultant: Fields) {
    const packet = f.call('read_workflow_context', obj(obj(consultant.dispatch).context_ref));
    return obj(obj(obj(packet.context).handoff).payload);
}
function frozen(f: Fixture) {
    return withWorkflowDb(f.root, (db) => ({
        preparation: db.prepare('SELECT * FROM local_preparations').get(),
        selection: db.prepare('SELECT * FROM local_selection').get(),
        pins: db.prepare('SELECT * FROM local_pins').all(),
        history: db
            .prepare(
                "SELECT handoff,receipt,projection_sha256 FROM workflow_attempts WHERE task<>'CONSULT_ARTIFACTS' ORDER BY rowid",
            )
            .all(),
    }));
}
const partial = { status: 'PARCIAL', limitations: ['Sem confirmação do comportamento no destino.'] };

test('T03 T08 T09 a new consultation projects the verified restriction without rewriting the v5 preparation', async (t) => {
    const f = await fixture(t);
    const { original, ready } = historical(f, { revision: f.front.commit });
    const before = frozen(f);
    const consultant = f.next(migrate(f, ready));
    const recovered = f.run('prepare_local_consultation', consultant);
    assert.deepEqual(recovered.prepared_ref, original.prepared_ref);
    assert.deepEqual(recovered.preparation, original.preparation);
    assert.deepEqual(payload(f, consultant), {
        prepared_ref: original.prepared_ref,
        selection_gaps: ['expansion_restricted'],
    });
    assert.deepEqual(frozen(f), before);
});

test('T06 a sealed current preparation that contradicts the verified choice cannot authorize a consultation', async (t) => {
    const f = await fixture(t);
    const { prompt, prepared } = f.preparePrompt({ revision: f.front.commit }, 'integration');
    assert.deepEqual(obj(prepared.preparation).selection_gaps, ['expansion_restricted']);
    const body = { ...obj(prepared.preparation), selection_gaps: [] };
    withWorkflowDb(f.root, (db) =>
        db.prepare('UPDATE local_preparations SET body=?,digest=?').run(canonical(body), hash(body)),
    );
    const recovered = f.run('prepare_local_consultation', prompt);
    const ready = f.complete(prompt, recovered.receipt);
    const rejected = f.next(ready);
    assert.equal(rejected.workflow_error, 'LOCAL_SELECTION');
    assert.equal(rejected.can_dispatch, false);
    assert.equal(rejected.dispatch, undefined);
});

test('T09 T12 T13 a rejected OK leaves the same reservation available for a recoverable partial report', async (t) => {
    const f = await fixture(t);
    const { ready } = historical(f, { revision: f.front.commit });
    const consultant = f.next(migrate(f, ready));
    const round = f.evidence(consultant);
    const before = frozen(f);
    const rejected = round.finalize();
    assert.equal(rejected.workflow_error, 'LOCAL_INCOMPLETE_COVERAGE');
    assert.equal(rejected.receipt, undefined);
    assert.equal(
        withWorkflowDb(f.root, (db) => db.prepare('SELECT count(*) n FROM local_reports').get()?.n),
        0,
    );
    const { workflow_id, handoff_id } = ref(consultant);
    const pending = obj(f.call('resume_workflow', { workflow_id }).history);
    assert.equal(obj(pending.pending_attempt).handoff_id, handoff_id);
    assert.equal(obj(pending.pending_attempt).status, 'RESERVED');
    assert(!pending.checkpoint);
    assert.deepEqual(flow(consultant), flow({ history: pending }));
    const saved = round.finalize(partial);
    assert.equal(obj(saved.receipt).id, handoff_id);
    const result = obj(obj(saved.receipt).result);
    assert.deepEqual(result.coverage, {
        catalog_partial: false,
        unavailable: 0,
        selection_known: true,
        partial: true,
        gaps: ['expansion_restricted'],
        budget_exhausted: false,
        interruptions: [],
    });
    assert.match(JSON.stringify(result.limitations), /expansion_restricted/);
    const gate = f.complete(consultant, saved.receipt);
    assert.equal(obj(gate.history).status, 'AWAITING_USER_DECISION');
    assert.equal(gate.next_action, 'PRESENT_REPORT');
    f.restart();
    const report = round.recover();
    assert.deepEqual(report.receipt, saved.receipt);
    assert.match(String(report.markdown), /expansion_restricted/);
    assert.equal(obj(result.review).checkpoint, obj(gate.history).checkpoint);
    assert.deepEqual(frozen(f), before);
});

test('T10 upgrade requires reconciliation before a new attempt inherits the restriction', async (t) => {
    const f = await fixture(t);
    const { ready } = historical(f, { revision: f.front.commit });
    const reserved = f.next(ready);
    const prior = ref(reserved);
    const history = () =>
        withWorkflowDb(f.root, (db) =>
            db
                .prepare('SELECT handoff,projection_sha256,receipt FROM workflow_attempts WHERE handoff_id=?')
                .get(String(prior.handoff_id)),
        );
    const before = history();
    const updated = migrate(f, reserved);
    assert.equal(obj(obj(updated.history).pending_attempt).status, 'UNCERTAIN');
    assert.equal(f.next(updated).workflow_error, 'WORKFLOW_ATTEMPT_ACTIVE');
    const args = { operation: 'reconcile', ...flow(updated), ...prior, disposition: 'not_run' };
    assert.equal(f.call('prepare_workflow', args).workflow_error, 'WORKFLOW_EVIDENCE_REQUIRED');
    assert.equal(
        withWorkflowDb(f.root, (db) => db.prepare('SELECT count(*) n FROM local_operations').get()?.n),
        0,
    );
    const reconciled = f.call('prepare_workflow', {
        ...args,
        evidence: 'Cenário sintético interrompido na reserva, sem despacho ao consultor.',
    });
    assert.equal(reconciled.decision, 'RECONCILED');
    assert.equal(reconciled.can_dispatch, false);
    assert.equal(
        withWorkflowDb(
            f.root,
            (db) =>
                db.prepare('SELECT status FROM workflow_attempts WHERE handoff_id=?').get(String(prior.handoff_id))
                    ?.status,
        ),
        'NOT_RUN',
    );
    const consultant = f.next(reconciled);
    assert.notEqual(ref(consultant).handoff_id, prior.handoff_id);
    assert.deepEqual(history(), before);
    assert.deepEqual(payload(f, consultant).selection_gaps, ['expansion_restricted']);
    assert.equal(f.evidence(consultant).finalize().workflow_error, 'LOCAL_INCOMPLETE_COVERAGE');
});

test('T04 an empty original choice is known and retains the historical payload shape', async (t) => {
    const f = await fixture(t);
    const { original, ready } = historical(f, {});
    const consultant = f.next(migrate(f, ready));
    assert.deepEqual(payload(f, consultant), { prepared_ref: original.prepared_ref });
    const result = obj(obj(f.evidence(consultant).finalize().receipt).result);
    assert.equal(result.status, 'OK');
    assert.equal(obj(result.coverage).selection_known, true);
    assert.deepEqual(obj(result.coverage).gaps, []);
    assert.equal(obj(result.coverage).partial, false);
});

test('T05 an unrecorded legacy choice cannot attest complete coverage', async (t) => {
    const f = await fixture(t);
    const { ready } = historical(f, {});
    withWorkflowDb(f.root, (db) => db.exec('UPDATE local_selection SET choice=NULL'));
    const consultant = f.next(migrate(f, ready));
    const round = f.evidence(consultant);
    assert.equal(round.finalize().workflow_error, 'LOCAL_INCOMPLETE_COVERAGE');
    assert.deepEqual(payload(f, consultant).selection_gaps, ['LOCAL_SELECTION_LEGACY']);
    const result = obj(obj(round.finalize(partial).receipt).result);
    assert.equal(obj(result.coverage).selection_known, false);
    assert.equal(obj(result.coverage).partial, true);
    assert.deepEqual(obj(result.coverage).gaps, ['LOCAL_SELECTION_LEGACY']);
    assert.match(String(round.recover().markdown), /LOCAL_SELECTION_LEGACY/);
});

for (const denied of ['LOCAL_SELECTION', 'LOCAL_SCOPE_DENIED']) {
    test('T06 T07 historical access fails closed on ' + denied, async (t) => {
        const f = await fixture(t);
        const { ready } = historical(f, { revision: f.front.commit });
        const updated = migrate(f, ready);
        const consultant = f.next(updated);
        const round = f.evidence(consultant);
        if (denied === 'LOCAL_SELECTION') {
            withWorkflowDb(f.root, (db) =>
                db.exec("UPDATE local_selection SET choice=json_set(choice,'$.gaps',json('[]'))"),
            );
        } else f.configure('local', 'revoked');
        f.restart();
        const before = frozen(f);
        for (const reply of [
            f.call('read_workflow_context', obj(obj(consultant.dispatch).context_ref)),
            f.run('prepare_local_consultation', consultant),
            f.run('search_local_evidence', consultant, { terms: ['client.ts'] }),
            round.finalize(partial),
        ]) {
            assert.equal(reply.workflow_error, denied);
            assert.equal(reply.can_dispatch, false);
            assert.doesNotMatch(
                JSON.stringify(reply),
                /expansion_restricted|client\.ts|approve|prepared_ref|handoff_id|evidence_ref/,
            );
            assert(!JSON.stringify(reply).includes(f.front.id));
        }
        assert.deepEqual(frozen(f), before);
    });
}

test('T11 T16 T17 a historical method cannot waive a restriction or accumulated time interruptions', async (t) => {
    const f = await fixture(t);
    const { ready } = historical(f, { repositories: ['front'], discover_integrations: false }, 'method');
    const consultant = f.next(migrate(f, ready));
    const round = f.evidence(consultant);
    const waiver = { scope_justification: 'A comparação é local.' };
    assert.equal(round.finalize(waiver).workflow_error, 'LOCAL_SCOPE_JUSTIFICATION');
    let now = 0;
    t.mock.method(performance, 'now', () => (now += activeTimeLimitMs));
    assert.equal(
        f.run('search_local_evidence', consultant, { terms: ['approve'] }).workflow_error,
        'LOCAL_TIME_BUDGET',
    );
    assert.equal(
        f.run('read_local_evidence', consultant, { evidence_ref: 'a'.repeat(64) }).workflow_error,
        'LOCAL_TIME_BUDGET',
    );
    assert.equal(round.finalize().workflow_error, 'LOCAL_INCOMPLETE_COVERAGE');
    const saved = round.finalize(partial);
    const coverage = obj(obj(obj(saved.receipt).result).coverage);
    assert.deepEqual(coverage.gaps, ['LOCAL_TIME_BUDGET', 'expansion_restricted']);
    assert.deepEqual(
        coverage.interruptions,
        ['read', 'search'].map((operation) => ({ operation, reason: 'LOCAL_TIME_BUDGET' })),
    );
    assert.equal(coverage.budget_exhausted, true);
    assert.equal(coverage.selection_known, true);
    assert.equal(coverage.partial, true);
    assert.match(String(round.recover().markdown), /LOCAL_TIME_BUDGET, expansion_restricted/);
});

test('T17 a justified current local method still cannot waive a budget interruption', async (t) => {
    const f = await fixture(t);
    const round = f.begin({ repositories: ['front'], discover_integrations: false }, 'method');
    let now = 0;
    t.mock.method(performance, 'now', () => (now += activeTimeLimitMs));
    assert.equal(
        f.run('search_local_evidence', round.consultant, { terms: ['approve'] }).workflow_error,
        'LOCAL_TIME_BUDGET',
    );
    assert.equal(
        round.finalize({ scope_justification: 'A comparação é local.' }).workflow_error,
        'LOCAL_INCOMPLETE_COVERAGE',
    );
});

test('T14 T15 a sealed report awaiting acceptance survives migration, replay and G11', async (t) => {
    const f = await fixture(t);
    const { ready } = historical(f, {});
    const consultant = f.next(ready);
    const round = f.evidence(consultant);
    const saved = round.finalize();
    const original = round.recover();
    const stored = f.run('submit_workflow_result', consultant, { receipt: saved.receipt });
    assert.equal(stored.decision, 'RESULT_STORED');
    const report = () => withWorkflowDb(f.root, (db) => db.prepare('SELECT * FROM local_reports').get());
    const before = report();
    const updated = migrate(f, consultant);
    assert.equal(updated.next_action, 'RECORD');
    assert.deepEqual(obj(updated.history).result_ref, stored.result_ref);
    const replay = f.run('submit_workflow_result', consultant, { receipt: original.receipt });
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.result_ref, stored.result_ref);
    const gate = f.call('record_workflow', {
        ...flow(updated),
        selected_agent: obj(consultant.dispatch).agent,
        result_ref: stored.result_ref,
    });
    assert.equal(obj(gate.history).checkpoint, before?.checkpoint);
    assert.equal(gate.next_action, 'PRESENT_REPORT');
    f.restart();
    const recovered = round.recover();
    assert.deepEqual(recovered, {
        ...original,
        next_action: 'PRESENT_REPORT',
        presentation: expectedPresentation(saved),
    });
    assert.deepEqual(report(), before);
});

function expectedPresentation(saved: Fields) {
    const result = obj(obj(saved.receipt).result);
    const { workflow_id, handoff_id, checkpoint } = obj(result.review);
    const report = obj(result.report_ref);
    return {
        status: 'AWAITING_USER_DECISION',
        workflow_id,
        handoff_id,
        prepared_ref: result.prepared_ref,
        report_ref: report,
        link: '[Parecer técnico local](' + String(report.path) + ')',
        round: 1,
        checkpoint,
        instruction:
            'Exiba link e rodada, reproduza markdown integral sem alterações, mostre checkpoint exato e aguarde a decisão humana.',
    };
}

test('G11 binds the original bytes and checkpoint only after acceptance, never after CLOSE', async (t) => {
    const f = await fixture(t);
    const r = f.begin({ revision: f.front.commit }, 'integration');
    const saved = r.finalize(partial);
    const expected = expectedPresentation(saved);
    const { workflow_id, handoff_id } = ref(r.consultant);
    const file = path.join(f.root, String(expected.report_ref.path));
    const bytes = fs.readFileSync(file);
    const original = {
        decision: 'LOCAL_RESULT',
        can_dispatch: false,
        markdown: bytes.toString(),
        receipt: saved.receipt,
    };
    assert.deepEqual(r.recover(), { ...original, next_action: 'RECOVER' });
    const stored = f.run('submit_workflow_result', r.consultant, { receipt: saved.receipt });
    assert.deepEqual(r.recover(), { ...original, next_action: 'RECORD' });
    const register = {
        ...flow(r.consultant),
        selected_agent: obj(r.consultant.dispatch).agent,
        result_ref: stored.result_ref,
    };
    const gate = f.call('record_workflow', register);
    const history = obj(gate.history);
    assert.equal(gate.next_action, 'PRESENT_REPORT');
    assert.equal(history.checkpoint, expected.checkpoint);
    assert.deepEqual(expected.prepared_ref, r.prepared.prepared_ref);
    assert.equal(expected.workflow_id, workflow_id);
    assert.equal(expected.handoff_id, handoff_id);
    assert.equal(
        expected.report_ref.path,
        '.pipeline-runtime/local-reports/' + String(obj(expected.prepared_ref).request_id) + '.md',
    );
    const prep = obj(expected.prepared_ref);
    assert.equal(expected.checkpoint, [prep.request_id, prep.source_receipt_id, prep.sha256, sha256(bytes)].join(':'));
    assert.notEqual(prep.source_receipt_id, handoff_id);
    const records = () =>
        withWorkflowDb(f.root, (db) =>
            [
                'investigations',
                'workflow_attempts',
                'agent_receipts',
                'local_preparations',
                'local_reports',
                'local_operations',
                'local_time_budget',
                'user_decisions',
            ].map((table) => db.prepare('SELECT * FROM ' + table).all()),
        );
    const before = records();
    const decision = { ...flow(gate), review_decision: 'CLOSE' };
    assert.equal(
        f.call('record_workflow', { ...decision, checkpoint: handoff_id }).workflow_error,
        'HISTORY_CHECKPOINT',
    );
    for (const admin of [f.call('record_workflow', register), f.call('resume_workflow', { workflow_id })]) {
        assert.deepEqual(admin.history, history);
        assert.doesNotMatch(
            JSON.stringify(admin),
            /Parecer técnico local|presentation|local-reports|expansion_restricted/,
        );
    }
    for (let i = 0; i < 2; i++) {
        f.restart();
        const result = r.recover();
        assert.deepEqual(result, { ...original, next_action: 'PRESENT_REPORT', presentation: expected });
        assert.deepEqual(Buffer.from(String(result.markdown)), bytes);
        assert.equal(expected.report_ref.sha256, sha256(String(result.markdown)));
        assert.match(String(result.markdown), /^# Parecer técnico local[\s\S]*supported[\s\S]*expansion_restricted/);
    }
    assert.equal(
        f.run('recover_local_report', r.consultant, { handoff_id: 'T1-9-9' }).workflow_error,
        'WORKFLOW_ATTEMPT',
    );
    f.configure('local');
    assert.equal(r.recover().workflow_error, 'LOCAL_SCOPE_DENIED');
    f.configure('local', String(obj(r.prepared.preparation).scope));
    assert.deepEqual(records(), before);
    fs.writeFileSync(file, Buffer.alloc(bytes.length));
    assert.equal(r.recover().workflow_error, 'LOCAL_REPORT_INTEGRITY');
    fs.writeFileSync(file, bytes);
    const change = (checkpoint: unknown) =>
        withWorkflowDb(f.root, (db) =>
            db.prepare("UPDATE agent_receipts SET checkpoint=? WHERE task='CONSULT_ARTIFACTS'").run(String(checkpoint)),
        );
    change(handoff_id);
    assert.equal(r.recover().workflow_error, 'LOCAL_REVIEW_INTEGRITY');
    change(expected.checkpoint);
    const foreign = f.start();
    assert.equal(
        f.run('recover_local_report', r.consultant, { workflow_id: flow(foreign).workflow_id }).workflow_error,
        'WORKFLOW_ATTEMPT',
    );
    const closed = f.call('record_workflow', { ...decision, checkpoint: history.checkpoint });
    assert.equal(obj(closed.history).status, 'END');
    assert.deepEqual(r.recover(), { ...original, next_action: 'COMPLETE' });
    assert.deepEqual(obj(f.call('resume_workflow', { workflow_id }).history), closed.history);
});

test('an unsubmitted report remains recoverable under uncertainty without releasing G11', async (t) => {
    const f = await fixture(t);
    const r = f.begin({}, 'method');
    const active = f.next(r.consultant);
    assert.equal(active.workflow_error, 'WORKFLOW_ATTEMPT_ACTIVE');
    assert.match(String(active.next_step), /RESERVED/);
    const saved = r.finalize();
    const uncertain = f.call('prepare_workflow', {
        operation: 'reconcile',
        ...flow(r.consultant),
        ...ref(r.consultant),
        disposition: 'unknown',
    });
    assert.equal(obj(obj(uncertain.history).pending_attempt).status, 'UNCERTAIN');
    assert.match(String(f.next(uncertain).next_step), /UNCERTAIN/);
    const recovered = r.recover();
    assert.equal(recovered.next_action, 'RECOVER');
    assert.equal(recovered.can_dispatch, false);
    assert.equal(recovered.presentation, undefined);
    assert.deepEqual(recovered.receipt, saved.receipt);
});

test('G11 preserves an unnumbered historical report and rejects an untrusted relative link', async (t) => {
    const f = await fixture(t);
    const { prompt, prepared } = f.preparePrompt({}, 'integration');
    const { parent_request_id: _, ...legacy } = obj(prepared.preparation);
    withWorkflowDb(f.root, (db) =>
        db.prepare('UPDATE local_preparations SET body=?,digest=?').run(canonical(legacy), hash(legacy)),
    );
    const preparation = f.run('prepare_local_consultation', prompt);
    const consultant = f.next(f.complete(prompt, preparation.receipt));
    const r = f.evidence(consultant);
    const saved = r.finalize();
    const gate = f.complete(consultant, saved.receipt);
    const presentation = obj(r.recover().presentation);
    assert.equal(presentation.round, null);
    assert.match(String(presentation.round_limitation), /Linhagem/);
    assert.equal(presentation.checkpoint, obj(gate.history).checkpoint);
    const result = obj(obj(saved.receipt).result);
    withWorkflowDb(f.root, (db) => db.exec("UPDATE local_reports SET digest='invalid'"));
    assert.equal(r.recover().workflow_error, 'LOCAL_REPORT_INTEGRITY');
    obj(result.report_ref).path = '../outside.md';
    obj(result.review).report = result.report_ref;
    withWorkflowDb(f.root, (db) =>
        db.prepare('UPDATE local_reports SET result=?,digest=?').run(canonical(result), hash(result)),
    );
    const rejected = r.recover();
    assert.equal(rejected.workflow_error, 'LOCAL_REPORT_INTEGRITY');
    assert.doesNotMatch(JSON.stringify(rejected), /outside|presentation|markdown/);
});

for (const mistakes of [true, false]) {
    test(
        'local MCP from start to G11 ' +
            (mistakes
                ? 'corrects eight rejected inputs without repeated work'
                : 'accepts the nominal path without diagnostics'),
        async (t) => {
            const f = await fixture(t);
            const question = 'Como o cliente avalia o total e envia o pedido?';
            const start_key = randomUUID();
            const counts = () =>
                withWorkflowDb(f.root, (db) =>
                    [
                        'investigations',
                        'workflow_attempts',
                        'local_preparations',
                        'local_reports',
                        'user_decisions',
                        'local_operations',
                    ].map((table) => db.prepare('SELECT count(*) n FROM ' + table).get()!.n),
                );
            const snapshot = () =>
                withWorkflowDb(f.root, (db) =>
                    [
                        'investigations',
                        'workflow_attempts',
                        'agent_receipts',
                        'workflow_steps',
                        'local_preparations',
                        'local_reports',
                        'local_operations',
                        'local_time_budget',
                        'user_decisions',
                    ].map((table) => db.prepare('SELECT * FROM ' + table).all()),
                );
            let refusals = 0;
            function refuse(name: string, input: Fields, code: string, field: string, guide: RegExp) {
                const before = snapshot();
                const error = f.call(name, input);
                const check = name === 'check_workflow';
                assert.equal(error.decision, check ? 'INVALID_HANDOFF' : 'INVALID_WORKFLOW');
                assert.equal(check ? error.code : error.workflow_error, code);
                assert.deepEqual(snapshot(), before);
                assert(!JSON.stringify(error).includes('untrusted-value'));
                if (!check) {
                    assert.equal(error.can_dispatch, false);
                    assert.equal(error.next_action, 'BLOCKED');
                }
                assert.equal(error.field, field, code);
                assert.match(String(error.expected) + ' ' + String(error.next_step), guide, code);
                assert.equal(error.version, 1);
                assert.equal(
                    error.owner,
                    name.endsWith('_local_consultation') || name === 'finalize_local_report'
                        ? 'artifact-consultant'
                        : 'agent-root',
                );
                assert.equal(error.action, code === 'WORKFLOW_ATTEMPT_ACTIVE' ? 'VERIFY_BINDING' : 'CORRECT_INPUT');
                refusals++;
            }
            const start = { operation: 'start', start_key, payload: { request: question } };
            if (mistakes)
                refuse(
                    'prepare_workflow',
                    { ...start, task: 'CLASSIFY_INTENT' },
                    'WORKFLOW_INPUT',
                    'task',
                    /start_key/,
                );
            assert.deepEqual(counts(), [0, 0, 0, 0, 0, 0]);
            const router = f.call('prepare_workflow', start);
            const { workflow_id } = flow(router);
            const receipt = f.make(router, {
                router: 'agent-router',
                status: 'READY',
                route_id: 'SUPPORT_NOTEBOOK',
                delivery_mode: 'CHAT',
                objective: question,
                scope: { sources: [] },
                output_requirements: {},
            });
            const stored = f.run('submit_workflow_result', router, { receipt });
            assert.equal(stored.decision, 'RESULT_STORED');
            const args = { ...flow(router), selected_agent: obj(router.dispatch).agent, result_ref: stored.result_ref };
            if (mistakes) {
                refuse(
                    'record_workflow',
                    { ...args, message: 'untrusted-value', summary_redundant: true },
                    'WORKFLOW_INPUT',
                    'result_ref',
                    /message/,
                );
                const transition = {
                    operation: 'evaluate_transition',
                    route_id: 'SUPPORT_NOTEBOOK',
                    delivery_mode: 'CHAT',
                    accepted_stage_ids: ['routing'],
                };
                refuse(
                    'check_workflow',
                    { ...transition, stage_id: 'preparation' },
                    'HANDOFF_STAGE',
                    'stage_id',
                    /validate_handoff/,
                );
                assert.equal(f.call('check_workflow', transition).decision, 'prompt-engineer');
                refuse(
                    'prepare_workflow',
                    { operation: 'next', ...flow(router) },
                    'WORKFLOW_ATTEMPT_ACTIVE',
                    'operation',
                    /RESULT_READY.*result_ref/,
                );
                refuse('record_workflow', flow(router), 'WORKFLOW_RESULT_REF', 'result_ref', /selected_agent/);
                const resumed = f.call('resume_workflow', { workflow_id });
                assert.equal(resumed.next_action, 'RECORD');
                assert.deepEqual(obj(resumed.history).result_ref, stored.result_ref);
                assert.equal(resumed.can_dispatch, false);
            }
            const registered = f.call('record_workflow', args);
            const prompt = f.next(registered);
            const selected = f.run('resolve_local_context', prompt, {
                terms: ['front'],
                method: 'single',
                projects: [f.front.id],
            });
            assert.equal(selected.status, 'CATALOG_READY');
            const prepared = f.run('prepare_local_consultation', prompt, {
                question,
                mode: 'integration',
                requirements: [question],
                diagram_required: false,
            });
            const consultant = f.next(f.complete(prompt, prepared.receipt));
            const ids = ref(consultant);
            if (mistakes)
                refuse(
                    'prepare_local_consultation',
                    { ...ids, mode: 'recover' },
                    'LOCAL_PREPARATION',
                    'mode',
                    /workflow_id.*handoff_id/,
                );
            const recovered = f.call('prepare_local_consultation', ids);
            assert.deepEqual(recovered.preparation, prepared.preparation);
            assert.deepEqual(recovered.prepared_ref, prepared.prepared_ref);
            const r = f.evidence(consultant);
            const evidence_ref = obj(r.read.evidence).evidence_ref;
            assert.equal(typeof evidence_ref, 'string');
            const claim = { text: 'O cliente compara o total com 10.', support: 'supported', refs: [evidence_ref] };
            const answer = {
                ...partial,
                conclusion: claim.text,
                flow: 'approve compara o total e devolve a condição.',
                findings: [claim],
                business_rules: [claim],
                evidence: [evidence_ref],
            };
            const relationship = { ...claim, source: 'Client.approve', target: 'Client.send' };
            if (mistakes) {
                refuse(
                    'finalize_local_report',
                    { ...ids, result: { ...answer, scope_justification: 'untrusted-value' } },
                    'LOCAL_SCOPE_JUSTIFICATION',
                    'result.scope_justification',
                    /limitations/,
                );
                refuse(
                    'finalize_local_report',
                    { ...ids, result: { ...answer, relationships: [relationship] } },
                    'LOCAL_RELATION',
                    'result.relationships',
                    /flow.*findings/,
                );
            }
            const saved = f.call('finalize_local_report', { ...ids, result: answer });
            const accepted = f.complete(consultant, saved.receipt);
            const report = r.recover();
            assert.equal(report.next_action, 'PRESENT_REPORT');
            assert.equal(report.can_dispatch, false);
            assert.equal(obj(accepted.history).status, 'AWAITING_USER_DECISION');
            assert.deepEqual(obj(accepted.history).accepted_stage_ids, ['routing', 'preparation', 'consultation']);
            assert.equal(obj(accepted.history).revision, 6);
            assert.deepEqual(report.presentation, expectedPresentation(saved));
            assert.equal(obj(report.presentation).checkpoint, obj(accepted.history).checkpoint);
            assert(String(report.markdown).includes(answer.flow));
            assert.deepEqual(counts(), [1, 3, 1, 1, 0, 2]);
            assert.equal(fs.readdirSync(path.join(f.root, '.pipeline-runtime', 'local-reports')).length, 1);
            assert.equal(refusals, mistakes ? 8 : 0);
        },
    );
}

test('a catalog relationship needs both delivered endpoints on this attempt', async (t) => {
    const f = await fixture(t);
    const r = f.begin({}, 'integration');
    const hit = f.run('search_local_evidence', r.consultant, { terms: ['Server.java'] });
    assert(Array.isArray(hit.hits));
    const target = obj(hit.hits.find((x) => obj(x).kind === 'code' && obj(x).project === f.back.id)).evidence_ref;
    assert.match(String(f.run('read_local_evidence', r.consultant, { evidence_ref: target }).text), /PostMapping/);
    const source = obj(r.read.evidence).evidence_ref;
    const relation = {
        text: 'O cliente envia o pedido ao servidor.',
        source: f.front.id,
        target: f.back.id,
        support: 'supported',
        refs: [source, target],
    };
    const input = { evidence: [source, target], relationships: [relation] };
    const refused = r.finalize({ relationships: [{ ...relation, refs: [source] }] });
    assert.equal(refused.workflow_error, 'LOCAL_RELATION');
    assert.equal(refused.field, 'result.relationships');
    const result = obj(obj(r.finalize(input).receipt).result);
    assert.deepEqual(result.relationships, input.relationships);
});
