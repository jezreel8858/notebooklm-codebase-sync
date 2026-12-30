import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { spawnSync } from 'node:child_process';
import { commandEnvironment } from '../src/infrastructure/runtime/runtime.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import { copyAgentRuntime } from './agent-runtime-fixture.ts';
import { inspectExchange, inspectReturn } from '../tools/agent-communication.ts';
import { blockedConsultationReceipt } from '../tools/preparation-receipt.ts';
import { workflowResult } from '../tools/workflow-mcp.ts';
import { parse } from 'yaml';
import { saveCatalog, sourceCatalog } from '../tools/consultation-selection.ts';
import { consultNotebook, normalizeReply, parseRequest, preparedNlm } from '../tools/consultation-client.ts';
import type { ConsultationRequest, ConsultationResult } from '../tools/consultation-client.ts';
import { readReservedConsultation, runConsultationOnce } from '../tools/consultation-journal.ts';
import {
    allocatePreparation,
    checkReview,
    reviewHistory,
    reviewSources,
    consultationsDirectory,
    consultationTargetPolicy,
    inspectPreparedConsultation,
    loadPreparedConsultation,
    preparedRequirements,
    prepareConsultation as publishPreparation,
    PreparationError,
    readPreparedResult,
    resolveTurnReference,
    runPreparedConsultation as executePreparation,
} from '../tools/consultation-preparation.ts';
import type { ConsultationTargetPolicy, PreparedReference } from '../tools/consultation-preparation.ts';

import { createDiagnosticSanitizer } from '../src/infrastructure/runtime/process-diagnostics.ts';
import { asciiJson } from '../tools/consultation-output.ts';
import { parsePreparedArguments } from '../tools/consultation-arguments.ts';
import { projectConsultationResult } from '../tools/consultation-projection.ts';
import { initializeWorkflowDb } from '../tools/workflow-storage.ts';
import { withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';

const root = 'agent-root';
const receiptId = 'T01-02-01';
const notebookId = '11111111-2222-3333-4444-555555555555';
const question = '## Tarefa\nRastreie a ação "login", & %PATH% $(ignored).\n## Saída\nMermaid sequenceDiagram.';
const answer: ConsultationResult = {
    status: 'OK',
    notebookId,
    answer: 'resposta',
    conversationId: null,
    evidence: '{}',
    truncated: false,
};

// Exercise historical v2 behavior independently of the new mandatory selection tests.
const defaultPolicy: ConsultationTargetPolicy = {
    ...consultationTargetPolicy({ NOTEBOOK_ID: notebookId }),
    legacyAllSources: true,
};

function prepareConsultation(
    directory: string,
    id: string,
    owner: string,
    origin: string,
    policy: ConsultationTargetPolicy = defaultPolicy,
) {
    return publishPreparation(directory, id, owner, origin, policy);
}

async function runPreparedConsultation(
    directory: string,
    ref: PreparedReference,
    owner: string,
    run: (request: ConsultationRequest) => Promise<ConsultationResult>,
    recoverOnly = false,
) {
    return (await executePreparation(directory, ref, owner, run, { targetPolicy: () => defaultPolicy, recoverOnly }))
        .result;
}

function workspace(t: TestContext): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'prep-consult-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    return consultationsDirectory(directory);
}

function artifact(id: string) {
    return {
        schemaVersion: 1,
        requestId: id,
        timeoutSeconds: 30,
        receipt: {
            id: receiptId,
            agent: 'prompt-engineer',
            return_to: root,
            task: 'REFINE_PROMPT',
            outcome: 'completed',
            result: {
                status: 'READY',
                route_id: 'SUPPORT_NOTEBOOK',
                workflow: 'SUPPORT',
                mode: 'FLOW_TRACING',
                refinement_round: 1,
                notebook_id: null,
                objective: 'Rastrear login',
                scope: { repositories: [], revision: null, environment: null, target_hints: ['frontend'] },
                output_requirements: {
                    format: 'mermaid',
                    diagram_type: 'sequenceDiagram',
                    requirements: ['frontend, backend e tabelas'],
                },
                refinements: [],
                assumptions: [],
                limitations: [],
                clarification: null,
                question,
            },
        },
    };
}

function draft(directory: string, id: string, value: unknown): void {
    fs.writeFileSync(path.join(directory, id + '.draft.json'), JSON.stringify(value), { encoding: 'utf8', flag: 'wx' });
}

function prepare(directory: string): PreparedReference {
    const { request_id: id } = allocatePreparation(directory);
    draft(directory, id, artifact(id));
    return prepareConsultation(directory, id, root, receiptId).prepared_ref;
}

test('SQLite imports exact prepared bytes, selections, a sealed answer and the one-child slot', async (t) => {
    const dir = workspace(t);
    const base = path.resolve(dir, '../..');
    const ref = prepare(dir);
    const first = await executePreparation(dir, ref, root, async () => answer, linkedOptions);
    assert.ok(first.review);
    const id = allocatePreparation(dir).request_id;
    const sources = ['a', 'b', 'c'].map((id) => ({ id, title: id + '.md', status: 2 }));
    const catalog = sourceCatalog(notebookId, 'Catálogo', sources, {}, (s) => s);
    const hash = saveCatalog(dir, catalog);
    const write = (request: string) => {
        const value = artifact(request);
        Object.assign(value.receipt.result, {
            notebook_id: notebookId,
            source_selection: { catalog_sha256: hash, method: 'ask_questions', groups: [1, 3] },
        });
        draft(dir, request, value);
        return prepareConsultation(dir, request, root, receiptId);
    };
    const before = write(id);
    const child = before.prepared_ref;
    assert.deepEqual(resolveTurnReference(dir, id), { rootAgent: root, ref: child });
    fs.mkdirSync(path.join(dir, 'rounds'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'rounds', ref.request_id + '.next'), child.request_id + ':' + child.sha256);
    const imported = initializeWorkflowDb(base).imported;
    assert.equal(imported?.attempts, 1);
    assert.equal(imported?.selections, 1);
    assert.equal(imported?.catalogs, 1);
    // Prove that none of the retired files is used as a fallback.
    fs.renameSync(dir, dir + '-old');
    consultationsDirectory(base);
    assert.deepEqual(inspectPreparedConsultation(dir, child, root), before);
    assert.deepEqual(resolveTurnReference(dir, id), { rootAgent: root, ref: child });
    assert.deepEqual(await executePreparation(dir, ref, root, async () => assert.fail('replay'), linkedOptions), first);
    assert.equal(saveCatalog(dir, catalog), hash);
    const fresh = write(allocatePreparation(dir).request_id);
    assert.equal(fresh.source_selection?.selected, 2);
    assert.deepEqual(prepareConsultation(dir, fresh.prepared_ref.request_id, root, receiptId), fresh);
    assert.ok(!fs.existsSync(path.join(dir, fresh.prepared_ref.request_id + '.prepared.json')));
    assert.deepEqual(resolveTurnReference(dir, fresh.prepared_ref.request_id), {
        rootAgent: root,
        ref: fresh.prepared_ref,
    });
    assert.ok(!fs.existsSync(path.join(dir, 'catalogs')));
    withWorkflowDb(base, (db) => {
        assert.equal(db.prepare('SELECT COUNT(*) n FROM catalogs').get()?.n, 1);
        assert.equal(db.prepare('SELECT COUNT(*) n FROM source_selections').get()?.n, 2);
        assert.equal(
            db.prepare('SELECT binding FROM consultation_rounds WHERE parent_id=?').get(ref.request_id)?.binding,
            id + ':' + child.sha256,
        );
        db.prepare('UPDATE catalogs SET payload=? WHERE sha256=?').run(Buffer.from('{}'), hash);
    });
    assert.throws(() => inspectPreparedConsultation(dir, child, root), /alterado/);
    assert.throws(() => resolveTurnReference(dir, id), /alterado/);
});

test('legacy reference resolves a blocked query from SQLite without replaying the provider or changing its result', async (t) => {
    const dir = workspace(t);
    const base = path.resolve(dir, '../..');
    initializeWorkflowDb(base);
    const ref = prepare(dir);
    assert.throws(() => resolveTurnReference(dir, '../' + ref.request_id), errorCode('INVALID_REQUEST_ID'));
    assert.throws(
        () => resolveTurnReference(dir, allocatePreparation(dir).request_id),
        errorCode('PREPARATION_NOT_FOUND'),
    );
    const result = await runPreparedConsultation(dir, ref, root, async () => ({
        status: 'BLOQUEADO',
        provider: 'browser',
        code: 'BROWSER_TURN_QUESTION',
        message: 'correlação',
        diagnostic: { phase: 'query', submission: 'reply_received' },
    }));
    const resolved = resolveTurnReference(dir, ref.request_id);
    assert.deepEqual(resolved, { rootAgent: root, ref });
    assert.equal(result.status, 'BLOQUEADO');
    assert.deepEqual(readPreparedResult(base, resolved.ref, resolved.rootAgent).result, result);
    assert.deepEqual(await runPreparedConsultation(dir, ref, root, async () => assert.fail('replay')), result);
});

test('SQLite allows one retry only after a bound pre-send failure and preserves the original recovery', async (t) => {
    const dir = workspace(t);
    const base = path.resolve(dir, '../..');
    initializeWorkflowDb(base);
    const ref = prepare(dir);
    let count = 0;
    const never = async () => assert.fail('unexpected replay');
    const failed = await runConsultationOnce(
        dir,
        ref.request_id,
        async () => {
            count++;
            return {
                status: 'BLOQUEADO',
                code: 'BROWSER_SOURCES',
                message: 'local',
                diagnostic: { submission: 'not_sent', phase: 'query' },
            };
        },
        ref.sha256,
    );
    assert.deepEqual(await runConsultationOnce(dir, ref.request_id, never, ref.sha256), failed);
    assert.equal(readReservedConsultation(dir, ref.request_id, '0'.repeat(64))?.status, 'BLOQUEADO');
    const recovered = await runConsultationOnce(
        dir,
        ref.request_id,
        async () => {
            count++;
            return answer;
        },
        ref.sha256,
        true,
    );
    assert.deepEqual(recovered, answer);
    assert.deepEqual(await runConsultationOnce(dir, ref.request_id, never, ref.sha256, true), answer);
    assert.deepEqual(await runPreparedConsultation(dir, ref, root, never, true), answer);
    assert.equal(count, 2);
    assert.deepEqual(fs.readdirSync(dir), [ref.request_id + '.draft.json']);
});

test('an unspecified format is normalized and an external Jira key must agree with LT intake', (t) => {
    const dir = workspace(t);
    const publish = (key: string | null) => {
        const { request_id: id } = allocatePreparation(dir);
        const value = artifact(id);
        Object.assign(value.receipt.result, {
            workflow: 'TECHNICAL_LEAD',
            mode: 'SOLUTION_ADVISORY',
            route_id: 'LT_EXTERNAL_NOTEBOOK',
            scope: { ...value.receipt.result.scope, issue_key: key },
            output_requirements: { format: null, diagram_type: null, requirements: [] },
            normalization: {
                work_item: { type: 'BUG', key: 'DEMO-1', title: 'Exemplo' },
                requirement_ids: ['R01'],
                acceptance_ids: [],
            },
        });
        draft(dir, id, value);
        return prepareConsultation(dir, id, root, receiptId);
    };
    assert.throws(() => publish(null), /chave Jira/);
    assert.throws(() => publish('DEMO-10'), /chave Jira/);
    assert.equal(publish('DEMO-1').output_requirements.format, 'texto');
});

