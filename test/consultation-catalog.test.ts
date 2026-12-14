import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import test, { type TestContext } from 'node:test';
import type { CommandResult } from '../src/domain/ports.ts';
import { catalogCommand, prepareContext } from '../tools/consultation-catalog.ts';
import { evidenceInbox, loadPack } from '../tools/evidence-pack.ts';
import {
    bindChoice,
    fingerprint,
    saveCatalog,
    sourceCatalog,
    resolveChoice,
    checkInventory,
    loadCatalog,
} from '../tools/consultation-selection.ts';
import { parseRequest, normalizeReply } from '../tools/consultation-client.ts';
import { consultationTargetPolicy, PreparationError } from '../tools/consultation-preparation.ts';

const id = '11111111-2222-3333-4444-555555555555';
const dedicated = '22222222-2222-3333-4444-555555555555';
const outsider = '33333333-2222-3333-4444-555555555555';
const identity = (s: string) => s;
const rows = ['api-parte-a.md', 'api-parte-b.md', 'web.md'].map((title, i) => ({ id: 's' + i, title, status: 2 }));
const record = {
    state_version: 2,
    status: 'OK',
    notebookId: id,
    active: rows.slice(0, 2).map((s) => ({ sourceId: s.id, displayTitle: s.title, phase: 'confirmed' })),
};
const state = { api: { ...record, active: { ...record.active } } };

function setup(t: TestContext) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'selection-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const calls: string[][] = [];
    const stateFile = path.join(directory, 'state.json');
    fs.writeFileSync(stateFile, JSON.stringify(state));
    const policy = consultationTargetPolicy({
        NOTEBOOK_ID: id,
        CONSULT_ALLOWED_NOTEBOOK_IDS: dedicated,
        EVIDENCE_ISOLATED_NOTEBOOK_IDS: dedicated,
    });
    const options = {
        directory,
        stateFile,
        policy,
        sanitize: (s: string) => s.replaceAll('secret', '***'),
        run: async (args: string[]) => {
            calls.push(args);
            const data =
                args[0] === 'source'
                    ? rows
                    : args[1] === 'describe'
                      ? { summary: 'summary secret' }
                      : [
                            { id, title: 'Main secret', source_count: 3 },
                            { id: dedicated, title: 'Isolado' },
                            { id: outsider, title: 'Particular' },
                        ];
            return { code: 0, stdout: JSON.stringify(data) };
        },
    };
    const cmd = (name: string, ...args: string[]) => catalogCommand(name, args, options);
    return { directory, cmd, calls, options };
}

test('catalog is policy filtered, separates isolated notebooks and never generates descriptions implicitly', async (t) => {
    const { cmd, calls, options } = setup(t);
    const normal = await cmd('list-notebooks');
    assert('catalog_sha256' in normal);
    assert.deepEqual(normal.items, [{ id, title: 'Main ***', isolated: false, source_count: 3 }]);
    const isolated = await cmd('list-notebooks', '--isolated');
    assert('items' in isolated);
    assert.deepEqual(isolated.items, [{ id: dedicated, title: 'Isolado', isolated: true, source_count: null }]);
    await assert.rejects(cmd('list-sources', normal.catalog_sha256, dedicated));
    await assert.rejects(cmd('describe-notebook', outsider));
    assert.equal(calls.length, 2);
    await cmd('describe-notebook', id);
    const cached = await cmd('list-notebooks');
    assert.match(JSON.stringify(cached), /summary \*\*\*/);
    assert.doesNotMatch(JSON.stringify(cached), /secret|Particular/);
    const custom = await catalogCommand('list-notebooks', [], {
        ...options,
        descriptions: JSON.stringify({ [id]: 'Local' }),
    });
    assert.match(JSON.stringify(custom), /Local/);
    options.policy.allowedNotebookIds = [];
    await assert.rejects(cmd('catalog-page', normal.catalog_sha256, '0'));
});

