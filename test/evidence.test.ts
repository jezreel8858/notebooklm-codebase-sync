import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { NotebookSource } from '../src/domain/publication.ts';
import {
    allocatePreparation,
    checkReview,
    consultationsDirectory,
    prepareConsultation,
    runPreparedConsultation,
    loadPreparedConsultation,
    inspectPreparedConsultation,
    consultationTargetPolicy,
} from '../tools/consultation-preparation.ts';
import {
    buildPack,
    loadPack,
    importChat,
    evidenceInbox,
    composeEvidence,
    reportEvidence,
} from '../tools/evidence-pack.ts';
import { runConsultationOnce, readReservedConsultation } from '../tools/consultation-journal.ts';
import { nlmQuery, preparedNlm } from '../tools/consultation-client.ts';
import { sourceSession } from '../tools/evidence-sources.ts';
import { saveCatalog, sourceCatalog } from '../tools/consultation-selection.ts';
import { collectJira, imageRecoveryStatus, jiraConfigured } from '../tools/evidence-jira.ts';
import { preparationReceipt } from '../tools/preparation-receipt.ts';
import { assessReturnMessage } from '../tools/compare-agent-evals.ts';
import { checkWorkflow } from '../tools/workflow-mcp.ts';
import { parsePreparedArguments } from '../tools/consultation-arguments.ts';
import { extractText, sanitizer, sha } from '../tools/evidence-content.ts';

const notebook = '11111111-2222-3333-4444-555555555555';
const env = { CONSULT_ALLOWED_NOTEBOOK_IDS: notebook, EVIDENCE_ISOLATED_NOTEBOOK_IDS: notebook };
const receipt = 'T01-02-01';
const identity = (s: string) => s;
const answer = {
    status: 'OK' as const,
    answer: 'ATT01 foi observado. F02 e D02.',
    notebookId: notebook,
    conversationId: null,
    evidence: '{}',
    truncated: false,
};

function workspace(t: TestContext) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const base = consultationsDirectory(dir);
    const { request_id: id } = allocatePreparation(base);
    const inbox = evidenceInbox(base, id, true);
    function plan(items: unknown[]) {
        fs.writeFileSync(
            path.join(inbox, '..', 'inventory.json'),
            JSON.stringify({ issue: 'DEMO-1', request: 'Analisar falha', context: 'Ao salvar', items }),
        );
    }
    return { base, id, inbox, plan };
}
const optionalImage = {
    id: 'ATT01',
    origin: 'jira',
    attachment: '43',
    required: false,
    omit: 'Download confirmado, retorno visual truncado. Imagem não verificada.',
};

function prepare(t: TestContext, long = false, selected = false, textOnly?: 'SUPPORT' | 'TECHNICAL_LEAD') {
    const root = 'agent-root';
    const { base, id, inbox, plan } = workspace(t);
    const data = '[{"token":"segredo","msg":"' + (long ? '🐞'.repeat(180000) : 'erro') + '"}]';
    if (!textOnly) fs.writeFileSync(path.join(inbox, 'events.json'), data);
    plan(
        textOnly
            ? [optionalImage]
            : [
                  { id: 'ATT01', origin: 'chat', file: 'events.json' },
                  { id: 'ATT02', origin: 'jira', attachment: '76', description: 'Print do erro' },
                  { id: 'ATT03', origin: 'jira', attachment: '77', omit: 'ZIP', required: false },
              ],
    );
    const built = buildPack(base, id, root, identity);
    if (textOnly) {
        assert.equal(built.text_only, true);
        assert.equal(built.items[0]?.coverage, 'OMITIDO');
    }
    const digest = built.sha256;
    const pack = loadPack(base, id, root, digest);
    const catalog = selected ? sourceCatalog(notebook, 'Dedicado', remote().all, {}, identity) : undefined;
    fs.writeFileSync(
        path.join(base, id + '.draft.json'),
        JSON.stringify({
            schemaVersion: 1,
            requestId: id,
            timeoutSeconds: 30,
            receipt: {
                id: receipt,
                agent: 'prompt-engineer',
                return_to: root,
                task: 'REFINE_PROMPT',
                outcome: 'completed',
                result: {
                    status: 'READY',
                    route_id: textOnly === 'TECHNICAL_LEAD' ? 'LT_EXTERNAL_NOTEBOOK' : 'SUPPORT_EXTERNAL_NOTEBOOK',
                    workflow: textOnly ?? 'SUPPORT',
                    mode: textOnly === 'TECHNICAL_LEAD' ? 'SOLUTION_ADVISORY' : 'FLOW_TRACING',
                    ...(textOnly === 'TECHNICAL_LEAD'
                        ? {
                              normalization: {
                                  work_item: { key: 'DEMO-1', type: 'BUG' },
                                  requirement_ids: ['R01'],
                                  acceptance_ids: [],
                              },
                          }
                        : {}),
                    refinement_round: textOnly ? 2 : 1,
                    ...(textOnly
                        ? {
                              clarification_history: [
                                  {
                                      handoff_id: receipt,
                                      channel: 'ask_questions',
                                      question: 'Prosseguir com o relato sem ATT01?',
                                      answer: 'Prosseguir sem o anexo',
                                  },
                              ],
                          }
                        : {}),
                    notebook_id: notebook,
                    objective: 'Salvar',
                    scope: { repositories: [], revision: null, environment: null, issue_key: 'DEMO-1' },
                    output_requirements: { format: 'texto', requirements: [] },
                    refinements: [],
                    assumptions: [],
                    limitations: textOnly ? ['ATT01 omitido'] : [],
                    clarification: null,
                    question: 'Analise.',
                    ...(catalog
                        ? {
                              source_selection: {
                                  method: 'single',
                                  groups: 'all',
                                  catalog_sha256: saveCatalog(base, catalog),
                              },
                          }
                        : {}),
                    evidence_sha256: digest,
                },
            },
        }),
    );
    const targetPolicy = () => ({
        ...consultationTargetPolicy(long ? env : { NOTEBOOK_ID: notebook }),
        legacyAllSources: !selected,
    });
    const prepared = prepareConsultation(base, id, root, receipt, targetPolicy());
    const ref = prepared.prepared_ref;
    const binding = { base, ref, notebook, digest, ...(catalog ? { catalog } : {}) };
    const options = { targetPolicy, sanitizeReportQuestion: identity, evidenceEnv: long ? env : {} };
    return { base, id, root, pack, ref, binding, options, prepared };
}
function remote() {
    const all: NotebookSource[] = [{ id: 'original', title: 'codigo.md', status: 2 }];
    const contents = new Map<string, string>();
    const removed: string[] = [];
    const api = {
        list: async () => structuredClone(all),
        add: async (_book: string, file: string) => {
            const id = 'id' + contents.size;
            contents.set(id, fs.readFileSync(file, 'utf8'));
            all.push({ id, title: path.basename(file), status: 2 });
            return id;
        },
        get: async (id: string) => contents.get(id)!,
        delete: async (id: string) => {
            assert.notEqual(id, 'original');
            removed.push(id);
            all.splice(
                all.findIndex((x) => x.id === id),
                1,
            );
        },
    };
    return { api, all, contents, removed };
}

