import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { repositoryEvidence, verifyExcerpt } from '../tools/mcp-repository-evidence.ts';
import { semanticReview, semanticVersion } from '../tools/mcp-semantic-review.ts';
import { gitLookup, deliveredGit } from '../tools/mcp-git-lookup.ts';
import type { Finding, Location } from '../tools/mcp-citations.ts';
import type { GitRead } from '../tools/lt-evidence-core.ts';

const commit = 'a'.repeat(40),
    tree = 'b'.repeat(40);
const pin = { source: 'library', identity: 'https://example.invalid/library.git', commit, tree, clone: 'repo-library' };
const target = (file: string): Location => ({ repository: pin.source, commit, path: file });
const cite = (file: string, first: number, last = first): Finding => ({
    row: 1,
    status: 'LOCATED',
    reasons: [],
    first,
    last,
    target: target(file),
});
const hint = (symbol: string, n: number): Finding => ({
    row: 2,
    first: n,
    last: n,
    symbol,
    status: 'UNRESOLVED',
    reasons: ['MISSING_FILE'],
});

function fixture(t: TestContext, content: Record<string, string[]>, hidden: [string, number][] = []) {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'git-selection-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const dir = path.join(root, 'repos', pin.clone);
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    const files = Object.keys(content);
    const reads: string[] = [];
    const git: GitRead = (where, args) => {
        assert.equal(where, dir);
        if (args.includes('--show-toplevel')) return Buffer.from(dir);
        if (args.includes('remote.origin.url')) return Buffer.from(pin.identity);
        if (args.includes(commit + '^{tree}')) return Buffer.from(tree);
        if (args[0] === 'ls-tree') {
            const file = args.at(-1)!;
            reads.push(file);
            const index = files.indexOf(file);
            if (index < 0) return null;
            return Buffer.from('100644 blob ' + index.toString(16).padStart(40, '0') + '\t' + file + '\0');
        }
        if (args[0] === 'cat-file') return Buffer.from(content[files[Number.parseInt(args.at(-1)!, 16)]!]!.join('\n'));
        throw Error('unexpected Git operation');
    };
    const withheld = new Set(hidden.map(([file, n]) => JSON.stringify([pin.source, file, n])));
    const select = (findings: Finding[], catalog = files.map(target)) =>
        repositoryEvidence(root, [pin], findings, withheld, git, catalog);
    return { select, reads, lookup: () => gitLookup(root, [pin], files.map(target), withheld, git) };
}
const lines = (length: number) => Array.from({ length }, (_, i) => 'item ' + (i + 1));

test('long ranges keep the middle, shifted anchors and visible Git hashes without duplicates', (t) => {
    const code = lines(150);
    code[119] = 'function checkoutOrder() {}';
    const { select } = fixture(t, { 'cart.ts': code }, [['cart.ts', 45]]);
    const a = cite('cart.ts', 1, 90),
        b = { ...cite('cart.ts', 100), symbol: 'checkoutOrder' };
    const result = select([a, b, a]);
    assert.deepEqual(result, select([b, a]));
    const excerpt = result.excerpts[0]!;
    const numbers = excerpt.lines.map(([n]) => n);
    assert.ok(numbers.includes(46) && numbers.includes(120) && !numbers.includes(45));
    assert.deepEqual(
        numbers,
        [...new Set(numbers)].sort((x, y) => x - y),
    );
    assert.deepEqual(result.verification, [verifyExcerpt(excerpt)]);
    assert.equal(result.omitted, 1);
});