test('preflight checks the authorized source inventory once and never runs during local paging', async (t) => {
    const { options, calls, cmd } = setup(t);
    const list = await cmd('list-notebooks');
    assert('catalog_sha256' in list);
    let inspected = 0;
    const check = { history_policy: 'fresh', fresh_chat: 'empty', query_submitted: false };
    const withCheck = {
        ...options,
        preflight: async (target: string, ids: string[]) => {
            inspected++;
            assert.equal(target, id);
            assert.deepEqual(
                ids,
                rows.map((source) => source.id),
            );
            return check;
        },
    };
    const args = [list.catalog_sha256, id, '--preflight'];
    for (const invalid of [
        [list.catalog_sha256, outsider, '--preflight'],
        [list.catalog_sha256, dedicated, '--preflight'],
        ['bad', id, '--preflight'],
        [...args, '--preflight'],
    ])
        await assert.rejects(catalogCommand('list-sources', invalid, withCheck));
    assert.equal(inspected, 0);
    const sources = await catalogCommand('list-sources', args, withCheck);
    assert('preflight' in sources);
    assert.deepEqual(sources.preflight, check);
    const page = await catalogCommand('catalog-page', [sources.catalog_sha256, '0', '--projects'], withCheck);
    assert(!('preflight' in page));
    assert.equal(inspected, 1);
    assert.equal(calls.length, 2);
    await assert.rejects(
        catalogCommand('list-sources', args, {
            ...options,
            preflight: async () => {
                throw new PreparationError('BROWSER_FRESH_CHAT', 'Verifique a conversa.');
            },
        }),
        { code: 'BROWSER_FRESH_CHAT' },
    );
    const plain = await catalogCommand('list-sources', args.slice(0, 2), withCheck);
    assert('catalog_sha256' in plain && plain.catalog_sha256 === sources.catalog_sha256);
    assert.equal(inspected, 1);
});

function contextInventory(directory: string, item: object = { required: false, omit: 'Sem imagem' }) {
    const request = 'prep-11111111-1111-4111-8111-111111111111';
    const inbox = evidenceInbox(directory, request, true);
    fs.writeFileSync(
        path.join(inbox, '..', 'inventory.json'),
        JSON.stringify({
            issue: 'DEMO-1',
            request: 'Analisar falha',
            context: 'Ao salvar',
            items: [{ id: 'ATT01', origin: 'jira', attachment: '43', ...item }],
        }),
    );
    return ['--build', request, 'agent-root'];
}

test('prepare-context combines the text-only receipt and the first project page with one browser check', async (t) => {
    const { options, directory, calls, cmd } = setup(t);
    const args = contextInventory(directory);
    let checks = 0;
    const result = await prepareContext(args, {
        ...options,
        preflight: async (target, ids) => {
            checks++;
            assert.equal(target, id);
            assert.deepEqual(
                ids,
                rows.map((r) => r.id),
            );
            return { query_submitted: false };
        },
    });
    assert(result.evidence?.text_only && result.notebooks && result.sources && 'preflight' in result.sources);
    assert.equal(result.evidence.request_id, args[1]);
    assert.equal(result.evidence.items[0]?.coverage, 'OMITIDO');
    assert(result.evidence.maxInlineQuestionChars > 0);
    assert.equal(checks, 1);
    assert.deepEqual(calls, [
        ['notebook', 'list', '--json'],
        ['source', 'list', id, '--json'],
    ]);
    const { preflight, ...projects } = result.sources;
    assert.deepEqual(preflight, { query_submitted: false });
    assert.deepEqual(projects, await cmd('catalog-page', projects.catalog_sha256, '0', '--projects'));
    assert.deepEqual(result.notebooks, await cmd('catalog-page', result.notebooks.catalog_sha256, '0'));
    assert.doesNotMatch(JSON.stringify(result), /Ao salvar|secret|Particular|Isolado/);
    assert.equal(calls.length, 2);
});

test('prepare-context stops before ambiguous, isolated or unconfirmed selection and rejects malformed builds', async (t) => {
    const { options, calls, directory } = setup(t);
    const args = contextInventory(directory, { description: 'Observação autorizada' });
    for (const invalid of [
        ['--isolated'],
        ['--build', '../bad', 'agent-root'],
        ['--build', args[1]!, 'lt-root'],
        [...args, 'extra'],
    ])
        await assert.rejects(prepareContext(invalid, options), { code: 'INVALID_PREPARATION' });
    const built = await prepareContext(args, options);
    assert(built.evidence && !built.notebooks && !built.sources);
    const empty = await prepareContext([], { ...options, policy: consultationTargetPolicy({}) });
    assert.equal(empty.notebooks?.total, 0);
    assert.equal(calls.length, 0);
    const several = await prepareContext([], {
        ...options,
        policy: consultationTargetPolicy({ NOTEBOOK_ID: id, CONSULT_ALLOWED_NOTEBOOK_IDS: outsider }),
    });
    assert.equal(several.notebooks?.total, 2);
    assert.equal(several.sources, undefined);
    assert.deepEqual(calls, [['notebook', 'list', '--json']]);
});

