import { z } from 'zod';
import { identifyRequirements } from './mcp-claim-ids.ts';

export const requirementIds = z.array(z.string().max(32)).min(1);
export const contextItem = z.strictObject({ tipo: z.literal('contexto'), requisitos: requirementIds });
// A context note is only a model annotation. Its prose is kept in raw and
// never used to answer the question or displayed as verified evidence.
export const annotatedContext = contextItem.extend({ texto: z.string().trim().min(1).max(5000).optional() });

// The model decides which passages are technical. Keep its exclusions visible.
// Only accepted answer and gap rows can account for a technical passage.
export function questionCoverage(question: string) {
    const { index } = identifyRequirements(question);
    if (!index.size) throw Error('MISSING_EVIDENCE');
    type Links = { resposta: number[]; nao_verificada: number[]; contexto: number[] };
    const links = new Map<string, Links>();
    for (const id of index.keys()) links.set(id, { resposta: [], nao_verificada: [], contexto: [] });

    function link(kind: keyof Links | 'erro' | 'complemento', ids: string[], row: number) {
        const targets = [...new Set(ids)].map((id) => links.get(id));
        if (!targets.length || !targets.every((item) => item !== undefined)) return false;
        // Ancillary IDs provide cross-references, never an answer or a gap.
        if (kind === 'erro' || kind === 'complemento') return true;
        for (const item of targets) item[kind].push(row);
        return true;
    }

    function classify({ resposta, nao_verificada, contexto }: Links) {
        if (contexto.length) return resposta.length || nao_verificada.length ? 'CONFLICT' : 'CONTEXT';
        if (resposta.length) return nao_verificada.length ? 'PARTIAL' : 'ANSWERED';
        return nao_verificada.length ? 'GAP' : 'MISSING';
    }

    function result() {
        const coverage = [...index.values()].map((source) => {
            const rows = links.get(source.id)!;
            return { ...source, status: classify(rows), ...rows };
        });
        const labels = {
            ANSWERED: 'Com resposta',
            PARTIAL: 'Com resposta e lacuna',
            GAP: 'Somente lacuna',
            CONTEXT: 'Contexto indicado pelo revisor',
            MISSING: 'Sem vínculo',
            CONFLICT: 'Contexto e requisito em conflito',
        };
        const summary = Object.entries(labels).flatMap(([status, label]) => {
            const ids = coverage.filter((c) => c.status === status).map((c) => c.id);
            return ids.length ? ['- ' + label + ' — ' + ids.join(', ')] : [];
        });
        const pending = coverage.filter((c) => c.status === 'MISSING' || c.status === 'CONFLICT');
        // Render the sanitized excerpts as indented code, never as active links or HTML.
        const passages = coverage.map(
            ({ id, start, end }) => '    ' + id + '  ' + question.slice(start, end).replace(/\s+/g, ' '),
        );
        const markdown =
            '## Cobertura da pergunta\n\n' +
            summary.join('\n') +
            '\n\nOs vínculos indicam onde o revisor tratou cada trecho. Confira se a resposta atende a todos os pedidos do trecho.\n\n' +
            passages.join('\n');
        return { coverage, pending, markdown };
    }
    // A rejected row may mention a real passage. This lookup never creates a link.
    function mentioned(value: unknown) {
        if (!value || typeof value !== 'object' || !('requisitos' in value) || !Array.isArray(value.requisitos))
            return [];
        return [...new Set(value.requisitos.filter((id): id is string => typeof id === 'string' && index.has(id)))];
    }
    return { link, result, mentioned };
}