test('a qualified use at a visible coordinate is a lead, never a change of citation status', (t) => {
    const code = lines(55);
    code[28] = 'this.inventory.persist(order);';
    code[41] = 'this.inventory.persistLater(order);';
    const { select } = fixture(t, { 'process.ts': code });
    const lead = hint('inventory.persist', 29),
        initial = cite('process.ts', 4);
    const result = select([initial, lead, hint('inventory.persist', 42)]);
    const numbers = result.verification[0]!.lines;
    assert.ok(numbers.includes(29) && !numbers.includes(42));
    assert.equal(lead.status, 'UNRESOLVED');
    for (const bad of [
        { ...lead, repository: 'other' },
        { ...lead, commit: 'd'.repeat(7) },
        { ...lead, reasons: ['RESTRICTED_FILE'] },
        { ...lead, status: 'INVALID' as const },
    ]) {
        assert.deepEqual(select([initial, bad]), select([initial]));
    }
});

test('a hidden hit cannot cause neighbouring code to be delivered', (t) => {
    const code = lines(40);
    code[29] = 'store.persist(id)';
    const { select } = fixture(t, { 'cart.ts': code }, [['cart.ts', 30]]);
    const initial = cite('cart.ts', 1);
    assert.deepEqual(select([initial, hint('store.persist', 30)]), select([initial]));
});

test('a unique qualified owner permits a bounded Git lookup, a homonym or an absent member does not supply evidence', (t) => {
    const one = 'src/public/Reader.ts',
        two = 'lib/public/Reader.ts';
    const { select, reads } = fixture(t, { [one]: ['class Reader {', 'read() {}', '}'], [two]: ['read() {}'] });
    const f = hint('public.Reader.read', 2);
    assert.deepEqual(select([f]).excerpts, []);
    assert.equal(reads.length, 0);
    assert.deepEqual(select([hint('public.Reader.write', 2)], [target(one)]).excerpts, []);
    assert.equal(select([f], [target(one)]).excerpts[0]?.path, one);
    assert.equal(select([{ ...f, commit: '1234567' }], [target(one)]).excerpts.length, 0);
});

test('a long file cannot starve another file, including when the answer reverses their order', (t) => {
    const code = Array.from({ length: 300 }, (_, i) => 'é'.repeat(120) + i);
    const { select } = fixture(t, { 'a.ts': code, 'z.ts': code });
    const a = cite('a.ts', 1, 300),
        z = cite('z.ts', 1, 300);
    const result = select([a, z]);
    assert.deepEqual(result, select([z, a]));
    assert.ok(result.omitted > 0);
    assert.equal(result.excerpts.length, 2);
    assert.ok(result.verification.every((v) => v.lines.includes(1) && v.lines.includes(300)));
    assert.ok(Math.abs(result.excerpts[0]!.lines.length - result.excerpts[1]!.lines.length) <= 1);
    const bytes = result.excerpts.flatMap((e) => e.lines).reduce((s, [, line]) => s + Buffer.byteLength(line) + 12, 0);
    assert.ok(bytes <= 48000);
});

test('limit Git reads and prefer direct coordinates over ambiguous sources', (t) => {
    const names = Array.from({ length: 42 }, (_, i) => 'a' + i + '.ts');
    const { select, reads } = fixture(t, Object.fromEntries(names.map((name) => [name, lines(8)])));
    const ambiguous: Finding = {
        row: 1,
        first: 2,
        last: 2,
        status: 'AMBIGUOUS',
        candidates: names.slice(0, 3).map(target),
        reasons: ['MULTIPLE_FILES'],
    };
    const direct = names.slice(3).map((f) => cite(f, 3));
    const result = select([ambiguous, ...direct]);
    assert.equal(reads.length, 40);
    assert.equal(result.excerpts.length, 40);
    assert.ok(direct.every((f) => result.excerpts.some((e) => e.path === f.target!.path)));
    assert.deepEqual(result, select([...direct.reverse(), ambiguous]));
});

