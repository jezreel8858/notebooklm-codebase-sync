import { z } from 'zod';
import { sha256 } from '../src/shared/identity.ts';
import type { verifyExcerpt } from './mcp-repository-evidence.ts';
import { evidenceIndex } from './mcp-evidence-ids.ts';
import { claimReview, comparison, evidenceComparison, type ReviewMaterial } from './mcp-claim-check.ts';
import { evidenceScope } from './mcp-evidence-scope.ts';
import { identifyClaims } from './mcp-claim-ids.ts';
import { annotatedContext, contextItem, questionCoverage, requirementIds } from './mcp-question-coverage.ts';

type Proof = ReturnType<typeof verifyExcerpt>;
export const semanticVersion = 13;
const legacyFinding = z.strictObject({
    tipo: z.enum(['resposta', 'erro', 'complemento', 'nao_verificada']),
    texto: z.string().trim().min(1).max(5000),
    original: z.string().trim().min(1).max(2000).optional(),
    refs: z.array(z.string().max(640)).max(32),
});
const finding = legacyFinding.omit({ original: true }).extend({
    // The prompt encourages short lists. Only IDs from this answer can
    // resolve, and repeated IDs produce a single quote.
    claims: z.array(z.string().max(32)).optional(),
});
// Optional at parsing time so incomplete objections have their own pending reason.
const explanation = z.string().trim().max(5000).optional();
const contradictionFinding = finding.extend({ condicao: explanation, contradicao: explanation });
const coverageFinding = finding.extend({ requisitos: requirementIds.optional() });
const checkedFinding = coverageFinding
    .extend({ confronto: comparison.optional() })
    .refine((item) => !item.confronto || item.tipo === 'erro');
const groundedFinding = coverageFinding
    .extend({ confronto: evidenceComparison.optional() })
    .refine((item) => !item.confronto || item.tipo === 'erro');
const headings = {
    resposta: 'Resposta consolidada',
    erro: 'Erros',
    complemento: 'Informações complementares',
    nao_verificada: 'Afirmações não verificadas e lacunas',
};

type Adjustment = 'GAP_WITHOUT_REFS' | 'EMPTY_CONTEXT_REFS';

// Only modify the transient JSON object. The original bytes stay in raw.
// An adjustment is recorded only after the whole row passes validation.
function adjustRefs(value: unknown): Adjustment | undefined {
    if (!value || typeof value !== 'object' || !('tipo' in value)) return;
    if (value.tipo === 'nao_verificada' && !('refs' in value)) {
        Object.assign(value, { refs: [] });
        return 'GAP_WITHOUT_REFS';
    }
    if (value.tipo === 'contexto' && 'refs' in value && Array.isArray(value.refs) && !value.refs.length) {
        Reflect.deleteProperty(value, 'refs');
        return 'EMPTY_CONTEXT_REFS';
    }
    return undefined;
}

const rejectionLabels = {
    INVALID_JSON: 'JSON inválido',
    INVALID_LINKS: 'uma afirmação deve tratar um requisito e apontar até 32 passagens originais',
    AMBIGUOUS_UNIT: 'a afirmação exige um requisito e no máximo uma passagem original',
    INVALID_ROW: 'estrutura ou campo inválido',
    INVALID_REFS: 'campo refs inválido',
    CONTEXT_REFS: 'contexto com campo refs inválido',
    UNKNOWN_CLAIM: 'afirmação desconhecida',
    MISSING_CLAIM: 'erro sem afirmação identificada',
    UNKNOWN_EVIDENCE: 'evidência fora dos blocos fornecidos',
    MISSING_EVIDENCE: 'falta evidência obrigatória',
    EVIDENCE_SCOPE: 'origem da evidência não confirmada para este fluxo',
    UNKNOWN_REQUIREMENT: 'requisito desconhecido',
    MISSING_REQUIREMENT: 'falta requisito obrigatório',
};

function formatFailure(value: unknown, error: z.ZodError) {
    if (value && typeof value === 'object' && 'tipo' in value) {
        if (value.tipo === 'contexto') return 'refs' in value ? 'CONTEXT_REFS' : 'INVALID_ROW';
        if (error.issues.some((issue) => issue.path[0] === 'refs')) {
            if ('refs' in value) return 'INVALID_REFS';
            if (value.tipo === 'resposta' || value.tipo === 'complemento' || value.tipo === 'erro')
                return 'MISSING_EVIDENCE';
        }
    }
    return 'INVALID_ROW';
}

