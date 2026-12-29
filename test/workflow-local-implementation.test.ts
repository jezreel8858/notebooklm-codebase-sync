import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { projectRoot } from '../src/shared/project-root.ts';
import { withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import type { Fields } from '../tools/workflow-history.ts';
import { generateLocalFixture } from './helpers/local-pipeline.ts';
import { verifyLocalReview } from '../tools/local-review.ts';
import { implementationRequest } from '../tools/implementation-resolution.ts';
import { copyAgentRuntime } from './agent-runtime-fixture.ts';
import { flow, obj, ref, request, workspace } from './helpers/workflow-local.ts';

const focus = 'Corrigir somente o limite mínimo em orders.ts.';
const finding_ids = ['A03'];
const scope = { sources: [] };
function ready(route_id: string, objective = request) {
    return {
        router: 'agent-router',
        status: 'READY',
        route_id,
        delivery_mode: 'CHAT',
        objective,
        scope,
        output_requirements: {},
    };
}

async function fixture(t: TestContext) {
    const w = workspace(t);
    const { root } = w;
    const git = await generateLocalFixture(root);
    w.configure('local', git.scope);
    const checkouts = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'g12-')));
    t.after(() => fs.rmSync(checkouts, { recursive: true, force: true }));
    // The CLI resolves its workspace from import.meta.dirname. Expose its real modules
    // under the synthetic root, never the operator's configuration or state.
    copyAgentRuntime(root);
    for (const name of ['src', 'package.json', 'pipeline.types.ts', 'tools/workflow-upgrades.json']) {
        fs.cpSync(path.join(projectRoot, name), path.join(root, name), { recursive: true });
    }
    const dir = path.join(root, '.pipeline-runtime', 'lt');
    fs.mkdirSync(dir, { recursive: true });
    function write(name: string, data: Fields) {
        fs.writeFileSync(path.join(dir, name + '.json'), JSON.stringify(data));
    }
    function cli(expected: number, ...args: string[]) {
        const result = spawnSync(process.execPath, ['tools/lt-evidence.ts', ...args], {
            cwd: root,
            windowsHide: true,
            encoding: 'utf8',
            env: {
                ...process.env,
                GIT_CONFIG_NOSYSTEM: '1',
                GIT_CONFIG_GLOBAL: path.join(root, 'fixture.gitconfig'),
                GIT_ALLOW_PROTOCOL: 'file',
                IMPLEMENTATION_ROOT: checkouts,
                CONSULTATION_PROVIDER: 'local',
                NOTEBOOK_ID: '',
                NOTEBOOK_INTELLIGENT_ID: '',
                CONSULT_ALLOWED_NOTEBOOK_IDS: '',
            },
        });
        assert.equal(result.status, expected, [args[0], result.stderr, result.stdout].join(' '));
        return obj(JSON.parse(result.stdout));
    }
    return { ...w, ...git, cli, write, checkouts };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

