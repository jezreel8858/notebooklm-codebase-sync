import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { repositoryEvidence, verifyExcerpt } from '../tools/mcp-repository-evidence.ts';
import { semanticReview, semanticVersion } from '../tools/mcp-semantic-review.ts';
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
    return { select, reads };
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
