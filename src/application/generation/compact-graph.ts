import type { GraphSnapshot, GraphSymbol } from '../../domain/graph.ts';
import { compare } from '../../domain/paths.ts';

export const compactGraphLegend =
    'Cada ID S identifica uma definição nesta parte. Origem e destino mostram nome, sufixo do caminho e linha de definição quando conhecida. ' +
    'Consulte o caminho completo na definição. Destino null indica alvo não resolvido.\n\n';

export interface GraphDefinition {
    id: string;
    label: string;
    text: string;
}

// Count files, not symbols. A root file can itself be the suffix of another path.
function fileLabels(symbols: GraphSymbol[]): Map<string, string> {
    const files = new Set(symbols.map((symbol) => symbol.file));
    const counts = new Map<string, number>();
    function* suffixes(file: string) {
        let i = file.length;
        while (i > 0) {
            i = file.lastIndexOf('/', i - 1);
            yield file.slice(i + 1);
        }
    }
    for (const file of files) {
        for (const suffix of suffixes(file)) counts.set(suffix, (counts.get(suffix) ?? 0) + 1);
    }
    const labels = new Map<string, string>();
    for (const file of files) {
        labels.set(file, [...suffixes(file)].find((suffix) => counts.get(suffix) === 1) ?? './' + file);
    }
    return labels;
}

export function* compactGraphRecords({ symbols, relations }: GraphSnapshot) {
    const files = fileLabels(symbols);
    const bySymbol = new Map<GraphSymbol, GraphDefinition>();
    const definitions = symbols.map((symbol, index) => {
        const id = 'S' + (index + 1);
        const parent = symbol.parent?.name ? symbol.parent.name + '.' : '';
        const line = symbol.line === null ? '' : ' L' + symbol.line;
        const definition = {
            id,
            label: `${id} ${parent}${symbol.name} ${files.get(symbol.file)}${line}`,
            text: `Símbolo ${id} ${JSON.stringify(symbol)}\n\n`,
        };
        bySymbol.set(symbol, definition);
        return definition;
    });

    // CodeGraph shares object references. For detached copies only accept an unambiguous match.
    let byContent: Map<string, GraphDefinition | null> | undefined;
    function resolve(symbol: GraphSymbol): GraphDefinition {
        const direct = bySymbol.get(symbol);
        if (direct) return direct;
        if (!byContent) {
            byContent = new Map();
            for (const [index, entry] of symbols.entries()) {
                const key = JSON.stringify(entry);
                byContent.set(key, byContent.has(key) ? null : definitions[index]!);
            }
        }
        const match = byContent.get(JSON.stringify(symbol));
        if (!match) throw new Error('Relação do grafo compacto com definição ausente ou ambígua.');
        return match;
    }

    // Keep related calls together without changing the snapshot or dropping parallel edges.
    const ordered = relations.map((relation) => ({
        relation,
        source: resolve(relation.source),
        target: relation.target === null ? null : resolve(relation.target),
    }));
    ordered.sort(
        (a, b) =>
            compare(a.relation.source.file, b.relation.source.file) ||
            (a.relation.source.line ?? 0) - (b.relation.source.line ?? 0) ||
            compare(a.source.id, b.source.id) ||
            compare(a.relation.kind, b.relation.kind),
    );
    const used = new Set<GraphDefinition>();
    for (const { relation, source, target } of ordered) {
        const required = target && target !== source ? [source, target] : [source];
        for (const definition of required) used.add(definition);
        const edge = { ...relation, source: source.label, target: target?.label ?? null };
        yield { section: 'grafo' as const, definitions: required, text: `Relação ${JSON.stringify(edge)}\n\n` };
    }
    for (const definition of definitions) {
        if (!used.has(definition)) yield { section: 'grafo' as const, text: definition.text };
    }
}
