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
export const evidenceComparison = comparison.extend({
    git: comparison.shape.git.extend({
        ancora: z
            .string()
            .max(128)
            .regex(/^(?:[\p{L}\p{N}_$]+|[\p{L}_$][\p{L}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{N}_$]*)+)$/u),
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
    PROOF: 'a correção não mostra a expressão decisiva da linha citada',
    ANCHOR: 'âncora ausente da linha Git citada e verificada',
};
type Reason = keyof typeof reasons;
type Check = { row: number; claim: string; refs: string[] } & (
    | { status: 'PENDING'; reason: Reason; link?: { start: number; end: number; ref: string; line: number } }
    | { status: 'CONTRADICTION'; start: number; end: number; ref: string; line: number; restoredEmphasis?: true }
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

// Only simple, balanced prose emphasis may be missing in a copied quote.
// Map each visible UTF-16 unit back to the original, including its wrappers.
function visiblePassage(text: string) {
    const starts: number[] = [];
    const ends: number[] = [];
    let visible = '';
    let cursor = 0;
    let ticks = 0;
    const copy = (until: number) => {
        visible += text.slice(cursor, until);
        while (cursor < until) {
            starts.push(cursor);
            ends.push(++cursor);
        }
    };
    for (const m of text.matchAll(
        /`+|(?<![\p{L}\p{M}\p{N}_*\\])(\*{1,2}|_{1,2})([\p{L}\p{N}][\p{L}\p{M}\p{N} -]{0,298}[\p{L}\p{M}\p{N}]|[\p{L}\p{N}])\1(?![\p{L}\p{M}\p{N}_*])/gu,
    )) {
        if (m[0].startsWith('`')) {
            if (!ticks || m[0].length === ticks) ticks = ticks ? 0 : m[0].length;
            continue;
        }
        if (ticks) continue;
        copy(m.index);
        const first = starts.length;
        cursor += m[1]!.length;
        copy(cursor + m[2]!.length);
        starts[first] = m.index;
        cursor += m[1]!.length;
        ends[ends.length - 1] = cursor;
    }
    if (!starts.length || ticks) return;
    copy(text.length);
    return { visible, starts, ends };
}

function fencedRows(text: string) {
    const rows = new Set<number>();
    let fence = '';
    for (const [i, line] of text.split('\n').entries()) {
        const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
        if (fence || marker || /^(?: {4}|\t)/.test(line)) rows.add(i + 1);
        if (!marker) continue;
        if (!fence) fence = marker;
        else if (marker.startsWith(fence) && line.trim() === marker) fence = '';
    }
    return rows;
}

function span(passage: string, quote: string, allowEmphasis: boolean) {
    const formatted = allowEmphasis ? visiblePassage(passage) : undefined;
    const view = formatted?.visible.includes(quote) ? formatted : undefined;
    const text = view?.visible ?? passage;
    const at = text.indexOf(quote);
    const end = at + quote.length;
    const splitsWord = (position: number) =>
        /[\p{L}\p{N}\p{M}_$]$/u.test(text.slice(0, position)) && /^[\p{L}\p{N}\p{M}_$]/u.test(text.slice(position));
    if (at < 0 || at !== text.lastIndexOf(quote) || splitsWord(at) || splitsWord(end)) return;
    return { start: view?.starts[at] ?? at, end: view?.ends[end - 1] ?? end };
}

// Preserve numeric literals as single tokens, including the optional
// fractional part and signed exponent. Never match a token prefix, suffix
// or the exponent marker by itself. This is a lexical check, not a parser.
function lex(text: string) {
    const inside = new Uint8Array(text.length + 1);
    let count = 0,
        identifier = false;
    const tokens =
        /[\p{L}\p{M}_$][\p{L}\p{M}\p{N}_$]*|(?:[0-9][0-9_]*(?:\.[0-9_]*)?|\.[0-9][0-9_]*)(?:[eE][+-]?[0-9][0-9_]*)?[\p{L}\p{M}\p{N}_$]*|\p{N}+/gu;
    for (const token of text.matchAll(tokens)) {
        inside.fill(1, token.index + 1, token.index + token[0].length);
        count++;
        if (/^[\p{L}_$]/u.test(token[0]) && /\p{L}/u.test(token[0])) identifier = true;
    }
    function contains(part: string) {
        if (!part) return false;
        for (let at = text.indexOf(part); at >= 0; at = text.indexOf(part, at + 1)) {
            if (!inside[at] && !inside[at + part.length]) return true;
        }
        return false;
    }
    return { contains, count, identifier };
}

// Require the reviewer to connect the correction to a literal operation
// or value in its cited line. This cannot establish semantic entailment.
function evidenceExpression(text: string, source: ReturnType<typeof lex>, anchor: string, unique: boolean) {
    let result: string | undefined;
    for (const [, candidate] of text.matchAll(/`([^`\r\n]{1,160})`/gu)) {
        const fragment = candidate!.trim();
        const proof = lex(fragment);
        if (proof.count >= 2 && proof.identifier && proof.contains(anchor) && source.contains(fragment)) {
            if (!unique) return fragment;
            if (result !== undefined && fragment !== result) return;
            result = fragment;
        }
    }
    return result;
}

export function claimReview(
    answer: string,
    claims: Claims,
    proofs: Proof[],
    material?: ReviewMaterial,
    version: 8 | 9 | 10 = 8,
) {
    const protectedRows = version >= 9 ? fencedRows(answer) : undefined;
    const bound = bind(proofs, material?.excerpts ?? []);
    const { hints, truncated } = locations(answer, claims, material?.findings ?? [], bound);
    const checks: Check[] = [];
    // Grouped objections stay pending. A unique literal can help a human
    // compare one passage with one verified expression, never the whole group.
    const expressions = new Map<number, string>();
    function isolated(ids: string[], quote: string) {
        if (version !== 10 || ids.length < 2 || ids.length > 32 || new Set(ids).size !== ids.length) return;
        const location = span(answer, quote, false);
        if (!location) return;
        const visible = visiblePassage(quote)?.visible ?? quote;
        let match: string | undefined;
        for (const id of ids) {
            const part = claims.get(id)!;
            const text = answer.slice(part.start, part.end);
            if (part.start <= location.start && location.end <= part.end) {
                const normalized = visiblePassage(text)?.visible ?? text;
                if (!span(normalized, visible, false)) return;
                match = id;
            } else if ((visiblePassage(text)?.visible ?? text).includes(visible)) return;
        }
        return match;
    }
    function check(row: number, ids: string[], refs: string[], test?: Comparison, correction = '') {
        const grouped = ids.length !== 1;
        const defer = (
            reason: Reason,
            hint?: { id: string; start: number; end: number; ref: string; line: number },
        ) => {
            for (const claim of new Set(ids)) {
                const link =
                    hint && hint.id === claim
                        ? { start: hint.start, end: hint.end, ref: hint.ref, line: hint.line }
                        : undefined;
                checks.push({
                    row,
                    claim,
                    refs,
                    status: 'PENDING',
                    reason: grouped ? 'GROUP' : reason,
                    ...(link ? { link } : {}),
                });
            }
            return false;
        };
        if (!test) return defer('NO_COMPARISON');
        const claim = grouped ? isolated(ids, test.trecho) : ids[0];
        if (!claim) return defer('GROUP');
        const c = claims.get(claim)!;
        const passage = answer.slice(c.start, c.end);
        const found = span(passage, test.trecho, !grouped && !!protectedRows && !protectedRows.has(c.row));
        if (!found) return defer('SPAN');
        const reason = mismatch(test);
        if (reason) return defer(reason);
        const { ref, linha: line, ancora } = test.git;
        const source = bound.lines.get(ref)?.get(line);
        if (!refs.includes(ref) || !source) return defer('ANCHOR');
        if (version >= 9) {
            const lineTokens = lex(source);
            if (!lineTokens.contains(ancora)) return defer('ANCHOR');
            const expression = evidenceExpression(correction, lineTokens, ancora, grouped);
            if (!expression) return defer('PROOF');
            if (grouped) {
                if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(expression)) return defer('GROUP');
                // Treat ambiguous ID-like text conservatively, even inside emphasis.
                const named = correction
                    .normalize('NFKC')
                    .replace(/[\p{Cf}*_`]/gu, '')
                    .match(/[Aa][0-9]+/gu);
                if (named?.some((id) => id.toUpperCase() !== claim)) return defer('GROUP');
                expressions.set(row, expression);
                return defer('GROUP', { id: claim, start: c.start + found.start, end: c.start + found.end, ref, line });
            }
        } else if (!source.match(/[\p{L}\p{N}_$]+/gu)?.includes(ancora)) return defer('ANCHOR');
        const start = c.start + found.start;
        const end = c.start + found.end;
        checks.push({
            row,
            claim,
            refs,
            status: 'CONTRADICTION',
            start,
            end,
            ref,
            line,
            ...(answer.slice(start, end) !== test.trecho ? { restoredEmphasis: true as const } : {}),
        });
        return true;
    }
    function append(parts: string[]) {
        const pending = checks.flatMap((x) =>
            x.status === 'PENDING'
                ? [
                      '- Linha ' +
                          x.row +
                          ' · ' +
                          x.claim +
                          ' — ' +
                          reasons[x.reason] +
                          ' (' +
                          x.refs.join(', ') +
                          ')' +
                          (x.link
                              ? ' · Citação isolada nesta passagem. Confira `' +
                                expressions.get(x.row) +
                                '` em ' +
                                x.link.ref +
                                ' L' +
                                x.link.line +
                                ' antes de concluir.'
                              : ''),
                  ]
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
    return { check, append, checks, hints, truncated, bound };
}
