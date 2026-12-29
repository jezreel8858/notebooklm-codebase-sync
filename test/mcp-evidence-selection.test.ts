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
    return {
        select,
        reads,
        lookup: (initial: ReturnType<typeof verifyExcerpt>[] = []) =>
            gitLookup(root, [pin], files.map(target), withheld, git, initial),
    };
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
    const { verification, excerpts } = select([cite('price.ts', 1)]);
    const raw = [
        { tipo: 'resposta', requisitos: ['R1'], texto: 'Zero.', refs: ['E1'] },
        { tipo: 'nao_verificada', requisitos: ['R1'], texto: 'Currency unknown.' },
        { tipo: 'resposta', requisitos: ['R1'], texto: 'Dollars.', refs: ['E2'] },
    ]
        .map((x) => JSON.stringify(x))
        .join('\n');
    const { semantic, markdown } = semanticReview(raw, 'Free.', verification, semanticVersion, 'Price and currency?', {
        excerpts,
        findings: [],
    });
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
    semanticReview(wire(intro, item), text, sample.map(verifyExcerpt), 8, 'Qual a tarifa?', {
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

const grounded = {
    ...objection,
    texto: 'A regra de isenção usa `return 0`. A tarifa fica zerada.',
};
function verifyCurrent(item: typeof grounded, text = answer, line = 'return 0;', excerpt = line) {
    const rows = (s: string) => [{ ...target('fee.ts'), lines: [[1, s]] as [number, string][] }];
    return semanticReview(wire(intro, item), text, rows(line).map(verifyExcerpt), semanticVersion, 'Qual a tarifa?', {
        excerpts: rows(excerpt),
        findings: [],
    });
}

test('v9 restores only unambiguous prose emphasis with offsets into the original and retains v8 replay', () => {
    for (const marker of ['*', '**', '_', '__']) {
        const text = '🪙 ' + charge.replace('cliente', marker + 'cliente' + marker) + '.';
        const { semantic, markdown } = verifyCurrent(grounded, text);
        const check = semantic.claimChecks?.[0];
        assert.equal(semantic.version, 13);
        assert.ok(check?.status === 'CONTRADICTION' && check.restoredEmphasis);
        assert.equal(text.slice(check.start, check.end), text.slice(3, -1));
        assert.ok(markdown.includes('**Proposição** — ' + text.slice(3, -1)));
        assert.equal(semantic.raw, wire(intro, grounded));
        assert.equal(compare(grounded, text).semantic.counts.erro, 0);
    }
    const exact = verifyCurrent(grounded).semantic.claimChecks?.[0];
    assert.ok(exact?.status === 'CONTRADICTION' && !('restoredEmphasis' in exact));
});

test('v9 keeps ambiguous quotations, code, operators, identifiers and edits out of errors', () => {
    for (const [text, quote] of [
        ['taxa *fixa* ou taxa fixa', 'taxa fixa'],
        ['`taxa *fixa*`', 'taxa fixa'],
        ['~~~ts\nlet x = a *b* c\n~~~', 'a b c'],
        ['    x *y* z', 'x y z'],
        ['a * b * c', 'a b c'],
        ['x_y_z', 'xyz'],
        ['a \\*taxa* fixa', 'a taxa fixa'],
        ['O cartão é *inativo*', 'ativo'],
        ['O *preço* é 2', 'O preço é 3'],
        ['O *preço* é 2', 'O preco é 2'],
    ] as const) {
        const result = verifyCurrent({ ...grounded, confronto: { ...comparison, trecho: quote } }, text);
        assert.equal(result.semantic.counts.erro, 0, text);
        assert.equal(result.semantic.complete, false);
    }
});

test('v9 requires an expression from the exact cited Git line in the explanation, not a token alone', () => {
    const pending = verifyCurrent(objection);
    assert.deepEqual(pending.semantic.claimChecks, [
        { row: 2, claim: 'A1', refs: ['E1'], status: 'PENDING', reason: 'PROOF' },
    ]);
    assert.equal(pending.semantic.counts.erro, 0);
    assert.equal(pending.semantic.counts.resposta, 1);
    assert.equal(pending.semantic.coverage?.[0]?.status, 'ANSWERED');
    assert.ok(!pending.markdown.includes(objection.texto));
    assert.equal(compare(objection).semantic.counts.erro, 1);
    for (const line of ['return 0.25;', 'return 01;', 'counter = 0;', 'return -0;', 'pre_return 0;']) {
        assert.equal(verifyCurrent(grounded, answer, line).semantic.counts.erro, 0, line);
    }
    for (const texto of ['Valor 0', 'Use `0`', '`valor = 0`', '`return 5` e `0`']) {
        assert.equal(verifyCurrent({ ...grounded, texto }).semantic.counts.erro, 0, texto);
    }
    assert.equal(verifyCurrent(grounded, answer, 'return 1;', 'return 0;').semantic.counts.erro, 0);
});

test('v9 matches a complete qualified name without substituting a nearby identifier or relaxing the case', () => {
    const qualified = {
        ...grounded,
        texto: '`fees.isExempt` dispensa a cobrança.',
        confronto: { ...comparison, git: { ...gitSide, ancora: 'fees.isExempt' } },
    };
    const source = 'if (fees.isExempt(id)) return 0;';
    assert.equal(verifyCurrent(qualified, answer, source).semantic.counts.erro, 1);
    assert.equal(
        compare(qualified, answer, [
            {
                ...target('fee.ts'),
                lines: [
                    [1, source],
                    [3, 'return 10;'],
                ],
            },
        ]).semantic.rejections?.[0]?.code,
        'INVALID_ROW',
    );
    for (const word of ['pre_fees.isExempt', 'feesxisExempt', 'fees.isExemption', 'fees.IsExempt']) {
        assert.equal(verifyCurrent(qualified, answer, source.replace('fees.isExempt', word)).semantic.counts.erro, 0);
    }
    const other = {
        ...qualified,
        confronto: { ...comparison, git: { ...qualified.confronto.git, caso: 'outro pedido' } },
    };
    assert.equal(verifyCurrent(other, answer, source).semantic.claimChecks?.[0]?.status, 'PENDING');
    for (const ancora of ['.isExempt', 'fees..isExempt', 'fees.isExempt()', 'fees|isExempt', '0.25']) {
        const item = { ...qualified, confronto: { ...comparison, git: { ...qualified.confronto.git, ancora } } };
        assert.equal(verifyCurrent(item, answer, source).semantic.rejections?.[0]?.code, 'INVALID_ROW');
    }
});

test('v9 cannot use a decimal prefix, fractional digits or a signed exponent as integer evidence', () => {
    for (const [line, ancora, expression] of [
        ['return 25.e-3;', '25', 'return 25'],
        ['return 25.e-3;', 'e', '25.e-3'],
        ['return 25.e-3;', '3', 'return 25.e-3'],
        ['return 25.;', '25', 'return 25'],
        ['return .25;', '25', 'return .25'],
        ['const cost = 1e-6;', '6', '1e-6'],
        ['const cost = 9.1E+6;', '6', 'cost = 9.1E+6'],
    ] as const) {
        const item = {
            ...grounded,
            texto: 'Valor `' + expression + '`.',
            confronto: { ...comparison, git: { ...gitSide, ancora } },
        };
        const result = verifyCurrent(item, answer, line).semantic;
        assert.equal(result.counts.erro, 0, line);
        const check = result.claimChecks?.[0];
        assert.ok(check?.status === 'PENDING' && check.reason === 'ANCHOR');
    }
    const item = {
        ...grounded,
        texto: 'Valor `return 25`.',
        confronto: { ...comparison, git: { ...gitSide, ancora: '25' } },
    };
    assert.equal(verifyCurrent(item, answer, 'return 25;').semantic.counts.erro, 1);
});

test('v9 requires the complete literal even when the anchor itself is a valid identifier', () => {
    const claim = (expression: string) => ({
        ...grounded,
        texto: 'Valor `' + expression + '`.',
        confronto: { ...comparison, git: { ...gitSide, ancora: 'cost' } },
    });
    for (const value of ['1e-6', '3E+4', '.1e-2', '25.e-3', '10_000.52', '2.10', '42n']) {
        const statement = 'cost = ' + value;
        const source = 'const ' + statement + ';';
        assert.equal(verifyCurrent(claim(statement), answer, source).semantic.counts.erro, 1, value);
        for (let end = 1; end < value.length; end++) {
            const prefix = value.slice(0, end);
            assert.equal(verifyCurrent(claim('cost = ' + prefix), answer, source).semantic.counts.erro, 0, prefix);
        }
    }
});

test('an adjacent Git window returns a short tail only after delivery in the same file', (t) => {
    const reader = fixture(t, { 'a.ts': lines(50), 'b.ts': lines(50) }, [['a.ts', 44]]).lookup();
    const status = (file: string, line: number) => JSON.parse(reader.lookup({ file, line })).status;
    assert.equal(status('a.ts', 56), 'NO_MATCH');
    assert.equal(status('a.ts', 1), 'OK');
    assert.equal(status('b.ts', 56), 'NO_MATCH');
    assert.equal(status('a.ts', 55), 'NO_MATCH');
    assert.equal(status('a.ts', 56), 'OK');
    const tail = reader.delivered().at(-1)!;
    assert.deepEqual(
        tail.lines.map(([n]) => n),
        [41, 42, 43, 45, 46, 47, 48, 49, 50],
    );
    assert.deepEqual(reader.receipt().decisions.at(-1)?.git, verifyExcerpt(tail));
    assert.equal(status('a.ts', 66), 'NO_MATCH');
    assert.equal(reader.receipt().decisions.length, 6);
    assert.doesNotMatch(JSON.stringify(reader.receipt()), /item 50/);
});

test('Git continuation respects a masked tail and the end of a complete window', (t) => {
    const reader = fixture(t, { 'a.ts': lines(41), 'b.ts': lines(40) }, [['a.ts', 41]]).lookup();
    for (const file of ['a.ts', 'b.ts']) {
        assert.equal(JSON.parse(reader.lookup({ file, line: 1 })).status, 'OK');
        assert.equal(JSON.parse(reader.lookup({ file, line: 56 })).status, 'NO_MATCH');
    }
    assert.equal(reader.delivered().length, 2);
});

test('a short continuation after initial evidence is bound to the repository and commit', (t) => {
    const { lookup } = fixture(t, { 'unit.ts': lines(45) });
    const proof = verifyExcerpt({ ...target('unit.ts'), lines: [[40, 'item 40']] });
    const request = { file: 'unit.ts', line: 56 };
    for (const unbound of [
        { ...proof, repository: 'other' },
        { ...proof, commit: 'b'.repeat(40) },
    ]) {
        const restricted = lookup([unbound]);
        assert.equal(JSON.parse(restricted.lookup(request)).status, 'NO_MATCH');
        assert.equal(restricted.delivered().length, 0);
    }
    const reader = lookup([proof]);
    assert.equal(JSON.parse(reader.lookup(request)).status, 'OK');
    assert.deepEqual(
        reader.delivered()[0]!.lines.map(([n]) => n),
        [41, 42, 43, 44, 45],
    );
});

test('v10 shows one independently located expression without publishing a grouped accusation', () => {
    const grouped = { ...grounded, claims: ['A2', 'A1'], texto: 'Both are wrong. `return 0`.' };
    const text = '🪙 ' + answer;
    const { semantic, markdown } = verifyCurrent(grouped, text, 'return 0; // opaque');
    assert.equal(semantic.counts.erro, 0);
    assert.equal(semantic.complete, false);
    assert.deepEqual(semantic.pending, [{ row: 2, reason: 'CONTRADICTION' }]);
    assert.equal(semantic.raw, wire(intro, grouped));
    const checks = semantic.claimChecks!;
    assert.deepEqual(
        checks.map((x) => [x.claim, x.status === 'PENDING' && x.reason]),
        [
            ['A2', 'GROUP'],
            ['A1', 'GROUP'],
        ],
    );
    assert.ok(checks[0]?.status === 'PENDING' && !checks[0].link);
    const match = checks[1];
    assert.ok(match?.status === 'PENDING' && match.link);
    assert.deepEqual(match.link, { start: 3, end: 3 + charge.length, ref: 'E1', line: 1 });
    assert.equal(text.slice(match.link.start, match.link.end), charge);
    assert.match(markdown, /A1 .*Confira `return 0` em E1 L1/);
    assert.doesNotMatch(markdown, /A2 .*Confira|Both are wrong|opaque/);
    assert.doesNotMatch(JSON.stringify(checks), /return 0/);
    const old = semanticReview(wire(intro, grouped), text, sample.map(verifyExcerpt), 9, 'Qual a tarifa?', {
        excerpts: sample,
        findings: [],
    });
    assert.doesNotMatch(old.markdown, /Confira `return 0`/);
    assert.deepEqual(
        semantic.coverage,
        old.semantic.coverage?.map((entry) => ({
            ...entry,
            units: [{ row: 1, status: 'ANSWER', refs: intro.refs, claims: [] }],
        })),
    );
    assert.deepEqual(old.semantic.counts, semantic.counts);
    assert.deepEqual(old.semantic.pending, semantic.pending);
    assert.deepEqual(
        old.semantic.claimChecks,
        checks.map((x) => {
            assert.ok(x.status === 'PENDING');
            return { row: x.row, claim: x.claim, status: x.status, reason: x.reason, refs: x.refs };
        }),
    );
});

test('v10 keeps unproven, ambiguous and mismatched groups fully withheld', () => {
    const group = { ...grounded, claims: ['A1', 'A2'] };
    const other = charge.replace('cliente', '*cliente*');
    const ambiguous = charge + '. ' + other + '.';
    for (const check of [
        verifyCurrent(group, charge + '. ' + charge + '.'),
        verifyCurrent(group, ambiguous),
        verifyCurrent(group, other + '. A tarifa varia.'),
        verifyCurrent(group, 'Outra frase. Mais uma. ' + charge + '.'),
        verifyCurrent({ ...group, claims: ['A1', 'A1'] }),
        verifyCurrent({ ...group, claims: ['A1', 'A2', 'A2'] }),
        verifyCurrent({ ...group, texto: 'Nada a mostrar.' }),
        verifyCurrent({ ...group, confronto: { ...comparison, git: { ...gitSide, caso: 'Outro caso' } } }),
        verifyCurrent({ ...group, confronto: { ...comparison, git: { ...gitSide, resultado: 'sempre' } } }),
        verifyCurrent({ ...group, confronto: { ...comparison, git: { ...gitSide, linha: 2 } } }),
        verifyCurrent(group, answer, 'return 0;', 'return 1;'),
        verifyCurrent({ ...group, texto: '`return\u202e 0`' }, answer, 'return\u202e 0;'),
    ]) {
        assert.equal(check.semantic.counts.erro, 0);
        assert.doesNotMatch(check.markdown, /Citação isolada|Nada a mostrar/);
        assert.ok(check.semantic.claimChecks!.every((x) => x.status === 'PENDING' && x.reason === 'GROUP' && !x.link));
    }
});

test('v10 does not choose between competing expressions in a group or quote another named claim', () => {
    const code = 'if (free) fee = 0; else fee = 10;';
    const check = (texto: string) =>
        verifyCurrent(
            {
                ...grounded,
                texto,
                claims: ['A1', 'A2'],
                confronto: { ...comparison, git: { ...gitSide, ancora: 'fee' } },
            },
            answer,
            code,
        );
    for (const text of [
        '`fee = 0` e `fee = 10`.',
        '`fee = 10` e `fee = 0`.',
        'Em A2, `fee = 10`.',
        'Em _A2_, `fee = 10`.',
        'Em __A2__, `fee = 10`.',
        'Em a**2**, `fee = 10`.',
        'Em A\u200b2, `fee = 10`.',
        'Para A2, `fee = 10`. Para A1, `fee = 0`.',
    ]) {
        const { semantic, markdown } = check(text);
        assert.doesNotMatch(markdown, /Citação isolada/);
        assert.ok(semantic.claimChecks!.every((x) => x.status === 'PENDING' && !x.link));
    }
    assert.match(check('Em A1, `fee = 0`. Outra vez, `fee = 0`.').markdown, /Confira `fee = 0` em E1 L1/);
});

function scopedReview(
    refs: string[],
    opts: {
        body?: string;
        items?: unknown[];
        version?: 10 | 11 | 12 | 13;
        answer?: string;
        findings?: Finding[];
        caller?: string;
        other?: Partial<Location>;
        tamper?: boolean;
    } = {},
) {
    const delivery = (repo: string, file: string, text: string, more: Partial<Location> = {}) => ({
        ...target(file),
        repository: repo,
        ...more,
        lines: [[1, text]] as [number, string][],
    });
    const excerpts = [
        delivery('store', 'Cart.ts', opts.caller ?? 'this.taxService.estimate(cart);'),
        delivery('ledger', 'old/TaxServiceImpl.ts', 'return rate * 2;', opts.other),
        delivery('store', 'new/TaxServiceImpl.ts', 'return rate * 2;'),
        delivery('ledger', 'Invoice.ts', 'taxService.estimate(total);'),
    ];
    const proofs = excerpts.map(verifyExcerpt);
    if (opts.tamper) excerpts[1]!.lines[0]![1] = 'do not forward this text';
    const base = { ...intro, texto: opts.body ?? 'Calcula a taxa.', refs };
    return semanticReview(
        wire(...(opts.items ?? [base])),
        opts.answer ?? charge,
        proofs,
        opts.version ?? 11,
        'Qual taxa?',
        {
            excerpts,
            findings: opts.findings ?? [],
        },
    );
}

test('scope rejects a foreign homonym before coverage even if the exact bytes match', () => {
    const { semantic, markdown } = scopedReview(['E1', 'E2']);
    assert.equal(semantic.complete, false);
    assert.equal(semantic.counts.resposta, 0);
    assert.equal(semantic.coverage?.[0]?.status, 'MISSING');
    assert.deepEqual(semantic.scopeChecks, [{ row: 1, ref: 'E2', reason: 'CALLER', witnesses: ['E1'] }]);
    assert.equal(semantic.rejections?.[0]?.code, 'EVIDENCE_SCOPE');
    assert.doesNotMatch(markdown, /Calcula a taxa|return rate/);
    assert.equal(scopedReview(['E1', 'E3']).semantic.complete, true);
    const legacy = scopedReview(['E1', 'E2'], { version: 10 });
    assert.equal(legacy.semantic.complete, true);
    assert(!('scopeChecks' in legacy.semantic));
});
test('scope keeps authorized cross-project comparisons and flags uncertainty without guessing', () => {
    const mixed = scopedReview(['E1', 'E2', 'E3', 'E4']);
    assert.equal(mixed.semantic.counts.resposta, 1);
    assert(mixed.semantic.scopeChecks?.every((x) => x.reason === 'UNRESOLVED'));
    for (const caller of [
        '// taxService.estimate(cart)',
        'log("taxService.estimate(cart)");',
        'notTaxService.estimate(cart)',
    ]) {
        const q = scopedReview(['E1', 'E2'], { caller });
        assert.equal(q.semantic.scopeChecks?.[0]?.reason, 'UNRESOLVED');
        assert.equal(q.semantic.counts.resposta, 1);
    }
});
test('scope checks a revision and exact path, retaining unrelated gaps and a supported paragraph', () => {
    const other = { repository: 'store', commit: 'c'.repeat(40) };
    assert.equal(scopedReview(['E1', 'E2'], { other }).semantic.scopeChecks?.[0]?.reason, 'CALLER');
    const f: Finding = {
        row: 1,
        first: 1,
        last: 1,
        status: 'LOCATED',
        reasons: [],
        target: { ...target('new/TaxServiceImpl.ts'), repository: 'store' },
    };
    const items = [
        { ...intro, claims: ['A1'], refs: ['E2'], texto: 'Foreign.' },
        { ...intro, refs: ['E1', 'E3'] },
        { tipo: 'nao_verificada', requisitos: ['R1'], texto: 'Dados pendentes.', refs: [] },
    ];
    const res = scopedReview([], { items, other: { repository: 'store' }, findings: [f] });
    assert.equal(res.semantic.counts.resposta, 1);
    assert.equal(res.semantic.coverage?.[0]?.status, 'PARTIAL');
    assert.match(res.markdown, /Dados pendentes/);
    assert.doesNotMatch(res.markdown, /Foreign/);
    assert.equal(res.semantic.scopeChecks?.[0]?.reason, 'CLAIM');
});
test('scope will not publish a changed source or use it as caller evidence', () => {
    const res = scopedReview(['E2'], { tamper: true });
    assert.equal(res.semantic.scopeChecks?.[0]?.reason, 'UNBOUND');
    assert.equal(res.semantic.counts.resposta, 0);
    assert.doesNotMatch(JSON.stringify(res), /do not forward/);
});
test('a located claim cannot overrule conflicting Git callers, and comparison is not an accusation', () => {
    const f: Finding = {
        row: 1,
        first: 1,
        last: 1,
        status: 'LOCATED',
        reasons: [],
        target: { ...target('old/TaxServiceImpl.ts'), repository: 'ledger' },
    };
    const r = scopedReview([], { items: [{ ...intro, claims: ['A1'], refs: ['E1', 'E2'] }], findings: [f] });
    assert.equal(r.semantic.scopeChecks?.[0]?.reason, 'CALLER');
    const both = scopedReview(['E1', 'E2', 'E3']);
    assert.equal(both.semantic.counts.resposta, 1);
    assert.equal(both.semantic.scopeChecks?.[0]?.reason, 'UNRESOLVED');
});
test('homonymous proof alone cannot establish a contradiction or be rescued by a second target', () => {
    const item = {
        ...grounded,
        refs: ['E2'],
        texto: 'A linha usa ' + String.fromCharCode(96) + 'return rate * 2' + String.fromCharCode(96) + '.',
        confronto: { ...comparison, git: { ...gitSide, ref: 'E2', ancora: 'rate' } },
    };
    const res = scopedReview([], { items: [item] });
    assert.equal(res.semantic.scopeChecks?.[0]?.reason, 'AMBIGUOUS_PROOF');
    assert.equal(res.semantic.counts.erro, 0);
    assert.equal(res.semantic.claimChecks?.length, 0);
    const mixed = scopedReview([], { items: [{ ...item, refs: ['E1', 'E2', 'E3'] }] });
    assert.equal(mixed.semantic.scopeChecks?.[0]?.reason, 'CALLER');
});
test('an HTTP client and a receiver sharing a basename are not necessarily the same flow', () => {
    const rows = [
        { ...target('router.ts'), lines: [[1, 'billing.add(order);']] },
        { ...target('Billing.ts'), lines: [[1, 'return save(order);']] },
        { ...target('Billing.ts'), repository: 'ui', lines: [[1, '.path("/orders")']] },
    ] as Parameters<typeof verifyExcerpt>[0][];
    const res = semanticReview(
        wire({ ...intro, refs: ['E1', 'E3'] }),
        charge,
        rows.map(verifyExcerpt),
        11,
        'Question?',
        { excerpts: rows, findings: [] },
    );
    assert.equal(res.semantic.counts.resposta, 1);
    assert.equal(res.semantic.scopeChecks?.[0]?.reason, 'UNRESOLVED');
});

const groupOf = (...afirmacoes: unknown[]) => ({ tipo: 'resposta', requisitos: ['R1'], afirmacoes });
const perUnit = (...items: unknown[]) => scopedReview([], { version: 12, items });
const cart = { texto: 'Taxa da compra.', refs: ['E1', 'E3'], claims: ['A1'] };
const invoice = { texto: 'Taxa da fatura.', refs: ['E4', 'E2'] };
const swapped = { texto: 'Origem trocada.', refs: ['E1', 'E2'] };

test('v12 a conflicting homonym withholds only its assertion, even when siblings could supply both callers', () => {
    const item = groupOf(cart, swapped, invoice);
    const { semantic, markdown } = perUnit(item);
    assert.equal(semantic.raw, wire(item));
    assert.equal(semantic.complete, false);
    assert.equal(semantic.counts.resposta, 2);
    assert.deepEqual(semantic.pending, [{ row: 1, part: 2, reason: 'EVIDENCE' }]);
    assert.deepEqual(semantic.scopeChecks, [{ row: 1, part: 2, ref: 'E2', reason: 'CALLER', witnesses: ['E1'] }]);
    assert.deepEqual(semantic.rejections, [{ row: 1, part: 2, code: 'EVIDENCE_SCOPE', mentioned: ['R1'] }]);
    const entry = semantic.coverage![0]!;
    assert.deepEqual(entry.resposta, [1]);
    assert.equal(entry.status, 'PARTIAL');
    assert.deepEqual(entry.units, [
        { row: 1, part: 1, status: 'ANSWER', refs: cart.refs, claims: cart.claims },
        { row: 1, part: 2, status: 'WITHHELD' },
        { row: 1, part: 3, status: 'ANSWER', refs: invoice.refs, claims: [] },
    ]);
    assert.match(markdown, /Taxa da compra/);
    assert.match(markdown, /Taxa da fatura/);
    assert.match(markdown, /Linha 1\.2/);
    assert.doesNotMatch(markdown, /Origem trocada/);
});

test('v12 never reassigns pooled evidence or lets a rejected answer close a question', () => {
    const flat = { ...intro, ...swapped };
    const { semantic } = perUnit(flat);
    assert.equal(semantic.counts.resposta, 0);
    assert.equal(semantic.coverage![0]!.status, 'MISSING');
    assert.equal(perUnit(groupOf(cart), flat).semantic.coverage![0]!.status, 'PARTIAL');
    assert.equal(perUnit({ tipo: 'contexto', requisitos: ['R1'] }, flat).semantic.coverage![0]!.status, 'CONFLICT');
    const gap = { tipo: 'nao_verificada', requisitos: ['R1'], texto: 'Falta a moeda.' };
    const info = perUnit(groupOf(cart, invoice), gap).semantic;
    assert.equal(info.complete, true);
    assert.equal(info.coverage![0]!.status, 'PARTIAL');
    assert.deepEqual(info.coverage![0]!.units?.at(-1), { row: 2, status: 'GAP', refs: [], claims: [] });
    assert.equal(perUnit(groupOf(cart, invoice)).semantic.coverage![0]!.status, 'ANSWERED');
    assert.equal(perUnit(groupOf(cart, invoice)).semantic.complete, true);
    const old = scopedReview([], { version: 11, items: [intro, flat] }).semantic;
    assert.equal(old.coverage![0]!.status, 'ANSWERED');
    assert.ok(!('units' in old.coverage![0]!));
    assert.equal(scopedReview([], { version: 11, items: [groupOf(cart)] }).semantic.counts.resposta, 0);
});

test('v12 untrusted units cannot inject a verdict, change the requirement or borrow an original passage', () => {
    for (const invalid of [
        null,
        [],
        3,
        { ...cart, refs: [] },
        { ...cart, refs: ['E404'] },
        { ...cart, claims: ['A99'] },
        { ...cart, claims: ['A1', 'A2'] },
        { ...cart, tipo: 'erro' },
        { ...cart, requisitos: ['R1'] },
        { ...cart, confronto: {} },
    ]) {
        const { semantic } = perUnit(groupOf(invalid, invoice));
        assert.equal(semantic.complete, false);
        assert.equal(semantic.counts.resposta, 1);
        assert.equal(semantic.counts.erro, 0);
        assert.equal(semantic.coverage![0]!.status, 'PARTIAL');
        assert.equal(semantic.rejections![0]!.part, 1);
    }
    for (const invalid of [
        groupOf(),
        groupOf(...Array(33).fill(cart)),
        { ...groupOf(cart), refs: ['E3'] },
        { ...groupOf(cart), requisitos: ['R1', 'R2'] },
        { ...intro, requisitos: ['R1', 'R1'] },
    ]) {
        assert.equal(perUnit(invalid).semantic.counts.resposta, 0);
    }
});

test('v13 verifies the origin of every linked passage independently and retains the v12 verdict on replay', () => {
    const answer = 'A taxa é calculada na compra.\nA taxa não é fixa.';
    function located(row: number, repository: string, path: string): Finding {
        return { row, status: 'LOCATED', first: 1, last: 1, reasons: [], target: { ...target(path), repository } };
    }
    const store = located(1, 'store', 'new/TaxServiceImpl.ts');
    const elsewhere = located(2, 'ledger', 'old/TaxServiceImpl.ts');
    const unit = { ...cart, claims: ['A1', 'A2'] };
    const run = (findings: Finding[], version: 12 | 13 = 13) =>
        scopedReview([], { version, answer, findings, items: [groupOf(unit, invoice)] });
    const ok = run([store, { ...store, row: 2 }]);
    assert.equal(ok.semantic.complete, true);
    assert.equal(ok.semantic.counts.resposta, 2);
    assert.deepEqual(ok.semantic.coverage![0]!.units?.[0], {
        row: 1,
        part: 1,
        refs: unit.refs,
        claims: unit.claims,
        status: 'ANSWER',
    });
    assert.equal(run([store]).semantic.complete, true);
    assert.equal(run([store], 12).semantic.rejections![0]!.code, 'AMBIGUOUS_UNIT');
    const conflict = run([store, elsewhere]);
    assert.deepEqual(conflict.semantic.scopeChecks, [
        { row: 1, part: 1, ref: 'E3', reason: 'CLAIM', witnesses: ['A2'] },
    ]);
    assert.equal(conflict.semantic.coverage![0]!.status, 'PARTIAL');
    assert.equal(conflict.semantic.counts.resposta, 1);
    assert.doesNotMatch(conflict.markdown, /Taxa da compra/);
    assert.match(conflict.markdown, /Taxa da fatura/);
});

test('v13 linked passages cannot supply a missing proof, change the caller or bypass bounds', () => {
    for (const [item, code] of [
        [{ ...cart, claims: ['A1', 'A99'] }, 'UNKNOWN_CLAIM'],
        [{ ...cart, claims: ['A1', 'A2'], refs: [] }, 'MISSING_EVIDENCE'],
        [{ ...swapped, claims: ['A1', 'A2'] }, 'EVIDENCE_SCOPE'],
        [{ ...cart, claims: Array(33).fill('A1') }, 'INVALID_LINKS'],
    ] as const) {
        const { semantic } = scopedReview([], { version: 13, answer: 'Checkout. Invoice.', items: [groupOf(item)] });
        assert.equal(semantic.complete, false);
        assert.equal(semantic.counts.resposta, 0);
        assert.equal(semantic.rejections![0]!.code, code);
    }
});
