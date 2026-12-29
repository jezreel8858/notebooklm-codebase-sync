import { z } from 'zod';
import type { Finding } from './mcp-citations.ts';
import type { identifyClaims } from './mcp-claim-ids.ts';
import { evidenceIndex } from './mcp-evidence-ids.ts';
import { verifyExcerpt, type Excerpt } from './mcp-repository-evidence.ts';

type Proof = ReturnType<typeof verifyExcerpt>;
type Claims = ReturnType<typeof identifyClaims>['index'];
type Block = ReturnType<typeof evidenceIndex>['groups'][number][number];
export type ReviewMaterial = { excerpts: Excerpt[]; findings: Finding[] };

const field = z
    .string()
    .trim()
    .min(1)
    .max(300)
    .regex(/\p{L}|\d/u);
const side = z.strictObject({
    caso: field,
    observador: field,
    efeito: field,
    resultado: z.enum(['sempre', 'nunca', 'pode_ocorrer', 'pode_falhar', 'incerto']),
});
export const comparison = z.strictObject({
    trecho: field,
    alegacao: side,
    git: side.extend({
        ref: z.string().max(32),
        linha: z.number().int().positive(),
        ancora: z
            .string()
            .max(128)
            .regex(/^[\p{L}\p{N}_$]+$/u),
    }),
});
type Comparison = z.infer<typeof comparison>;
type Outcome = Comparison['git']['resultado'];

// A possibility disproves a prohibition, but does not establish a guarantee.
const excluded: Record<Outcome, Outcome[]> = {
    sempre: ['nunca', 'pode_falhar'],
    nunca: ['sempre', 'pode_ocorrer'],
    pode_ocorrer: ['nunca'],
    pode_falhar: ['sempre'],
    incerto: [],
};

const reasons = {
    GROUP: 'separe as passagens antes de atribuir o erro',
    NO_COMPARISON: 'falta o confronto individual',
    SPAN: 'trecho ausente, ambíguo ou cortado dentro de uma palavra',
    CASE: 'condições diferentes',
    OBSERVER: 'observadores diferentes',
    EFFECT: 'efeitos diferentes',
    UNKNOWN: 'resultado incerto',
    COMPATIBLE: 'os resultados podem coexistir',
    ANCHOR: 'âncora ausente da linha Git citada e verificada',
};
type Reason = keyof typeof reasons;
type Check = { row: number; claim: string; refs: string[] } & (
    | { status: 'PENDING'; reason: Reason }
    | { status: 'CONTRADICTION'; start: number; end: number; ref: string; line: number }
);

// The receipt contains hashes and coordinates only. Never infer code from a
// matching path, a repository outside this review or an unverified excerpt.
function bind(proofs: Proof[], excerpts: Excerpt[]) {
    const lines = new Map<string, Map<number, string>>();
    const { groups, byId } = evidenceIndex(proofs);
    for (const [i, proof] of proofs.entries()) {
        const source = excerpts[i];
        if (
            !source ||
            source.repository !== proof.repository ||
            source.commit !== proof.commit ||
            source.path !== proof.path ||
            verifyExcerpt(source).sha256 !== proof.sha256 ||
            proof.lines.length !== source.lines.length ||
            proof.lines.some((n, j) => source.lines[j]![0] !== n)
        )
            continue;
        let offset = 0;
        for (const block of groups[i]!) {
            const end = offset + block.last - block.first + 1;
            lines.set(block.id, new Map(source.lines.slice(offset, end)));
            offset = end;
        }
    }
    return { lines, byId };
}

function mismatch({ alegacao: claim, git }: Comparison): Reason | undefined {
    if (claim.caso !== git.caso) return 'CASE';
    if (claim.observador !== git.observador) return 'OBSERVER';
    if (claim.efeito !== git.efeito) return 'EFFECT';
    if (claim.resultado === 'incerto' || git.resultado === 'incerto') return 'UNKNOWN';
    if (!excluded[claim.resultado].includes(git.resultado)) return 'COMPATIBLE';
    return undefined;
}