// Only resolve coordinates against the rows actually sent. A graph hit, a
// citation in the input or a masked gap must never grant access to more code.
function legacyReference(ref: string, proofs: Proof[]) {
    const match = /^([a-f0-9]{7,64}):([^:\r\n]+):L?(\d{1,7})(?:[-–]L?(\d{1,7}))?$/i.exec(ref);
    if (!match) return;
    const [, commit, file, start, end = start] = match;
    const lo = Number(start);
    const hi = Number(end);
    if (!lo || hi < lo) return;
    const files = proofs.filter(
        (p) =>
            p.commit.startsWith(commit!.toLowerCase()) &&
            (p.path === file || (!file!.includes('/') && p.path.endsWith('/' + file))),
    );
    const first = files[0];
    if (
        !first ||
        files.some((p) => p.repository !== first.repository || p.commit !== first.commit || p.path !== first.path)
    )
        return;
    const rows = [...new Set(files.flatMap((p) => p.lines))].filter((n) => lo <= n && n <= hi).sort((a, b) => a - b);
    // Keep disjoint snippets only when the file and both endpoints are known.
    // Never fill a hole with source lines the reviewer could not see.
    if (rows[0] !== lo || rows.at(-1) !== hi) return;
    const spans: string[] = [];
    let from = lo;
    for (const [i, n] of rows.entries()) {
        if (rows[i + 1] === n + 1) continue;
        spans.push(from === n ? 'L' + n : `L${from}–L${n}`);
        from = rows[i + 1] ?? n;
    }
    return {
        partial: spans.length > 1,
        label: `${first.repository}@${first.commit.slice(0, 8)} ${first.path} ${spans.join(', ')}`,
    };
}

// Preserve negation, punctuation, numbers and operators. Allow pasted line wraps
// and inline Markdown code delimiters, without accepting a paraphrase.
const normalized = (text: string) =>
    text
        .replace(/`([^`\r\n]+)`/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

// Historical formats are only for offline replay. Never fall back to a
// free-form quote or coordinate when an ID does not belong to this review.

// Git references belong to a single assertion. Never infer that boundary
// from punctuation or redistribute a shared list across multiple assertions.
const group = z.strictObject({
    tipo: z.literal('resposta'),
    requisitos: requirementIds.length(1),
    afirmacoes: z.array(z.unknown()).min(1).max(32),
});
type Position = { row: number; part?: number };
function* units(raw: string, grouped: boolean): Generator<Position & { value?: unknown }> {
    for (const [i, line] of raw.split(/\r?\n/).entries()) {
        const row = i + 1;
        if (!line.trim() || /^```(?:jsonl?)?$/i.test(line.trim())) continue;
        let value: unknown;
        try {
            value = JSON.parse(line);
        } catch {
            yield { row };
            continue;
        }
        const parsed = grouped && group.safeParse(value);
        if (!parsed || !parsed.success) {
            yield { row, value };
            continue;
        }
        const { tipo, requisitos, afirmacoes } = parsed.data;
        for (const [j, item] of afirmacoes.entries()) {
            const valid =
                item &&
                typeof item === 'object' &&
                Object.keys(item).every((k) => k === 'texto' || k === 'refs' || k === 'claims');
            yield {
                row,
                part: j + 1,
                value: valid ? { tipo, requisitos, ...item } : { tipo, requisitos, invalid: true },
            };
        }
    }
}