test('selected evidence supports a response while a gap without refs keeps the same passage partial', (t) => {
    const { select } = fixture(t, { 'price.ts': ['return 0;'] });
    const { verification } = select([cite('price.ts', 1)]);
    const raw = [
        { tipo: 'resposta', requisitos: ['R1'], texto: 'Zero.', refs: ['E1'] },
        { tipo: 'nao_verificada', requisitos: ['R1'], texto: 'Currency unknown.' },
        { tipo: 'resposta', requisitos: ['R1'], texto: 'Dollars.', refs: ['E2'] },
    ]
        .map((x) => JSON.stringify(x))
        .join('\n');
    const { semantic, markdown } = semanticReview(raw, 'Free.', verification, semanticVersion, 'Price and currency?');
    assert.equal(semantic.coverage?.[0]?.status, 'PARTIAL');
    assert.equal(semantic.counts.resposta, 1);
    assert.deepEqual(semantic.rejections, [{ row: 3, code: 'UNKNOWN_EVIDENCE', mentioned: ['R1'] }]);
    assert.match(markdown, /Currency unknown/);
    assert.doesNotMatch(markdown, /Dollars|menciona trechos/);
});

const charge = 'No pedido isento, o cliente sempre paga a tarifa';
const side = { caso: 'pedido isento', observador: 'cliente', efeito: 'pagar tarifa', resultado: 'sempre' };
const gitSide = { ...side, resultado: 'nunca', ref: 'E1', linha: 1, ancora: '0' };
const comparison = { trecho: charge, alegacao: side, git: gitSide };
const objection = {
    tipo: 'erro',
    texto: 'No ramo isento a tarifa é zero.',
    claims: ['A1'],
    refs: ['E1'],
    confronto: comparison,
};
const intro = { tipo: 'resposta', requisitos: ['R1'], texto: 'A tarifa depende do pedido.', refs: ['E1'] };
const wire = (...items: unknown[]) => items.map((item) => JSON.stringify(item)).join('\n');
const sample = [
    {
        ...target('fee.ts'),
        lines: [
            [1, 'return 0; // opaque-source'],
            [3, 'return 10;'],
        ] as [number, string][],
    },
];
const answer = charge + ' e recebe um aviso. O processamento é imediato.';
const compare = (item: unknown, text = answer, excerpts = sample) =>
    semanticReview(wire(intro, item), text, sample.map(verifyExcerpt), semanticVersion, 'Qual a tarifa?', {
        excerpts,
        findings: [],
    });

test('v8 checks a unique proposition and a whole token on the delivered line, retaining no source', () => {
    const { semantic, markdown } = compare(objection);
    assert.equal(semantic.version, 8);
    assert.equal(semantic.complete, true);
    assert.equal(semantic.counts.erro, 1);
    assert.deepEqual(semantic.claimChecks, [
        {
            row: 2,
            claim: 'A1',
            refs: ['E1'],
            status: 'CONTRADICTION',
            start: 0,
            end: charge.length,
            ref: 'E1',
            line: 1,
        },
    ]);
    assert.match(markdown, /sempre → nunca \(E1 L1\)/);
    assert.doesNotMatch(JSON.stringify({ semantic, markdown }), /opaque-source/);
    assert.equal(semantic.raw, wire(intro, objection));
    const legacy = { ...objection, confronto: undefined };
    const old = semanticReview(wire(intro, legacy), answer, sample.map(verifyExcerpt), 7, 'Qual a tarifa?');
    assert.equal(old.semantic.counts.erro, 1);
    assert.ok(!('claimChecks' in old.semantic));
    const replay = compare(legacy);
    assert.equal(replay.semantic.counts.erro, 0);
    assert.deepEqual(replay.semantic.claimChecks, [
        { row: 2, claim: 'A1', refs: ['E1'], status: 'PENDING', reason: 'NO_COMPARISON' },
    ]);
    assert.deepEqual(replay.semantic.coverage, old.semantic.coverage);
    assert.equal(replay.semantic.raw, old.semantic.raw);
});