// A location warning is independent of a behavioral verdict. Offer only
// literal qualified names in this same passage, file and revision.
function locations(answer: string, claims: Claims, findings: Finding[], bound: ReturnType<typeof bind>) {
    const hints: { claim: string; first: number; last: number; matches: { ref: string; line: number }[] }[] = [];
    const same = (block: Block, target: NonNullable<Finding['target']>) =>
        block.path === target.path && block.repository === target.repository && block.commit === target.commit;
    // Keep the extra diagnostics bounded even when many citations name the
    // same token in a large file. Only mark truncation for an actual omission.
    const perLocation = 8;
    let remaining = 128;
    let truncated = false;
    for (const f of findings) {
        if (!f.target || !f.reasons.some((r) => r === 'BLANK_RANGE' || r === 'SYMBOL_NOT_IN_RANGE')) continue;
        const candidates = [...claims.values()].filter((c) => c.row === f.row);
        if (candidates.length !== 1) continue;
        const c = candidates[0]!;
        const text = answer.slice(c.start, c.end);
        const names = new Set(
            Array.from(
                text.matchAll(/`([\p{L}_$][\p{L}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{N}_$]*)+)`/gu),
                (m) => m[1]!,
            ).filter((n) => n !== f.file && !f.target!.path.endsWith('/' + n) && f.target!.path !== n),
        );
        if (!names.size) continue;
        const tokens = [...names];
        const matches = new Map<number, string>();
        blocks: for (const block of bound.byId.values()) {
            if (!same(block, f.target)) continue;
            for (const [n, line] of bound.lines.get(block.id) ?? []) {
                if (n >= f.first && n <= f.last) continue;
                for (const [name] of line.matchAll(/(?<![\p{L}\p{N}_$.])[\p{L}\p{N}_$]+(?:\.[\p{L}\p{N}_$]+)+/gu)) {
                    if (matches.has(n) || !tokens.some((t) => name === t || name.startsWith(t + '.'))) continue;
                    if (matches.size === perLocation || !remaining) {
                        truncated = true;
                        break blocks;
                    }
                    remaining--;
                    matches.set(n, block.id);
                }
            }
        }
        if (matches.size)
            hints.push({
                claim: c.id,
                first: f.first,
                last: f.last,
                matches: [...matches].map(([line, ref]) => ({ ref, line })),
            });
    }
    return { hints, truncated };
}

export function claimReview(answer: string, claims: Claims, proofs: Proof[], material?: ReviewMaterial) {
    const bound = bind(proofs, material?.excerpts ?? []);
    const { hints, truncated } = locations(answer, claims, material?.findings ?? [], bound);
    const checks: Check[] = [];
    function check(row: number, ids: string[], refs: string[], test?: Comparison) {
        const defer = (reason: Reason) => {
            for (const claim of new Set(ids)) checks.push({ row, claim, refs, status: 'PENDING', reason });
            return false;
        };
        if (ids.length !== 1) return defer('GROUP');
        if (!test) return defer('NO_COMPARISON');
        const claim = ids[0]!;
        const c = claims.get(claim)!;
        const passage = answer.slice(c.start, c.end);
        const at = passage.indexOf(test.trecho);
        const end = at + test.trecho.length;
        const splitsWord = (position: number) =>
            /[\p{L}\p{N}\p{M}_$]$/u.test(passage.slice(0, position)) &&
            /^[\p{L}\p{N}\p{M}_$]/u.test(passage.slice(position));
        if (at < 0 || at !== passage.lastIndexOf(test.trecho) || splitsWord(at) || splitsWord(end))
            return defer('SPAN');
        const reason = mismatch(test);
        if (reason) return defer(reason);
        const { ref, linha: line, ancora } = test.git;
        const source = bound.lines.get(ref)?.get(line);
        if (!refs.includes(ref) || !source?.match(/[\p{L}\p{N}_$]+/gu)?.includes(ancora)) return defer('ANCHOR');
        const start = c.start + at;
        checks.push({ row, claim, refs, status: 'CONTRADICTION', start, end: start + test.trecho.length, ref, line });
        return true;
    }
    function append(parts: string[]) {
        const pending = checks.flatMap((x) =>
            x.status === 'PENDING'
                ? ['- Linha ' + x.row + ' · ' + x.claim + ' — ' + reasons[x.reason] + ' (' + x.refs.join(', ') + ')']
                : [],
        );
        if (pending.length) parts.push('## Objeções pendentes por afirmação\n\n' + pending.join('\n'));
        if (hints.length)
            parts.push(
                '## Localização a conferir\n\nOcorrências literais no mesmo arquivo e revisão. Confira o contexto antes de corrigir a citação.\n\n' +
                    hints
                        .map(
                            (h) =>
                                '- ' +
                                h.claim +
                                ' · L' +
                                h.first +
                                (h.first === h.last ? '' : '–L' + h.last) +
                                ' — ' +
                                h.matches.map((m) => m.ref + ' L' + m.line).join(', '),
                        )
                        .join('\n'),
            );
        if (truncated) parts.push('Há outras ocorrências. Limite de oito sugestões por localização e 128 no parecer.');
    }
    return { check, append, checks, hints, truncated };
}
