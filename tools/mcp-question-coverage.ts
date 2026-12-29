import { z } from 'zod';
import { identifyRequirements } from './mcp-claim-ids.ts';

export const requirementIds = z.array(z.string().max(32)).min(1);
export const contextItem = z.strictObject({ tipo: z.literal('contexto'), requisitos: requirementIds });
// A context note is only a model annotation. Its prose is kept in raw and
// never used to answer the question or displayed as verified evidence.
export const annotatedContext = contextItem.extend({ texto: z.string().trim().min(1).max(5000).optional() });

// The model decides which passages are technical. Keep its exclusions visible.
// Only accepted answer and gap rows can account for a technical passage.
type Position = { row: number; part?: number };
type Support = Position & { refs: string[]; claims: string[] };
type Unit = (Support & { status: 'ANSWER' | 'GAP' }) | (Position & { status: 'WITHHELD' });

export function questionCoverage(question: string, trace = false) {
    const { index } = identifyRequirements(question);
    if (!index.size) throw Error('MISSING_EVIDENCE');
    type Links = { resposta: number[]; nao_verificada: number[]; contexto: number[] };
    const links = new Map<string, Links>();
    for (const id of index.keys()) links.set(id, { resposta: [], nao_verificada: [], contexto: [] });

    const units = new Map<string, Unit[]>();
    if (trace) for (const id of index.keys()) units.set(id, []);
    function withhold(ids: string[], at: Position) {
        for (const id of ids) units.get(id)?.push({ ...at, status: 'WITHHELD' });
    }

    function link(kind: keyof Links | 'erro' | 'complemento', ids: string[], row: number, support?: Support) {
        const unique = [...new Set(ids)];
        const targets = unique.map((id) => links.get(id));
        if (!targets.length || !targets.every((item) => item !== undefined)) return false;
        // Ancillary IDs provide cross-references, never an answer or a gap.
        if (kind === 'erro' || kind === 'complemento') return true;
        for (const item of targets) if (item[kind].at(-1) !== row) item[kind].push(row);
        if (support && kind !== 'contexto') {
            for (const id of unique)
                units.get(id)?.push({ ...support, status: kind === 'resposta' ? 'ANSWER' : 'GAP' });
        }
        return true;
    }

    function classify({ resposta, nao_verificada, contexto }: Links, withheld: boolean) {
        if (contexto.length) return resposta.length || nao_verificada.length || withheld ? 'CONFLICT' : 'CONTEXT';
        if (resposta.length) return nao_verificada.length || withheld ? 'PARTIAL' : 'ANSWERED';
        return nao_verificada.length ? 'GAP' : 'MISSING';
    }

    function result() {
        const coverage = [...index.values()].map((source) => {
            const rows = links.get(source.id)!;
            const items = units.get(source.id);
            const withheld = items?.some((x) => x.status === 'WITHHELD') ?? false;
            return { ...source, status: classify(rows, withheld), ...rows, ...(items ? { units: items } : {}) };
        });
        const labels = {
            ANSWERED: 'Com resposta',
            PARTIAL: trace ? 'Com resposta e lacuna ou afirmação retida' : 'Com resposta e lacuna',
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
    return { link, result, mentioned, withhold };
}
