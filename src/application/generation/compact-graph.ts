import type { GraphSnapshot, GraphSymbol } from '../../domain/graph.ts';
import { compare } from '../../domain/paths.ts';

export const compactGraphLegend =
    'Cada ID S identifica uma definição nesta parte. Origem e destino mostram nome, caminho ou sufixo e linha de definição quando conhecida. ' +
    'Consulte o caminho completo na definição. Destino null indica alvo não resolvido. ' +
    'Nas relações, limitation, technique e dynamic_kind ausentes equivalem a null. ' +
    'Em contains, cada item de targets herda source e kind.\n\n';

export const maxContainsTargets = 16;

export interface GraphDefinition {
    id: string;
    label: string;
    fullLabel: string;
    text: string;
    symbol: GraphSymbol;
}

function byLocation(a: GraphDefinition, b: GraphDefinition) {
    return compare(a.symbol.file, b.symbol.file) || (a.symbol.line ?? 0) - (b.symbol.line ?? 0) || compare(a.id, b.id);
}

function priority(kind: string) {
    return kind === 'calls' ? 0 : kind === 'imports' ? 1 : kind === 'contains' ? 3 : 2;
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

export function* compactGraphRecords({ symbols, relations }: GraphSnapshot, fits: (text: string) => boolean) {
    const files = fileLabels(symbols);
    const bySymbol = new Map<GraphSymbol, GraphDefinition>();
    const definitions = symbols.map((symbol, index) => {
        const id = 'S' + (index + 1);
        const parent = symbol.parent?.name ? symbol.parent.name + '.' : '';
        const line = symbol.line === null ? '' : ' L' + symbol.line;
        const definition = {
            id,
            symbol,
            label: `${id} ${parent}${symbol.name} ${files.get(symbol.file)}${line}`,
            fullLabel: `${id} ${parent}${symbol.name} ${files.get(symbol.file)?.startsWith('./') ? './' : ''}${symbol.file}${line}`,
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

    const used = new Set<GraphDefinition>();
    const ordered = relations.map(({ source, target, kind, ...fields }) => {
        const origin = resolve(source);
        const destination = target === null ? null : resolve(target);
        used.add(origin);
        if (destination) used.add(destination);
        const details = {
            target: destination?.label ?? null,
            ...fields,
            limitation: fields.limitation ?? undefined,
            technique: fields.technique ?? undefined,
            dynamic_kind: fields.dynamic_kind ?? undefined,
        };
        return { origin, destination, kind, details };
    });

    // Keep calls and imports adjacent, then order targets by definition, including parallel edges.
    ordered.sort(
        (a, b) =>
            byLocation(a.origin, b.origin) ||
            priority(a.kind) - priority(b.kind) ||
            compare(a.kind, b.kind) ||
            (a.destination && b.destination
                ? byLocation(a.destination, b.destination)
                : Number(!a.destination) - Number(!b.destination)) ||
            compare(JSON.stringify(a.details), JSON.stringify(b.details)),
    );

    for (let i = 0; i < ordered.length; ) {
        const { origin, destination, kind, details } = ordered[i]!;
        const source = origin.label;
        let count = 1;
        if (kind === 'contains') {
            while (
                count < maxContainsTargets &&
                ordered[i + count]?.origin === origin &&
                ordered[i + count]?.kind === kind
            )
                count++;
        }
        // A group, like a single edge, must fit in a fresh part with its complete dictionary.
        while (count > 1) {
            const group = ordered.slice(i, i + count);
            const required = new Set([origin]);
            for (const edge of group) if (edge.destination) required.add(edge.destination);
            const targets = group.map((edge) => edge.details);
            const text = `Relação ${JSON.stringify({ source, kind, targets })}\n\n`;
            const dictionary = [...required];
            if (fits(dictionary.map((entry) => entry.text).join('') + text)) {
                yield { section: 'grafo' as const, definitions: dictionary, text };
                break;
            }
            count = Math.ceil(count / 2);
        }
        if (count === 1) {
            const required = destination && destination !== origin ? [origin, destination] : [origin];
            let text = `Relação ${JSON.stringify({ source, kind, ...details })}\n\n`;
            // Calls and imports often point into another file. Keep the coordinates in the
            // edge itself when possible, even if the dictionary is far away in this part.
            if (priority(kind) < 2 && (source !== origin.fullLabel || destination?.label !== destination?.fullLabel)) {
                const full = `Relação ${JSON.stringify({ source: origin.fullLabel, kind, ...details, target: destination?.fullLabel ?? null })}\n\n`;
                if (fits(required.map((entry) => entry.text).join('') + full)) text = full;
            }
            yield { section: 'grafo' as const, definitions: required, text };
        }
        i += count;
    }
    for (const definition of definitions) {
        if (!used.has(definition)) yield { section: 'grafo' as const, text: definition.text };
    }
}