export function semanticReview(
    raw: string,
    answer: string,
    proofs: Proof[],
    ...protocol:
        | [version: 1 | 2 | 3 | 4]
        | [version: 5 | 6 | 7, question: string]
        | [version: 8 | 9 | 10 | 11 | 12 | 13, question: string, material?: ReviewMaterial]
) {
    const [version, question] = protocol;
    const requirements = question !== undefined ? questionCoverage(question, version >= 12) : undefined;
    const index = version === 1 ? undefined : evidenceIndex(proofs).byId;
    const claims = version >= 3 ? identifyClaims(answer).index : undefined;
    const review =
        version >= 8
            ? claimReview(answer, claims!, proofs, protocol[2], version === 8 || version === 9 ? version : 10)
            : undefined;
    const scope = version >= 11 ? evidenceScope(review!.bound, claims!, protocol[2]?.findings ?? []) : undefined;
    const schema =
        version >= 9
            ? groundedFinding
            : review
              ? checkedFinding
              : requirements
                ? coverageFinding
                : version === 4
                  ? contradictionFinding
                  : claims
                    ? finding
                    : legacyFinding;
    function resolve(ref: string) {
        if (!index) return legacyReference(ref, proofs);
        const block = index.get(ref);
        if (!block) return;
        const { id, repository, commit, path, first, last } = block;
        const range = first === last ? 'L' + first : `L${first}–L${last}`;
        return { partial: false, label: `${id} · ${repository}@${commit.slice(0, 8)} ${path} ${range}` };
    }
    const source = claims ? '' : normalized(answer);
    const sections: Record<keyof typeof headings, string[]> = {
        resposta: [],
        erro: [],
        complemento: [],
        nao_verificada: [],
    };
    const pending: (
        | (Position & { reason: 'FORMAT' | 'QUOTE' | 'EVIDENCE' | 'CONTRADICTION' | 'REQUIREMENT' })
        | { requirement: string; reason: 'COVERAGE' }
    )[] = [];
    const normalizations: { row: number; code: Adjustment }[] = [];
    const rejections: (Position & { code: keyof typeof rejectionLabels; mentioned: string[] })[] = [];
    const partial: string[] = [];
    for (const { value, ...at } of units(raw, version >= 12)) {
        const { row, part } = at;
        function reject(reason: 'FORMAT' | 'REQUIREMENT' | 'QUOTE' | 'EVIDENCE', code: keyof typeof rejectionLabels) {
            pending.push({ ...at, reason });
            if (version >= 7 && requirements) {
                const mentioned = requirements.mentioned(value);
                rejections.push({ ...at, code, mentioned });
                if (
                    value &&
                    typeof value === 'object' &&
                    'tipo' in value &&
                    (value.tipo === 'resposta' || value.tipo === 'nao_verificada')
                )
                    requirements.withhold(mentioned, at);
            }
        }
        if (value === undefined) {
            reject('FORMAT', 'INVALID_JSON');
            continue;
        }
        const adjustment = version >= 7 ? adjustRefs(value) : undefined;
        const context = requirements && (version === 5 ? contextItem : annotatedContext).safeParse(value);
        if (requirements && context?.success) {
            if (!requirements.link('contexto', context.data.requisitos, row))
                reject('REQUIREMENT', 'UNKNOWN_REQUIREMENT');
            else if (adjustment) normalizations.push({ row, code: adjustment });
            continue;
        }
        const item = schema.safeParse(value);
        if (!item.success) {
            reject('FORMAT', formatFailure(value, item.error));
            continue;
        }
        const { tipo, texto, refs } = item.data;
        if (version >= 12 && tipo === 'resposta') {
            const { requisitos, claims: targets }: z.infer<typeof coverageFinding> = item.data;
            if ((requisitos && requisitos.length !== 1) || (targets && targets.length > (version === 12 ? 1 : 32))) {
                reject('REQUIREMENT', version === 12 ? 'AMBIGUOUS_UNIT' : 'INVALID_LINKS');
                continue;
            }
        }
        let quote = '';
        if (claims) {
            const ids = new Set('claims' in item.data ? item.data.claims : []);
            const cited = [...ids].map((id) => claims.get(id));
            if ((tipo === 'erro' && !ids.size) || !cited.every((c) => c !== undefined)) {
                reject('QUOTE', ids.size ? 'UNKNOWN_CLAIM' : 'MISSING_CLAIM');
                continue;
            }
            for (const c of cited.sort((a, b) => a.start - b.start)) {
                quote += `> **${c.id} · linha ${c.row}** — ${answer.slice(c.start, c.end)}\n\n`;
            }
        } else {
            const original = 'original' in item.data ? item.data.original : undefined;
            if ((tipo === 'erro' && !original) || (original && !source.includes(normalized(original)))) {
                pending.push({ row, reason: 'QUOTE' });
                continue;
            }
            if (original) quote = `> ${oneLine(original)}\n\n`;
        }
        const cited = refs.map(resolve);
        if ((!cited.length && tipo !== 'nao_verificada') || !cited.every((ref) => ref !== undefined)) {
            reject('EVIDENCE', cited.length ? 'UNKNOWN_EVIDENCE' : 'MISSING_EVIDENCE');
            continue;
        }
        if (scope) {
            const { claims: attached, confronto }: z.infer<typeof checkedFinding> = item.data;
            if (
                !scope.check(row, refs, attached ?? [], confronto?.git.ref, part, version >= 13 && tipo === 'resposta')
            ) {
                reject('EVIDENCE', 'EVIDENCE_SCOPE');
                continue;
            }
        }
        const labels = [...new Set(cited.map((ref) => ref.label))];
        const evidence = labels.length ? '\n\n' + labels.map((s) => '`' + s + '`').join(' · ') : '';
        if (cited.some((ref) => ref.partial)) {
            pending.push({ row, reason: 'EVIDENCE' });
            if (tipo === 'resposta')
                partial.push(`**Parágrafo ${row} do MAI com evidência parcial**\n\n> ${oneLine(texto)}${evidence}`);
            continue;
        }
        const { condicao: condition, contradicao: conflict }: z.infer<typeof contradictionFinding> = item.data;
        let body = oneLine(texto);
        if (version === 4 && tipo === 'erro') {
            // Check structure and repetition only. The reviewer must establish
            // that the cited claim and Git evidence cannot both hold in this case.
            if (!condition || !conflict || new Set([condition, conflict, texto].map(normalized)).size !== 3) {
                pending.push({ row, reason: 'CONTRADICTION' });
                continue;
            }
            body = `**Condição** — ${oneLine(condition)}\n\n**Contradição** — ${oneLine(conflict)}\n\n**Correção** — ${body}`;
        } else if (condition !== undefined || conflict !== undefined) {
            pending.push({ row, reason: 'FORMAT' });
            continue;
        }
        const { requisitos: ids, claims: targets }: z.infer<typeof coverageFinding> = item.data;
        if (requirements && (tipo === 'resposta' || ids)) {
            const related = tipo === 'erro' || tipo === 'complemento';
            if (
                !ids ||
                (version === 5 && related) ||
                !requirements.link(tipo, ids, row, { ...at, refs, claims: targets ?? [] })
            ) {
                reject('REQUIREMENT', ids ? 'UNKNOWN_REQUIREMENT' : 'MISSING_REQUIREMENT');
                continue;
            }
            body += (related ? ' **[Relacionado a ' : ' **[') + [...new Set(ids)].join(', ') + ']**';
        }
        if (review && tipo === 'erro') {
            const { confronto: test, claims: targets }: z.infer<typeof checkedFinding> = item.data;
            if (!review.check(row, targets!, refs, test, texto) || !test) {
                pending.push({ row, reason: 'CONTRADICTION' });
                continue;
            }
            const { caso, observador, efeito, resultado, ref, linha } = test.git;
            const check = review.checks.at(-1);
            const original =
                check?.status === 'CONTRADICTION' && check.restoredEmphasis
                    ? answer.slice(check.start, check.end)
                    : test.trecho;
            body =
                `**Proposição** — ${oneLine(original)}\n\n` +
                `**Caso** — ${oneLine(caso)} · ${oneLine(observador)} · ${oneLine(efeito)}\n\n` +
                `**Confronto** — ${test.alegacao.resultado} → ${resultado} (${ref} L${linha})\n\n${body}`;
        }
        if (adjustment) normalizations.push({ row, code: adjustment });
        sections[tipo].push(quote + body + evidence);
    }
    const kinds = Object.keys(headings) as (keyof typeof headings)[];
    const counts = Object.fromEntries(kinds.map((key) => [key, sections[key].length]));
    const mapping = requirements?.result();
    for (const item of mapping?.pending ?? []) pending.push({ requirement: item.id, reason: 'COVERAGE' });
    const complete = sections.resposta.length > 0 && !pending.length;
    const parts = kinds.map((key) => {
        const body =
            sections[key].join('\n\n') ||
            (key === 'resposta' ? 'Sem conclusão verificável.' : 'Nenhum item registrado.');
        return `## ${headings[key]}\n\n${body}`;
    });
    review?.append(parts);
    scope?.append(parts);
    if (mapping) parts.push(mapping.markdown);
    if (rejections.length && mapping) {
        const missing = new Set(mapping.coverage.filter((c) => c.status === 'MISSING').map((c) => c.id));
        const reasons = rejections.map(({ row, part, code, mentioned }) => {
            const ids = mentioned.filter((id) => missing.has(id));
            const note = ids.length ? ' · menciona trechos sem vínculo aceito — ' + ids.join(', ') : '';
            return `- Linha ${row}${part ? '.' + part : ''} — ${rejectionLabels[code]}${note}`;
        });
        parts.push('## Linhas rejeitadas pelo validador\n\n' + reasons.join('\n'));
    }
    if (!complete)
        parts.push(
            '## Conferência pendente\n\nParecer parcial. Consulte o recibo antes de usar o resultado. Os itens pendentes não fazem parte das conclusões verificadas.',
        );
    if (partial.length)
        parts.push(
            'Os intervalos citados pelo MAI atravessam omissões. Abaixo estão apenas as linhas disponíveis. Confira o contexto antes de aceitar estes parágrafos.',
            ...partial,
        );
    return {
        markdown: parts.join('\n\n'),
        semantic: {
            version,
            ...(index ? { evidence: [...index.values()] } : {}),
            ...(claims ? { claims: [...claims.values()], answerSha256: sha256(answer) } : {}),
            ...(mapping ? { coverage: mapping.coverage, questionSha256: sha256(question!) } : {}),
            complete,
            counts,
            pending,
            ...(version >= 7 ? { normalizations, rejections } : {}),
            ...(review
                ? { claimChecks: review.checks, locationHints: review.hints, locationHintsTruncated: review.truncated }
                : {}),
            ...(scope ? { scopeChecks: scope.checks } : {}),
            partialParagraphs: partial.length,
            raw,
            rawSha256: sha256(raw),
        },
    };
}