function consult(f: Fixture, route: string, close = false) {
    const { start, next, make, run, complete, call } = f;
    const lead = route.startsWith('LT_');
    const external = route.includes('EXTERNAL');
    const key = 'DEMO-42';
    const router = start();
    let prompt = next(
        complete(
            router,
            make(router, {
                ...ready(route),
                ...(external && { scope: { sources: ['Jira: ' + key] } }),
            }),
        ),
    );
    if (external) {
        const workflow = lead ? 'TECHNICAL_LEAD' : 'SUPPORT';
        const origin_ref = key + ':description';
        const coverage = { status: 'COMPLETE_FOR_SCOPE', items_read: [key], calls: 1, missing_or_omitted: [] };
        prompt = next(
            complete(
                prompt,
                make(prompt, {
                    workflow,
                    status: 'COMPLETE_FOR_SCOPE',
                    objective: request,
                    sources: [{ type: 'JIRA', reference: key }],
                    limitations: [],
                    attachments: { discovered: 0, analyzed: 0, omitted: 0, items: [] },
                    findings: [{ id: 'F01', kind: 'REPORTED', statement: 'Limite do pedido.', origin_ref }],
                    ...(lead
                        ? {
                              intake: {
                                  workflow,
                                  work_item: { key, type: 'BUG', source: 'JIRA', title: 'Exemplo sintético' },
                                  objective: request,
                                  jira_retrieval: coverage,
                                  requirements: [
                                      { id: 'R01', description: 'Regra relatada.', origin: 'JIRA', origin_ref },
                                  ],
                                  acceptance: [],
                              },
                          }
                        : { coverage: [{ type: 'JIRA', ...coverage }] }),
                }),
            ),
        );
    }
    const terms = ['orders'];
    const choices = run('resolve_local_context', prompt, { terms });
    const selected = run('resolve_local_context', prompt, {
        terms,
        catalog_id: choices.catalog_id,
        projects: choices.recommended,
        method: 'single',
    });
    assert.equal(selected.status, 'CATALOG_READY', JSON.stringify(selected));
    const prepared = run('prepare_local_consultation', prompt, {
        question: request,
        mode: 'business',
        requirements: ['Verificar limite mínimo'],
        diagram_required: false,
    });
    const consultant = next(complete(prompt, prepared.receipt));
    const search = run('search_local_evidence', consultant, { terms: ['MINIMUM_ORDER'] });
    assert(Array.isArray(search.hits), JSON.stringify(search));
    const { evidence_ref } = obj(search.hits.find((h) => obj(h).kind === 'code'));
    run('read_local_evidence', consultant, { evidence_ref });
    const report = run('finalize_local_report', consultant, {
        result: {
            status: 'OK',
            conclusion: 'O total mínimo é 10.',
            evidence: [evidence_ref],
            limitations: [],
            findings: [{ text: 'Rejeita totais abaixo de 10.', support: 'supported', refs: [evidence_ref] }],
        },
    });
    assert(report.receipt, JSON.stringify(report));
    const gate = complete(consultant, report.receipt);
    assert.equal(obj(gate.history).status, 'AWAITING_USER_DECISION');
    const checkpoint = String(obj(gate.history).checkpoint);
    const decision = lead ? 'VALIDATE' : close ? 'CLOSE' : 'DELIVER';
    const decided = call('record_workflow', { ...flow(gate), checkpoint, review_decision: decision });
    const validation = {
        request_id: obj(prepared.prepared_ref).request_id,
        validation_status: 'COMPLETE',
        readiness: 'READY_FOR_LT_REVIEW',
        baseline: f.commit,
        findings: ['Limite mínimo confirmado no clone sintético.'],
        local_evidence: ['orders.ts:3'],
        limitations: [],
    };
    if (lead) {
        const stage = next(decided);
        assert.equal(obj(stage.dispatch).task, 'VALIDATE_CODE');
        complete(stage, make(stage, validation));
    } else assert.equal(obj(decided.history).status, 'END', JSON.stringify(decided));
    const projects = selected.projects;
    assert(Array.isArray(projects) && projects.length === 1);
    const source_id = projects[0];
    const parent_workflow_id = flow(gate).workflow_id;
    function child(route_id: string) {
        const request = route_id === 'IMPLEMENTATION' ? 'Implemente A03. ' + focus : 'Valide o limite.';
        const triage = start({ parent_workflow_id, payload: { request } });
        return complete(triage, make(triage, ready(route_id, request)));
    }
    const target = { source_id, head: f.commit, files: ['orders.ts'], new_files: [] };
    const plan = { checkpoint, finding_ids, targets: [target] };
    f.write('orders', plan);
    const mandate = { checkpoint, focus, projects };
    return { checkpoint, source_id, parent_workflow_id, child, mandate, validation, plan, target, decision };
}

