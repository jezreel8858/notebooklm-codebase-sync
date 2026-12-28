import assert from 'node:assert/strict';
import test from 'node:test';
import { semanticReview } from '../tools/mcp-semantic-review.ts';
import { reviewerProfile, restrictedSession } from '../tools/mcp-code-review.ts';
import { evidenceIndex, identifiedExcerpts } from '../tools/mcp-evidence-ids.ts';
import { verifyExcerpt, type Excerpt } from '../tools/mcp-repository-evidence.ts';
import { sha256 } from '../src/shared/identity.ts';

const proof = { repository: 'sample', commit: 'a'.repeat(40), path: 'lib/Rate.ts', lines: [7, 8, 10], sha256: 'x' };
const answer = 'A taxa é `fixa` por item.\nO prazo não foi verificado.';
const intro = { tipo: 'resposta', texto: 'Rate.calculate aplica a taxa por pacote.', refs: ['E1'] };
const correction = { ...intro, tipo: 'erro', original: 'A taxa é fixa por item.' };
const objection = {
    ...intro,
    tipo: 'erro',
    claims: ['A1'],
    condicao: 'Um pacote com dois itens sujeitos à taxa.',
    contradicao: 'A cobrança por item exigiria duas taxas. O cálculo aplica uma só ao pacote.',
};
const serialize = (...items: unknown[]) => items.map((x) => JSON.stringify(x)).join('\n');