test('prepare-context preserves completed receipts and reports the failed stage without a fallback', async (t) => {
    const { options, directory, calls } = setup(t);
    const args = contextInventory(directory);
    const result = await prepareContext(args, {
        ...options,
        preflight: async () => {
            throw new PreparationError('BROWSER_SOURCES', 'Verifique as fontes.');
        },
    });
    assert(result.evidence && result.notebooks && result.status === 'BLOQUEADO');
    assert.equal(result.stage, 'list-sources');
    assert.equal(result.code, 'BROWSER_SOURCES');
    assert.equal(result.diagnostic.submission, 'not_sent');
    assert.equal(result.sources, undefined);
    loadPack(directory, result.evidence.request_id, 'agent-root', result.evidence.sha256);
    loadCatalog(directory, result.notebooks.catalog_sha256);
    assert.equal(calls.length, 2);
});

test('prepare-context without a build returns a single source without changing its group format', async (t) => {
    const { options } = setup(t);
    const result = await prepareContext([], {
        ...options,
        run: async (args) => ({
            code: 0,
            stdout: JSON.stringify(args[0] === 'source' ? rows.slice(0, 1) : [{ id, title: 'Main', source_count: 1 }]),
        }),
        preflight: async () => ({ query_submitted: false }),
    });
    assert(!result.evidence && result.sources && 'preflight' in result.sources);
    assert.equal(result.sources.kind, 'sources');
    assert.equal(result.sources.source_count, 1);
    assert(!('picker' in result.sources));
    assert.deepEqual(result.sources.items, [{ group: 1, title: rows[0]!.title, count: 1 }]);
});

test('prepare-context never lists after a failed build or discards a receipt on a failed notebook list', async (t) => {
    const { options, directory, calls } = setup(t);
    const invalid = await prepareContext(contextInventory(directory, { required: true, omit: 'inválido' }), options);
    assert.equal(invalid.stage, 'build');
    assert.equal(invalid.status, 'BLOQUEADO');
    assert.equal(calls.length, 0);
    const next = setup(t);
    const result = await prepareContext(contextInventory(next.directory), {
        ...next.options,
        run: async () => ({ code: 0, stdout: 'not-json-secret' }),
    });
    assert(result.evidence?.sha256 && !result.notebooks && !result.sources);
    assert.equal(result.stage, 'list-notebooks');
    assert.equal(result.code, 'CATALOG_FORMAT');
    assert.doesNotMatch(JSON.stringify(result), /not-json-secret/);
});

test('resume restores the original draft after a timeout, then skips all reads for a completed selection', async (t) => {
    const { options, directory, calls } = setup(t);
    const args = contextInventory(directory);
    const failed = await prepareContext(args, {
        ...options,
        run: async () => ({ code: 1, stdout: '', stderr: 'httpx.ReadTimeout' }),
    });
    assert.equal(failed.code, 'CATALOG_TIMEOUT');
    assert(failed.evidence);
    const { request_id, draft_path, sha256 } = failed.evidence;
    assert.equal(draft_path, '.pipeline-runtime/consultations/' + request_id + '.draft.json');
    // Simulate a legacy handoff with only the ID and digest. No inventory or new build needed.
    fs.writeFileSync(path.join(directory, 'evidence', request_id, 'inventory.json'), 'unreadable');
    const resume = ['--resume', request_id, 'agent-root', sha256];
    const resumed = await prepareContext([...resume, '--list-notebooks'], {
        ...options,
        preflight: async () => ({ query_submitted: false }),
    });
    assert.deepEqual(resumed.evidence, failed.evidence);
    assert(resumed.sources && 'preflight' in resumed.sources);
    assert.deepEqual(calls, [
        ['notebook', 'list', '--json'],
        ['source', 'list', id, '--json'],
    ]);
    const local = await prepareContext(resume, options);
    assert.deepEqual(local, { evidence: failed.evidence });
    assert.equal(calls.length, 2);
    assert.doesNotMatch(JSON.stringify(local), /Analisar falha|Ao salvar|Sem imagem/);
    assert(!fs.existsSync(path.join(directory, request_id + '.draft.json')));
});

