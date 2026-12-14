type Project = { title: string; groups: number[]; count: number; by_title?: boolean };

export function sourcePicker(total: number, projects: boolean, initial: boolean) {
    return {
        ...(initial && {
            mode: {
                question: 'Como deseja selecionar as ' + total + ' fontes?',
                options: [
                    'Escolher por projeto',
                    'Usar todas as ' + total + ' fontes',
                    'Pesquisar por título',
                    'Escolher por grupo original',
                ],
            },
        }),
        question: projects
            ? 'Quais projetos ou fontes avulsas deseja usar? Marque uma ou mais opções.'
            : 'Quais grupos deseja usar? Marque uma ou mais opções.',
    };
}

export function sourceLabel(name: string, count: number) {
    return name + ' (' + count + (count === 1 ? ' fonte)' : ' fontes)');
}

const layers = new Map([
    ['backend', 'Backend'],
    ['frontend', 'UI'],
    ['ui', 'UI'],
]);
const spelling = new Map([
    ['orcamento', 'orçamento'],
    ['parametrizacao', 'parametrização'],
    ['pecas', 'peças'],
    ['permissao', 'permissão'],
    ['transmissao', 'transmissão'],
]);

function projectName(title: string) {
    const words = title
        .replace(/\.md$/i, '')
        .split(/[-_ ]+/)
        .filter(Boolean);
    const first = layers.get(words[0]?.toLowerCase() ?? '');
    const last = layers.get(words.at(-1)?.toLowerCase() ?? '');
    if (first) words.shift();
    if (last && (!first || first === last) && words.length) words.pop();
    return { layer: first ?? last, words };
}

// Only shorten display names. Resolve collisions across the entire catalog before filtering or paging.
export function projectOptions(rows: Project[]) {
    const names = rows.map((row) => projectName(row.title));
    const prefixes = new Map<string, string[]>();
    const shared = new Set<string>();
    for (const { layer, words } of names) {
        if (!layer || !words.length) continue;
        const prefix = prefixes.get(layer);
        if (!prefix) prefixes.set(layer, words.slice(0, -1));
        else {
            shared.add(layer);
            const end = prefix.findIndex((word, i) => i === words.length - 1 || word !== words[i]);
            if (end >= 0) prefix.length = end;
        }
    }
    const seen = new Set<string>(),
        duplicates = new Set<string>();
    const options = rows.map((row, i) => {
        const { layer, words } = names[i]!;
        const prefix = prefixes.get(layer ?? '') ?? [];
        const skip = prefix.length >= (layer && shared.has(layer) ? 2 : 4) ? prefix.length : 0;
        const short = words
            .slice(skip)
            .map((word) => spelling.get(word) ?? word)
            .join(' ');
        const name = layer ? (short ? layer + ' · ' + short[0]!.toUpperCase() + short.slice(1) : layer) : row.title;
        const key = name.toLowerCase();
        if (seen.has(key)) duplicates.add(key);
        seen.add(key);
        return { row, name, key };
    });
    return options
        .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR') || a.row.groups[0]! - b.row.groups[0]!)
        .map(({ row, name, key }) => ({
            ...row,
            label: sourceLabel(duplicates.has(key) ? name + ' · grupo ' + row.groups[0] : name, row.count),
        }));
}
