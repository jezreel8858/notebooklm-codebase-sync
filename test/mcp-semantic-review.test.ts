import assert from 'node:assert/strict';
import test from 'node:test';
import { semanticReview } from '../tools/mcp-semantic-review.ts';
import { reviewerProfile, restrictedSession } from '../tools/mcp-code-review.ts';
import { sha256 } from '../src/shared/identity.ts';

const proof = { repository: 'sample', commit: 'a'.repeat(40), path: 'lib/Rate.ts', lines: [7, 8, 10], sha256: 'x' };
const answer = 'A taxa é `fixa` por item.\nO prazo não foi verificado.';
const intro = { tipo: 'resposta', texto: 'Rate.calculate aplica a taxa por pacote.', refs: ['aaaaaaa:Rate.ts:7-8'] };
const correction = { ...intro, tipo: 'erro', original: 'A taxa é fixa por item.' };
const serialize = (...items: unknown[]) => items.map((x) => JSON.stringify(x)).join('\n');

test('the MAI profile and the renderer distinguish corrections, additions and missing proof', () => {
    const agent = reviewerProfile();
    const raw = serialize(
        intro,
        correction,
        { tipo: 'complemento', texto: 'Pacotes vazios são isentos.', refs: ['aaaaaaa:Rate.ts:10'] },
        {
            tipo: 'nao_verificada',
            original: 'O prazo não foi verificado.',
            texto: 'Falta a política vigente.',
            refs: [],
        },
    );
    const { markdown, semantic } = semanticReview(raw, answer, [proof]);
    assert.equal(semantic.complete, true);
    assert.deepEqual(semantic.counts, { resposta: 1, erro: 1, complemento: 1, nao_verificada: 1 });
    for (const label of Object.keys(semantic.counts)) assert.ok(agent.prompt.includes(label));
    assert.equal(restrictedSession('empty', agent).agents?.definitions?.[0]?.prompt, agent.prompt);
    assert.match(markdown, /## Erros\n\n> A taxa é fixa por item\./);
    assert.match(markdown, /sample@aaaaaaaa lib\/Rate.ts L7–L8/);
    assert.match(markdown, /## Informações complementares\n\nPacotes/);
    assert.match(markdown, /## Afirmações não verificadas e lacunas\n\n> O prazo não/);
    assert.doesNotMatch(markdown, /alucinações/i);
    assert.equal(semantic.rawSha256, sha256(raw));
});

test('a fabricated quote, dropped negation or missing quote cannot become an error', () => {
    const raw = serialize(
        intro,
        ...[undefined, 'O prazo foi verificado.', 'A taxa é variável.'].map((original) => ({
            ...correction,
            original,
            texto: 'Correção inventada.',
        })),
    );
    const { markdown, semantic } = semanticReview(raw, answer, [proof]);
    assert.equal(semantic.complete, false);
    assert.equal(semantic.counts.erro, 0);
    assert.deepEqual(
        semantic.pending.map((x) => x.reason),
        ['QUOTE', 'QUOTE', 'QUOTE'],
    );
    assert.doesNotMatch(markdown, /inventada/);
    assert.match(markdown, /Conferência pendente/);
});

test('unknown commits, graph-only hits, unsupported additions, omitted and reversed ranges are withheld', () => {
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
            refs: [intro.refs[0], ref],
        })),
        { ...intro, tipo: 'complemento', refs: [] },
    );
    const { semantic } = semanticReview(raw, answer, [proof]);
    assert.equal(semantic.pending.length, 7);
    assert.ok(semantic.pending.every((x) => x.reason === 'EVIDENCE'));
    assert.equal(semantic.counts.erro, 0);
    assert.equal(semantic.counts.complemento, 0);
});

test('homonyms require an unambiguous path and only the supplied Git rows can bridge an interval', () => {
    const other = { ...proof, path: 'server/Rate.ts' };
    const extra = { ...proof, lines: [9] };
    const raw = serialize(intro, { ...correction, refs: ['aaaaaaa:lib/Rate.ts:8-10'] });
    const { semantic, markdown } = semanticReview(raw, answer, [proof, other, extra]);
    assert.deepEqual(semantic.pending, [{ row: 1, reason: 'EVIDENCE' }]);
    assert.match(markdown, /lib\/Rate.ts L8–L10/);
    assert.equal(
        semanticReview(serialize(intro), answer, [proof, { ...proof, repository: 'fork' }]).semantic.counts.resposta,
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
        intro,
        { ...intro, refs, texto: 'Conclusão a conferir.' },
        { ...correction, refs, texto: 'Acusação sem prova.' },
        { ...intro, refs: ['aaaaaaa:Rate.ts:7-11'], texto: 'Extremo não recebido.' },
    );
    const { markdown, semantic } = semanticReview(raw, answer, [proof]);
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