test('resume rejects mismatches, damaged evidence and prior state before catalog or browser access', async (t) => {
    const { options, directory, calls } = setup(t);
    const { evidence } = await prepareContext(contextInventory(directory, { description: 'Dado privado' }), options);
    assert(evidence);
    const { request_id, sha256 } = evidence;
    const resume = ['--resume', request_id, 'agent-root', sha256, '--list-notebooks'];
    for (const invalid of [
        resume.slice(0, 3),
        resume.with(1, '../invalid'),
        resume.with(2, 'lt-root'),
        resume.with(3, 'invalid'),
        resume.with(4, '--other'),
        [...resume, 'extra'],
    ])
        await assert.rejects(prepareContext(invalid, options), { code: 'INVALID_PREPARATION' });
    assert.deepEqual(await prepareContext(resume, options), { evidence });
    const mismatch = await prepareContext(resume.with(3, '0'.repeat(64)), options);
    assert.equal(mismatch.code, 'EVIDENCE_RESUME');
    assert.equal(mismatch.stage, 'resume');
    assert.equal(mismatch.evidence, undefined);
    fs.writeFileSync(path.join(directory, 'evidence', request_id, request_id + '-part-1.md'), 'Dado privado');
    const corrupt = await prepareContext(resume, options);
    assert.equal(corrupt.code, 'EVIDENCE_RESUME');
    assert.doesNotMatch(JSON.stringify(corrupt), /Dado privado|draft_path/);
    for (const suffix of [
        '.draft.json',
        '.prepared.json',
        '.started',
        '.result.json',
        '.retry.started',
        '.retry.result.json',
        '.json',
    ]) {
        const file = path.join(directory, request_id + suffix);
        fs.writeFileSync(file, 'preservar');
        const conflict = await prepareContext(resume, options);
        assert.equal(conflict.code, 'PREPARATION_CONFLICT');
        assert.equal(conflict.diagnostic?.submission, 'unknown');
        assert.equal(conflict.evidence, undefined);
        assert.equal(fs.readFileSync(file, 'utf8'), 'preservar');
        fs.unlinkSync(file);
    }
    assert.equal(calls.length, 0);
});

test('groups require the same current notebook, confirmed IDs and titles, with individual fallback', async (t) => {
    const { cmd, calls } = setup(t);
    const list = await cmd('list-notebooks');
    assert('catalog_sha256' in list);
    const sources = await cmd('list-sources', list.catalog_sha256, id);
    assert('items' in sources);
    assert.deepEqual(sources.items, [
        { group: 1, title: 'api', count: 2, label: 'Grupo 1 · api (2 fontes)' },
        { group: 2, title: 'web.md', count: 1, label: 'Grupo 2 · web.md (1 fonte)' },
    ]);
    assert.deepEqual(calls, [
        ['notebook', 'list', '--json'],
        ['source', 'list', id, '--json'],
    ]);
    for (const data of [
        undefined,
        { api: { ...state.api, notebookId: outsider } },
        { api: { ...state.api, status: 'PARCIAL' } },
        { ...state, duplicate: state.api },
    ]) {
        assert.equal(sourceCatalog(id, 'Main', rows, data, identity).groups.length, 3);
    }
    const match = await cmd('catalog-page', sources.catalog_sha256, '0', 'web');
    assert('items' in match);
    assert.deepEqual(match.items, [{ group: 2, title: 'web.md', count: 1, label: 'Grupo 2 · web.md (1 fonte)' }]);
    assert.equal(calls.length, 2);
    await assert.rejects(cmd('catalog-page', sources.catalog_sha256, '0', 'x;rm'));
    await assert.rejects(cmd('catalog-page', '../../bad', '0'));
});