test('the MAI profile and the renderer distinguish corrections, additions and missing proof', () => {
    const agent = reviewerProfile();
    const raw = serialize(
        intro,
        objection,
        { tipo: 'complemento', texto: 'Pacotes vazios são isentos.', refs: ['E2'] },
        {
            tipo: 'nao_verificada',
            claims: ['A2'],
            texto: 'Falta a política vigente.',
            refs: [],
        },
    );
    const { markdown, semantic } = semanticReview(raw, answer, [proof]);
    assert.equal(semantic.complete, true);
    assert.deepEqual(semantic.counts, { resposta: 1, erro: 1, complemento: 1, nao_verificada: 1 });
    for (const label of Object.keys(semantic.counts)) assert.ok(agent.prompt.includes(label));
    assert.equal(restrictedSession('empty', agent).agents?.definitions?.[0]?.prompt, agent.prompt);
    assert.match(markdown, /## Erros\n\n> \*\*A1 · linha 1\*\* — A taxa é `fixa` por item\./);
    assert.match(markdown, /sample@aaaaaaaa lib\/Rate.ts L7–L8/);
    assert.match(markdown, /E2 · sample@aaaaaaaa lib\/Rate.ts L10/);
    assert.equal(semantic.version, 4);
    for (const field of ['condicao', 'contradicao']) assert.ok(agent.prompt.includes('"' + field + '"'));
    assert.ok(markdown.includes('**Condição** — ' + objection.condicao));
    assert.ok(markdown.includes('**Contradição** — ' + objection.contradicao));
    assert.ok(markdown.includes('**Correção** — ' + objection.texto));
    assert.equal(semantic.claims?.length, 2);
    assert.equal(semantic.evidence?.length, 2);
    assert.match(markdown, /## Informações complementares\n\nPacotes/);
    assert.match(markdown, /## Afirmações não verificadas e lacunas\n\n> \*\*A2 · linha 2\*\* — O prazo não/);
    assert.doesNotMatch(markdown, /alucinações/i);
    assert.equal(semantic.rawSha256, sha256(raw));
});

test('v4 withholds objections without a distinct common condition, conflict and correction', () => {
    const incomplete = [
        { condicao: undefined },
        { contradicao: undefined },
        { contradicao: '  \n ' },
        { condicao: '' },
        { contradicao: objection.condicao },
        { contradicao: '`Rate.calculate`  aplica a taxa por pacote.' },
        { condicao: objection.texto },
    ];
    const raw = serialize(intro, ...incomplete.map((fields) => ({ ...objection, ...fields })));
    const { semantic, markdown } = semanticReview(raw, answer, [proof]);
    assert.equal(semantic.raw, raw);
    assert.equal(semantic.complete, false);
    assert.deepEqual(semantic.counts, { resposta: 1, erro: 0, complemento: 0, nao_verificada: 0 });
    assert.deepEqual(
        semantic.pending,
        incomplete.map((_, i) => ({ row: i + 2, reason: 'CONTRADICTION' })),
    );
    assert.doesNotMatch(markdown, /A1 ·|duas taxas|\*\*Correção/);
});

test('v4 requires both ID types and reserves the contradiction fields for errors', () => {
    const raw = serialize(
        intro,
        { ...objection, claims: [] },
        { ...objection, refs: [] },
        { ...objection, texto: ' ' },
        { ...objection, contradicao: 1 },
        { ...intro, condicao: 'X' },
        { ...objection, tipo: 'complemento' },
        { ...objection, tipo: 'nao_verificada' },
    );
    const { semantic } = semanticReview(raw, answer, [proof]);
    assert.deepEqual(
        semantic.pending.map((x) => x.reason),
        ['QUOTE', 'EVIDENCE', 'FORMAT', 'FORMAT', 'FORMAT', 'FORMAT', 'FORMAT'],
    );
    assert.deepEqual(semantic.counts, { resposta: 1, erro: 0, complemento: 0, nao_verificada: 0 });
});

test('replay preserves v3 errors without applying the v4 rule or accepting a v4 extension', () => {
    const raw = serialize(intro, { ...intro, tipo: 'erro', claims: ['A1'] });
    const old = semanticReview(raw, answer, [proof], 3);
    assert.equal(old.semantic.complete, true);
    assert.equal(old.semantic.counts.erro, 1);
    assert.doesNotMatch(old.markdown, /Contradição/);
    assert.equal(semanticReview(raw, answer, [proof]).semantic.counts.erro, 0);
    assert.deepEqual(semanticReview(serialize(objection), answer, [proof], 3).semantic.pending, [
        { row: 1, reason: 'FORMAT' },
    ]);
});

test('legacy v2 rejects a fabricated quote, dropped negation or missing quote', () => {
    const raw = serialize(
        intro,
        ...[undefined, 'O prazo foi verificado.', 'A taxa é variável.'].map((original) => ({
            ...correction,
            original,
            texto: 'Correção inventada.',
        })),
    );
    const { markdown, semantic } = semanticReview(raw, answer, [proof], 2);
    assert.equal(semantic.complete, false);
    assert.equal(semantic.counts.erro, 0);
    assert.deepEqual(
        semantic.pending.map((x) => x.reason),
        ['QUOTE', 'QUOTE', 'QUOTE'],
    );
    assert.doesNotMatch(markdown, /inventada/);
    assert.match(markdown, /Conferência pendente/);
});

test('IDs must be issued in this review, even with a real coordinate or another valid ID alongside', () => {
    const bad = ['E3', 'E01', 'e1', 'E1-E2', ' E2', 'E1:7', 'aaaaaaa:Rate.ts:7-8', '__proto__'];
    const items = bad.map((ref) => ({ ...intro, tipo: 'erro', claims: ['A1'], refs: ['E1', ref] }));
    const { semantic, markdown } = semanticReview(serialize(...items), answer + ' E3', [proof]);
    assert.equal(semantic.pending.length, bad.length);
    assert.ok(semantic.pending.every((x) => x.reason === 'EVIDENCE'));
    assert.doesNotMatch(markdown, /Rate.calculate/);
    assert.equal(semanticReview(serialize(intro), answer, []).semantic.complete, false);
});

test('delivery and replay split on omissions, cap spans and identify homonyms and duplicate Git blocks', () => {
    const first: Excerpt = {
        ...proof,
        lines: [
            [7, 'one'],
            [8, 'two'],
            [10, 'three'],
        ],
    };
    const more: Excerpt[] = [
        { ...first, path: 'app/Rate.ts' },
        { ...first, repository: 'fork' },
        { ...first, commit: 'b'.repeat(40) },
        first,
        { ...first, lines: Array.from({ length: 13 }, (_, i) => [11 + i, 'row']) },
    ];
    const [initial] = identifiedExcerpts([first]);
    assert.deepEqual(initial?.blocks, [
        { id: 'E1', lines: first.lines.slice(0, 2) },
        { id: 'E2', lines: first.lines.slice(2) },
    ]);
    const delivery = identifiedExcerpts(more, [verifyExcerpt(first)]);
    assert.deepEqual(
        delivery.map((x) => x.blocks.map((b) => b.id)),
        [
            ['E3', 'E4'],
            ['E5', 'E6'],
            ['E7', 'E8'],
            ['E1', 'E2'],
            ['E9', 'E10'],
        ],
    );
    const proofs = [first, ...more].map(verifyExcerpt);
    const refs = ['E2', 'E3', 'E5', 'E7', 'E9', 'E10', 'E2'];
    const { semantic, markdown } = semanticReview(serialize({ ...intro, refs }), answer, proofs);
    assert.deepEqual(semantic.evidence, [...evidenceIndex(proofs).byId.values()]);
    assert.equal(semantic.complete, true);
    assert.equal(markdown.match(/E2 ·/g)?.length, 1);
    assert.match(markdown, /E3 · sample@aaaaaaaa app\/Rate.ts L7–L8/);
    assert.match(markdown, /E5 · fork@aaaaaaaa lib\/Rate.ts L7–L8/);
    assert.match(markdown, /E7 · sample@bbbbbbbb lib\/Rate.ts L7–L8/);
    assert.match(markdown, /E9 · sample@aaaaaaaa lib\/Rate.ts L11–L22/);
    assert.match(markdown, /E10 · sample@aaaaaaaa lib\/Rate.ts L23/);
    assert.doesNotMatch(JSON.stringify(semantic.evidence), /three|one|two|row/);
});

test('legacy replay with unknown commits, graph-only hits, unsupported additions and omitted ranges', () => {
    const raw = serialize(
        ...[
            'bbbbbbb:Rate.ts:7',
            'aaaaaaa:Rate.ts:11',
            'aaaaaaa:Rate.ts:8-10',
            'aaaaaaa:Rate.ts:8-7',
            'aaaaaaa:Else.ts:7',
            'aaaaaaa:Rate.ts:1-9999999',
        ].map((ref) => ({
            ...correction,
            refs: ['aaaaaaa:Rate.ts:7-8', ref],
        })),
        { ...intro, tipo: 'complemento', refs: [] },
    );
    const { semantic } = semanticReview(raw, answer, [proof], 1);
    assert.equal(semantic.pending.length, 7);
    assert.ok(semantic.pending.every((x) => x.reason === 'EVIDENCE'));
    assert.equal(semantic.counts.erro, 0);
    assert.equal(semantic.counts.complemento, 0);
});

test('homonyms require an unambiguous path and only the supplied Git rows can bridge an interval', () => {
    const other = { ...proof, path: 'server/Rate.ts' };
    const extra = { ...proof, lines: [9] };
    const legacy = { ...intro, refs: ['aaaaaaa:Rate.ts:7-8'] };
    const raw = serialize(legacy, { ...correction, refs: ['aaaaaaa:lib/Rate.ts:8-10'] });
    const { semantic, markdown } = semanticReview(raw, answer, [proof, other, extra], 1);
    assert.deepEqual(semantic.pending, [{ row: 1, reason: 'EVIDENCE' }]);
    assert.match(markdown, /lib\/Rate.ts L8–L10/);
    assert.equal(
        semanticReview(serialize(legacy), answer, [proof, { ...proof, repository: 'fork' }], 1).semantic.counts
            .resposta,
        0,
    );
});

test('invalid output is preserved for inspection without presenting it as a verified paragraph', () => {
    const raw = '## Erros\n' + serialize({ ...intro, tipo: 'unknown' }) + '\nnot-json';
    const { semantic, markdown } = semanticReview(raw, answer, [proof]);
    assert.equal(semantic.raw, raw);
    assert.equal(semantic.pending.length, 3);
    assert.equal(semantic.complete, false);
    assert.doesNotMatch(markdown, /unknown|not-json/);
    assert.match(markdown, /Sem conclusão verificável/);
    assert.equal(semanticReview('', answer, [proof]).semantic.complete, false);
});

test('a gap is explicit and only the visible spans of a pending paragraph are shown', () => {
    const refs = ['aaaaaaa:Rate.ts:7-10'];
    const raw = serialize(
        { ...intro, refs: ['aaaaaaa:Rate.ts:7-8'] },
        { ...intro, refs, texto: 'Conclusão a conferir.' },
        { ...correction, refs, texto: 'Acusação sem prova.' },
        { ...intro, refs: ['aaaaaaa:Rate.ts:7-11'], texto: 'Extremo não recebido.' },
    );
    const { markdown, semantic } = semanticReview(raw, answer, [proof], 1);
    const [accepted, pending] = markdown.split('## Conferência pendente');
    assert.equal(semantic.complete, false);
    assert.equal(semantic.counts.resposta, 1);
    assert.equal(semantic.counts.erro, 0);
    assert.equal(semantic.partialParagraphs, 1);
    assert.equal(semantic.pending.length, 3);
    assert.doesNotMatch(accepted!, /Conclusão a conferir/);
    assert.match(pending!, /Conclusão a conferir/);
    assert.match(pending!, /Rate.ts L7–L8, L10/);
    assert.doesNotMatch(markdown, /L9|L7–L10|Acusação sem prova|Extremo não recebido/);
});
