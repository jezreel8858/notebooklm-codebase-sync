import assert from 'node:assert/strict';
import test from 'node:test';
import { sha256 } from '../src/shared/identity.ts';
import { identifyClaims } from '../tools/mcp-claim-ids.ts';
import { reviewInput } from '../tools/mcp-code-review.ts';
import { verifyExcerpt, type Excerpt } from '../tools/mcp-repository-evidence.ts';
import { semanticReview } from '../tools/mcp-semantic-review.ts';

const excerpt: Excerpt = {
    repository: 'example',
    commit: 'b'.repeat(40),
    path: 'lib/rate.ts',
    lines: [[9, 'return rate;']],
};
const proofs = [verifyExcerpt(excerpt)];
const error = {
    tipo: 'erro',
    texto: 'Revisar a taxa.',
    refs: ['E1'],
    claims: ['A1'],
    condicao: 'Entrada com taxa zero.',
    contradicao: 'O retorno preserva zero, valor que a afirmação exclui.',
};
const intro = { tipo: 'resposta', texto: 'Uma taxa.', refs: ['E1'] };
const output = (...objects: unknown[]) => objects.map((x) => JSON.stringify(x)).join('\n');

test('IDs are occurrence-based and reversible across lists, code, tables, blank lines and UTF-16', () => {
    const original = [
        '## Contexto',
        '',
        '1. Não cobra. 💳 Cobra 1.25 se aprovado.',
        '  Não cobra.  ',
        'Usa `a. b` e `[1, 2]`. Fim.',
        '| A. B | 3.4 |',
        '|---|---|',
        '```js',
        'send("A. B");',
        '```',
        '---',
        'Fim.',
    ].join('\r\n');
    const { passages, index } = identifyClaims(original);
    assert.deepEqual(identifyClaims(original), { passages, index });
    assert.equal(passages.map((p) => p.text).join(''), original);
    assert.deepEqual(
        [...index.values()].map((c) => [c.id, c.row, original.slice(c.start, c.end)]),
        [
            ['A1', 3, '1. Não cobra.'],
            ['A2', 3, '💳 Cobra 1.25 se aprovado.'],
            ['A3', 4, 'Não cobra.'],
            ['A4', 5, 'Usa `a. b` e `[1, 2]`.'],
            ['A5', 5, 'Fim.'],
            ['A6', 6, '| A. B | 3.4 |'],
            ['A7', 9, 'send("A. B");'],
            ['A8', 12, 'Fim.'],
        ],
    );
});

test('the model and local reviewer use only the same sanitized answer with the input byte limit intact', () => {
    const { prompt, answer } = reviewInput('Q', 'Authorization: Bearer sample-token-abc\nSem taxa.', [], [excerpt], 0);
    const input = JSON.parse(prompt);
    assert.doesNotMatch(prompt, /sample-token-abc/);
    assert.equal(input.answer.map((p: { text: string }) => p.text).join(''), answer);
    assert.equal(input.answer[1].id, 'A2');
    const { markdown, semantic } = semanticReview(output(intro, error), answer, proofs, 4);
    assert.equal(semantic.answerSha256, sha256(answer));
    assert.equal(semantic.complete, true);
    assert.doesNotMatch(markdown, /sample-token-abc/);
    assert.doesNotMatch(JSON.stringify(semantic.claims), /Authorization|taxa/);
    assert.throws(() => reviewInput('Q', 'A. '.repeat(5000), [], [excerpt], 0), /REVIEW_INPUT_LIMIT/);
});

test('resolve literal passages in order without stitching quotes, replacing negations or repeating an ID', () => {
    const answer = 'Não é zero.\nTalvez.\nSó se `x > 2`.';
    const { semantic, markdown } = semanticReview(
        output(
            intro,
            { ...error, claims: ['A3', 'A1', 'A3'] },
            { tipo: 'nao_verificada', texto: 'Falta contexto.', refs: [] },
        ),
        answer,
        proofs,
        4,
    );
    assert.equal(semantic.complete, true);
    assert.equal(semantic.counts.erro, 1);
    assert.match(markdown, /A1 · linha 1\*\* — Não é zero\.\n\n> \*\*A3 · linha 3\*\* — Só se `x > 2`\./);
    assert.equal(markdown.match(/A3 ·/g)?.length, 1);
    assert.doesNotMatch(markdown, /Talvez/);
    assert.match(markdown, /E1 · example@bbbbbbbb lib\/rate.ts L9/);
});

test('a grouped qualification can cite more than eight valid passages without weakening ID checks', () => {
    const claims = Array.from({ length: 10 }, (_, i) => 'A' + (i + 1));
    const source = claims.map((_, i) => 'Condition ' + i).join('\n');
    const item = { tipo: 'nao_verificada', texto: 'Missing data.', refs: [], claims };
    const result = semanticReview(output(intro, item), source, proofs, 4);
    assert.equal(result.semantic.complete, true);
    assert.equal(result.markdown.match(/^> /gm)?.length, 10);
    const invalid = semanticReview(output(intro, { ...item, claims: [...claims, 'A11'] }), source, proofs, 4);
    assert.deepEqual(invalid.semantic.pending, [{ row: 2, reason: 'QUOTE' }]);
    assert.doesNotMatch(invalid.markdown, /Missing data/);
});

test('never grant claims from embedded text, old quotes, graph hits, Git IDs or another review', () => {
    const answer = 'Texto contendo A2 e E1.';
    const wrong = [undefined, [], ['A2'], ['A1', 'A2'], ['E1'], ['a1'], ['A01'], ['A1-A2'], [' A1'], ['__proto__']];
    const raw = output(
        intro,
        ...wrong.map((claims) => ({ ...error, claims })),
        { ...error, original: answer },
        { ...error, refs: ['A1'] },
        { tipo: 'nao_verificada', texto: 'Incerto.', refs: [], claims: ['A8'] },
    );
    const { semantic, markdown } = semanticReview(raw, answer, proofs, 4);
    assert.equal(semantic.complete, false);
    assert.equal(semantic.counts.erro, 0);
    assert.deepEqual(
        semantic.pending.map((p) => p.reason),
        [...wrong.map(() => 'QUOTE'), 'FORMAT', 'EVIDENCE', 'QUOTE'],
    );
    assert.doesNotMatch(markdown, /Revisar|Incerto/);
    const legacy = semanticReview(output(intro, { ...intro, tipo: 'erro', original: answer }), answer, proofs, 2);
    assert.equal(legacy.semantic.complete, true);
    assert(!('claims' in legacy.semantic));
});