test('source block and read-only recovery produce correlated STOP receipts without retrying', async (t) => {
    const dir = workspace(t);
    const ref = prepare(dir);
    let calls = 0;
    const submit = async (): Promise<ConsultationResult> => {
        calls++;
        return {
            status: 'BLOQUEADO',
            code: 'BROWSER_SOURCES',
            message: 'Seleção não confirmada: "fontes".',
            diagnostic: { phase: 'query', submission: 'not_sent' },
        };
    };
    for (const task of ['CONSULT', 'RECOVER_CONSULTATION'] as const) {
        const recoverOnly = task === 'RECOVER_CONSULTATION';
        const bound = await executePreparation(dir, ref, root, submit, { ...linkedOptions, recoverOnly });
        const id = recoverOnly ? 'T01-03-02' : 'T01-03-01';
        const message = blockedConsultationReceipt(bound, id, task);
        const handoff = { id, from: root, to: 'notebooklm-consultant', task, payload: { prepared_ref: ref } };
        const decision = workflowResult({
            operation: 'validate_receipt',
            handoff,
            selected_agent: handoff.to,
            message,
        });
        assert.equal(decision.decision, 'STOP');
        assert('code' in decision);
        assert.equal(decision.code, 'STAGE_BLOCKED');
        const { receipt } = parse(message.trim().split('\n').slice(1, -1).join('\n'));
        assert.equal(receipt.result.transport_status, 'BLOQUEADO');
        assert.deepEqual(receipt.result.preparation.prepared_ref, ref);
        assert.equal(receipt.diagnostic.observed, 'phase=query submission=not_sent\nSeleção não confirmada: "fontes".');
        assert(!message.includes('Rastreie'));
    }
    assert.equal(calls, 1);
});

test('one explicit recovery of a proven pre-send failure keeps both results and excludes concurrent submissions', async (t) => {
    const dir = workspace(t),
        ref = prepare(dir);
    const retry = { ...linkedOptions, retryNotSent: true };
    const never = async (): Promise<ConsultationResult> => assert.fail('replay');
    await assert.rejects(executePreparation(dir, ref, root, never, retry));
    const failure: ConsultationResult = {
        status: 'BLOQUEADO',
        code: 'CANCELLED',
        message: 'antes',
        diagnostic: { phase: 'initialize', submission: 'not_sent' },
    };
    await executePreparation(dir, ref, root, async () => failure, linkedOptions);
    assert.deepEqual((await executePreparation(dir, ref, root, never, linkedOptions)).result, failure);
    const original = path.join(dir, ref.request_id + '.result.json');
    const before = fs.readFileSync(original);
    let calls = 0;
    const run = async () => {
        calls++;
        return answer;
    };
    await Promise.all([executePreparation(dir, ref, root, run, retry), executePreparation(dir, ref, root, run, retry)]);
    assert.equal(calls, 1);
    assert.deepEqual(fs.readFileSync(original), before);
    assert.deepEqual(
        (await executePreparation(dir, ref, root, never, { ...linkedOptions, recoverOnly: true })).result,
        answer,
    );
    const other = prepare(dir);
    await executePreparation(
        dir,
        other,
        root,
        async () => ({ ...failure, diagnostic: { phase: 'query', submission: 'unknown' } }),
        linkedOptions,
    );
    assert.equal((await executePreparation(dir, other, root, never, retry)).result.status, 'BLOQUEADO');
    assert(!fs.existsSync(path.join(dir, other.request_id + '.retry.started')));
});

test('two preparations from one parent can reserve only one next round', async (t) => {
    const dir = workspace(t),
        ref = prepare(dir);
    const { review } = await executePreparation(dir, ref, root, async () => answer, linkedOptions);
    assert(review);
    const next = () => followUp(dir, ref.request_id, review.checkpoint, 'Fatos.');
    const first = next(),
        other = next();
    const invalid = await executePreparation(dir, other.prepared_ref, root, async () => assert.fail('bad launcher'), {
        ...linkedOptions,
        preflight: preparedNlm(async () => ({ executable: 'nlm.cmd', args: [] }), 'win32'),
    });
    assert('code' in invalid.result && invalid.result.code === 'NLM_ARGUMENTS');
    await executePreparation(dir, first.prepared_ref, root, async () => answer, linkedOptions);
    await assert.rejects(
        executePreparation(dir, other.prepared_ref, root, async () => assert.fail('second child'), linkedOptions),
        errorCode('ROUND_ALREADY_LINKED'),
    );
    assert(!fs.existsSync(path.join(dir, other.prepared_ref.request_id + '.started')));
});
function errorCode(code: string) {
    return (error: unknown): boolean => error instanceof PreparationError && error.code === code;
}

const linkedOptions = {
    targetPolicy: () => defaultPolicy,
    sanitizeReportQuestion: (value: string) => value.replaceAll('private-value', '[redigido]'),
};

test('the agent selection is sealed, verified before reservation, recoverable without catalogs and can expand on a linked round', async (t) => {
    const dir = workspace(t);
    const sources = ['a', 'b', 'c'].map((id) => ({ id, title: id + '.md', status: 2 }));
    const catalog = sourceCatalog(notebookId, 'Catálogo', sources, {}, (s) => s);
    const catalog_sha256 = saveCatalog(dir, catalog);
    const policy = consultationTargetPolicy({ NOTEBOOK_ID: notebookId });
    const choice = { catalog_sha256, method: 'ask_questions', groups: [1, 3] };
    const publish = (source_selection?: unknown) => {
        const id = allocatePreparation(dir).request_id;
        const value = artifact(id);
        Object.assign(value.receipt.result, { notebook_id: notebookId, source_selection });
        draft(dir, id, value);
        return prepareConsultation(dir, id, root, receiptId, policy);
    };
    assert.throws(() => publish(), /Selecione/);
    assert.throws(() => publish({ method: 'reuse' }), /Reuso/);
    const ready = publish(choice);
    assert.equal(ready.source_selection?.selected, 2);
    assert.deepEqual(inspectPreparedConsultation(dir, ready.prepared_ref, root), ready);
    const calls: string[][] = [];
    const remote = {
        list: async () => structuredClone(sources),
        get: async () => '',
        add: async () => null,
        delete: async () => {},
    };
    const options = { ...linkedOptions, targetPolicy: () => policy, evidenceRemote: remote };
    const submit = async (request: ConsultationRequest) => {
        assert(request.sourcePlan);
        const { selected } = request.sourcePlan;
        calls.push(selected);
        return {
            ...normalizeReply(
                { answer: answer.answer, sources_used: selected },
                notebookId,
                (x) => x,
                request.sourcePlan,
            ),
            provider: 'nlm' as const,
        };
    };
    const ref = ready.prepared_ref;
    sources[0]!.id = 'replacement';
    await assert.rejects(executePreparation(dir, ref, root, submit, options), /alterado/);
    sources[0]!.id = 'a';
    const withoutReport = { targetPolicy: () => policy, evidenceRemote: remote };
    await assert.rejects(executePreparation(dir, ref, root, submit, withoutReport), {
        code: 'PREPARATION_REPORT_REQUIRED',
        diagnostic: { phase: 'preparation', submission: 'not_sent' },
    });
    assert.equal(readReservedConsultation(dir, ref.request_id, ref.sha256), null);
    const recovered = await executePreparation(dir, ref, root, submit, {
        ...options,
        recoverOnly: true,
        targetPolicy: () => assert.fail(),
    });
    assert.deepEqual(recovered.preparation.prepared_ref, ref);
    assert.deepEqual(recovered.preparation.source_selection, ready.source_selection);
    assert('code' in recovered.result && recovered.result.code === 'PREPARATION_NOT_SUBMITTED');
    await assert.rejects(executePreparation(dir, ref, root, submit, { ...options, retryNotSent: true }), {
        code: 'PREPARATION_RETRY_UNAVAILABLE',
    });
    assert.deepEqual(calls, []);
    const first = await executePreparation(dir, ref, root, submit, options);
    assert(first.review?.source_selection?.verified);
    assert.deepEqual(reviewSources(dir, first.review.checkpoint, options.sanitizeReportQuestion).ids, ['a', 'c']);
    assert.throws(() => reviewSources(dir, first.review!.checkpoint + 'x', options.sanitizeReportQuestion));
    const report = fs.readFileSync(path.join(dir, 'reports', ref.request_id + '.md'), 'utf8');
    for (const label of ['Catálogo', '2 de 3', 'IDs passados ao nlm', 'a.md', 'c.md'])
        assert(report.includes(label), label);
    assert(!report.includes('b.md'));
    fs.unlinkSync(path.join(dir, 'catalogs', catalog_sha256 + '.json'));
    const recover = await executePreparation(dir, ref, root, submit, {
        ...options,
        recoverOnly: true,
        targetPolicy: () => assert.fail(),
        evidenceRemote: { ...remote, list: async () => assert.fail() },
    });
    assert.deepEqual(recover.review, first.review);
    const linked = (checkpoint: string, source_selection: unknown) =>
        followUp(
            dir,
            ref.request_id,
            checkpoint,
            'Ponto original',
            { notebook_id: notebookId, source_selection },
            policy,
        );
    assert.throws(() => linked(first.review!.checkpoint, undefined), /Selecione/);
    const second = linked(first.review.checkpoint, { method: 'reuse' });
    const again = await executePreparation(dir, second.prepared_ref, root, submit, options);
    assert.equal(again.review?.source_selection?.method, 'reuse');
    saveCatalog(dir, catalog);
    const third = linked(again.review!.checkpoint, { ...choice, groups: 'all', method: 'root_chat' });
    const expanded = await executePreparation(dir, third.prepared_ref, root, submit, options);
    assert.equal(expanded.review?.source_selection?.selected, 3);
    assert.deepEqual(expanded.review?.source_selection?.changes, { retained: 2, added: 1, removed: 0 });
    assert.match(
        fs.readFileSync(path.join(dir, 'reports', third.prepared_ref.request_id + '.md'), 'utf8'),
        /b.md \(1\) — adicionada/,
    );
    assert.deepEqual(calls, [
        ['a', 'c'],
        ['a', 'c'],
        ['a', 'b', 'c'],
    ]);
    assert.equal(reviewHistory(dir, root, expanded.review!.checkpoint, options.sanitizeReportQuestion).length, 3);
});