test('chat import accepts only the exact file and hash under the export directory', (t) => {
    const { inbox, base } = workspace(t);
    const data = 'conteúdo';
    fs.writeFileSync(path.join(base, 'sample.log'), data);
    assert.throws(() => importChat(inbox, base, 'sample.log', sha('changed')));
    assert.throws(() => importChat(inbox, base, '../sample.log', sha(data)));
    assert.throws(() => importChat(inbox, base, '.env', sha(data)));
    assert.equal(importChat(inbox, base, 'sample.log', sha(data)).sha256, sha(data));
    assert.equal(fs.readFileSync(path.join(inbox, 'sample.log'), 'utf8'), data);
});

test('every inbox file must be included or marked as optional and explicitly omitted', (t) => {
    const { base, id, inbox, plan } = workspace(t);
    fs.writeFileSync(path.join(inbox, 'unused.txt'), 'private');
    const item = { id: 'ATT01', origin: 'chat', description: 'Mensagem observada' };
    plan([item]);
    assert.throws(() => buildPack(base, id, 'agent-root', identity), /Relacione/);
    plan([item, { id: 'ATT02', name: 'unused.txt', origin: 'chat', required: false, omit: 'outra sessão' }]);
    assert.equal(buildPack(base, id, 'agent-root', identity).items[1]?.coverage, 'OMITIDO');
});