test('only mutually exclusive outcomes under the same conditions can establish an error', () => {
    const outcomes = ['sempre', 'nunca', 'pode_ocorrer', 'pode_falhar', 'incerto'];
    for (const a of outcomes)
        for (const b of outcomes) {
            const confronto = { ...comparison, alegacao: { ...side, resultado: a }, git: { ...gitSide, resultado: b } };
            const { semantic } = compare({ ...objection, confronto });
            const expected = ['nunca/sempre', 'pode_falhar/sempre', 'nunca/pode_ocorrer'].includes(
                [a, b].sort().join('/'),
            );
            assert.equal(semantic.complete, expected, a + '/' + b);
            assert.equal(semantic.counts.erro, Number(expected));
        }
    for (const [diff, reason] of [
        [{ caso: 'outro pedido' }, 'CASE'],
        [{ observador: 'auditoria' }, 'OBSERVER'],
        [{ efeito: 'tentar cobrar' }, 'EFFECT'],
        [{ resultado: 'incerto' }, 'UNKNOWN'],
        [{ resultado: 'pode_ocorrer' }, 'COMPATIBLE'],
        [{ ref: 'E2', linha: 3, ancora: '10' }, 'ANCHOR'],
        [{ linha: 2 }, 'ANCHOR'],
        [{ linha: 3 }, 'ANCHOR'],
        [{ ancora: '10' }, 'ANCHOR'],
    ] as const) {
        const result = compare({ ...objection, confronto: { ...comparison, git: { ...gitSide, ...diff } } });
        assert.deepEqual(result.semantic.pending, [{ row: 2, reason: 'CONTRADICTION' }]);
        assert.deepEqual(result.semantic.claimChecks, [
            { row: 2, claim: 'A1', refs: ['E1'], status: 'PENDING', reason },
        ]);
        assert.doesNotMatch(result.markdown, /No ramo isento/);
    }
});

test('v8 isolates groups, ambiguous quotes, wrong proof bytes, invalid links and other finding types', () => {
    const group = compare({ ...objection, claims: ['A1', 'A2'] });
    assert.deepEqual(
        group.semantic.claimChecks?.map((x) => x.claim),
        ['A1', 'A2'],
    );
    assert.equal(group.semantic.pending.length, 1);
    for (const result of [
        compare(objection, charge + ' e ' + charge),
        compare(objection, 'Outra frase.'),
        compare(objection, answer, []),
        compare(objection, answer, [{ ...sample[0]!, path: 'other.ts' }]),
        compare(objection, answer, [
            {
                ...sample[0]!,
                lines: [
                    [1, 'return 0;'],
                    [3, 'return 10;'],
                ],
            },
        ]),
        compare({ ...objection, refs: ['E2'], confronto: { ...comparison, git: { ...gitSide, ref: 'E2', linha: 3 } } }),
        compare({ ...objection, claims: ['A8'] }),
        compare({ ...objection, refs: ['E9'] }),
        compare({ ...objection, requisitos: ['R8'] }),
        compare({ ...objection, tipo: 'resposta', requisitos: ['R1'] }),
        compare({ ...objection, confronto: { ...comparison, extra: 0 } }),
    ]) {
        assert.equal(result.semantic.complete, false);
        assert.equal(result.semantic.counts.erro, 0);
        assert.doesNotMatch(result.markdown, /No ramo isento/);
    }
});

test('on-demand proof stays local and validates only successful deliveries', (t) => {
    const { lookup } = fixture(t, { 'fee.ts': ['return 0; // ephemeral'] });
    const reader = lookup();
    reader.lookup({ file: 'unknown.ts', line: 1 });
    reader.lookup({ file: 'fee.ts', line: 1 });
    const receipt = reader.receipt();
    assert.equal(reader.delivered().length, 1);
    assert.doesNotMatch(JSON.stringify(receipt), /ephemeral/);
    const result = semanticReview(
        wire(intro, objection),
        answer,
        deliveredGit(receipt.decisions),
        8,
        'Qual a tarifa?',
        { excerpts: reader.delivered(), findings: [] },
    );
    assert.equal(result.semantic.counts.erro, 1);
});