function followUp(
    directory: string,
    investigation_id: string,
    parent_checkpoint: string,
    context: string,
    patch: Record<string, unknown> = {},
    policy = defaultPolicy,
) {
    const { request_id: id } = allocatePreparation(directory);
    const value = artifact(id);
    value.receipt.id = 'T02-02-01';
    Object.assign(value.receipt.result, {
        question: 'Aprofunde a hipótese e cite a origem.',
        follow_up: { investigation_id, parent_checkpoint, context },
        ...patch,
    });
    draft(directory, id, value);
    return publishPreparation(directory, id, root, value.receipt.id, policy, linkedOptions.sanitizeReportQuestion);
}

test('three independent rounds preserve only selected context, review pauses and verified ancestry', async (t) => {
    const dir = workspace(t);
    const first = prepare(dir);
    const sent: string[] = [];
    const submit = async (request: ConsultationRequest) => {
        sent.push(request.question);
        return {
            ...answer,
            status: sent.length === 2 ? ('PARCIAL' as const) : ('OK' as const),
            answer: 'A03: concorrência. Não reenviar o restante ' + sent.length,
        };
    };
    const start = await executePreparation(dir, first, root, submit, linkedOptions);
    assert(start.review);
    const checkpoint = start.review.checkpoint;
    const ready = followUp(dir, first.request_id, checkpoint, 'Rodada 1, A03: concorrência.');
    const second = ready.prepared_ref;
    assert.equal(ready.investigation.round, 2);
    assert.equal(ready.refinement_round, 1);
    assert.equal(ready.investigation.parent_request_id, first.request_id);
    assert.deepEqual(inspectPreparedConsultation(dir, second, root), ready);
    assert.doesNotMatch(JSON.stringify(ready), /concorrência/);
    const next = await executePreparation(dir, second, root, submit, linkedOptions);
    assert(next.review);
    const third = followUp(dir, first.request_id, next.review.checkpoint, 'Rodada 1 A03 e lacuna da rodada 2.');
    const end = await executePreparation(dir, third.prepared_ref, root, submit, linkedOptions);
    assert(end.review);
    assert.deepEqual(end.review.investigation, {
        id: first.request_id,
        round: 3,
        parent_request_id: second.request_id,
    });
    const lastCheckpoint = end.review.checkpoint;
    const history = reviewHistory(dir, root, lastCheckpoint, linkedOptions.sanitizeReportQuestion);
    assert.deepEqual(
        history.map((h) => h.prepared_ref),
        [first, second, third.prepared_ref],
    );
    for (const item of history) {
        assert.equal(item.review.status, 'AWAITING_USER_DECISION');
        assert.deepEqual(item.review.released_stages, []);
    }
    assert.doesNotMatch(JSON.stringify(history), /concorrência|Não reenviar/);
    assert.match(sent[1]!, /Rodada 1, A03: concorrência/);
    assert.match(sent[2]!, /lacuna da rodada 2/);
    assert.doesNotMatch(sent.slice(1).join(''), /prep-|Não reenviar|Rastreie a ação/);
    const md = fs.readFileSync(path.join(dir, 'reports', third.prepared_ref.request_id + '.md'), 'utf8');
    assert(md.includes(second.request_id) && md.includes('rodada 3') && md.includes('Não reenviar o restante 3'));
    assert.deepEqual(
        (await executePreparation(dir, second, root, submit, { ...linkedOptions, recoverOnly: true })).review,
        next.review,
    );
    fs.appendFileSync(path.join(dir, 'reports', first.request_id + '.md'), 'alterado');
    assert.throws(
        () => reviewHistory(dir, root, lastCheckpoint, linkedOptions.sanitizeReportQuestion),
        errorCode('INVALID_CHECKPOINT'),
    );
    assert.deepEqual(
        (await executePreparation(dir, third.prepared_ref, root, submit, { ...linkedOptions, recoverOnly: true }))
            .review,
        end.review,
    );
    assert.equal(sent.length, 3);
});

test('follow-up rejects foreign investigations, scope drift, unsafe context and changed artifacts before effects', async (t) => {
    const dir = workspace(t);
    const ref = prepare(dir);
    const other = prepare(dir);
    const { review } = await executePreparation(dir, ref, root, async () => answer, linkedOptions);
    assert(review);
    const { checkpoint } = review;
    const scope = artifact(ref.request_id).receipt.result.scope;
    const issue = { ...scope, issue_key: 'BUG-123' };
    const moved = consultationTargetPolicy({ NOTEBOOK_ID: '00000000-0000-4000-8000-000000000012' });
    assert.throws(() => followUp(dir, ref.request_id, checkpoint, 'A03', {}, moved), errorCode('INVALID_PREPARATION'));
    assert.throws(() => followUp(dir, other.request_id, checkpoint, 'A03'), errorCode('INVALID_PREPARATION'));
    assert.throws(
        () => followUp(dir, ref.request_id, checkpoint, 'A03', { scope: issue }),
        errorCode('INVALID_PREPARATION'),
    );
    assert.throws(
        () => followUp(dir, ref.request_id, checkpoint, 'A03', { scope: { ...scope, revision: 'other' } }),
        errorCode('INVALID_PREPARATION'),
    );
    assert.throws(() => followUp(dir, ref.request_id, checkpoint + '0', 'A03'), errorCode('INVALID_CHECKPOINT'));
    for (const context of [' ', 'private-value', 'x'.repeat(3500)]) {
        assert.throws(() => followUp(dir, ref.request_id, checkpoint, context), errorCode('INVALID_PREPARATION'));
    }
    const next = followUp(dir, ref.request_id, checkpoint, 'A03').prepared_ref;
    let calls = 0;
    const send = async () => {
        calls++;
        return answer;
    };
    await assert.rejects(
        executePreparation(dir, next, root, send, { targetPolicy: () => defaultPolicy }),
        errorCode('PREPARATION_REPORT_REQUIRED'),
    );
    fs.appendFileSync(path.join(dir, 'reports', ref.request_id + '.md'), 'alterado');
    await assert.rejects(executePreparation(dir, next, root, send, linkedOptions), errorCode('INVALID_CHECKPOINT'));
    assert.equal(readReservedConsultation(dir, next.request_id, next.sha256), null);
    assert.equal(calls, 0);
});

test('first review shows scoped metrics, unresolved labels and a pending human decision even at 95%', async (t) => {
    const dir = workspace(t);
    const { request_id: id } = allocatePreparation(dir);
    const value = artifact(id);
    Object.assign(value.receipt.result, {
        mode: 'INCIDENT_DIAGNOSIS',
        output_requirements: { format: 'markdown', requirements: [] },
    });
    draft(dir, id, value);
    const ref = prepareConsultation(dir, id, root, receiptId).prepared_ref;
    const ids = Array.from({ length: 20 }, (_, i) => 'E' + String(i + 1).padStart(2, '0'));
    const text = [
        'V01',
        'sintoma: erro',
        'esperado: sucesso',
        'hipotese: cache ativo',
        'teste: consultar log',
        'evidencias: ' + ids.join(', '),
        ...ids.slice(0, 19).map((id) => id + ': cache inativo'),
        'E20:',
    ].join('\n');
    const { review } = await executePreparation(
        dir,
        ref,
        root,
        async () => ({ ...answer, answer: text }),
        linkedOptions,
    );
    assert(review);
    const md = fs.readFileSync(path.join(dir, 'reports', id + '.md'), 'utf8');
    assert(md.indexOf('## Avaliação automática') < md.indexOf('## Resposta do NotebookLM'));
    assert(md.includes('5/5 campos obrigatórios preenchidos · 0/1 registros completos'));
    assert(md.includes('95% · 19/20 referências E resolvidas'));
    assert(md.includes('Declarações sem descrição reconhecida (1) — E20'));
    assert(md.includes('| Validação no código | Pendente |'));
    assert(md.includes(text));
    assert.doesNotMatch(md, /confiança|probabilidade/iu);
    const { result, preparation } = readPreparedResult(path.resolve(dir, '../..'), ref, root);
    assert('answer' in result);
    const projected = await projectConsultationResult(result, preparedRequirements(preparation), ref);
    assert('validation' in projected);
    assert.equal(projected.validation.evidence_labels.reference_coverage_percent, 95);
    assert.equal(projected.validation.mode_validation?.status, 'PARTIAL');
    assert.equal(projected.validation.semantic_quality.accuracy_percent, null);
    assert.equal(review.status, 'AWAITING_USER_DECISION');
    assert.deepEqual(checkReview(dir, root, review.checkpoint, linkedOptions.sanitizeReportQuestion).review, review);
});

test('a legacy preparation retains its exact report and checkpoint across a free-form follow-up', async (t) => {
    const dir = workspace(t);
    const { request_id: id } = allocatePreparation(dir);
    const value = artifact(id);
    draft(dir, id, value);
    const bytes = Buffer.from(JSON.stringify({ ...value, schemaVersion: 2, resolvedNotebookId: notebookId }));
    fs.writeFileSync(path.join(dir, id + '.prepared.json'), bytes, { flag: 'wx' });
    const ref = prepareConsultation(dir, id, root, receiptId).prepared_ref;
    assert.equal(ref.sha256, createHash('sha256').update(bytes).digest('hex'));
    const legacy = [
        '# Consulta ao NotebookLM',
        '',
        '**Resposta recebida para avaliação.**',
        'A validação no código está pendente.',
        '',
        '- Consulta `' + id + '`',
        '- Origem `agent-root` · recibo `' + receiptId + '`',
        '- Notebook `' + notebookId + '`',
        '- Transporte `OK` · captura `NOT_CHECKED`',
        '- Truncamento informado pelo provedor — não',
        '',
        '## Pergunta submetida (sanitizada)',
        '',
        '```text',
        question,
        '```',
        '',
        '## Resposta do NotebookLM',
        '',
        'resposta',
        '',
        '## Evidências nativas (sanitizadas)',
        '',
        '```json',
        '{}',
        '```',
        '',
    ].join('\n');
    await runConsultationOnce(dir, id, async () => answer, ref.sha256);
    const reports = path.join(dir, 'reports');
    fs.mkdirSync(reports, { recursive: true });
    fs.writeFileSync(path.join(reports, id + '.md'), legacy, { flag: 'wx' });
    const checkpoint = [id, receiptId, ref.sha256, createHash('sha256').update(legacy).digest('hex')].join(':');
    const { review: prior } = await executePreparation(dir, ref, root, async () => assert.fail('replay'), {
        ...linkedOptions,
        recoverOnly: true,
    });
    assert.equal(prior?.checkpoint, checkpoint);
    const next = followUp(dir, id, checkpoint, 'Esclareça o sintoma.', {
        output_requirements: { format: 'markdown', requirements: [] },
    }).prepared_ref;
    const { review } = await executePreparation(
        dir,
        next,
        root,
        async () => ({ ...answer, answer: 'Consulte o log da aplicação.' }),
        linkedOptions,
    );
    assert(review);
    const md = fs.readFileSync(path.join(reports, next.request_id + '.md'), 'utf8');
    assert(md.includes('Complemento em texto livre · estrutura não verificada'));
    assert(md.includes('Sem referências E reconhecidas para medir'));
    assert.doesNotMatch(md, /\d%|0\/0|Mermaid obrigatório/);
    assert.deepEqual(
        reviewHistory(dir, root, review.checkpoint, linkedOptions.sanitizeReportQuestion).map(
            (item) => item.review.checkpoint,
        ),
        [checkpoint, review.checkpoint],
    );
    assert.equal(fs.readFileSync(path.join(reports, id + '.md'), 'utf8'), legacy);
});