function matched(response: Fields, source_id: string) {
    assert.equal(response.provider, 'local');
    assert(Array.isArray(response.sources) && response.sources.length === 1);
    const source = obj(response.sources[0]);
    assert.equal(source.source_id, source_id);
    assert.equal(source.revision_status, 'MATCHED_COMMIT', JSON.stringify(source));
    return source;
}

type Consultation = ReturnType<typeof consult>;
function authorize(f: Fixture, c: Consultation, counterexamples = false) {
    const routed = c.child('IMPLEMENTATION');
    const validation = { ...c.mandate, decision: 'IMPLEMENT', finding_ids };
    const payload = { intent: 'IMPLEMENT' };
    if (counterexamples) {
        assert.equal(f.next(routed, { payload }).can_dispatch, false);
        for (const patch of [
            { decision: 'VALIDATE' },
            { checkpoint: c.checkpoint + '0' },
            { focus: '' },
            { projects: [...c.mandate.projects, '0'.repeat(64)] },
            { finding_ids: [] },
            { finding_ids: ['A03', 'A03'] },
        ]) {
            assert.equal(f.next(routed, { validation: { ...validation, ...patch }, payload }).can_dispatch, false);
        }
    }
    const validate = f.next(routed, { validation, payload });
    assert.equal(validate.can_dispatch, true, JSON.stringify(validate));
    assert.equal(obj(validate.dispatch).task, 'VALIDATE_CODE');
    const workflow = String(ref(validate).workflow_id);
    const link = ['--implementation-workflow', workflow];
    f.restart();
    const source = matched(f.cli(0, 'resolve', c.checkpoint, ...link), c.source_id);
    assert.equal(source.head, f.commit);
    const plan = f.cli(0, 'plan', 'orders', ...link);
    assert.equal(plan.status, 'PLAN_READY');
    assert.equal(plan.checkpoint, c.checkpoint);
    assert.deepEqual(plan.finding_ids, finding_ids);
    const digest = String(plan.plan_sha256);
    assert.match(digest, /^[a-f0-9]{64}$/);
    return { validate, link, digest, workflow };
}

function checkReadScope(f: Fixture, c: Consultation, link: string[]) {
    matched(f.cli(0, 'inventory', c.checkpoint, ...link), c.source_id);
    const check = {
        id: 'E01',
        repository: f.origin,
        branch: f.task.branch,
        commit: f.commit,
        path: 'orders.ts',
        first: 3,
        last: 3,
    };
    f.write('verify', { checkpoint: c.checkpoint, checks: [check] });
    const verified = f.cli(0, 'verify', 'verify', ...link);
    assert.equal(verified.status, 'OK');
    assert(Array.isArray(verified.results));
    assert.equal(obj(verified.results[0]).status, 'MATCHED');
    f.write('verify', {
        checkpoint: c.checkpoint,
        checks: [
            { ...check, repository: 'https://example.invalid/other.git' },
            { ...check, id: 'E02', path: 'outside.ts' },
            { ...check, id: 'E03', commit: 'b'.repeat(40) },
        ],
    });
    const denied = f.cli(1, 'verify', 'verify', ...link);
    assert(Array.isArray(denied.results) && denied.results.length === 3);
    assert(denied.results.every((item) => obj(item).status !== 'MATCHED' && !obj(item).excerpt));
}

function proveOrigin(f: Fixture, c: Consultation) {
    withWorkflowDb(f.root, (db) => {
        const rows = db
            .prepare(
                `SELECT r.checkpoint, d.decision FROM local_reports r
            JOIN user_decisions d USING(workflow_id,checkpoint) WHERE r.workflow_id=?`,
            )
            .all(String(c.parent_workflow_id));
        assert.equal(rows.length, 1);
        assert.equal(rows[0]!.checkpoint, c.checkpoint);
        assert.equal(rows[0]!.decision, c.decision);
        assert.equal(
            db.prepare('SELECT count(*) n FROM local_reports').get()?.n,
            db.prepare("SELECT count(*) n FROM workflow_attempts WHERE task='CONSULT_ARTIFACTS'").get()?.n,
        );
    });
    assert(!fs.existsSync(path.join(f.root, 'forbidden-call')));
}