test('picker separates actions from 11 stable project choices and binds the chosen 14 of 43 sources', async (t) => {
    const { directory, cmd, calls } = setup(t);
    const parts = (prefix: string, n: number) =>
        Array.from({ length: n }, (_, i) => prefix + '-parte-' + String.fromCharCode(97 + i) + '.md');
    const titles = [
        ...parts('frontend-app-suite-orcamento-ui', 8),
        ...parts('backend-stack-suite-parametrizacao', 6),
        ...parts('backend-stack-suite-arquivo', 2),
        ...parts('frontend-app-suite-parametrizacao-ui', 2),
        ...Array.from({ length: 6 }, (_, i) => parts('backend-stack-suite-modulo-' + i, 4)).flat(),
        'leia-me.txt',
    ];
    const catalog = sourceCatalog(
        id,
        'Main',
        titles.map((title, i) => ({ title, id: 's' + i, status: 2 })),
        null,
        identity,
    );
    const hash = saveCatalog(directory, catalog);
    const view = await cmd('catalog-page', hash, '0', '--projects');
    assert('items' in view && view.picker);
    assert.equal(view.total, 11);
    assert.deepEqual(view.picker, {
        mode: {
            question: 'Como deseja selecionar as 43 fontes?',
            options: [
                'Escolher por projeto',
                'Usar todas as 43 fontes',
                'Pesquisar por título',
                'Escolher por grupo original',
            ],
        },
        question: 'Quais projetos ou fontes avulsas deseja usar? Marque uma ou mais opções.',
    });
    const labels = view.items.map((row) => 'label' in row && row.label);
    assert.deepEqual(labels, [
        'Backend · Arquivo (2 fontes)',
        ...Array.from({ length: 6 }, (_, i) => 'Backend · Modulo ' + i + ' (4 fontes)'),
        'Backend · Parametrização (6 fontes)',
        'leia-me.txt (1 fonte)',
        'UI · Orçamento (8 fontes)',
        'UI · Parametrização (2 fontes)',
    ]);
    const search = await cmd('catalog-page', hash, '0', 'orçamento', '--projects');
    assert('items' in search && search.picker && !search.picker.mode);
    assert.deepEqual(search.items, [view.items[9]]);
    const groups = [7, 9].flatMap((i) => {
        const row = view.items[i]!;
        assert('groups' in row && Array.isArray(row.groups));
        return row.groups;
    });
    const choice = bindChoice(directory, id, { catalog_sha256: hash, groups, method: 'ask_questions' });
    assert.deepEqual(new Set(choice.ids), new Set(titles.slice(0, 14).map((_, i) => 's' + i)));
    const raw = await cmd('catalog-page', hash, '0');
    assert('items' in raw && raw.picker);
    assert.deepEqual(raw.picker.mode, view.picker.mode);
    assert.equal(raw.picker.question, 'Quais grupos deseja usar? Marque uma ou mais opções.');
    assert.equal(calls.length, 0);
});

test('short name collisions remain distinct across project pages and filters', async (t) => {
    const { directory, cmd } = setup(t);
    const titles = [...Array.from({ length: 11 }, (_, i) => 'a' + i), 'frontend-portal', 'portal-ui'];
    const hash = saveCatalog(
        directory,
        sourceCatalog(
            id,
            'Main',
            titles.map((title, i) => ({ title, id: 's' + i, status: 2 })),
            null,
            identity,
        ),
    );
    const first = await cmd('catalog-page', hash, '0', '--projects');
    const last = await cmd('catalog-page', hash, '12', '--projects');
    const search = await cmd('catalog-page', hash, '0', 'frontend', '--projects');
    assert('items' in first && 'items' in last && 'items' in search);
    assert.equal(first.next_offset, 12);
    assert.equal(last.next_offset, null);
    assert(last.picker && !last.picker.mode);
    assert.deepEqual(search.items, [first.items[11]]);
    assert.deepEqual(
        [first.items[11], last.items[0]].map((row) => row && 'label' in row && row.label),
        ['UI · Portal · grupo 12 (1 fonte)', 'UI · Portal · grupo 13 (1 fonte)'],
    );
});

test('catalog-page --projects groups titles for display only, without renumbering, new reads or ownership', async (t) => {
    const { directory, cmd, calls } = setup(t);
    const parts = (prefix: string, n: number) =>
        Array.from({ length: n }, (_, i) => prefix + String.fromCharCode(97 + i));
    const data = [
        ...parts('backend vistoria parte ', 9),
        'extract.txt',
        ...parts('frontend ui-parte-', 13).map((s) => s + '.md'),
        'independente.md',
        'portal-parte-a.md',
        'portal parte a',
        'portal parte b',
    ];
    const catalog = sourceCatalog(
        id,
        'Main',
        data.map((title, i) => ({ title, id: 's' + i, status: 2 })),
        null,
        identity,
    );
    const hash = saveCatalog(directory, catalog);
    const view = await cmd('catalog-page', hash, '0', '--projects');
    assert('items' in view);
    assert.equal(view.catalog_sha256, hash);
    assert.equal(view.total, 7);
    const groups = [...Array.from({ length: 9 }, (_, i) => i + 1), ...Array.from({ length: 13 }, (_, i) => i + 11)];
    assert.deepEqual(view.items[0], {
        title: 'backend vistoria',
        label: 'Backend · Vistoria (9 fontes)',
        groups: groups.slice(0, 9),
        count: 9,
        by_title: true,
    });
    const search = await cmd('catalog-page', hash, '0', 'front', '--projects');
    assert('items' in search);
    assert.deepEqual(search.items, [
        { title: 'frontend ui', label: 'UI (13 fontes)', groups: groups.slice(9), count: 13, by_title: true },
    ]);
    const chosen = bindChoice(directory, id, { catalog_sha256: hash, groups, method: 'ask_questions' });
    assert.equal(chosen.ids.length, 22);
    assert(!chosen.ids.includes('s9'));
    assert.equal(catalog.groups.length, data.length);
    assert.deepEqual(catalog.publications ?? {}, {});
    await assert.rejects(cmd('catalog-page', hash, '0', '--projects', '--projects'));
    await assert.rejects(cmd('catalog-page', hash, '0', ';', '--projects'));
    assert.equal(calls.length, 0);
    const list = await cmd('list-notebooks');
    assert('catalog_sha256' in list);
    await assert.rejects(cmd('catalog-page', list.catalog_sha256, '0', '--projects'));
});

