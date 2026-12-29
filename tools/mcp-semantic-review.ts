import { z } from 'zod';
import { sha256 } from '../src/shared/identity.ts';
import type { verifyExcerpt } from './mcp-repository-evidence.ts';
import { evidenceIndex } from './mcp-evidence-ids.ts';
import { identifyClaims } from './mcp-claim-ids.ts';
import { annotatedContext, contextItem, questionCoverage, requirementIds } from './mcp-question-coverage.ts';

type Proof = ReturnType<typeof verifyExcerpt>;
export const semanticVersion = 6;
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
const headings = {
    resposta: 'Resposta consolidada',
    erro: 'Erros',
    complemento: 'Informações complementares',
    nao_verificada: 'Afirmações não verificadas e lacunas',
};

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
export function semanticReview(
    raw: string,
    answer: string,
    proofs: Proof[],
    ...protocol: [version: 1 | 2 | 3 | 4] | [version: 5 | 6, question: string]
) {
    const [version, question] = protocol;
    const requirements = version === 5 || version === 6 ? questionCoverage(question) : undefined;
    const index = version === 1 ? undefined : evidenceIndex(proofs).byId;
    const claims = version >= 3 ? identifyClaims(answer).index : undefined;
    const schema = requirements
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
        | { row: number; reason: 'FORMAT' | 'QUOTE' | 'EVIDENCE' | 'CONTRADICTION' | 'REQUIREMENT' }
        | { requirement: string; reason: 'COVERAGE' }
    )[] = [];
    const partial: string[] = [];
    for (const [i, line] of raw.split(/\r?\n/).entries()) {
        const row = i + 1;
        if (!line.trim() || /^```(?:jsonl?)?$/i.test(line.trim())) continue;
        let value: unknown;
        try {
            value = JSON.parse(line);
        } catch {
            pending.push({ row, reason: 'FORMAT' });
            continue;
        }
        const context = requirements && (version === 5 ? contextItem : annotatedContext).safeParse(value);
        if (requirements && context?.success) {
            if (!requirements.link('contexto', context.data.requisitos, row))
                pending.push({ row, reason: 'REQUIREMENT' });
            continue;
        }
        const item = schema.safeParse(value);
        if (!item.success) {
            pending.push({ row, reason: 'FORMAT' });
            continue;
        }
        const { tipo, texto, refs } = item.data;
        let quote = '';
        if (claims) {
            const ids = new Set('claims' in item.data ? item.data.claims : []);
            const cited = [...ids].map((id) => claims.get(id));
            if ((tipo === 'erro' && !ids.size) || !cited.every((c) => c !== undefined)) {
                pending.push({ row, reason: 'QUOTE' });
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
            pending.push({ row, reason: 'EVIDENCE' });
            continue;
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
        const { requisitos: ids }: z.infer<typeof coverageFinding> = item.data;
        if (requirements && (tipo === 'resposta' || ids)) {
            const related = tipo === 'erro' || tipo === 'complemento';
            if (!ids || (version === 5 && related) || !requirements.link(tipo, ids, row)) {
                pending.push({ row, reason: 'REQUIREMENT' });
                continue;
            }
            body += (related ? ' **[Relacionado a ' : ' **[') + [...new Set(ids)].join(', ') + ']**';
        }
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
    if (mapping) parts.push(mapping.markdown);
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
            partialParagraphs: partial.length,
            raw,
            rawSha256: sha256(raw),
        },
    };
}