test('inline binds both origins and delivers coverage, omissions and answer to the original host without replay', async (t) => {
    const { base, ref, root, options, prepared, pack, id } = prepare(t);
    assert.equal(prepared.evidence_mode, 'inline');
    const { request } = loadPreparedConsultation(base, ref, root);
    assert.match(request.question, /DEMO-1#76/);
    assert.doesNotMatch(request.question, /segredo/);
    assert.equal(request.question, composeEvidence(pack, 'Analise.').question);
    let attempts = 0;
    const submit = async () => {
        attempts++;
        return answer;
    };
    const first = await runPreparedConsultation(base, ref, root, submit, options);
    const replay = await runPreparedConsultation(base, ref, root, submit, { ...options, recoverOnly: true });
    assert.equal(attempts, 1);
    assert.deepEqual(first.review, replay.review);
    assert.equal(first.review?.return_to, root);
    assert.equal(first.review?.status, 'AWAITING_USER_DECISION');
    const md = fs.readFileSync(path.join(base, 'reports', id + '.md'), 'utf8');
    assert.match(md, /ATT01 .*pergunta .*sim/);
    assert.match(md, /ATT02 .*pergunta .*não/);
    assert.match(md, /ATT03 .*não enviado .*ZIP/);
    assert.match(md, /ATT01 foi observado/);
    assert.doesNotMatch(md, /segredo/);
});

test('accepted omission of the only image keeps the textual Jira case, selection and G11 in both workflows', async (t) => {
    for (const workflow of ['SUPPORT', 'TECHNICAL_LEAD'] as const) {
        const { base, id, pack, ref, root, prepared, options } = prepare(t, false, true, workflow);
        assert.equal(prepared.workflow, workflow);
        assert.equal(prepared.evidence_mode, 'inline');
        assert.equal(prepared.clarification_history?.[0]?.answer, 'Prosseguir sem o anexo');
        assert.equal(prepared.source_selection?.selected, 1);
        assert.equal(pack.manifest.assets.length, 1);
        assert.equal(pack.manifest.items[0]?.origin, 'DEMO-1#43');
        const { request } = loadPreparedConsultation(base, ref, root);
        assert.match(request.question, /Ao salvar/);
        assert.match(request.question, /Nenhum anexo foi analisado/);
        assert.match(request.question, /ATT01 Download confirmado, retorno visual truncado/);
        assert.throws(() => composeEvidence(pack, 'x'.repeat(3500)), /inline/);
        let submissions = 0;
        const submit = async () => {
            submissions++;
            return { ...answer, answer: 'Hipótese baseada apenas no relato.' };
        };
        const api = remote();
        const opts = { ...options, evidenceRemote: api.api };
        const result = await runPreparedConsultation(base, ref, root, submit, opts);
        assert.equal(result.review?.status, 'AWAITING_USER_DECISION');
        assert.equal(result.review?.issue_key, 'DEMO-1');
        const replay = await runPreparedConsultation(base, ref, root, submit, { ...opts, recoverOnly: true });
        assert.deepEqual(replay.review, result.review);
        assert.equal(submissions, 1);
        assert.equal(api.contents.size, 0);
        const md = fs.readFileSync(path.join(base, 'reports', id + '.md'), 'utf8');
        assert.match(md, /ATT01 .*OMITIDO .*não enviado .*truncado/);
        assert.match(md, /Hipótese baseada apenas no relato/);
    }
});

test('published and recovered YAML pass the host boundary, including all, without reading a draft or submitting', (t) => {
    for (const workflow of ['SUPPORT', 'TECHNICAL_LEAD'] as const) {
        const { base, id, root, ref, prepared } = prepare(t, false, true, workflow);
        const agent = 'prompt-engineer';
        const attempt = 'T01-02-02';
        const flags = ['--root-agent', root, '--source-receipt-id', receipt, '--receipt-yaml'];
        assert.doesNotThrow(() => parsePreparedArguments('prepare', [id, ...flags, receipt]));
        assert.throws(() => parsePreparedArguments('prepare', [id, ...flags, attempt]));
        assert.doesNotThrow(() => parsePreparedArguments('inspect-prepared', [id, ref.sha256, ...flags, attempt]));
        for (const bad of [receipt, 'T02-02-02', 'bad'])
            assert.throws(() => parsePreparedArguments('inspect-prepared', [id, ref.sha256, ...flags, bad]));
        assert.throws(() => parsePreparedArguments('prepared', [id, ref.sha256, ...flags, attempt]));
        const { route_id, scope } = prepared;
        const handoff = {
            id: receipt,
            from: root,
            to: agent,
            task: 'REFINE_PROMPT',
            payload: { route_id, scope, workflow },
        };
        const message = preparationReceipt(prepared, receipt, 'REFINE_PROMPT');
        assert.match(message, /groups: "all"/);
        assert(!message.includes('Analise.'));
        assert(!/[^\x00-\x7f]/.test(message));
        const observed = { handoff, message, selected_agent: agent };
        assert.equal(assessReturnMessage(observed).decision, 'COMPLETE');
        const changed = (source: string) => assessReturnMessage({ ...observed, message: source });
        assert.deepEqual(changed(message.replace('groups: "all"', 'groups: [1, 1]')), {
            decision: 'INVALID_RECEIPT',
            field: 'receipt.result.source_selection.groups',
            code: 'SELECTION_GROUPS',
        });
        assert.deepEqual(changed(message.replace('outcome: "completed"', 'omitted: true')), {
            decision: 'INVALID_RECEIPT',
            field: 'receipt.outcome',
            code: 'RECEIPT_OUTCOME',
        });
        assert.deepEqual(changed(message + 'Resumo: x'), {
            decision: 'INVALID_RECEIPT',
            field: 'message.trailing_text',
            code: 'READY_TRAILING',
            next_task: 'RECOVER_PREPARATION',
        });
        assert(!('next_task' in changed(message.replace(ref.sha256, 'oops') + 'Resumo: x')));
        assert(
            !(
                'next_task' in
                assessReturnMessage({ ...observed, selected_agent: 'agent-root', message: message + 'Resumo: x' })
            ),
        );
        assert.deepEqual(changed(message.replace(ref.sha256, 'oops')), {
            decision: 'INVALID_RECEIPT',
            field: 'receipt.result.prepared_ref.sha256',
            code: 'PREPARED_HASH',
        });
        fs.unlinkSync(path.join(base, id + '.draft.json'));
        const recovered = inspectPreparedConsultation(base, ref, root);
        assert.deepEqual(recovered, prepared);
        const recovery = {
            id: attempt,
            from: root,
            to: agent,
            task: 'RECOVER_PREPARATION',
            payload: { prepared_ref: ref },
        };
        const recoveredMessage = preparationReceipt(recovered, attempt, 'RECOVER_PREPARATION');
        assert.equal(
            checkWorkflow({
                operation: 'validate_receipt',
                handoff: recovery,
                selected_agent: agent,
                message: recoveredMessage,
            }),
            'COMPLETE',
        );
        assert.equal(
            checkWorkflow({
                operation: 'evaluate_transition',
                accepted_stages: ['agent-router', 'source-discovery', agent],
                delivery_mode: 'CHAT',
                route_id,
            }),
            'notebooklm-consultant',
        );
        assert(!fs.existsSync(path.join(base, id + '.started')));
    }
});

test('all omissions still require facts, complete accounting and individually justified optional items', (t) => {
    const { base, id, inbox, plan } = workspace(t);
    const build = () => buildPack(base, id, 'agent-root', identity);
    for (const context of [undefined, '   ']) {
        fs.writeFileSync(
            path.join(inbox, '..', 'inventory.json'),
            JSON.stringify({ issue: 'DEMO-1', request: 'Investigar', context, items: [optionalImage] }),
        );
        assert.throws(build, /context/);
    }
    for (const patch of [{ required: true }, { required: undefined }, { omit: ' ' }, { description: 'inventada' }]) {
        plan([{ ...optionalImage, ...patch }]);
        assert.throws(build, /Evidência obrigatória/);
    }
    plan([]);
    assert.throws(build);
    fs.writeFileSync(path.join(inbox, 'other.log'), 'private');
    plan([optionalImage]);
    assert.throws(build, /Relacione/);
    plan([optionalImage, { id: 'ATT02', origin: 'chat', name: 'other.log', required: false, omit: 'sem relação' }]);
    const built = build();
    assert.equal(built.text_only, true);
    assert.equal(built.items.length, 2);
    assert.doesNotMatch(loadPack(base, id, 'agent-root', built.sha256).markdown, /private/);
});

test('dedicated follow-up reuses the reviewed selection only after cleanup and live inventory validation', async (t) => {
    const { base, id, root, pack, binding, options, ref } = prepare(t, true, true);
    const { api, all } = remote();
    await sourceSession(binding, env, api).publish(pack);
    const opts = { ...options, evidenceRemote: api };
    const { review } = await runPreparedConsultation(base, ref, root, async () => answer, opts);
    assert(review);
    const next = allocatePreparation(base).request_id;
    const draft = JSON.parse(fs.readFileSync(path.join(base, id + '.draft.json'), 'utf8')) as {
        requestId: string;
        receipt: { id: string; result: Record<string, unknown> };
    };
    draft.requestId = next;
    draft.receipt.id = 'T02-02-01';
    delete draft.receipt.result.evidence_sha256;
    Object.assign(draft.receipt.result, {
        question: 'Detalhe o erro.',
        source_selection: { method: 'reuse' },
        follow_up: { investigation_id: id, parent_checkpoint: review.checkpoint, context: 'Fato anterior.' },
    });
    fs.writeFileSync(path.join(base, next + '.draft.json'), JSON.stringify(draft));
    const ready = prepareConsultation(base, next, root, draft.receipt.id, options.targetPolicy(), identity);
    all.push({ id: 'stale', title: 'intruso', status: 2 });
    await assert.rejects(
        runPreparedConsultation(base, ready.prepared_ref, root, async () => assert.fail('stale'), opts),
    );
    assert(!fs.existsSync(path.join(base, next + '.started')));
    all.pop();
    const receipt = await runPreparedConsultation(
        base,
        ready.prepared_ref,
        root,
        async (req) => {
            assert.deepEqual(req.sourcePlan?.selected, ['original']);
            assert.deepEqual(req.sourcePlan?.temporary, []);
            return answer;
        },
        opts,
    );
    assert.equal(receipt.review?.investigation.round, 2);
});

test('a linked round accepts a new chat log for the bound ticket without replaying previous attachments', async (t) => {
    const { base, ref, root, options, id } = prepare(t);
    const { review } = await runPreparedConsultation(base, ref, root, async () => answer, options);
    assert(review);
    assert.equal(review.issue_key, 'DEMO-1');
    function add(issue: string) {
        const next = allocatePreparation(base).request_id;
        const inbox = evidenceInbox(base, next, true);
        fs.writeFileSync(path.join(inbox, 'more.log'), 'observação complementar');
        fs.writeFileSync(
            path.join(inbox, '..', 'inventory.json'),
            JSON.stringify({
                issue,
                request: 'Rever A03',
                context: 'Segunda rodada',
                items: [{ id: 'ATT04', origin: 'chat', file: 'more.log' }],
            }),
        );
        const digest = buildPack(base, next, root, identity).sha256;
        const draft = JSON.parse(fs.readFileSync(path.join(base, id + '.draft.json'), 'utf8')) as {
            requestId: string;
            receipt: { id: string; result: Record<string, unknown> };
        };
        draft.requestId = next;
        draft.receipt.id = 'T02-02-01';
        Object.assign(draft.receipt.result, {
            question: 'Confira o novo log.',
            scope: { repositories: [], revision: null, environment: null, issue_key: 'DEMO-1' },
            evidence_sha256: digest,
            follow_up: {
                investigation_id: id,
                parent_checkpoint: review?.checkpoint,
                context: 'A03: falha ao salvar.',
            },
        });
        fs.writeFileSync(path.join(base, next + '.draft.json'), JSON.stringify(draft));
        return prepareConsultation(base, next, root, draft.receipt.id, options.targetPolicy(), identity);
    }
    assert.throws(() => add('DEMO-2'), /ticket das evidências/);
    const ready = add('DEMO-1');
    const result = await runPreparedConsultation(
        base,
        ready.prepared_ref,
        root,
        async (request) => {
            assert.match(request.question, /A03: falha ao salvar/);
            assert.match(request.question, /observação complementar/);
            assert.doesNotMatch(request.question, /DEMO-1#76|events.json/);
            return answer;
        },
        options,
    );
    assert.equal(result.review?.investigation.round, 2);
    assert.equal(result.review?.status, 'AWAITING_USER_DECISION');
});

test('historical sources remain bound to the original report and only receipted copies can be cleaned', async (t) => {
    // Recreate the previous on-disk format in a disposable workspace, without publishing anything.
    const { base, id, pack, binding, options } = prepare(t, true);
    const root = 'lt-root';
    const manifest = JSON.stringify({ ...pack.manifest, root }, null, 2);
    const digest = sha(manifest);
    fs.writeFileSync(path.join(pack.directory, 'manifest.json'), manifest);
    const file = path.join(base, id + '.prepared.json');
    const artifact = fs.readFileSync(file, 'utf8').replace('agent-root', root).replace(binding.digest, digest);
    fs.writeFileSync(file, artifact);
    const ref = { ...binding.ref, sha256: sha(artifact) };
    await runConsultationOnce(base, id, async () => answer, ref.sha256);
    const { review } = await runPreparedConsultation(base, ref, root, async () => assert.fail('provider'), {
        ...options,
        recoverOnly: true,
        targetPolicy: () => assert.fail('policy'),
    });
    assert(review);
    assert.equal(review.source_cleanup, 'CHECK_JOURNAL');
    assert.equal(review.return_to, root);
    assert.deepEqual(checkReview(base, root, review.checkpoint, identity).review, review);
    assert.match(fs.readFileSync(path.join(base, 'reports', id + '.md'), 'utf8'), /ATT01 .*fonte/);
    const { api, all, removed } = remote();
    const session = sourceSession({ base, ref, digest, notebook }, env, api);
    const folder = path.join(base, 'source-sessions');
    const key = sha([id, ref.sha256, digest, notebook].join(':'));
    const name = pack.manifest.assets[0]!.name;
    const copy = 'temporary';
    all.push({ id: copy, title: name, status: 2 });
    fs.writeFileSync(path.join(folder, notebook + '.owner'), key);
    fs.writeFileSync(
        path.join(folder, id + '.json'),
        JSON.stringify({
            binding: key,
            notebook,
            baseline: ['original'],
            created: [{ id: copy, name }],
            phase: 'cleaning',
            pending: null,
        }),
    );
    await assert.rejects(session.cleanup());
    assert.deepEqual(removed, []);
    fs.writeFileSync(path.join(folder, id + '-' + sha(copy) + '.receipt'), sha(key + ':' + copy + ':' + name));
    await session.cleanup();
    assert.deepEqual(removed, [copy]);
    assert.deepEqual(
        all.map((source) => source.id),
        ['original'],
    );
});
test('mismatched host, altered asset and missing report block before reservation', async (t) => {
    const { base, id, ref, root, options, pack, binding } = prepare(t);
    assert.throws(() => buildPack(base, id, 'lt-root', identity), /agent-root/);
    assert.throws(() => loadPack(base, id, 'lt-root', binding.digest));
    await assert.rejects(
        runPreparedConsultation(base, ref, root, async () => answer, {
            targetPolicy: options.targetPolicy,
        }),
        { code: 'PREPARATION_REPORT_REQUIRED' },
    );
    fs.appendFileSync(path.join(pack.directory, pack.manifest.assets[0]!.name), 'extra');
    await assert.rejects(runPreparedConsultation(base, ref, root, async () => answer, options));
    assert(!fs.existsSync(path.join(base, id + '.started')));
});
test('large pack is verified, sent once and cleaned after durable result, including after recovery', async (t) => {
    const { base, ref, root, options, pack, prepared, binding } = prepare(t, true, true);
    assert.equal(prepared.evidence_mode, 'sources');
    assert.equal(pack.manifest.assets.length, 2);
    assert.equal(pack.markdown.match(/🐞/gu)?.length, 180000);
    const { api, removed, all } = remote();
    const session = sourceSession(binding, env, api);
    const run = async () =>
        runPreparedConsultation(
            base,
            ref,
            root,
            async (request) => {
                assert(request.question.includes(ref.request_id) && request.question.length < 3500);
                assert.deepEqual(request.sourcePlan?.selected, ['original', 'id0', 'id1']);
                assert.deepEqual(request.sourcePlan?.temporary, ['id0', 'id1']);
                assert.equal(all.length, 3);
                return answer;
            },
            { ...options, evidenceRemote: api, evidenceEnv: env },
        );
    await assert.rejects(run());
    const retired = { ...pack, manifest: { ...pack.manifest, root: 'lt-root' } };
    await assert.rejects(session.publish(retired));
    all[0]!.title = 'outro.md';
    await assert.rejects(session.publish(pack), /alterado/);
    assert.equal(all.length, 1);
    all[0]!.title = 'codigo.md';
    await session.publish(pack);
    await session.publish(pack);
    assert.equal(all.length, 3);
    await assert.rejects(session.consult(retired, async () => answer));
    assert.equal(removed.length, 0);
    all.push({ id: 'other', title: 'outro', status: 2 });
    await assert.rejects(run());
    all.pop();
    // Only the two mandatory temporary IDs push this command past the Windows limit.
    const refused = await runPreparedConsultation(base, ref, root, async () => assert.fail('oversized query'), {
        ...options,
        evidenceRemote: api,
        evidenceEnv: env,
        preflight: async (request) => {
            const original = {
                ...request,
                sourcePlan: { available: ['original'], selected: ['original'], temporary: [] },
            };
            const command = (size: number) => ({ executable: 'nlm.exe', args: ['x'.repeat(size)], prepared: true });
            let size = 32767;
            while (size > 28000 && !nlmQuery(original, command(size), 'win32').args) size -= 4;
            assert(nlmQuery(original, command(size), 'win32').args);
            assert.deepEqual(request.sourcePlan?.selected, ['original', 'id0', 'id1']);
            return preparedNlm(async () => command(size), 'win32')(request);
        },
    });
    assert('code' in refused.result && refused.result.code === 'NLM_ARGUMENTS');
    assert.equal(readReservedConsultation(base, ref.request_id, ref.sha256), null);
    assert.equal(all.length, 3);
    assert.equal(removed.length, 0);
    const result = await run();
    assert.equal(result.result.status, 'OK');
    assert.deepEqual(removed, ['id0', 'id1']);
    assert.equal(all.length, 1);
    assert.equal((await run()).review?.report.sha256, result.review?.report.sha256);
    await session.cleanup();
    assert.equal(removed.length, 2);
    await assert.rejects(session.publish(pack));
});
test('lost acknowledgement is reconciled by exact Markdown with no re-upload or deletion by title', async (t) => {
    const { binding, pack } = prepare(t, true);
    const { api, all, contents, removed } = remote();
    let failed = false;
    const session = sourceSession(binding, env, {
        ...api,
        add: async (book, file) => {
            const id = await api.add(book, file);
            if (!failed) {
                failed = true;
                throw new Error('lost');
            }
            return id;
        },
    });
    await assert.rejects(session.publish(pack));
    const original = contents.get('id0')!;
    contents.set('id0', 'different');
    await assert.rejects(session.publish(pack));
    assert.equal(contents.size, 1);
    contents.set('id0', original);
    await session.publish(pack);
    assert.equal(contents.size, 2);
    const name = all[1]!.title;
    all[1]!.title = 'renamed';
    await assert.rejects(session.cleanup());
    assert.equal(removed.length, 0);
    all[1]!.title = name;
    await session.cleanup();
    assert.deepEqual(removed, ['id0', 'id1']);
});
test('an unresolved upload never authorizes a second add or deletion of an unproven copy', async (t) => {
    const { binding, pack } = prepare(t, true);
    const { api, removed, all } = remote();
    let added = 0;
    const session = sourceSession(binding, env, {
        ...api,
        add: async (book, file) => {
            added++;
            if (added === 2) throw new Error('lost');
            return api.add(book, file);
        },
    });
    await assert.rejects(session.publish(pack));
    await assert.rejects(session.publish(pack));
    assert.equal(added, 2);
    await assert.rejects(session.cleanup());
    assert.deepEqual(removed, ['id0']);
    assert.equal(all.length, 1);
    await assert.rejects(session.publish(pack));
});

test('cleanup fault preserves answer and journal, competing request and shared notebook are rejected', async (t) => {
    const { base, ref, root, options, pack, binding } = prepare(t, true);
    const { api, all } = remote();
    assert.throws(() => sourceSession(binding, { ...env, NOTEBOOK_ID: notebook }, api));
    const session = sourceSession(binding, env, api);
    await session.publish(pack);
    const concurrent = prepare(t, true);
    await assert.rejects(sourceSession({ ...concurrent.binding, base }, env, api).publish(concurrent.pack));
    const result = await runPreparedConsultation(base, ref, root, async () => answer, {
        ...options,
        evidenceRemote: {
            ...api,
            delete: async () => {
                throw Error('offline');
            },
        },
    });
    assert.equal(result.result.status, 'OK');
    assert(result.review);
    assert.equal(result.review.source_cleanup, 'PENDING');
    const checked = checkReview(base, root, result.review.checkpoint, identity);
    assert.equal(checked.review.source_cleanup, 'CHECK_JOURNAL');
    assert.equal(checked.review.report.sha256, result.review.report.sha256);
    assert.deepEqual(checked.review.released_stages, []);
    assert(all.length > 1);
    await session.cleanup();
    assert.equal(all.length, 1);
});
test('selective Jira collection checks issue, membership, byte count and omission coverage', async (t) => {
    const { base, id, inbox, plan } = workspace(t);
    const config = {
        EVIDENCE_JIRA_ORIGIN: 'https://jira.example.org',
        EVIDENCE_JIRA_PROJECTS: 'DEMO',
        EVIDENCE_JIRA_AUTHORIZATION: 'Bearer test',
    };
    const log = 'evento\n2026-01-01T00:00:00Z traceId=trace-01\nok';
    const meta = JSON.stringify({
        key: 'DEMO-1',
        fields: {
            attachment: [
                {
                    id: '1',
                    filename: 'errors.log',
                    size: log.length,
                    mimeType: 'text/plain',
                    content: 'https://invalid.example.org',
                },
                { id: '2' },
            ],
        },
    });
    const request: typeof fetch = async (url, options) => {
        assert.equal(options?.redirect, 'error');
        assert.match(String(url), /^https:\/\/jira\.example\.org\/rest\/api\/3\//);
        if (String(url).includes('?fields=attachment')) return new Response(meta);
        assert.match(String(url), /attachment\/content\/1\?redirect=false$/);
        return new Response(log);
    };
    await assert.rejects(collectJira(inbox, 'DEMO-2', ['1'], config, request));
    await assert.rejects(collectJira(inbox, 'DEMO-1', ['3'], config, request));
    await assert.rejects(
        collectJira(
            inbox,
            'DEMO-1',
            ['1'],
            config,
            async (url) => new Response(String(url).includes('issue') ? meta : 'short'),
        ),
    );
    await collectJira(inbox, 'DEMO-1', ['1'], config, request);
    const included = { id: 'ATT01', origin: 'jira', attachment: '1', file: 'jira-1.log', lines: [2, 3] };
    plan([included]);
    assert.throws(() => buildPack(base, id, 'agent-root', identity));
    plan([included, { id: 'ATT02', origin: 'jira', attachment: '2', omit: 'sem relação', required: false }]);
    const pack = loadPack(base, id, 'agent-root', buildPack(base, id, 'agent-root', identity).sha256);
    assert.match(pack.markdown, /ATT01 L2 trace-01/);
    assert.equal(pack.manifest.items[0]!.coverage, 'PARCIAL');
});
test('image requires description and separate reviewed copy. Original bytes stay local', (t) => {
    const { base, id, inbox, plan } = workspace(t);
    const sig = Buffer.from('89504e470d0a1a0a', 'hex');
    fs.writeFileSync(path.join(inbox, 'private.png'), Buffer.concat([sig, Buffer.from('secret')]));
    fs.writeFileSync(path.join(inbox, 'reviewed-01.png'), sig);
    const row = { id: 'ATT01', origin: 'chat', file: 'private.png' };
    plan([row]);
    assert.throws(() => buildPack(base, id, 'agent-root', identity));
    plan([{ ...row, description: 'Falha', reviewedImage: 'reviewed-01.png' }]);
    const pack = loadPack(base, id, 'agent-root', buildPack(base, id, 'agent-root', identity).sha256);
    assert.equal(composeEvidence(pack, 'teste').mode, 'sources');
    assert.equal(pack.manifest.assets[0]?.bytes, sig.length);
    assert(!pack.markdown.includes('secret'));
});

test('image recovery identifies only local prerequisites without echoing private configuration', () => {
    const config = {
        EVIDENCE_JIRA_ORIGIN: 'https://private.example.org',
        EVIDENCE_JIRA_PROJECTS: 'DEMO,PRIVATE',
        EVIDENCE_JIRA_AUTHORIZATION: 'Bearer private-token',
    };
    assert.deepEqual(imageRecoveryStatus('DEMO-1', config, 'win32'), {
        image_recovery: true,
        image_recovery_blockers: [],
    });
    assert.deepEqual(imageRecoveryStatus('DEMO-1', config, 'linux').image_recovery_blockers, ['WINDOWS_REQUIRED']);
    const blocked = imageRecoveryStatus(
        'OTHER-1',
        {
            ...config,
            EVIDENCE_JIRA_ORIGIN: 'https://private.example.org:99999',
            EVIDENCE_JIRA_AUTHORIZATION: 'private-token',
        },
        'win32',
    );
    assert.deepEqual(blocked, {
        image_recovery: false,
        image_recovery_blockers: [
            'JIRA_HTTPS_ORIGIN_REQUIRED',
            'JIRA_AUTH_FORMAT_REQUIRED',
            'JIRA_PROJECT_NOT_ALLOWED',
        ],
    });
    assert.doesNotMatch(JSON.stringify(blocked), /private|OTHER|DEMO/i);
});

test('selective image recovery is bounded, once per request and limited to hash-bound OCR', async (t) => {
    const env = {
        EVIDENCE_JIRA_ORIGIN: 'https://jira.example.org',
        EVIDENCE_JIRA_PROJECTS: 'DEMO',
        EVIDENCE_JIRA_AUTHORIZATION: 'Bearer test',
    };
    const png = Buffer.from('89504e470d0a1a0a01020304', 'hex');
    assert(jiraConfigured('DEMO-1', env));
    assert(!jiraConfigured('OUTSIDE-1', env));
    assert(!jiraConfigured('DEMO-1', { ...env, EVIDENCE_JIRA_AUTHORIZATION: '' }));
    const photo = { id: '43', filename: 'photo.png', mimeType: 'image/png', size: png.length };
    const makeRequest = (metadata = photo, status = 200) => {
        const routes: string[] = [];
        const request: typeof fetch = async (url, options) => {
            routes.push(String(url).split('/3/')[1]!);
            assert.equal(options?.redirect, 'error');
            return routes.length === 1
                ? Response.json({ key: 'DEMO-1', fields: { attachment: [metadata, { id: '44' }] } })
                : new Response(png, { status });
        };
        return { request, routes };
    };
    const { base, id, inbox, plan } = workspace(t);
    const { request, routes } = makeRequest();
    const recover = () => collectJira(inbox, 'DEMO-1', ['43'], env, request, 'ocr');
    assert.equal((await recover()).items.length, 1);
    await assert.rejects(recover());
    assert.deepEqual(routes, ['issue/DEMO-1?fields=attachment', 'attachment/content/43?redirect=false']);
    const image = { id: 'ATT01', origin: 'jira', attachment: '43', file: 'jira-43.png', required: false };
    const other = { id: 'ATT02', origin: 'jira', attachment: '44', description: 'Observação do MCP' };
    plan([{ ...image, description: 'inventada' }, other]);
    assert.throws(() => buildPack(base, id, 'agent-root', identity), /OCR local/);
    plan([{ ...image, ocrSha256: sha(png) }, other]);
    const pack = buildPack(base, id, 'agent-root', identity, () => ({ text: 'Total 12' }));
    assert.equal(pack.items[0]?.coverage, 'OCR PARCIAL');
    const existing = workspace(t);
    existing.plan([optionalImage]);
    await assert.rejects(collectJira(existing.inbox, 'DEMO-1', ['43'], env, request, 'ocr'));
    assert.equal(routes.length, 2);
    for (const fake of [
        makeRequest({ ...photo, size: 2097153 }),
        makeRequest({ ...photo, mimeType: 'text/plain' }),
        makeRequest(photo, 403),
    ]) {
        const w = workspace(t);
        const retry = () => collectJira(w.inbox, 'DEMO-1', ['43'], env, fake.request, 'ocr');
        await assert.rejects(retry());
        const n = fake.routes.length;
        await assert.rejects(retry());
        assert.equal(fake.routes.length, n);
        assert.deepEqual(fs.readdirSync(w.inbox), []);
    }
});

test('OCR uses only the authorized local image and labels extracted text separately from visual review', (t) => {
    const { base, id, inbox, plan } = workspace(t);
    const png = Buffer.from('89504e470d0a1a0a01020304', 'hex');
    fs.writeFileSync(path.join(inbox, 'screen.png'), png);
    const row = {
        id: 'ATT01',
        origin: 'jira',
        attachment: '43',
        file: 'screen.png',
        ocrSha256: sha(png),
        required: false,
    };
    let reads = 0;
    const build = () =>
        buildPack(base, id, 'agent-root', identity, (bytes) => {
            assert.deepEqual(bytes, png);
            reads++;
            return { text: 'Erro 123\ntoken=segredo' };
        });
    for (const patch of [
        { required: true },
        { required: undefined },
        { ocrSha256: sha('other') },
        { file: '../screen.png' },
        { description: 'anything' },
        { reviewedImage: 'reviewed-1.png' },
        { omit: 'prosseguir sem análise' },
        { file: 'screen.log' },
    ]) {
        plan([{ ...row, ...patch }]);
        assert.throws(build);
    }
    assert.equal(reads, 0);
    plan([row]);
    const built = build();
    assert.equal(reads, 1);
    assert.equal(built.items[0]?.coverage, 'OCR PARCIAL');
    assert.doesNotMatch(JSON.stringify(built), /Erro 123|segredo/);
    const pack = loadPack(base, id, 'agent-root', built.sha256);
    assert.equal(pack.manifest.assets.length, 1);
    assert.match(pack.manifest.assets[0]!.name, /\.md$/);
    assert.match(pack.markdown, /Texto extraído por OCR local/);
    assert.match(pack.markdown, /Erro 123/);
    assert.doesNotMatch(pack.markdown, /segredo/);
    assert.match(reportEvidence(pack, 'inline', ''), /ATT01 .*OCR PARCIAL/);
});

test('an unavailable local OCR keeps the same ID and omission reason without publishing pixels', (t) => {
    const { base, id, inbox, plan } = workspace(t);
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    fs.writeFileSync(path.join(inbox, 'shot.png'), png);
    plan([{ id: 'ATT01', origin: 'chat', file: 'shot.png', required: false, ocrSha256: sha(png) }]);
    const built = buildPack(base, id, 'agent-root', identity, () => ({ text: null, reason: 'OCR indisponível' }));
    assert.equal(built.text_only, true);
    assert.equal(built.items[0]?.coverage, 'OMITIDO');
    assert.equal(built.items[0]?.ocr_failure, 'OCR indisponível');
    const pack = loadPack(base, id, 'agent-root', built.sha256);
    assert.match(pack.markdown, /ATT01 OCR indisponível/);
    assert.equal(composeEvidence(pack, 'Investigue').mode, 'inline');
});
test('new inventories separate attachment IDs from findings and decisions, keeping published legacy reports stable', (t) => {
    const { base, id, plan } = workspace(t);
    const item = { origin: 'chat', description: 'print' };
    for (const key of ['F01', 'D01', 'ATT1', 'ATT01/', 'ATT000000']) {
        plan([{ ...item, id: key }]);
        assert.throws(() => buildPack(base, id, 'agent-root', identity));
    }
    plan([{ ...item, id: 'ATT01' }]);
    const built = buildPack(base, id, 'agent-root', identity);
    const pack = loadPack(base, id, 'agent-root', built.sha256);
    assert.match(reportEvidence(pack, 'inline', 'F01 D01 ATT010'), /ATT01 .*pergunta .*não/);
    assert.match(reportEvidence(pack, 'inline', '[ATT01]'), /ATT01 .*pergunta .*sim/);
    const file = path.join(pack.directory, 'manifest.json');
    const asset = pack.manifest.assets[0]!;
    const source = path.join(pack.directory, asset.name);
    const content = Buffer.from(fs.readFileSync(source, 'utf8').replaceAll('ATT01', 'D01'));
    fs.writeFileSync(source, content);
    const legacy = JSON.stringify({
        ...pack.manifest,
        root: 'lt-root',
        assets: [{ ...asset, sha256: sha(content), bytes: content.length }],
    }).replaceAll('ATT01', 'D01');
    fs.writeFileSync(file, legacy);
    assert.throws(() => loadPack(base, id, 'agent-root', sha(Buffer.from(legacy))));
    const previous = loadPack(base, id, 'lt-root', sha(Buffer.from(legacy)));
    assert(!previous.markdown.includes('ATT01'));
    assert.match(composeEvidence(previous, 'teste').question, /IDs D utilizados/);
    assert.match(reportEvidence(previous, 'inline', 'D01'), /D01 .*pergunta .*sim/);
});

test('redaction preserves nested JSON structure, rejects missing mandatory items and path escapes', (t) => {
    const clean = sanitizer(identity);
    const structured = extractText(
        Buffer.from('{"token":"abc","service":"api","status":500}'),
        'log',
        clean,
        undefined,
    );
    assert.match(structured.text, /api/);
    assert.doesNotMatch(structured.text, /abc/);
    const data = JSON.stringify({ msg: JSON.stringify({ senha: 'abc', count: 2 }), email: 'a@test.com' });
    const text = extractText(Buffer.from(data + '\n' + data), 'ndjson', clean, undefined).text;
    assert.match(text, /count/);
    assert.doesNotMatch(text, /abc|a@test/);
    assert.doesNotMatch(clean('Authorization: Bearer value\npassword=secret\nfoo@test.com'), /value|secret|foo/);
    assert.throws(() => extractText(Buffer.from('x'), 'json', clean, undefined));
    const { base, id, plan } = workspace(t);
    for (const item of [{ omit: 'ignored' }, { file: '../escape.json' }, { file: '.env' }, { file: 'test.zip' }]) {
        plan([{ id: 'ATT01', origin: 'chat', ...item }]);
        assert.throws(() => buildPack(base, id, 'agent-root', identity));
    }
});