test('local G12 through the real evidence CLI', async (t) => {
    const f = await fixture(t);
    const { next, make, complete, cli } = f;
    await t.test('SUPPORT → LT_REVIEW → IMPLEMENTATION', () => {
        const c = consult(f, 'SUPPORT_NOTEBOOK');
        const review = next(c.child('LT_REVIEW'), { validation: { ...c.mandate, decision: 'VALIDATE' } });
        const read = ['--validation-workflow', String(ref(review).workflow_id)];
        matched(cli(0, 'resolve', c.checkpoint, ...read), c.source_id);
        matched(cli(0, 'inventory', c.checkpoint, ...read), c.source_id);
        cli(1, 'plan', 'orders', ...read);
        const done = complete(review, make(review, c.validation));
        assert.equal(obj(done.history).status, 'END');
        assert.equal(cli(1, 'resolve', c.checkpoint).code, 'LOCAL_REVIEW_REQUIRED');
        assert.equal(cli(1, 'plan', 'orders').code, 'LOCAL_REVIEW_REQUIRED');
        const { validate, link, digest, workflow } = authorize(f, c, true);
        const checkGrant = (operation: string, proof = c.plan) =>
            verifyLocalReview(f.root, c.checkpoint, undefined, {
                workflow,
                operation,
                name: operation === 'resolve' ? c.checkpoint : 'orders',
                ...(operation !== 'resolve' && { request: implementationRequest(proof) }),
                ...(['isolate', 'inspect'].includes(operation) && { digest }),
            });
        assert.equal(checkGrant('resolve').projects[0]!.id, c.source_id);
        assert.equal(checkGrant('plan').projects[0]!.commit, f.commit);
        checkReadScope(f, c, link);
        cli(1, 'resolve', c.checkpoint, '--implementation-workflow', String(c.parent_workflow_id));
        cli(1, 'resolve', c.checkpoint, '--implementation-workflow', String(ref(review).workflow_id));
        for (const patch of [
            { finding_ids: ['A04'] },
            { targets: [...c.plan.targets, { ...c.target, source_id: 'b'.repeat(64) }] },
            { targets: [{ ...c.target, head: 'b'.repeat(40) }] },
        ]) {
            f.write('tampered', { ...c.plan, ...patch });
            cli(1, 'plan', 'tampered', ...link);
        }
        const isolate = ['isolate', 'orders', digest, '--approved'];
        cli(1, ...isolate, ...link);
        const opinion = {
            ...c.validation,
            request: 'orders',
            checkpoint: c.checkpoint,
            finding_ids,
            unchanged: true,
            plan_sha256: digest,
            test_strategy: 'Check the minimum total.',
            targets: [
                {
                    source_id: c.source_id,
                    head: f.commit,
                    files: ['orders.ts'],
                    repository: f.origin,
                    branch: f.task.branch,
                },
            ],
        };
        const approved = complete(validate, make(validate, opinion));
        cli(1, ...isolate, ...link);
        const consent = { unchanged: true, implementation_authorized: true };
        for (const patch of [
            { unchanged: false },
            { implementation_authorized: false },
            { plan_sha256: '3'.repeat(64) },
            { checkpoint: c.checkpoint + '0' },
            { finding_ids: ['A04'] },
            { request: 'tampered' },
        ]) {
            const denied = next(approved, { payload: { ...consent, ...patch } });
            assert.notEqual(denied.can_dispatch, true, JSON.stringify(patch));
        }
        const implementing = next(approved, { payload: consent });
        assert.equal(implementing.can_dispatch, true, JSON.stringify(implementing));
        assert.equal(obj(implementing.dispatch).task, 'IMPLEMENT');
        f.restart();
        cli(1, ...isolate);
        cli(1, 'isolate', 'orders', digest, ...link);
        cli(1, 'isolate', 'orders', 'b'.repeat(64), '--approved', ...link);
        f.write('orders', { ...c.plan, targets: [{ ...c.target, new_files: ['extra.ts'] }] });
        cli(1, ...isolate, ...link);
        f.write('orders', c.plan);
        f.configure('local');
        assert.equal(cli(1, ...isolate, ...link).code, 'LOCAL_SCOPE_DENIED');
        f.configure('local', f.scope);
        assert.deepEqual(fs.readdirSync(f.checkouts), []);
        assert.equal(checkGrant('isolate').projects[0]!.id, c.source_id);
        const isolated = cli(0, ...isolate, ...link);
        assert.equal(isolated.status, 'ISOLATED');
        assert.equal(isolated.plan_sha256, digest);
        const directory = path.join(f.checkouts, digest, 'r01');
        assert(Array.isArray(isolated.repositories));
        assert.equal(obj(isolated.repositories[0]).directory, directory);
        const uncertain = f.call('prepare_workflow', {
            operation: 'reconcile',
            ...flow(implementing),
            handoff_id: ref(implementing).handoff_id,
            disposition: 'unknown',
        });
        assert.equal(uncertain.decision, 'RECONCILE_REQUIRED', JSON.stringify(uncertain));
        assert.equal(uncertain.can_dispatch, false);
        assert.equal(next(uncertain).can_dispatch, false);
        assert.equal(cli(1, ...isolate, ...link).code, 'LOCAL_REVIEW_REQUIRED');
        assert.throws(() => checkGrant('isolate'), /LOCAL_REVIEW_REQUIRED/);
        assert.equal(checkGrant('inspect').projects[0]!.id, c.source_id);
        const resumed = cli(0, 'resume', 'orders', digest, ...link);
        assert.equal(resumed.status, 'RESUMABLE');
        assert.equal(resumed.plan_sha256, digest);
        assert.equal(resumed.revision_sha256, isolated.revision_sha256);
        fs.appendFileSync(path.join(directory, 'orders.ts'), '\n// synthetic verification\n');
        execFileSync(
            'git',
            [
                '-C',
                directory,
                '-c',
                'user.name=Fixture',
                '-c',
                'user.email=fixture@example.invalid',
                '-c',
                'commit.gpgSign=false',
                '-c',
                'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'),
                'commit',
                '-qm',
                'synthetic change',
                '--',
                'orders.ts',
            ],
            { windowsHide: true },
        );
        const inspected = cli(0, 'inspect', 'orders', digest, ...link);
        assert.equal(inspected.status, 'INSPECTED');
        assert.equal(inspected.plan_sha256, digest);
        assert.notEqual(inspected.revision_sha256, resumed.revision_sha256);
        const publication = c.child('PULL_REQUEST');
        const denied = next(publication, {
            payload: {
                plan_sha256: digest,
                revision_sha256: inspected.revision_sha256,
                reviewed_revision: inspected.revision_sha256,
                repositories: inspected.repositories,
                implementation_authorized: true,
            },
        });
        assert.notEqual(denied.can_dispatch, true);
        assert.equal(ref(implementing).workflow_id, workflow);
        proveOrigin(f, c);
    });
    for (const route of ['SUPPORT_NOTEBOOK', 'SUPPORT_EXTERNAL_NOTEBOOK', 'LT_NOTEBOOK', 'LT_EXTERNAL_NOTEBOOK']) {
        await t.test(route + ' → IMPLEMENTATION without an intermediate review', () => {
            const c = consult(f, route, route === 'SUPPORT_NOTEBOOK');
            if (route.startsWith('LT_')) matched(cli(0, 'resolve', c.checkpoint), c.source_id);
            else assert.equal(cli(1, 'plan', 'orders').code, 'LOCAL_REVIEW_REQUIRED');
            authorize(f, c);
            proveOrigin(f, c);
        });
    }
});