test('pagination keeps indices, binds all pages to one hash and rejects changed inventory even at equal counts', async (t) => {
    const { directory, cmd } = setup(t);
    const data = Array.from({ length: 30 }, (_, i) => ({ id: 'n' + i, title: 'same.md', status: 2 }));
    const catalog = sourceCatalog(id, 'Main', data, {}, identity);
    const hash = saveCatalog(directory, catalog);
    const part = await cmd('catalog-page', hash, '12');
    assert('items' in part);
    assert.equal(part.next_offset, 24);
    assert.equal(part.items.length, 12);
    assert.deepEqual(part.items[0], {
        group: 13,
        title: catalog.groups[12]!.title,
        count: 1,
        label: 'Grupo 13 · ' + catalog.groups[12]!.title + ' (1 fonte)',
    });
    assert.equal(new Set(catalog.groups.map((g) => g.title)).size, 30);
    const choice = { catalog_sha256: hash, method: 'ask_questions', groups: [27, 1] };
    const selection = bindChoice(directory, id, choice);
    assert.deepEqual(selection.summary.groups, [1, 27]);
    assert.equal(selection.ids.length, 2);
    assert.equal(resolveChoice(catalog, { ...choice, groups: 'all' }).ids.length, 30);
    for (const groups of [[], [1, 1], [0], [31], ['1'], [null], '1', true])
        assert.throws(() => bindChoice(directory, id, { ...choice, groups }));
    assert.throws(() => bindChoice(directory, id, { ...choice, method: 'single' }));
    assert.throws(() => bindChoice(directory, id, { method: 'reuse' }));
    assert.throws(() => bindChoice(directory, outsider, choice));
    checkInventory(catalog, [...data].reverse());
    for (const patch of [{ id: 'new' }, { title: 'renamed' }, { status: 1 }])
        assert.throws(() => checkInventory(catalog, [{ ...data[0]!, ...patch }, ...data.slice(1)]));
    fs.appendFileSync(path.join(directory, 'catalogs', hash + '.json'), ' ');
    assert.throws(() => loadCatalog(directory, hash));
});

test('worker validates subset and mandatory temporary sources before touching the browser', () => {
    const request = { notebookId: id, question: 'q' };
    const sourcePlan = { available: ['a', 'b', 'c'], selected: ['a', 'c'], temporary: ['c'] };
    assert.deepEqual(parseRequest({ ...request, sourcePlan }).sourcePlan, sourcePlan);
    for (const selected of [[], ['a'], ['a', 'c', 'c'], ['d', 'c'], ['a', 'bad id']])
        assert.throws(() => parseRequest({ ...request, sourcePlan: { ...sourcePlan, selected } }));
});

