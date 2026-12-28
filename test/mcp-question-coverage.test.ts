import assert from 'node:assert/strict';
import test from 'node:test';
import { sha256 } from '../src/shared/identity.ts';
import { identifyRequirements } from '../tools/mcp-claim-ids.ts';
import { reviewerProfile, reviewInput } from '../tools/mcp-code-review.ts';
import { verifyExcerpt, type Excerpt } from '../tools/mcp-repository-evidence.ts';
import { semanticReview, semanticVersion } from '../tools/mcp-semantic-review.ts';

const excerpt: Excerpt = { repository: 'sample', commit: 'a'.repeat(40), path: 'rates.ts', lines: [[8, 'return 0']] };
const proofs = [verifyExcerpt(excerpt)];
const question = 'Qual é a taxa? E o prazo?\r\nResuma.';
const answer = 'É cobrada uma taxa.';
const response = { tipo: 'resposta', texto: 'A taxa é zero.', requisitos: ['R1'], refs: ['E1'] };
const gap = { tipo: 'nao_verificada', texto: 'Falta a política de prazos.', requisitos: ['R2'], refs: [] };
const context = { tipo: 'contexto', requisitos: ['R3'] };
const error = { tipo: 'erro', claims: ['A1'], texto: 'A função devolve zero.', refs: ['E1'] };
const run = (...items: unknown[]) =>
    semanticReview(items.map((i) => JSON.stringify(i)).join('\n'), answer, proofs, semanticVersion, question);

test('question IDs preserve sanitized text, repeated requests, headings and fenced examples', () => {
    const input = reviewInput(
        '# ⚖ Qual é a taxa? Taxa? Taxa?\r\n~~~ts\r\nf()\r\n~~~\r\nAuthorization: Bearer sample-token-abc',
        answer,
        [],
        [excerpt],
        0,
    );
    const received = JSON.parse(input.prompt);
    assert.doesNotMatch(input.prompt, /sample-token-abc/);
    assert.equal(received.question.map((p: { text: string }) => p.text).join(''), input.question);
    const { passages, index } = identifyRequirements(input.question);
    assert.deepEqual(received.question, passages);
    assert.deepEqual(
        [...index.values()].slice(0, 3).map(({ id, start, end }) => [id, input.question.slice(start, end)]),
        [
            ['R1', '# ⚖ Qual é a taxa?'],
            ['R2', 'Taxa?'],
            ['R3', 'Taxa?'],
        ],
    );
    assert.equal(passages.find((p) => p.text.includes('f()'))?.id, undefined);
    assert.equal(received.answer[0].id, 'A1');
    assert.equal(received.repositories[0].blocks[0].id, 'E1');
    assert.throws(() => reviewInput('~~~\nf()\n~~~', answer, [], [excerpt], 0), /MISSING_EVIDENCE/);
    assert.throws(() => reviewInput('Why? '.repeat(4000), answer, [], [excerpt], 0), /REVIEW_INPUT_LIMIT/);
});

test('v5 traces accepted rows and explicit gaps to the question and uses the v3 error format', () => {
    const { semantic, markdown } = run(response, gap, context, error);
    assert.equal(semantic.version, 5);
    assert.equal(semantic.questionSha256, sha256(question));
    assert.equal(semantic.complete, true);
    assert.equal(semantic.counts.erro, 1);
    assert.deepEqual(
        semantic.coverage?.map((c) => [c.status, c.resposta, c.nao_verificada, c.contexto]),
        [
            ['ANSWERED', [1], [], []],
            ['GAP', [], [2], []],
            ['CONTEXT', [], [], [3]],
        ],
    );
    assert.match(markdown, /A taxa é zero\. \*\*\[R1\]\*\*/);
    assert.match(markdown, /Somente lacuna — R2/);
    assert.ok(markdown.includes('    R2  E o prazo?'));
    assert.match(reviewerProfile().prompt, /"requisitos"/);
    assert.doesNotMatch(reviewerProfile().prompt, /"condicao"|"contradicao"/);
    assert.deepEqual(run(response, gap, context, { ...error, condicao: 'x', contradicao: 'y' }).semantic.pending, [
        { row: 4, reason: 'FORMAT' },
    ]);
});

test('several rows may address parts of the same passage, and gaps are never counted as answers', () => {
    const { semantic } = run(response, { ...response, requisitos: ['R2', 'R1', 'R1'] }, gap, context);
    assert.deepEqual(
        semantic.coverage?.map((c) => [c.status, c.resposta]),
        [
            ['ANSWERED', [1, 2]],
            ['PARTIAL', [2]],
            ['CONTEXT', []],
        ],
    );
    assert.equal(run({ ...gap, requisitos: ['R1', 'R2'] }, context).semantic.complete, false);
    assert.equal(run({ ...context, requisitos: ['R1', 'R2', 'R3'] }).semantic.complete, false);
});

test('missing, conflicting or invalid IDs never create a complete review', () => {
    for (const id of ['E1', 'A1', 'R0', 'R4', 'r2', 'R02', 'R1-R2', ' R2', '__proto__']) {
        const { semantic, markdown } = run(response, { ...gap, requisitos: ['R2', id] }, context);
        assert.deepEqual(semantic.pending, [
            { row: 2, reason: 'REQUIREMENT' },
            { requirement: 'R2', reason: 'COVERAGE' },
        ]);
        assert.equal(semantic.complete, false);
        assert.doesNotMatch(markdown, /Falta a política/);
    }
    assert.deepEqual(run(response, gap, { ...context, requisitos: ['R2', 'R3'] }).semantic.pending, [
        { requirement: 'R2', reason: 'COVERAGE' },
    ]);
    assert.deepEqual(run(response, gap, { ...context, requisitos: ['R3', 'R8'] }).semantic.pending, [
        { row: 3, reason: 'REQUIREMENT' },
        { requirement: 'R3', reason: 'COVERAGE' },
    ]);
    assert.deepEqual(run({ ...response, requisitos: undefined }, gap, context).semantic.pending, [
        { row: 1, reason: 'REQUIREMENT' },
        { requirement: 'R1', reason: 'COVERAGE' },
    ]);
});

test('a rejected paragraph, correction or extra detail cannot silently answer a requirement', () => {
    const { semantic, markdown } = run({ ...response, refs: ['E2'] }, gap, context, error, {
        ...error,
        tipo: 'complemento',
        requisitos: ['R1'],
    });
    assert.deepEqual(semantic.pending, [
        { row: 1, reason: 'EVIDENCE' },
        { row: 5, reason: 'REQUIREMENT' },
        { requirement: 'R1', reason: 'COVERAGE' },
    ]);
    assert.equal(semantic.counts.resposta, 0);
    assert.match(markdown, /Sem vínculo — R1/);
    assert.match(markdown, /Conferência pendente/);
    assert.doesNotMatch(markdown, /A taxa é zero/);
});