test('a shifted location gives literal hints only within the same file, never a behavioral verdict', () => {
    const excerpts = [
        {
            ...target('fee.ts'),
            lines: [
                [1, ''],
                [2, 'const n = app.fees.base.value;'],
                [3, 'app.fees.basement = 0;'],
            ] as [number, string][],
        },
        { ...target('other.ts'), lines: [[4, 'app.fees.base = 0;']] as [number, string][] },
    ];
    const findings: Finding[] = [{ ...cite('fee.ts', 1), status: 'PARTIAL', reasons: ['BLANK_RANGE'] }];
    const run = (text: string) =>
        semanticReview(wire(intro), text, excerpts.map(verifyExcerpt), 8, 'Tarifa?', { excerpts, findings }).semantic;
    const text = 'A tarifa vem de `app.fees.base` em fee.ts L1.';
    const result = run(text);
    assert.deepEqual(result.locationHints, [{ claim: 'A1', first: 1, last: 1, matches: [{ ref: 'E1', line: 2 }] }]);
    assert.equal(result.counts.erro, 0);
    assert.deepEqual(run(text + ' Outra.').locationHints, []);
});

test('separate propositions in one passage cannot validate each other or discard a gap', () => {
    const disputed = {
        ...objection,
        confronto: { ...comparison, trecho: 'recebe um aviso', git: { ...gitSide, observador: 'operador' } },
    };
    const gap = { tipo: 'nao_verificada', claims: ['A1'], requisitos: ['R1'], texto: 'Falta confirmar a notificação.' };
    const { semantic, markdown } = semanticReview(
        wire(intro, disputed, objection, gap),
        answer,
        sample.map(verifyExcerpt),
        8,
        'Condições?',
        { excerpts: sample, findings: [] },
    );
    assert.deepEqual(
        semantic.claimChecks?.map((x) => x.status),
        ['PENDING', 'CONTRADICTION'],
    );
    assert.deepEqual(semantic.pending, [{ row: 2, reason: 'CONTRADICTION' }]);
    assert.equal(semantic.counts.erro, 1);
    assert.equal(semantic.coverage?.[0]?.status, 'PARTIAL');
    assert.match(markdown, /Falta confirmar a notificação/);
    for (const trecho of ['ativo', 'inat']) {
        const result = compare({ ...objection, confronto: { ...comparison, trecho } }, 'O cartão é inativo.');
        assert.equal(result.semantic.claimChecks?.[0]?.status, 'PENDING');
    }
});

test('repeated location alerts cannot multiply Git rows beyond the review read limit', () => {
    const file = 'rates.ts';
    const run = (count: number, rows: number) => {
        const text = Array(count).fill('Valor `rates.base` em rates.ts L1.').join('\n');
        const findings = Array.from(
            { length: count },
            (_, i): Finding => ({ ...cite(file, 1), row: i + 1, status: 'PARTIAL', reasons: ['BLANK_RANGE'] }),
        );
        const excerpts = [
            { ...target(file), lines: Array.from({ length: rows }, (_, i): [number, string] => [i + 2, 'rates.base']) },
        ];
        return semanticReview(wire(intro), text, excerpts.map(verifyExcerpt), 8, 'Taxa?', { excerpts, findings });
    };
    assert.equal(run(16, 8).semantic.locationHintsTruncated, false);
    assert.equal(run(1, 9).semantic.locationHintsTruncated, true);
    assert.equal(run(17, 8).semantic.locationHintsTruncated, true);
    const receipt = run(60, 1000);
    const hints = receipt.semantic.locationHints!;
    assert.ok(hints.every((h) => h.matches.length === 8));
    assert.equal(hints.flatMap((h) => h.matches).length, 128);
    assert.match(receipt.markdown, /Há outras ocorrências/);
    const data = JSON.stringify(receipt, null, 2);
    assert.ok(Buffer.byteLength(data) < 4 * 1024 * 1024);
    assert.deepEqual(JSON.parse(data), receipt);
});
