import assert from 'node:assert/strict';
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
import { integrationFixture } from './helpers/integration-fixture.ts';
import { flow, obj, workspace } from './helpers/workflow-local.ts';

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
    function prepareRound(scope: Fields, mode: string, parent?: Fields) {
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
        const consultant = ws.next(ws.complete(prompt, prepared.receipt));
        ws.restart();
        const recovered = ws.run('prepare_local_consultation', consultant);
        assert.deepEqual(recovered.prepared_ref, prepared.prepared_ref);
        assert.deepEqual(recovered.preparation, prepared.preparation);
        return { selected, prepared, recovered, consultant, prompt };
    }
    function begin(scope: Fields, mode: string, parent?: Fields) {
        const { selected, prepared, recovered, consultant } = prepareRound(scope, mode, parent);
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
        return { selected, prepared, recovered, consultant, search, read, finalize, recover };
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
    return { ...ws, begin, prepareRound, deliver, front, back };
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
    assert.deepEqual(round.recover(), report);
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
    const saved = parent.finalize();
    assert(saved.receipt, JSON.stringify(saved));
    const delivered = f.deliver(parent.consultant, saved);
    const original = parent.recover();
    const completed = obj(obj(original.receipt).result);
    assert.equal(completed.status, 'OK');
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
    assert.deepEqual(parent.recover(), original);
});