test('review delivers the full sanitized Markdown and native evidence to the active root exactly once', async (t) => {
    const directory = workspace(t);
    const { request_id: id } = allocatePreparation(directory);
    const draftValue = artifact(id);
    draftValue.receipt.result.question += '\n```text\nprivate-test-value\n```';
    draft(directory, id, draftValue);
    const ref = prepareConsultation(directory, id, root, receiptId).prepared_ref;
    const text =
        '## Ação 🔎\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n' +
        'evidência [1]\n'.repeat(1500) +
        '\n```mermaid\nsequenceDiagram\nA->>B: Olá\n```\nFim.';
    const evidence = JSON.stringify({
        references: [{ citation_number: 1, source_id: 's1' }],
        browser_capture: { capture_version: 1, capture_integrity: 'NO_DETECTED_LOSS' },
    });
    const options = {
        targetPolicy: () => defaultPolicy,
        sanitizeReportQuestion: createDiagnosticSanitizer(['private-test-value'], {}),
    };
    const response = await executePreparation(
        directory,
        ref,
        root,
        async () => ({
            ...answer,
            provider: 'browser',
            answer: text,
            evidence,
        }),
        options,
    );
    const review = response.review;
    assert(review);
    assert.equal(review.status, 'AWAITING_USER_DECISION');
    assert.equal(review.request_id, id);
    assert.equal(review.return_to, root);
    assert.deepEqual(review.released_stages, []);
    for (const task of ['CONSULT', 'RECOVER_CONSULTATION']) {
        const handoff = {
            id: 'T01-03-01',
            task,
            from: root,
            to: 'notebooklm-consultant',
            payload: { prepared_ref: ref },
        };
        const result: Record<string, unknown> = {
            request_id: id,
            status: 'PARCIAL',
            transport_status: 'OK',
            review,
        };
        const receipt = { id: handoff.id, task, agent: handoff.to, return_to: root, outcome: 'partial', result };
        assert.equal(inspectExchange(handoff, receipt), 'AWAITING_USER_DECISION');
        const observed = { id: handoff.id, task, from: handoff.to, to: root, result };
        assert.equal(inspectReturn(handoff, handoff.to, observed), 'AWAITING_USER_DECISION');
        assert.equal(
            inspectReturn(handoff, handoff.to, { ...observed, result: { ...result, status: 'OK' } }),
            'AWAITING_USER_DECISION',
        );
        assert.equal(
            inspectReturn(handoff, handoff.to, { ...observed, result: { ...result, review: null } }),
            'INVALID_RECEIPT',
        );
        assert.equal(
            inspectReturn(handoff, handoff.to, {
                ...observed,
                result: { ...result, review: { ...review, released_stages: ['lt-code-validator'] } },
            }),
            'INVALID_RECEIPT',
        );
        assert.equal(
            inspectExchange(handoff, { ...receipt, outcome: 'completed', result: { ...result, status: 'OK' } }),
            'AWAITING_USER_DECISION',
        );
        assert.equal(inspectExchange(handoff, { ...receipt, outcome: 'completed' }), 'INVALID_RECEIPT');
        assert.equal(
            inspectExchange({ ...handoff, payload: { ...handoff.payload, question: 'outra' } }, receipt),
            'INVALID_RECEIPT',
        );
        for (const patch of [
            { return_to: 'wrong' },
            { checkpoint: null },
            { released_stages: ['lt-code-validator'] },
            { investigation: null },
            { investigation: { ...review.investigation, round: 2 } },
            { investigation: { ...review.investigation, parent_request_id: id } },
            { report: { ...review.report, sha256: '0'.repeat(64) } },
            { request_id: 'wrong' },
        ]) {
            assert.equal(
                inspectExchange(handoff, { ...receipt, result: { ...result, review: { ...review, ...patch } } }),
                'INVALID_RECEIPT',
            );
        }
    }
    const check = (key = review.checkpoint, agent = root) =>
        checkReview(directory, agent, key, options.sanitizeReportQuestion);
    assert.deepEqual(check(), { route_id: 'SUPPORT_NOTEBOOK', prepared_ref: ref, review });
    assert.throws(() => check(review.checkpoint, 'lt-root'), errorCode('INVALID_CHECKPOINT'));
    for (const key of [
        '../x',
        review.checkpoint + ':a',
        review.checkpoint.replace(ref.sha256, 'f'.repeat(64)),
        review.checkpoint.replace(review.report.sha256, '0'.repeat(64)),
        review.checkpoint.replace(receiptId, 'T03-01-02'),
    ]) {
        assert.throws(() => check(key), errorCode('INVALID_CHECKPOINT'));
    }
    assert.equal(review.report.path, '.pipeline-runtime/consultations/reports/' + id + '.md');
    assert.equal(review.report.capture_integrity, 'NO_DETECTED_LOSS');
    const file = path.join(directory, 'reports', id + '.md');
    const markdown = fs.readFileSync(file, 'utf8');
    assert(markdown.includes(text));
    assert(markdown.includes('| Integridade da captura | Sem perda detectada |'));
    assert(markdown.includes('Não verificada · sem registros V1 reconhecidos'));
    assert(!markdown.includes('Mermaid obrigatório'));
    assert(markdown.includes(JSON.stringify(JSON.parse(evidence), null, 2)));
    assert(markdown.includes(question));
    assert(!markdown.includes('private-test-value'));
    assert.equal(review.report.bytes, Buffer.byteLength(markdown));
    assert.equal(review.report.sha256, createHash('sha256').update(markdown).digest('hex'));
    assert(!JSON.stringify(review).includes('evidência'));
    const recover = () =>
        executePreparation(directory, ref, root, async () => assert.fail('replay'), {
            ...options,
            recoverOnly: true,
            targetPolicy: () => assert.fail('target policy'),
        });
    assert.deepEqual((await recover()).review, review);
    const marker = path.join(directory, id + '.started');
    const reserved = fs.readFileSync(marker);
    fs.writeFileSync(marker, 'RESERVED\n');
    assert.throws(() => check(), errorCode('INVALID_CHECKPOINT'));
    fs.writeFileSync(marker, reserved);
    const journal = path.join(directory, id + '.result.json');
    const bytes = fs.readFileSync(journal, 'utf8');
    fs.writeFileSync(journal, bytes.replace('Fim.', 'Alterado.'));
    assert.throws(() => check(), errorCode('INVALID_CHECKPOINT'));
    fs.writeFileSync(journal, bytes);
    assert.deepEqual(check().review, review);
    fs.unlinkSync(file);
    assert.throws(() => check(), errorCode('INVALID_CHECKPOINT'));
    assert(!fs.existsSync(file));
    fs.writeFileSync(file, 'divergente');
    assert.throws(() => check(), errorCode('INVALID_CHECKPOINT'));
    await assert.rejects(recover(), errorCode('REPORT_UNAVAILABLE'));
    assert.equal(fs.readFileSync(file, 'utf8'), 'divergente');
});

