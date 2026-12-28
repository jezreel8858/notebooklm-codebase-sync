import { z } from 'zod';
import { sha256 } from '../src/shared/identity.ts';
import type { verifyExcerpt } from './mcp-repository-evidence.ts';
import { evidenceIndex } from './mcp-evidence-ids.ts';

type Proof = ReturnType<typeof verifyExcerpt>;
const finding = z.strictObject({
    tipo: z.enum(['resposta', 'erro', 'complemento', 'nao_verificada']),
    texto: z.string().trim().min(1).max(5000),
    original: z.string().trim().min(1).max(2000).optional(),
    refs: z.array(z.string().max(640)).max(32),
});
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

// Version 1 is only for offline replay. Never fall back to parsing free-form
// coordinates when an ID is missing or does not belong to this review.
export function semanticReview(raw: string, answer: string, proofs: Proof[], version: 1 | 2 = 2) {
    const index = version === 2 ? evidenceIndex(proofs).byId : undefined;
    function resolve(ref: string) {
        if (!index) return legacyReference(ref, proofs);
        const block = index.get(ref);
        if (!block) return;
        const { id, repository, commit, path, first, last } = block;
        const range = first === last ? 'L' + first : `L${first}–L${last}`;
        return { partial: false, label: `${id} · ${repository}@${commit.slice(0, 8)} ${path} ${range}` };
    }
    const source = normalized(answer);
    const sections: Record<keyof typeof headings, string[]> = {
        resposta: [],
        erro: [],
        complemento: [],
        nao_verificada: [],
    };
    const pending: { row: number; reason: 'FORMAT' | 'QUOTE' | 'EVIDENCE' }[] = [];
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
        const item = finding.safeParse(value);
        if (!item.success) {
            pending.push({ row, reason: 'FORMAT' });
            continue;
        }
        const { tipo, original, texto, refs } = item.data;
        if ((tipo === 'erro' && !original) || (original && !source.includes(normalized(original)))) {
            pending.push({ row, reason: 'QUOTE' });
            continue;
        }
        const cited = refs.map(resolve);
        if ((!cited.length && tipo !== 'nao_verificada') || !cited.every((ref) => ref !== undefined)) {
            pending.push({ row, reason: 'EVIDENCE' });
            continue;
        }
        const quote = original ? `> ${oneLine(original)}\n\n` : '';
        const labels = [...new Set(cited.map((ref) => ref.label))];
        const evidence = labels.length ? '\n\n' + labels.map((s) => '`' + s + '`').join(' · ') : '';
        if (cited.some((ref) => ref.partial)) {
            pending.push({ row, reason: 'EVIDENCE' });
            if (tipo === 'resposta')
                partial.push(`**Parágrafo ${row} do MAI com evidência parcial**\n\n> ${oneLine(texto)}${evidence}`);
            continue;
        }
        sections[tipo].push(quote + oneLine(texto) + evidence);
    }
    const kinds = Object.keys(headings) as (keyof typeof headings)[];
    const counts = Object.fromEntries(kinds.map((key) => [key, sections[key].length]));
    const complete = sections.resposta.length > 0 && !pending.length;
    const parts = kinds.map((key) => {
        const body =
            sections[key].join('\n\n') ||
            (key === 'resposta' ? 'Sem conclusão verificável.' : 'Nenhum item registrado.');
        return `## ${headings[key]}\n\n${body}`;
    });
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
            complete,
            counts,
            pending,
            partialParagraphs: partial.length,
            raw,
            rawSha256: sha256(raw),
        },
    };
}