test('catalog identifies the failed boundary without leaking the CLI or inferring expired credentials', async (t) => {
    const { options, cmd } = setup(t);
    const list = await cmd('list-notebooks');
    assert('catalog_sha256' in list);
    const cases: [string, Partial<CommandResult>][] = [
        ['STARTUP', { notStarted: true }],
        ['AUTH', { stdout: JSON.stringify({ status: 'error', error: 'Authentication expired private-value' }) }],
        ['PROFILE', { stdout: "Error: Profile 'private-value' not found. Run nlm login." }],
        ['FORBIDDEN', { stderr: 'HTTP 403 Forbidden' }],
        ['CLI', { stderr: 'No such option: --json' }],
        ['LOCAL', { stderr: 'PermissionError: [WinError 5]' }],
        ['TLS', { stderr: 'httpx.ConnectError: CERTIFICATE_VERIFY_FAILED' }],
        ['CANCELLED', { code: 130 }],
        ['UNKNOWN', { stdout: JSON.stringify({ title: 'Authentication expired', id }) }],
        ['FORMAT', { code: 0, stdout: 'invalid private-value' }],
    ];
    for (const [name, args] of [
        ['list-notebooks', []],
        ['list-sources', [list.catalog_sha256, id]],
    ] as const) {
        for (const [reason, failure] of cases) {
            let attempts = 0;
            await assert.rejects(
                catalogCommand(name, [...args], {
                    ...options,
                    run: async () => {
                        attempts++;
                        return { code: 7, stdout: 'private-value', failure: 'private-value', ...failure };
                    },
                }),
                (error: unknown) => {
                    assert(error instanceof PreparationError);
                    assert.equal(error.code, 'CATALOG_' + reason);
                    assert.deepEqual(error.diagnostic, { phase: 'preparation', submission: 'not_sent' });
                    assert.doesNotMatch(error.message, /private-value/);
                    assert.equal(error.message.includes('nlm:login'), reason === 'AUTH');
                    return true;
                },
            );
            assert.equal(attempts, 1);
        }
    }
});

test('a 47.716s notebook list finishes without restarting the evidence build or the list', async (t) => {
    const { directory, options, calls } = setup(t);
    let elapsed = 0;
    t.mock.method(performance, 'now', () => elapsed);
    const result = await prepareContext(contextInventory(directory), {
        ...options,
        run: async (args, budget) => {
            if (args[0] === 'notebook') {
                elapsed += Math.min(47_716, budget!);
                if (budget! <= 47_716) return { code: 1, stdout: '', timedOut: true };
            }
            return options.run(args);
        },
        preflight: async () => ({ query_submitted: false }),
    });
    assert(result.evidence?.text_only && result.notebooks && result.sources);
    assert.equal(elapsed, 47_716);
    assert.deepEqual(calls, [
        ['notebook', 'list', '--json'],
        ['source', 'list', id, '--json'],
    ]);
    loadPack(directory, result.evidence.request_id, 'agent-root', result.evidence.sha256);
});

test('a full process timeout leaves room for one read within the listing deadline', async (t) => {
    const { options } = setup(t);
    const budgets: number[] = [];
    let elapsed = 0;
    t.mock.method(performance, 'now', () => elapsed);
    const list = await catalogCommand('list-notebooks', [], {
        ...options,
        run: async (args, budget) => {
            budgets.push(budget!);
            if (budgets.length === 1) {
                elapsed += budget! + 1500; // Includes process teardown and backoff.
                return { code: 1, stdout: '', timedOut: true };
            }
            elapsed += 2000;
            return options.run(args);
        },
    });
    assert('catalog_sha256' in list);
    assert.deepEqual(budgets, [60_000, 58_500]);
});

test('only catalog lists recover from transient failures once within the listing budget', async (t) => {
    const { options } = setup(t);
    const attempts: number[] = [];
    const list = await catalogCommand('list-notebooks', [], {
        ...options,
        run: async (args, budget) => {
            attempts.push(budget!);
            if (attempts.length === 1) return { code: 1, stdout: '', stderr: 'httpx.ConnectError' };
            return options.run(args);
        },
    });
    assert('catalog_sha256' in list);
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts, [60_000, 60_000]);
    let calls = 0;
    const run = async () => {
        calls++;
        return { code: 1, stdout: '', timedOut: true };
    };
    await assert.rejects(catalogCommand('list-sources', [list.catalog_sha256, id], { ...options, run }), {
        code: 'CATALOG_TIMEOUT',
        message: /origem=processo.*tentativas=2.*limite_ms=60000/,
    });
    assert.equal(calls, 2);
    await assert.rejects(catalogCommand('describe-notebook', [id], { ...options, run }), {
        code: 'CATALOG_TIMEOUT',
        message: /origem=processo.*tentativas=1.*limite_ms=30000/,
    });
    assert.equal(calls, 3);
});