test('recovery materializes a legacy partial answer without resubmission, never a missing or redirected result', async (t) => {
    const directory = workspace(t);
    const ref = prepare(directory);
    const recover = () =>
        executePreparation(directory, ref, root, async () => assert.fail('replay'), {
            recoverOnly: true,
            targetPolicy: () => assert.fail('target policy'),
            sanitizeReportQuestion: createDiagnosticSanitizer([], {}),
        });
    assert.equal((await recover()).review, undefined);
    const reports = path.join(directory, 'reports');
    assert(!fs.existsSync(reports));
    await runPreparedConsultation(directory, ref, root, async () => ({
        ...answer,
        status: 'PARCIAL',
        truncated: true,
        terminationUnconfirmed: true,
    }));
    const { review } = await recover();
    assert(review);
    assert.equal(review.report.truncated, true);
    assert.equal(review.report.capture_integrity, 'NOT_CHECKED');
    const markdown = fs.readFileSync(path.join(reports, ref.request_id + '.md'), 'utf8');
    assert.match(markdown, /PARCIAL/);
    assert.match(markdown, /sem confirmação/);
    assert(markdown.includes('| Integridade da captura | Limitada |'));
    assert(markdown.includes('Mermaid obrigatório ausente'));
    const other = workspace(t);
    const otherRef = prepare(other);
    fs.symlinkSync(reports, path.join(other, 'reports'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(
        executePreparation(other, otherRef, root, async () => answer, {
            targetPolicy: () => defaultPolicy,
            sanitizeReportQuestion: createDiagnosticSanitizer([], {}),
        }),
        errorCode('REPORT_UNAVAILABLE'),
    );
    assert.deepEqual(fs.readdirSync(reports), [ref.request_id + '.md']);
    assert.deepEqual(
        await runPreparedConsultation(other, otherRef, root, async () => assert.fail('replay'), true),
        answer,
    );
});

test('producer publishes once; root receives metadata/reference without copying question and IDs are session-independent', (t) => {
    const directory = workspace(t);
    const { request_id: id, draft_path } = allocatePreparation(directory);
    assert.equal(draft_path, '.pipeline-runtime/consultations/' + id + '.draft.json');
    const original = artifact(id);
    draft(directory, id, original);
    const result = prepareConsultation(directory, id, root, receiptId);
    assert.equal(result.status, 'READY');
    assert.equal(result.root_agent, root);
    assert.equal(result.prepared_ref.source_receipt_id, receiptId);
    assert.deepEqual(result.output_requirements, original.receipt.result.output_requirements);
    assert.equal(result.refinement_round, 1);
    assert.equal(result.notebook_id, null);
    assert.equal(result.resolved_notebook_id, notebookId);
    assert(!JSON.stringify(result).includes(question));
    assert(!Object.hasOwn(result, 'question'));
    assert.deepEqual(prepareConsultation(directory, id, root, receiptId), result);
    const other = prepare(directory);
    assert.notEqual(other.request_id, id);
    assert.equal(other.source_receipt_id, receiptId);
    assert.notEqual(other.sha256, result.prepared_ref.sha256);
    assert.equal(loadPreparedConsultation(directory, result.prepared_ref, root).request.question, question);
    assert(!fs.existsSync(path.join(directory, id + '.started')));
    assert(!fs.existsSync(path.join(directory, id + '.result.json')));
    // A second publication of different bytes cannot replace the first.
    original.receipt.result.question = 'different';
    fs.writeFileSync(path.join(directory, id + '.draft.json'), JSON.stringify(original));
    assert.throws(() => prepareConsultation(directory, id, root, receiptId), errorCode('PREPARATION_CONFLICT'));
    assert.equal(loadPreparedConsultation(directory, result.prepared_ref, root).request.question, question);
});

test('invalid, missing, oversized or non-READY drafts never publish an executable artifact', (t) => {
    const directory = workspace(t);
    const modifications: ((value: ReturnType<typeof artifact>) => void)[] = [
        (value) => {
            value.receipt.result.status = 'NEEDS_CLARIFICATION';
        },
        (value) => {
            value.receipt.outcome = 'pending';
        },
        (value) => {
            value.receipt.id = 'T01-02-02';
        },
        (value) => {
            value.receipt.result.refinement_round = 4;
        },
        (value) => {
            value.receipt.result.route_id = 'DIRECT';
        },
        (value) => {
            value.receipt.result.workflow = 'TECHNICAL_LEAD';
        },
        (value) => {
            value.receipt.result.question = 'x'.repeat(3501);
        },
        (value) => {
            value.receipt.result.question = ' ' + question;
        },
        (value) => {
            value.receipt.result.question = '## Tarefa\\nMapeie o fluxo.\\n\\n## Contexto\\nBackend.';
        },
        (value) => {
            value.timeoutSeconds = 601;
        },
        (value) => {
            Reflect.deleteProperty(value.receipt.result, 'output_requirements');
        },
        (value) => {
            Reflect.deleteProperty(value.receipt.result, 'refinement_round');
        },
    ];
    for (const modify of modifications) {
        const { request_id: id } = allocatePreparation(directory);
        const value = artifact(id);
        modify(value);
        draft(directory, id, value);
        assert.throws(() => prepareConsultation(directory, id, root, receiptId), errorCode('INVALID_PREPARATION'));
        assert(!fs.existsSync(path.join(directory, id + '.prepared.json')));
        assert(!fs.existsSync(path.join(directory, id + '.started')));
    }
    const { request_id: missing } = allocatePreparation(directory);
    assert.throws(() => prepareConsultation(directory, missing, root, receiptId), errorCode('PREPARATION_NOT_FOUND'));
    draft(directory, missing, { data: 'x'.repeat(32 * 1024) });
    assert.throws(() => prepareConsultation(directory, missing, root, receiptId), errorCode('INVALID_PREPARATION'));
    assert.throws(() => prepareConsultation(directory, '../outside', root, receiptId), errorCode('INVALID_REQUEST_ID'));
});

test('consumer rejects missing references, mixed sessions, altered bytes, wrong root or receipt before any reservation', async (t) => {
    const directory = workspace(t);
    const ref = prepare(directory);
    const other = prepare(directory);
    const missing = allocatePreparation(directory).request_id;
    const fail = async (): Promise<ConsultationResult> => assert.fail('provider must not be called');
    const cases: { ref: PreparedReference; root: string; code: string }[] = [
        { ref: { ...ref, request_id: missing }, root, code: 'PREPARATION_NOT_FOUND' },
        { ref: { ...ref, sha256: other.sha256 }, root, code: 'PREPARATION_INTEGRITY' },
        { ref: { ...ref, source_receipt_id: 'T01-02-02' }, root, code: 'INVALID_PREPARATION' },
        { ref, root: 'lt-root', code: 'INVALID_ROOT_AGENT' },
        { ref, root: 'D:/workspace/public/notebooklm-codebase-sync', code: 'INVALID_ROOT_AGENT' },
        { ref: { ...ref, request_id: '../outside' }, root, code: 'INVALID_REQUEST_ID' },
        { ref: { ...ref, source_receipt_id: 'wrong' }, root, code: 'INVALID_SOURCE_RECEIPT_ID' },
        { ref: { ...ref, sha256: 'wrong' }, root, code: 'INVALID_PREPARATION_HASH' },
    ];
    for (const item of cases) {
        await assert.rejects(runPreparedConsultation(directory, item.ref, item.root, fail), errorCode(item.code));
    }
    fs.appendFileSync(path.join(directory, ref.request_id + '.prepared.json'), '\n');
    await assert.rejects(runPreparedConsultation(directory, ref, root, fail), errorCode('PREPARATION_INTEGRITY'));
    assert(!fs.readdirSync(directory).some((name) => name.endsWith('.started')));
});

test('LT metadata survives the reference and requires the solution-advisory mode', (t) => {
    const directory = workspace(t);
    const { request_id: id } = allocatePreparation(directory);
    const support = artifact(id);
    const normalization = {
        work_item: { type: 'STORY', key: null, title: 'Sintético' },
        requirement_ids: ['R01'],
        acceptance_ids: ['AC01'],
    };
    const value = {
        ...support,
        receipt: {
            ...support.receipt,
            result: {
                ...support.receipt.result,
                route_id: 'LT_NOTEBOOK',
                workflow: 'TECHNICAL_LEAD',
                mode: 'SOLUTION_ADVISORY',
                notebook_id: notebookId,
                normalization,
            },
        },
    };
    draft(directory, id, value);
    const ready = prepareConsultation(directory, id, root, receiptId);
    assert.deepEqual(ready.normalization, normalization);
    const loaded = loadPreparedConsultation(directory, ready.prepared_ref, root);
    assert.equal(loaded.request.notebookId, notebookId);
    assert.equal(loaded.summary.mode, 'SOLUTION_ADVISORY');
    assert.deepEqual(loaded.summary.normalization, normalization);
    const another = allocatePreparation(directory).request_id;
    value.requestId = another;
    value.receipt.result.mode = 'FLOW_TRACING';
    draft(directory, another, value);
    assert.throws(() => prepareConsultation(directory, another, root, receiptId), errorCode('INVALID_PREPARATION'));
});

test('reference-only consumer sends exact prepared question once through a real CLI fixture', async (t) => {
    const directory = workspace(t);
    const ref = prepare(directory);
    const fixture = path.join(directory, 'server.cjs');
    const calls = path.join(directory, 'calls.jsonl');
    fs.writeFileSync(
        fixture,
        [
            "const fs = require('node:fs');",
            "fs.appendFileSync(process.argv[2], JSON.stringify(process.argv.slice(3))+'\\n');",
            "console.log(JSON.stringify({answer:'resposta',question:process.argv.at(-1)}));",
        ].join('\n'),
    );
    const result = await runPreparedConsultation(directory, ref, root, (request) =>
        consultNotebook(parseRequest(request, notebookId), {
            executable: process.execPath,
            args: [fixture, calls],
            prepared: true,
            cwd: directory,
            env: process.env,
            signal: new AbortController().signal,
            sanitize: (text) => text,
        }),
    );
    assert.equal(result.status, 'OK');
    assert.deepEqual(JSON.parse(fs.readFileSync(calls, 'utf8').trim()), [
        'notebook',
        'query',
        '--json',
        '--timeout',
        '30',
        '--new-conversation',
        '--',
        notebookId,
        question,
    ]);
    const replay = await runPreparedConsultation(directory, ref, root, async () => assert.fail('replayed provider'));
    assert.deepEqual(replay, result);
});

test('bound reservation protects concurrent submissions, read-only recovery and altered-artifact replays', async (t) => {
    const directory = workspace(t);
    const ref = prepare(directory);
    const fail = async (): Promise<ConsultationResult> => assert.fail('provider must not be called');
    const before = await runPreparedConsultation(directory, ref, root, fail, true);
    assert.equal(before.status, 'BLOQUEADO');
    assert.equal('code' in before && before.code, 'PREPARATION_NOT_SUBMITTED');
    assert(!fs.existsSync(path.join(directory, ref.request_id + '.started')));
    let calls = 0;
    let release: (value: ConsultationResult) => void = () => assert.fail('gate not initialized');
    const gate = new Promise<ConsultationResult>((resolve) => {
        release = resolve;
    });
    const first = runPreparedConsultation(directory, ref, root, () => {
        calls++;
        return gate;
    });
    assert.equal((await runPreparedConsultation(directory, ref, root, fail)).status, 'PENDENTE');
    assert.equal((await runPreparedConsultation(directory, ref, root, fail, true)).status, 'PENDENTE');
    release(answer);
    assert.deepEqual(await first, answer);
    assert.deepEqual(await runPreparedConsultation(directory, ref, root, fail, true), answer);
    assert.equal(calls, 1);
    // A replacement hash cannot read an older result or authorize a new submission.
    const file = path.join(directory, ref.request_id + '.prepared.json');
    fs.appendFileSync(file, '\n');
    const changed = { ...ref, sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
    const mismatch = await runPreparedConsultation(directory, changed, root, fail);
    assert.equal('code' in mismatch && mismatch.code, 'PREPARATION_BINDING_MISMATCH');
    const unbound = await runConsultationOnce(directory, ref.request_id, fail);
    assert.equal('code' in unbound && unbound.code, 'PREPARATION_BINDING_MISMATCH');
});

test('orphaned retry files never authorize a new first reservation', async (t) => {
    const directory = workspace(t);
    for (const suffix of ['.retry.started', '.retry.result.json']) {
        const ref = prepare(directory);
        fs.writeFileSync(path.join(directory, ref.request_id + suffix), 'orphan');
        let calls = 0;
        for (const recoverOnly of [true, false]) {
            const result = await runPreparedConsultation(
                directory,
                ref,
                root,
                async () => {
                    calls++;
                    return answer;
                },
                recoverOnly,
            );
            assert('code' in result && result.code === 'PREPARATION_BINDING_MISMATCH');
            assert.equal(result.diagnostic?.submission, 'unknown');
        }
        assert.equal(calls, 0);
        assert(!fs.existsSync(path.join(directory, ref.request_id + '.started')));
    }
});

test('legacy manual reservation and prepared recovery retain existing no-replay behavior', async (t) => {
    const directory = workspace(t);
    const fail = async (): Promise<ConsultationResult> => assert.fail('provider must not be called');
    assert.deepEqual(await runConsultationOnce(directory, 'manual-01', async () => answer), answer);
    assert.deepEqual(await runConsultationOnce(directory, 'manual-01', fail), answer);
    const ref = prepare(directory);
    fs.writeFileSync(path.join(directory, ref.request_id + '.started'), 'RESERVED\n' + ref.sha256 + '\n');
    assert.equal(readReservedConsultation(directory, ref.request_id, ref.sha256)?.status, 'PENDENTE');
    assert.equal((await runPreparedConsultation(directory, ref, root, fail, true)).status, 'PENDENTE');
});

test('redirected runtime directory is rejected before creating a child outside the workspace', (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'prep-redirect-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const checkout = path.join(directory, 'checkout');
    const outside = path.join(directory, 'outside');
    fs.mkdirSync(checkout);
    fs.mkdirSync(outside);
    fs.symlinkSync(
        outside,
        path.join(checkout, '.pipeline-runtime'),
        process.platform === 'win32' ? 'junction' : 'dir',
    );
    assert.throws(() => consultationsDirectory(checkout), errorCode('INVALID_PREPARATION'));
    assert(!fs.existsSync(path.join(outside, 'consultations')));
});

test('prepared lookup without an existing runtime directory does not create one', (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'prep-read-only-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    assert.throws(() => consultationsDirectory(directory, false), errorCode('PREPARATION_NOT_FOUND'));
    assert(!fs.existsSync(path.join(directory, '.pipeline-runtime')));
});

test('operator policy rejects arbitrary explicit targets and binds the default or an explicitly allowed notebook', (t) => {
    const directory = workspace(t);
    const other = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const bad = '00000000-0000-0000-0000-000000000000';
    const explicitId = allocatePreparation(directory).request_id;
    const explicit = artifact(explicitId);
    draft(directory, explicitId, {
        ...explicit,
        receipt: {
            ...explicit.receipt,
            result: { ...explicit.receipt.result, notebook_id: other },
        },
    });
    assert.throws(
        () => prepareConsultation(directory, explicitId, root, receiptId),
        errorCode('NOTEBOOK_TARGET_DENIED'),
    );
    assert(!fs.existsSync(path.join(directory, explicitId + '.prepared.json')));
    const policy = consultationTargetPolicy({
        NOTEBOOK_ID: notebookId,
        CONSULT_ALLOWED_NOTEBOOK_IDS: ' ' + other.toUpperCase() + ', ' + notebookId,
    });
    const approved = prepareConsultation(directory, explicitId, root, receiptId, { ...policy, legacyAllSources: true });
    assert.equal(approved.resolved_notebook_id, other);
    const unbound = allocatePreparation(directory).request_id;
    draft(directory, unbound, artifact(unbound));
    assert.throws(
        () => prepareConsultation(directory, unbound, root, receiptId, consultationTargetPolicy({ NOTEBOOK_ID: bad })),
        errorCode('NOTEBOOK_TARGET_UNAVAILABLE'),
    );
    assert.throws(
        () => consultationTargetPolicy({ NOTEBOOK_ID: notebookId, CONSULT_ALLOWED_NOTEBOOK_IDS: 'invalid' }),
        errorCode('NOTEBOOK_POLICY_INVALID'),
    );
    assert(!fs.readdirSync(directory).some((name) => name.endsWith('.started')));
});

test('changed default and revoked explicit authorization fail before reservation or provider execution', async (t) => {
    const directory = workspace(t);
    const ref = prepare(directory);
    const other = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const changed = consultationTargetPolicy({ NOTEBOOK_ID: other, CONSULT_ALLOWED_NOTEBOOK_IDS: notebookId });
    const provider = async (): Promise<ConsultationResult> => assert.fail('provider must not run');
    await assert.rejects(
        executePreparation(directory, ref, root, provider, { targetPolicy: () => changed }),
        errorCode('NOTEBOOK_TARGET_CHANGED'),
    );
    const id = allocatePreparation(directory).request_id;
    const value = artifact(id);
    draft(directory, id, {
        ...value,
        receipt: { ...value.receipt, result: { ...value.receipt.result, notebook_id: other } },
    });
    const ready = prepareConsultation(directory, id, root, receiptId, { ...changed, legacyAllSources: true });
    await assert.rejects(
        executePreparation(directory, ready.prepared_ref, root, provider, { targetPolicy: () => defaultPolicy }),
        errorCode('NOTEBOOK_TARGET_DENIED'),
    );
    assert(!fs.readdirSync(directory).some((name) => name.endsWith('.started')));
});

test('validated consumer returns bound target and normalization without exposing the question; recovery needs no policy', async (t) => {
    const directory = workspace(t);
    const ref = prepare(directory);
    const result = await executePreparation(
        directory,
        ref,
        root,
        async (request) => {
            assert.equal(request.notebookId, notebookId);
            assert.equal(request.question, question);
            return answer;
        },
        { targetPolicy: () => defaultPolicy },
    );
    assert.deepEqual(result.result, answer);
    assert.deepEqual(result.preparation.prepared_ref, ref);
    assert.equal(result.preparation.resolved_notebook_id, notebookId);
    assert.equal(result.preparation.output_requirements.diagram_type, 'sequenceDiagram');
    assert(!Object.hasOwn(result.preparation, 'question'));
    const recovered = await executePreparation(directory, ref, root, async () => assert.fail('provider must not run'), {
        targetPolicy: () => assert.fail('recovery must not load configuration'),
        recoverOnly: true,
    });
    assert.deepEqual(recovered, result);
});

test('retired root preserves historical reports and checkpoints without authorization to submit or rebind', async (t) => {
    const directory = workspace(t);
    const id = allocatePreparation(directory).request_id;
    const former = 'lt-root';
    const value = artifact(id);
    value.receipt.return_to = former;
    draft(directory, id, value);
    assert.throws(() => prepareConsultation(directory, id, former, receiptId), errorCode('INVALID_ROOT_AGENT'));
    assert.throws(() => prepareConsultation(directory, id, root, receiptId), errorCode('PREPARATION_ROOT_MISMATCH'));
    const bytes = Buffer.from(JSON.stringify({ ...value, schemaVersion: 2, resolvedNotebookId: notebookId }));
    const file = path.join(directory, id + '.prepared.json');
    fs.writeFileSync(file, bytes, { flag: 'wx' });
    const ref = {
        request_id: id,
        source_receipt_id: receiptId,
        sha256: createHash('sha256').update(bytes).digest('hex'),
    };
    const sanitize = (text: string) => text;
    const run = (recoverOnly: boolean, agent = former) =>
        executePreparation(directory, ref, agent, async () => assert.fail('provider'), {
            recoverOnly,
            targetPolicy: () => assert.fail('policy'),
            sanitizeReportQuestion: sanitize,
        });
    await assert.rejects(run(false), errorCode('INVALID_ROOT_AGENT'));
    await assert.rejects(run(true, root), errorCode('PREPARATION_ROOT_MISMATCH'));
    const absent = await run(true);
    assert('code' in absent.result && absent.result.code === 'PREPARATION_NOT_SUBMITTED');
    assert(!fs.existsSync(path.join(directory, id + '.started')));
    await runConsultationOnce(directory, id, async () => answer, ref.sha256);
    await assert.rejects(run(false), errorCode('INVALID_ROOT_AGENT'));
    const { review } = await run(true);
    assert(review);
    assert.equal(review.return_to, former);
    assert.equal(review.status, 'AWAITING_USER_DECISION');
    assert.deepEqual(review.released_stages, []);
    assert.deepEqual(checkReview(directory, former, review.checkpoint, sanitize).review, review);
    assert.throws(() => checkReview(directory, root, review.checkpoint, sanitize), errorCode('INVALID_CHECKPOINT'));
    assert.deepEqual((await run(true)).review, review);
    assert.deepEqual(fs.readFileSync(file), bytes);
});
test('legacy unbound prepared artifact is recovery-only and cannot silently use a new default', async (t) => {
    const directory = workspace(t);
    const id = allocatePreparation(directory).request_id;
    const bytes = Buffer.from(JSON.stringify(artifact(id)), 'utf8');
    fs.writeFileSync(path.join(directory, id + '.prepared.json'), bytes);
    const ref = {
        request_id: id,
        source_receipt_id: receiptId,
        sha256: createHash('sha256').update(bytes).digest('hex'),
    };
    const provider = async (): Promise<ConsultationResult> => assert.fail('provider must not run');
    await assert.rejects(
        executePreparation(directory, ref, root, provider, { targetPolicy: () => defaultPolicy }),
        errorCode('PREPARATION_TARGET_UNBOUND'),
    );
    assert(!fs.existsSync(path.join(directory, id + '.started')));
    fs.writeFileSync(path.join(directory, id + '.started'), 'RESERVED\n' + ref.sha256 + '\n');
    fs.writeFileSync(path.join(directory, id + '.result.json'), JSON.stringify(answer));
    const recovered = await executePreparation(directory, ref, root, provider, {
        targetPolicy: () => assert.fail('recovery must not load configuration'),
        recoverOnly: true,
    });
    assert.deepEqual(recovered.result, answer);
    assert.equal(recovered.preparation.resolved_notebook_id, null);
});

test('prepared recovery rejects a usable result from a different bound notebook', async (t) => {
    const directory = workspace(t);
    const ref = prepare(directory);
    await runPreparedConsultation(directory, ref, root, async () => answer);
    const other = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    fs.writeFileSync(
        path.join(directory, ref.request_id + '.result.json'),
        JSON.stringify({ ...answer, notebookId: other }),
    );
    await assert.rejects(
        runPreparedConsultation(directory, ref, root, async () => assert.fail('provider must not run'), true),
        errorCode('NOTEBOOK_RESULT_MISMATCH'),
    );
});

test('lost textual projection is recoverable from the same published hash, without draft or provider', async (t) => {
    const directory = workspace(t);
    const { request_id: id } = allocatePreparation(directory);
    const original = artifact(id);
    original.receipt.result.objective = 'Investigar integrações e autenticação 🔐';
    original.receipt.result.output_requirements.requirements = ['revisão', 'persistência'];
    draft(directory, id, original);
    const prepared = prepareConsultation(directory, id, root, receiptId);
    fs.rmSync(path.join(directory, id + '.draft.json'));
    const before = fs.readdirSync(directory).sort();
    const recovered = inspectPreparedConsultation(directory, prepared.prepared_ref, root);
    assert.deepEqual(JSON.parse(asciiJson(recovered)), prepared);
    assert(!Object.hasOwn(recovered, 'question'));
    assert.deepEqual(fs.readdirSync(directory).sort(), before);
    assert.throws(
        () => inspectPreparedConsultation(directory, { ...prepared.prepared_ref, sha256: 'a'.repeat(64) }, root),
        errorCode('PREPARATION_INTEGRITY'),
    );
    assert.throws(() => inspectPreparedConsultation(directory, prepared.prepared_ref, 'lt-root'));
    let calls = 0;
    const result = await runPreparedConsultation(directory, recovered.prepared_ref, root, async (request) => {
        calls++;
        assert.equal(request.question, question);
        return answer;
    });
    assert.deepEqual(result, answer);
    const noReplay = async (): Promise<ConsultationResult> => assert.fail('must not resubmit');
    assert.deepEqual(await runPreparedConsultation(directory, recovered.prepared_ref, root, noReplay, true), answer);
    assert.equal(calls, 1);
});

test('wrong workspace argument is rejected; corrected reference recovers and submits at most once', async (t) => {
    const directory = workspace(t);
    const ref = prepare(directory);
    const before = fs.readdirSync(directory).sort();
    let calls = 0;
    const provider = async (request: ConsultationRequest): Promise<ConsultationResult> => {
        calls++;
        assert.equal(request.question, question);
        assert.equal(request.notebookId, notebookId);
        return answer;
    };
    const named = (agent: string) => [
        ref.request_id,
        ref.sha256,
        '--root-agent',
        agent,
        '--source-receipt-id',
        ref.source_receipt_id,
        '--receipt-only',
    ];
    assert.throws(
        () => parsePreparedArguments('prepared', named('D:/workspace/public/notebooklm-codebase-sync')),
        (error: unknown) => {
            assert(error instanceof PreparationError);
            assert.equal(error.code, 'INVALID_ROOT_AGENT');
            assert.deepEqual(error.diagnostic, { phase: 'preparation', submission: 'not_sent' });
            return true;
        },
    );
    assert.deepEqual(fs.readdirSync(directory).sort(), before);
    const recovered = parsePreparedArguments('recover-prepared', named(root));
    assert(recovered.command === 'recover-prepared');
    const absent = await runPreparedConsultation(directory, recovered.ref, recovered.rootAgent, provider, true);
    assert('code' in absent);
    assert.equal(absent.code, 'PREPARATION_NOT_SUBMITTED');
    assert.equal(calls, 0);
    assert.deepEqual(fs.readdirSync(directory).sort(), before);
    const corrected = parsePreparedArguments('prepared', named(root));
    assert(corrected.command === 'prepared');
    assert.deepEqual(await runPreparedConsultation(directory, corrected.ref, corrected.rootAgent, provider), answer);
    assert.deepEqual(
        await runPreparedConsultation(directory, recovered.ref, recovered.rootAgent, provider, true),
        answer,
    );
    assert.deepEqual(await runPreparedConsultation(directory, corrected.ref, corrected.rootAgent, provider), answer);
    assert.equal(calls, 1);
});

test('direct and mediated clarification history survives preparation and inspection, without leaking into consumer projection', async (t) => {
    const directory = workspace(t);
    const id = allocatePreparation(directory).request_id;
    const value = artifact(id);
    const clarification_history = [
        {
            handoff_id: 'T01-02-01',
            channel: 'ask_questions',
            question: 'Qual é a condição esperada?',
            answer: 'Bloquear sem orçamento 🔐.',
        },
        {
            handoff_id: 'T01-02-01',
            channel: 'root_chat',
            question: 'Qual mensagem deve aparecer?',
            answer: 'Informe a razão da rejeição.',
        },
    ];
    const result = {
        ...value.receipt.result,
        refinement_round: 3,
        clarification_history,
        question: question + '\nComportamento esperado: bloquear sem orçamento e informar o motivo.',
    };
    const resumedReceiptId = 'T01-02-02';
    draft(directory, id, { ...value, receipt: { ...value.receipt, id: resumedReceiptId, result } });
    const prepared = prepareConsultation(directory, id, root, resumedReceiptId);
    assert.equal(prepared.refinement_round, 3);
    assert.equal(prepared.root_agent, root);
    assert.deepEqual(prepared.clarification_history, clarification_history);
    assert.deepEqual(JSON.parse(asciiJson(prepared)), prepared);
    assert(!Object.hasOwn(prepared, 'question'));
    assert.deepEqual(inspectPreparedConsultation(directory, prepared.prepared_ref, root), prepared);
    let calls = 0;
    const executed = await executePreparation(
        directory,
        prepared.prepared_ref,
        root,
        async (request) => {
            calls++;
            assert.equal(request.question, result.question);
            return answer;
        },
        { targetPolicy: () => defaultPolicy },
    );
    assert.equal(calls, 1);
    assert.equal(executed.preparation.root_agent, root);
    assert(!Object.hasOwn(executed.preparation, 'clarification_history'));
    assert(!Object.hasOwn(executed.preparation, 'question'));
    assert.deepEqual(executed.result, answer);
});

test('new multi-round drafts require correlated, distinct and nonempty clarification entries', (t) => {
    const directory = workspace(t);
    const good = { handoff_id: receiptId, channel: 'ask_questions', question: 'Qual regra?', answer: 'Bloquear.' };
    const cases = [
        { round: 2, history: undefined },
        { round: 1, history: [good] },
        { round: 3, history: [good] },
        { round: 2, history: null },
        { round: 2, history: [{ ...good, handoff_id: 'T02-02-01' }] },
        { round: 2, history: [{ ...good, handoff_id: 'invalid' }] },
        { round: 2, history: [{ ...good, channel: 'model' }] },
        { round: 2, history: [{ ...good, question: ' ' }] },
        { round: 2, history: [{ ...good, answer: ' ' }] },
        { round: 2, history: [{ ...good, raw: 'private' }] },
        { round: 3, history: [good, { ...good, question: ' Qual regra? ', answer: 'Outra.' }] },
        { round: 4, history: [good, good, good] },
    ];
    for (const { round, history } of cases) {
        const id = allocatePreparation(directory).request_id;
        const value = artifact(id);
        draft(directory, id, {
            ...value,
            receipt: {
                ...value.receipt,
                result: { ...value.receipt.result, refinement_round: round, clarification_history: history },
            },
        });
        assert.throws(() => prepareConsultation(directory, id, root, receiptId), errorCode('INVALID_PREPARATION'));
        assert(!fs.existsSync(path.join(directory, id + '.prepared.json')));
        assert(!fs.existsSync(path.join(directory, id + '.started')));
    }
});

test('single-pass drafts and previously published multi-round artifacts remain compatible', (t) => {
    const directory = workspace(t);
    const single = prepare(directory);
    assert.equal(inspectPreparedConsultation(directory, single, root).refinement_round, 1);
    const id = allocatePreparation(directory).request_id;
    const value = artifact(id);
    value.receipt.result.refinement_round = 2;
    const bytes = Buffer.from(JSON.stringify({ ...value, schemaVersion: 2, resolvedNotebookId: notebookId }));
    fs.writeFileSync(path.join(directory, id + '.prepared.json'), bytes);
    const ref = {
        request_id: id,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        source_receipt_id: receiptId,
    };
    const inspected = inspectPreparedConsultation(directory, ref, root);
    assert.equal(inspected.refinement_round, 2);
    assert(!Object.hasOwn(inspected, 'clarification_history'));
});

test('read-only result API shares binding, destination and recovery checks without modifying state', async (t) => {
    const directory = workspace(t);
    const workspaceRoot = path.resolve(directory, '../..');
    const ref = prepare(directory);
    const before = fs.readdirSync(directory).sort();
    const absent = readPreparedResult(workspaceRoot, ref, root);
    assert('code' in absent.result);
    assert.equal(absent.result.code, 'PREPARATION_NOT_SUBMITTED');
    assert.deepEqual(fs.readdirSync(directory).sort(), before);
    fs.writeFileSync(path.join(directory, ref.request_id + '.started'), 'RESERVED\n' + ref.sha256 + '\n');
    assert.equal(readPreparedResult(workspaceRoot, ref, root).result.status, 'PENDENTE');

    const completeAnswer = 'sequenceDiagram\n' + '  A->>B: autenticação 🔐\n'.repeat(800) + '  B-->>A: fim';
    const completeEvidence = JSON.stringify({ references: [{ source_id: 'source-1', cited_text: 'evidência' }] });
    const stored = { ...answer, answer: completeAnswer, evidence: completeEvidence };
    const resultFile = path.join(directory, ref.request_id + '.result.json');
    fs.writeFileSync(resultFile, JSON.stringify(stored));
    const bytes = fs.readFileSync(resultFile);
    const read = readPreparedResult(workspaceRoot, ref, root);
    assert.deepEqual(read.result, stored);
    assert.deepEqual(read.preparation.prepared_ref, ref);
    assert.equal(read.preparation.root_agent, root);
    assert(!Object.hasOwn(read.preparation, 'question'));
    assert(!Object.hasOwn(read.preparation, 'clarification_history'));
    const recovered = await executePreparation(directory, ref, root, async () => assert.fail('must not submit'), {
        recoverOnly: true,
        targetPolicy: () => assert.fail('must not load policy'),
    });
    assert.deepEqual(read, recovered);
    assert.deepEqual(fs.readFileSync(resultFile), bytes);
    assert.deepEqual(
        fs.readdirSync(directory).sort(),
        [...before, ref.request_id + '.started', ref.request_id + '.result.json'].sort(),
    );

    assert.throws(() => readPreparedResult(workspaceRoot, ref, 'lt-root'));
    assert.throws(
        () => readPreparedResult(workspaceRoot, { ...ref, sha256: 'a'.repeat(64) }, root),
        errorCode('PREPARATION_INTEGRITY'),
    );
    const other = prepare(directory);
    assert.throws(() => readPreparedResult(workspaceRoot, { ...other, sha256: ref.sha256 }, root));
    fs.writeFileSync(path.join(directory, ref.request_id + '.started'), 'RESERVED\n' + other.sha256 + '\n');
    const mismatched = readPreparedResult(workspaceRoot, ref, root);
    assert('code' in mismatched.result);
    assert.equal(mismatched.result.code, 'PREPARATION_BINDING_MISMATCH');
    fs.writeFileSync(path.join(directory, ref.request_id + '.started'), 'RESERVED\n' + ref.sha256 + '\n');
    fs.writeFileSync(resultFile, JSON.stringify({ ...stored, notebookId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' }));
    assert.throws(() => readPreparedResult(workspaceRoot, ref, root), errorCode('NOTEBOOK_RESULT_MISMATCH'));
});

test('read-only result API refuses redirected runtime directories and never allocates a missing one', (t) => {
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'read-bound-result-'));
    t.after(() => fs.rmSync(workspaceRoot, { recursive: true, force: true }));
    const ref = {
        request_id: 'prep-11111111-1111-4111-8111-111111111111',
        sha256: 'a'.repeat(64),
        source_receipt_id: receiptId,
    };
    assert.throws(() => readPreparedResult(workspaceRoot, ref, root), errorCode('PREPARATION_NOT_FOUND'));
    assert(!fs.existsSync(path.join(workspaceRoot, '.pipeline-runtime')));
    const outside = path.join(workspaceRoot, 'redirect');
    fs.mkdirSync(outside);
    fs.symlinkSync(
        outside,
        path.join(workspaceRoot, '.pipeline-runtime'),
        process.platform === 'win32' ? 'junction' : 'dir',
    );
    assert.throws(() => readPreparedResult(workspaceRoot, ref, root), errorCode('INVALID_PREPARATION'));
    assert.deepEqual(fs.readdirSync(outside), []);
});

test('mode-specific projection uses the published mode rather than labels suggested by the response', async (t) => {
    const directory = workspace(t);
    const ref = prepare(directory);
    const text = '## GENERAL_SUPPORT\nV01\nresposta: outra coisa\nevidencias: E01\nE01: fonte\n';
    await runPreparedConsultation(directory, ref, root, async () => ({ ...answer, answer: text }));
    const { result, preparation } = readPreparedResult(path.resolve(directory, '../..'), ref, root);
    assert('answer' in result);
    assert.equal(preparation.mode, 'FLOW_TRACING');
    const projection = await projectConsultationResult(result, { format: 'markdown', mode: preparation.mode }, ref);
    assert('validation' in projection);
    assert.equal(projection.validation.mode_validation?.mode, 'FLOW_TRACING');
    assert.equal(projection.validation.mode_validation?.status, 'PARTIAL');
    assert.equal(projection.status, 'OK');
});

for (const storage of ['files', 'sqlite']) {
    test(
        storage + ' recovers an original NLM_ARGUMENTS only once and leaves uncertain submissions untouched',
        async (t) => {
            const dir = workspace(t);
            const base = path.resolve(dir, '../..');
            if (storage === 'sqlite') initializeWorkflowDb(base);
            const ref = prepare(dir);
            const original: ConsultationResult = {
                status: 'BLOQUEADO',
                provider: 'nlm',
                code: 'NLM_ARGUMENTS',
                message: 'original',
                diagnostic: { phase: 'initialize', submission: 'not_sent' },
            };
            await runConsultationOnce(dir, ref.request_id, async () => original, ref.sha256);
            const attempts = () =>
                storage === 'sqlite'
                    ? (withWorkflowDb(base, (db) =>
                          db
                              .prepare('SELECT retry,result FROM consultations WHERE request_id=? ORDER BY retry')
                              .all(ref.request_id),
                      ) ?? assert.fail('no fixture database'))
                    : ['', '.retry']
                          .filter((suffix) => fs.existsSync(path.join(dir, ref.request_id + suffix + '.started')))
                          .map((suffix, retry) => ({
                              retry,
                              result: fs.readFileSync(path.join(dir, ref.request_id + suffix + '.result.json'), 'utf8'),
                          }));
            const saved = attempts();
            assert.equal(saved.length, 1);
            let calls = 0;
            const send = async () => {
                calls++;
                return answer;
            };
            const retry = {
                ...linkedOptions,
                retryNotSent: true,
                preflight: preparedNlm(async () => ({ executable: 'nlm.exe', args: [] }), 'win32'),
            };
            const unverified = await executePreparation(dir, ref, root, send, { ...linkedOptions, retryNotSent: true });
            assert.deepEqual(unverified.result, original);
            const invalid = await executePreparation(dir, ref, root, send, {
                ...retry,
                preflight: preparedNlm(async () => ({ executable: 'nlm.bat', args: [] }), 'win32'),
            });
            assert('diagnostic' in invalid.result && invalid.result.diagnostic?.phase === 'preparation');
            assert.deepEqual(attempts(), saved);
            const local = { ...linkedOptions, recoverOnly: true };
            assert.deepEqual((await executePreparation(dir, ref, root, send, local)).result, original);
            assert.deepEqual((await executePreparation(dir, ref, root, send, linkedOptions)).result, original);
            assert.equal(calls, 0);
            await Promise.all([
                executePreparation(dir, ref, root, send, retry),
                executePreparation(dir, ref, root, send, retry),
            ]);
            assert.equal(calls, 1);
            assert.deepEqual((await executePreparation(dir, ref, root, send, retry)).result, answer);
            assert.deepEqual((await executePreparation(dir, ref, root, send, local)).result, answer);
            assert.equal(calls, 1);
            assert.equal(attempts().length, 2);
            assert.deepEqual(attempts()[0], saved[0]);
            for (const diagnostic of [
                { phase: 'initialize', submission: 'unknown' },
                { phase: 'initialize', submission: 'reply_received' },
                { phase: 'query', submission: 'not_sent' },
                { phase: 'preparation', submission: 'not_sent' },
            ] as const) {
                const other = prepare(dir);
                const failure: ConsultationResult = { ...original, diagnostic };
                await runConsultationOnce(dir, other.request_id, async () => failure, other.sha256);
                assert.deepEqual((await executePreparation(dir, other, root, send, retry)).result, failure);
            }
            assert.equal(calls, 1);
        },
    );
}

for (const storage of ['files', 'sqlite']) {
    test(
        storage + ' preflights the full Windows selection before reservation and recovers without sending',
        async (t) => {
            const dir = workspace(t);
            const base = path.resolve(dir, '../..');
            if (storage === 'sqlite') initializeWorkflowDb(base);
            const policy = consultationTargetPolicy({ NOTEBOOK_ID: notebookId });
            const sources = Array.from({ length: 900 }, (_, i) => ({
                id: 'bbbbbbbb-0000-4000-8000-' + String(i).padStart(12, '0'),
                title: 'file-' + i + '.md',
                status: 2,
            }));
            const catalog = sourceCatalog(notebookId, 'Fixture', sources, {}, (s) => s);
            const catalog_sha256 = saveCatalog(dir, catalog);
            const publish = (groups: number[] | 'all') => {
                const id = allocatePreparation(dir).request_id;
                const value = artifact(id);
                Object.assign(value.receipt.result, {
                    notebook_id: notebookId,
                    source_selection: { catalog_sha256, method: 'ask_questions', groups },
                });
                draft(dir, id, value);
                return prepareConsultation(dir, id, root, receiptId, policy).prepared_ref;
            };
            const ref = publish([1, 2, 3]);
            const tooLarge = publish('all');
            let executable = 'nlm.cmd';
            let calls = 0;
            let resolutions = 0;
            const options = {
                ...linkedOptions,
                targetPolicy: () => policy,
                evidenceRemote: {
                    list: async () => structuredClone(sources),
                    get: async () => '',
                    add: async () => null,
                    delete: async () => {},
                },
                preflight: preparedNlm(async () => {
                    resolutions++;
                    return { executable, args: [] };
                }, 'win32'),
            };
            const send = async (request: ConsultationRequest) => {
                calls++;
                assert.equal(request.question, question);
                assert.equal(request.sourcePlan?.selected.length, 3);
                return normalizeReply({ answer: 'ok' }, notebookId, (s) => s, request.sourcePlan);
            };
            const recover = (target: PreparedReference) =>
                executePreparation(dir, target, root, send, { ...options, recoverOnly: true });
            const rejected = await executePreparation(dir, ref, root, send, options);
            assert.equal(rejected.result.status, 'BLOQUEADO');
            assert('code' in rejected.result && rejected.result.code === 'NLM_ARGUMENTS');
            assert.match(rejected.result.message, /executável/);
            assert.deepEqual(rejected.result.diagnostic, { phase: 'preparation', submission: 'not_sent' });
            assert.deepEqual(rejected.preparation.prepared_ref, ref);
            assert.equal(readReservedConsultation(dir, ref.request_id, ref.sha256), null);
            const recovered = await recover(ref);
            assert('code' in recovered.result && recovered.result.code === 'PREPARATION_NOT_SUBMITTED');
            assert.equal(resolutions, 1);
            await assert.rejects(
                executePreparation(dir, ref, root, send, { ...options, retryNotSent: true }),
                errorCode('PREPARATION_RETRY_UNAVAILABLE'),
            );
            executable = 'nlm.exe';
            const wide = await executePreparation(dir, tooLarge, root, send, options);
            assert('code' in wide.result && wide.result.code === 'NLM_ARGUMENTS');
            assert.match(wide.result.message, /nova seleção/);
            assert.equal(readReservedConsultation(dir, tooLarge.request_id, tooLarge.sha256), null);
            assert.equal(wide.preparation.source_selection?.selected, 900);
            assert.equal(calls, 0);
            const historical: ConsultationResult = {
                status: 'BLOQUEADO',
                code: 'NLM_ARGUMENTS',
                message: 'limite',
                diagnostic: { phase: 'initialize', submission: 'not_sent' },
            };
            await runConsultationOnce(dir, tooLarge.request_id, async () => historical, tooLarge.sha256);
            const refused = await executePreparation(dir, tooLarge, root, send, { ...options, retryNotSent: true });
            assert('diagnostic' in refused.result && refused.result.diagnostic?.phase === 'preparation');
            assert.deepEqual((await recover(tooLarge)).result, historical);
            assert.equal(calls, 0);
            const sent = await executePreparation(dir, ref, root, send, options);
            assert.equal(sent.result.status, 'OK');
            assert.equal(calls, 1);
            const before = resolutions;
            executable = 'nlm.bat';
            assert.deepEqual((await recover(ref)).result, sent.result);
            assert.deepEqual((await executePreparation(dir, ref, root, send, options)).result, sent.result);
            assert.equal(resolutions, before);
            assert.equal(calls, 1);
            if (storage === 'sqlite') {
                withWorkflowDb(base, (db) =>
                    assert.equal(db.prepare('SELECT count(*) n FROM consultations WHERE retry=1').get()?.n, 0),
                );
            } else assert(!fs.existsSync(path.join(dir, tooLarge.request_id + '.retry.started')));
        },
    );
}

test('prepared CLI correlates a launch refusal, then sends once and recovers with no executable', (t) => {
    const dir = workspace(t);
    const cwd = path.resolve(dir, '../..');
    const ref = prepare(dir);
    copyAgentRuntime(cwd);
    fs.cpSync(path.join(projectRoot, 'src'), path.join(cwd, 'src'), {
        recursive: true,
        filter: (p) => !p.endsWith('.js'),
    });
    fs.copyFileSync(path.join(projectRoot, 'package.json'), path.join(cwd, 'package.json'));
    fs.symlinkSync(path.join(projectRoot, 'node_modules', 'zod'), path.join(cwd, 'node_modules', 'zod'), 'junction');
    const bad = path.join(cwd, 'bad.cmd');
    if (process.platform === 'win32') fs.writeFileSync(bad, '@exit /b 1');
    fs.writeFileSync(
        path.join(cwd, 'notebook'),
        [
            "import fs from 'node:fs';",
            "fs.appendFileSync('calls.jsonl',JSON.stringify(process.argv.slice(2))+'\\n');",
            "console.log(JSON.stringify({question:process.argv.at(-1),answer:'resposta'}));",
        ].join('\n'),
    );
    function invoke(action: string, bin: string, receipt?: string) {
        const output = spawnSync(
            process.execPath,
            [
                'tools/consult-notebook.ts',
                action,
                ref.request_id,
                ref.sha256,
                '--root-agent',
                root,
                '--source-receipt-id',
                ref.source_receipt_id,
                '--receipt-only',
                '--report',
                ...(receipt ? ['--receipt-yaml', receipt] : []),
            ],
            {
                cwd,
                env: commandEnvironment('node', { NOTEBOOK_ID: notebookId, NLM_BIN: bin }),
                encoding: 'utf8',
                windowsHide: true,
                timeout: 30000,
            },
        );
        assert.equal(output.status, receipt ? 1 : 0, output.stderr || output.stdout || String(output.error));
        assert(!output.stdout.includes('Rastreie'));
        return output.stdout;
    }
    const refusal = invoke('prepared', bad, 'T01-03-01');
    const observed = parse(refusal.split('\n').slice(1, -2).join('\n')).receipt;
    assert.equal(observed.id, 'T01-03-01');
    assert.equal(observed.diagnostic.code, process.platform === 'win32' ? 'NLM_ARGUMENTS' : 'NLM_START');
    assert.match(observed.diagnostic.observed, /^phase=preparation submission=not_sent\n/);
    assert.deepEqual(observed.result.preparation.prepared_ref, ref);
    assert.equal(readReservedConsultation(dir, ref.request_id, ref.sha256), null);
    assert.match(invoke('recover-prepared', bad, 'T01-04-01'), /PREPARATION_NOT_SUBMITTED/);
    assert.equal(JSON.parse(invoke('prepared', process.execPath)).status, 'OK');
    assert.equal(JSON.parse(invoke('recover-prepared', bad)).status, 'OK');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cwd, 'calls.jsonl'), 'utf8')), [
        'query',
        '--json',
        '--timeout',
        '30',
        '--new-conversation',
        '--',
        notebookId,
        question,
    ]);
});