test('prepare-context keeps the evidence receipt and distinguishes CLI and total timeouts without leaking output', async (t) => {
    let elapsed = 0;
    t.mock.method(performance, 'now', () => elapsed);
    for (const cli of [true, false]) {
        const { directory, options } = setup(t);
        let attempts = 0;
        const result = await prepareContext(contextInventory(directory), {
            ...options,
            run: async () => {
                attempts++;
                elapsed += cli ? 31_000 : 120_000;
                return { code: 1, stdout: 'private', stderr: cli ? 'httpx.ReadTimeout private' : 'private' };
            },
        });
        assert(result.evidence && !result.notebooks && !result.sources);
        assert.equal(result.code, 'CATALOG_TIMEOUT');
        assert.equal(result.stage, 'list-notebooks');
        assert.deepEqual(result.diagnostic, { phase: 'preparation', submission: 'not_sent' });
        assert.equal(attempts, cli ? 2 : 1);
        assert.match(
            result.message,
            cli ? /origem=cli.*tentativas=2.*decorrido_ms=62000/ : /origem=total.*tentativas=1.*decorrido_ms=120000/,
        );
        assert.doesNotMatch(JSON.stringify(result), /private/);
        loadPack(directory, result.evidence.request_id, 'agent-root', result.evidence.sha256);
    }
});

test('no eligible notebooks avoids the provider and a failed source list never echoes remote diagnostics', async (t) => {
    const { options, calls, cmd } = setup(t);
    const empty = await catalogCommand('list-notebooks', [], { ...options, policy: consultationTargetPolicy({}) });
    assert('items' in empty && empty.items.length === 0);
    assert.equal(calls.length, 0);
    const list = await cmd('list-notebooks');
    assert('catalog_sha256' in list);
    await assert.rejects(
        catalogCommand('list-sources', [list.catalog_sha256, id], {
            ...options,
            run: async () => {
                throw new Error('private-value');
            },
        }),
        (error: Error) => !error.message.includes('private-value') && error.message.includes('Catálogo'),
    );
    const result = normalizeReply({ status: 'error', category: 'browser_sources', check_sources: true }, id, identity);
    assert('code' in result && result.code === 'BROWSER_SOURCES');
    assert.match(result.message, /manualmente/);
});

test('intelligent context never falls back to a visible baseline when experimental notebook is unavailable', async (t) => {
    const { options, calls } = setup(t);
    const env = {
        NOTEBOOK_ID: id,
        NOTEBOOK_QUERY_MODE: 'intelligent',
        NOTEBOOK_INTELLIGENT_ID: outsider,
        CONSULT_ALLOWED_NOTEBOOK_IDS: outsider,
    };
    const result = await prepareContext([], {
        ...options,
        env,
        policy: consultationTargetPolicy(env),
        run: async (args) => {
            calls.push(args);
            return { code: 0, stdout: JSON.stringify([{ id, title: 'Base' }]) };
        },
    });
    assert.equal(result.code, 'NOTEBOOK_TARGET_UNAVAILABLE');
    assert.deepEqual(calls, [['notebook', 'list', '--json']]);
});

test('hybrid categories use confirmed keys only and the project picker retains every part', async (t) => {
    const { directory, cmd } = setup(t);
    const generationId = 'a'.repeat(64),
        snapshotId = 'b'.repeat(64);
    const parts = ['code', 'code', 'context'].map((category, i) => ({
        artifactKey: fingerprint([category, i === 1 ? 1 : 0]),
        phase: 'confirmed',
        generationId,
        snapshotId,
        digest: 'c'.repeat(64),
        sourceId: 'source' + i,
        displayTitle: 'unrelated' + i + '.md',
    }));
    const remote = parts.map((p) => ({ id: p.sourceId, title: p.displayTitle, status: 2 }));
    const catalog = () =>
        sourceCatalog(
            id,
            'fixture',
            remote,
            {
                project: {
                    ...record,
                    generationId,
                    snapshotId,
                    active: Object.fromEntries(parts.map((p) => [p.artifactKey, p])),
                },
            },
            identity,
        );
    const confirmed = catalog();
    assert.deepEqual(
        confirmed.groups.map((g) => g.category),
        ['code', 'context'],
    );
    const page = await cmd('catalog-page', saveCatalog(directory, confirmed), '0', '--projects');
    assert('items' in page && page.items.length === 1 && 'groups' in page.items[0]!);
    assert.deepEqual(page.items[0].groups, [1, 2]);
    parts[0]!.phase = 'uploaded';
    assert(catalog().groups.every((g) => !g.category));
});
