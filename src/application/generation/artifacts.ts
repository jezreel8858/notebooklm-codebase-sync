import fs from 'node:fs';
import path from 'node:path';
import { createHash, type Hash } from 'node:crypto';
import packageMetadata from '../../../package.json' with { type: 'json' };
import { hashIdentity } from '../../shared/identity.ts';
import { errorMessage, isRecord } from '../../shared/validation.ts';
import { compare, permalink, relativePath } from '../../domain/paths.ts';
import { newWordCounter, countWordChunk, type WordCounter } from '../../domain/limits.ts';
import { writeJsonAtomic } from '../../infrastructure/runtime/runtime.ts';
import { decodeFile } from '../../infrastructure/filesystem/source-file.ts';
import type { Snapshot } from '../../domain/snapshot.ts';
import type { GraphSnapshot, GraphSymbol } from '../../domain/graph.ts';
import { DEFAULT_PACKAGING } from '../../domain/notebook.ts';
import { COMPACT_GRAPH_VERSION, DEFAULT_GRAPH_FORMAT, isSupportedPackaging } from '../../domain/artifact.ts';
import type { IntegrationProjection } from '../../domain/integration.ts';
import { renderIntegrationRecords } from '../integration/render.ts';
import { compactGraphLegend, compactGraphRecords, type GraphDefinition } from './compact-graph.ts';
import type {
    ManifestDocument,
    ArtifactSection,
    Evidence,
    GeneratedArtifact,
    GeneratedManifest,
    GenerationMetadata,
    GenerationTask,
    ManifestInventoryEntry,
    RepomixProfile,
    SelectedFile,
    TransportIdentity,
} from '../../domain/artifact.ts';
export { decodeFile } from '../../infrastructure/filesystem/source-file.ts';

type CodeBlock = Omit<Evidence, 'artifactKey'> & { text: string };
type ArtifactRecord = { section: ArtifactSection; text: string; definitions?: GraphDefinition[] } & (
    | Omit<Evidence, 'artifactKey'>
    | { id?: never }
);
type FitsSection = (section: ArtifactSection, text: string) => boolean;
interface PartSize {
    bytes: number;
    words: number;
    counter: WordCounter;
}
interface OpenPart {
    temporary: string;
    fd: number;
    hash: Hash;
    sections: Set<ArtifactSection>;
    graphIds: Set<string>;
    artifactKey: string;
    size: PartSize;
}
interface GenerateArtifactsOptions {
    task: GenerationTask;
    directory: string;
    meta: GenerationMetadata;
    snapshot: Snapshot;
    selected: Map<string, SelectedFile>;
    graph?: GraphSnapshot | null | undefined;
    integrations?: IntegrationProjection | undefined;
}

const SCHEMA_VERSION = 2;
const NAME_POLICY = 2;
const PRODUCER = `notebooklm-codebase-sync@${packageMetadata.version}`;
const MANIFEST = 'manifest.json';
const sectionHeadings = {
    codigo: '## Código\n\n',
    grafo: '## Grafo\n\n',
    indice: '## Índice\n\n',
    integracoes: '## Integrações\n\n',
};
const citationGuidance =
    'Copie as coordenadas fornecidas e cite trecho e fonte. Distinga evidência, interpretação e hipótese. ' +
    'Use uma revisão por repositório. A ausência nas fontes deixa a existência no repositório indeterminada. ' +
    'Análise estática. Chamadas de persistência e declarações transacionais não comprovam commit ou rollback.';
export const graphLimitations =
    'Local exato da chamada não informado pelo grafo. ' +
    'As coordenadas de nós são definições. analyzer_confidence é o escore original, sem interpretação probabilística. ' +
    'Campos dinâmicos ausentes deixam o comportamento dinâmico indeterminado. Uma relação calls não comprova execução.';

export function evidenceProfile(profile: RepomixProfile) {
    const output = profile.output ?? {};
    const flags = ['removeComments', 'removeEmptyLines', 'compress', 'showLineNumbers', 'truncateBase64'];
    const invalid = [
        ...flags.filter((key) => output[key] !== undefined && output[key] !== false).map((key) => `output.${key}`),
        ...['includeDiffs', 'includeLogs'].filter((key) => output.git?.[key]).map((key) => `output.git.${key}`),
    ];
    if (
        profile.input?.processors !== undefined &&
        (!Array.isArray(profile.input.processors) || profile.input.processors.length)
    )
        invalid.push('input.processors');
    if (profile.security?.enableSecurityCheck !== undefined && profile.security.enableSecurityCheck !== true) {
        invalid.push('security.enableSecurityCheck');
    }
    if (output.patterns?.some((pattern) => pattern.compress)) invalid.push('output.patterns.compress');
    if (invalid.length) throw new Error(`Opções incompatíveis com evidência verificável: ${invalid.join(', ')}`);
    const { filePath, splitOutput, instructionFilePath, ...canonicalOutput } = output;
    return {
        ...profile,
        output: {
            ...canonicalOutput,
            ...Object.fromEntries(flags.map((key) => [key, false])),
            style: 'json',
            files: true,
            filePathStyle: 'target-relative',
            copyToClipboard: false,
            git: { ...output.git, sortByChanges: false, includeDiffs: false, includeLogs: false },
        },
        security: { ...profile.security, enableSecurityCheck: true },
    };
}

function emptyCodeCoverage(detail: string) {
    return Object.assign(new Error(`EMPTY_CODE_COVERAGE: ${detail}`), { code: 'EMPTY_CODE_COVERAGE' });
}

export function selectCode(snapshot: Snapshot, result: unknown): Map<string, SelectedFile> {
    const files = isRecord(result) ? result['files'] : undefined;
    if (!isRecord(files)) {
        throw new Error('O JSON do Repomix deve conter files como objeto de caminho para string.');
    }
    const paths = Object.keys(files).sort(compare);
    if (!paths.length) throw emptyCodeCoverage('A seleção do Repomix está vazia.');
    const selected = new Map<string, SelectedFile>();
    for (const file of paths) {
        const entry = snapshot.inventory.get(relativePath(file));
        if (!entry || entry.reason || typeof files[file] !== 'string') {
            throw new Error(`Arquivo do Repomix fora do snapshot materializado: ${file}`);
        }
        const { repomixText, ...original } = decodeFile(snapshot, entry);
        if (files[file] !== repomixText) throw new Error(`Divergência entre Repomix e bytes originais: ${file}`);
        selected.set(file, { ...entry, ...original, inclusion: 'included' });
    }
    return selected;
}

function effectiveLimits({ enableRepomix, enableCodegraph, limits }: GenerationTask): {
    maxBytes: number;
    maxWords: number;
} {
    const { rmMaxBytes, rmMaxWords, dbMaxBytes, dbMaxWords } = limits;
    if (!enableCodegraph) return { maxBytes: rmMaxBytes, maxWords: rmMaxWords };
    if (dbMaxBytes === undefined || dbMaxWords === undefined) throw new Error('Limites do grafo indisponíveis.');
    if (!enableRepomix) return { maxBytes: dbMaxBytes, maxWords: dbMaxWords };
    return { maxBytes: Math.min(rmMaxBytes, dbMaxBytes), maxWords: Math.min(rmMaxWords, dbMaxWords) };
}

export function generationMetadata(
    snapshot: Pick<Snapshot, 'meta'>,
    task: GenerationTask,
    profiles: unknown,
    versions: Record<string, string>,
    generator: string,
    integrations?: Pick<IntegrationProjection, 'fingerprint'>,
): GenerationMetadata {
    if (task.packaging !== undefined && task.packaging !== DEFAULT_PACKAGING)
        throw new Error('packaging deve ser "hybrid".');
    if (task.graphFormat !== undefined && task.graphFormat !== DEFAULT_GRAPH_FORMAT)
        throw new Error('graphFormat deve ser "compact".');
    const metadata: Omit<GenerationMetadata, 'generation_id'> = {
        artifact_schema_version: SCHEMA_VERSION,
        producer: PRODUCER,
        ...snapshot.meta,
        profile: task.profile,
        profile_fingerprint: hashIdentity(profiles),
        tools: versions,
        generator,
        ...(integrations ? { integration_fingerprint: integrations.fingerprint } : {}),
        naming_policy: NAME_POLICY,
        source: task.sourceName,
        coverage_mode: task.enableRepomix ? (task.enableCodegraph ? 'code_and_graph' : 'code_only') : 'graph_only',
        packaging: {
            policy: task.packaging ?? DEFAULT_PACKAGING,
            ...(task.enableCodegraph && { graphFormat: COMPACT_GRAPH_VERSION }),
            ...effectiveLimits(task),
            ...(task.enableRepomix ? { moduleRoots: task.moduleRoots } : {}),
        },
    };
    return { ...metadata, generation_id: hashIdentity(metadata) };
}

export function transportMarker(record: TransportIdentity): string {
    return (
        `NLM_SYNC_V1 owner=${record.owner} operation=${record.operationId} artifact=${record.artifactKey} ` +
        `snapshot=${record.snapshotId} generation=${record.generationId} digest=${record.digest} END_NLM_SYNC_V1`
    );
}

const transportBudget =
    transportMarker({
        owner: 'a'.repeat(16),
        operationId: '00000000-0000-4000-8000-000000000000',
        artifactKey: 'a'.repeat(64),
        snapshotId: 'a'.repeat(64),
        generationId: 'a'.repeat(64),
        digest: 'a'.repeat(64),
    }) + '\n\n';

function partLabel(number: number): string {
    let label = '';
    while (number > 0) {
        number--;
        label = String.fromCharCode(97 + (number % 26)) + label;
        number = Math.floor(number / 26);
    }
    return label;
}

export function artifactTitle(source: string, index: number, total: number): string {
    const part = total > 1 ? `-parte-${partLabel(index + 1)}` : '';
    const title = relativePath(`${source}${part}.md`);
    if (title.includes('/') || title.includes('%') || /--sync-/i.test(title) || Buffer.byteLength(title) > 240) {
        throw new Error(`Nome público inválido: ${title}`);
    }
    return title;
}

export function lineLabel(line: number): string {
    return `L${String(line).padStart(6, '0')}`;
}

function callable(symbol: GraphSymbol): symbol is GraphSymbol & { line: number; end_line: number } {
    return (
        (symbol.kind === 'method' || symbol.kind === 'function') &&
        symbol.line !== null &&
        symbol.end_line != null &&
        symbol.end_line >= symbol.line
    );
}

/**
 * Keep the original block budget. Move a cut only if doing so avoids splitting
 * a callable without cutting another one or leaving a new tiny neighbour.
 */
function planCodeEnds(count: number, symbols: GraphSymbol[]): number[] {
    const boundaries = new Set<number>();
    const depth = new Int32Array(count + 1);
    for (const symbol of symbols) {
        if (symbol.line === null) continue;
        boundaries.add(symbol.line - 1);
        if (symbol.end_line != null) boundaries.add(symbol.end_line);
        if (callable(symbol) && symbol.line > 0 && symbol.end_line <= count) {
            depth[symbol.line] = depth[symbol.line]! + 1;
            depth[symbol.end_line] = depth[symbol.end_line]! - 1;
        }
    }
    // depth[n] is the number of callable scopes spanning the cut after line n.
    for (let n = 1; n <= count; n++) depth[n] = depth[n]! + depth[n - 1]!;
    const ends: number[] = [];
    for (let first = 1; first <= count; ) {
        const target = Math.min(first + 119, count);
        let end = target;
        if (target < count) {
            for (let d = 0; d <= 15; d++) {
                if (boundaries.has(target - d)) {
                    end = target - d;
                    break;
                }
                if (target + d <= count && boundaries.has(target + d)) {
                    end = target + d;
                    break;
                }
            }
        }
        ends.push(end);
        first = end + 1;
    }
    for (let i = 0; i + 1 < ends.length; i++) {
        const cut = ends[i]!;
        if (!depth[cut]) continue;
        const left = ends[i - 1] ?? 0;
        const right = ends[i + 1]!;
        const min = Math.max(left + Math.min(40, cut - left), right - 135);
        const max = Math.min(right - Math.min(40, right - cut), left + 135);
        for (let d = 1; d <= 30; d++) {
            if (cut - d >= min && !depth[cut - d]) {
                ends[i] = cut - d;
                break;
            }
            if (cut + d <= max && !depth[cut + d]) {
                ends[i] = cut + d;
                break;
            }
        }
    }
    return ends;
}

function renderCode(
    file: SelectedFile,
    meta: GenerationMetadata,
    first: number,
    last: number,
    symbols: GraphSymbol[],
    fragment?: { start: number; end: number; text: string },
): CodeBlock {
    const offsets = fragment ? ` UTF-16 [${fragment.start},${fragment.end})` : '';
    const id = hashIdentity([meta.repo_identity, meta.snapshot_id, file.path, first, last, offsets]);
    const coords = `${lineLabel(first)}–${lineLabel(last)}`;
    const code = fragment ? [fragment.text] : file.lines.slice(first - 1, last);
    const reference = permalink(meta, file.path, first, last);
    const scopes: string[] = [];
    const declarations: string[] = [];
    for (const symbol of symbols) {
        if (symbol.line === null || symbol.line > last) continue;
        if (symbol.line >= first) {
            declarations.push(JSON.stringify(symbol.qualified_name ?? symbol.name));
        } else if (callable(symbol) && symbol.end_line >= first && symbol.end_line <= file.line_count) {
            const name = JSON.stringify(symbol.qualified_name ?? symbol.name);
            const full = `${lineLabel(symbol.line)}–${lineLabel(symbol.end_line)}`;
            const here = `${lineLabel(first)}–${lineLabel(Math.min(last, symbol.end_line))}`;
            scopes.push(`${name} (continuação ${full}, neste bloco ${here})`);
        }
    }
    const labels = [...scopes, ...declarations];
    const symbolLine = labels.length ? `Símbolos: ${labels.join(', ')}\n` : '';
    const longestFence = code.reduce((longest, line) => {
        for (const run of line.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
        return longest;
    }, 2);
    const fence = '`'.repeat(longestFence + 1);
    return {
        id,
        path: file.path,
        first,
        last,
        ...(fragment ? { original_line: first, start_offset: fragment.start, end_offset: fragment.end } : {}),
        text:
            `### ${JSON.stringify(file.path)} · ${coords}\n\nEvidência: ${id}\n` +
            `Repositório: ${JSON.stringify(meta.repo_identity)}\nSnapshot: ${meta.snapshot_id}${meta.commit ? ` · commit ${meta.commit}` : ''}\n` +
            `Caminho: ${JSON.stringify(file.path)}\nLinhas originais: ${coords}\n` +
            (fragment ? `Continuação da linha original ${lineLabel(first)} · offsets${offsets}\n` : '') +
            symbolLine +
            (reference ? `Permalink: ${reference}\n` : '') +
            '\n' +
            fence +
            '\n' +
            code.map((line, i) => `${lineLabel(first + i)} | ${line}\n`).join('') +
            fence +
            '\n\n',
    };
}

export function* codeBlocks(
    file: SelectedFile,
    meta: GenerationMetadata,
    symbols: GraphSymbol[],
    fits: (text: string) => boolean,
): Generator<CodeBlock> {
    const ends = planCodeEnds(file.line_count, symbols);
    for (let first = 1, index = 0; first <= file.line_count; ) {
        let last = ends[index]!;
        let block = renderCode(file, meta, first, last, symbols);
        while (last > first && !fits(block.text)) {
            last = first + Math.floor((last - first) / 2);
            block = renderCode(file, meta, first, last, symbols);
        }
        // A symbol list is optional. It must never prevent publication of a single line.
        if (first === last && !fits(block.text)) block = renderCode(file, meta, first, first, []);
        if (fits(block.text)) {
            yield block;
        } else {
            const line = file.lines[first - 1]!;
            const active = symbols.filter((s) => callable(s) && s.line <= first && first <= s.end_line);
            for (let start = 0; start < line.length; ) {
                const minimum = start + (line.codePointAt(start)! > 0xffff ? 2 : 1);
                const scoped =
                    active.length &&
                    fits(
                        renderCode(file, meta, first, first, active, {
                            start,
                            end: minimum,
                            text: line.slice(start, minimum),
                        }).text,
                    );
                let low = start + 1;
                let high = line.length;
                let best;
                while (low <= high) {
                    const middle = Math.floor((low + high) / 2);
                    const end = /[\uDC00-\uDFFF]/.test(line[middle] ?? '') ? middle + 1 : middle;
                    const fragment = renderCode(file, meta, first, first, scoped ? active : [], {
                        start,
                        end,
                        text: line.slice(start, end),
                    });
                    if (fits(fragment.text)) {
                        best = fragment;
                        low = end + 1;
                    } else {
                        high = middle - 1;
                    }
                }
                if (!best) throw new Error(`O envelope de ${file.path}:${first} excede os limites físicos.`);
                yield best;
                start = best.end_offset!;
            }
            if (!line.length) throw new Error(`O envelope de ${file.path}:${first} excede os limites físicos.`);
        }
        if (last === ends[index]) index++;
        first = last + 1;
    }
}

function packProject(
    directory: string,
    meta: GenerationMetadata,
    header: string,
    records: (fits: FitsSection) => Generator<ArtifactRecord>,
    recordEvidence: (block: Evidence) => void,
    category: GeneratedArtifact['category'],
): GeneratedArtifact[] {
    const { maxBytes, maxWords } = meta.packaging;
    const append = (size: { bytes: number; counter: WordCounter }, text: string): PartSize | null => {
        const bytes = size.bytes + Buffer.byteLength(text);
        if (bytes > maxBytes) return null;
        const counter = { ...size.counter };
        const words = countWordChunk(text, counter);
        return words <= maxWords ? { bytes, words, counter } : null;
    };
    const envelope = append({ bytes: 0, counter: newWordCounter() }, transportBudget + header);
    if (!envelope) throw new Error(`Cabeçalho de ${meta.source} excede os limites efetivos.`);
    const fits = (section: ArtifactSection, text: string) => append(envelope, sectionHeadings[section] + text) !== null;
    const parts: Array<Omit<GeneratedArtifact, 'localPath' | 'displayTitle'> & { temporary: string }> = [];
    const temporaryFiles: string[] = [];
    let part: OpenPart | undefined;

    function closePart(): void {
        if (!part) return;
        const { fd, hash, artifactKey, temporary, sections, size } = part;
        part = undefined;
        fs.closeSync(fd);
        parts.push({
            temporary,
            artifactKey,
            kind: 'projeto',
            category,
            sections: [...sections],
            digest: hash.digest('hex'),
            uploadBytes: size.bytes,
            uploadWords: size.words,
        });
    }

    try {
        for (const { section, text: body, definitions, ...block } of records(fits)) {
            // A relation and the definitions missing from this part must fit as a single unit.
            const render = () => {
                let text = '';
                if (!part?.sections.has(section)) {
                    text = sectionHeadings[section];
                    if (section === 'grafo') text += compactGraphLegend;
                }
                for (const definition of definitions ?? []) {
                    if (!part?.graphIds.has(definition.id)) text += definition.text;
                }
                return text + body;
            };
            let text = render();
            let size = append(part?.size ?? envelope, text);
            if (!size && part) {
                closePart();
                text = render();
                size = append(envelope, text);
            }
            if (!size) throw new Error(`Registro de ${section} excede os limites efetivos em ${meta.source}.`);

            if (!part) {
                const temporary = path.join(directory, `.parte-${parts.length + 1}.tmp`);
                const fd = fs.openSync(temporary, 'wx', 0o600);
                temporaryFiles.push(temporary);
                part = {
                    temporary,
                    fd,
                    hash: createHash('sha256').update(header),
                    sections: new Set(),
                    graphIds: new Set(),
                    size,
                    artifactKey: hashIdentity([category, parts.length]),
                };
                fs.writeFileSync(fd, header);
            }
            fs.writeFileSync(part.fd, text);
            part.hash.update(text);
            part.size = size;
            part.sections.add(section);
            for (const definition of definitions ?? []) part.graphIds.add(definition.id);
            if (block.id) recordEvidence({ ...block, artifactKey: part.artifactKey });
        }
        if (part) closePart();

        const namedParts = parts.map(({ temporary, ...artifact }, index) => {
            const displayTitle = artifactTitle(meta.source + '-' + category, index, parts.length);
            const filename = path.join(directory, displayTitle);
            if (fs.lstatSync(filename, { throwIfNoEntry: false }))
                throw new Error(`Colisão de nome público: ${displayTitle}`);
            return { temporary, filename, artifact: { ...artifact, displayTitle, localPath: displayTitle } };
        });
        return namedParts.map(({ temporary, filename, artifact }) => {
            fs.renameSync(temporary, filename);
            return artifact;
        });
    } finally {
        if (part) fs.closeSync(part.fd);
        for (const filename of temporaryFiles) fs.rmSync(filename, { force: true });
    }
}

export function generateArtifacts({
    task,
    directory,
    meta,
    snapshot,
    selected,
    graph,
    integrations,
}: GenerateArtifactsOptions): GeneratedManifest {
    if (
        !isSupportedPackaging(meta.packaging, meta.coverage_mode) ||
        !!graph !== task.enableCodegraph ||
        !!graph !== (meta.coverage_mode !== 'code_only')
    )
        throw new Error('Empacotamento ou cobertura incompatível. Gere novamente com hybrid e compact.');
    if (task.enableRepomix && selected.size === 0) throw emptyCodeCoverage('A seleção do Repomix está vazia.');
    if (integrations && meta.integration_fingerprint !== integrations.fingerprint) {
        throw new Error('Projeção de integrações difere da identidade da geração.');
    }

    const inventory: ManifestInventoryEntry[] = [...snapshot.inventory.values()].map((entry) => {
        const file = selected.get(entry.path);
        if (file) {
            const { lines, reason, ...details } = file;
            return details;
        }
        return {
            ...entry,
            inclusion: 'not_exported',
            reason: entry.reason ?? (task.enableRepomix ? 'not_exported_by_repomix' : 'code_disabled'),
            reasonDetailAvailable: !!entry.reason || !task.enableRepomix,
        };
    });
    const coverage = {
        code: { enabled: task.enableRepomix, included: selected.size, not_exported: inventory.length - selected.size },
        graph: graph?.coverage ?? { enabled: false },
        transformations:
            'BOM retirado da apresentação, CRLF exibido como LF, numeração de linhas e continuação explícita.',
    };
    const header =
        `# ${meta.source}\n\n` +
        Object.entries(meta)
            .map(([key, value]) => `${key}: ${JSON.stringify(value)}\n`)
            .join('') +
        '\n' +
        `Cobertura: ${JSON.stringify(coverage)}\n\n` +
        citationGuidance +
        '\n\n' +
        (meta.snapshot_type === 'local' ? 'Bytes locais congelados, sem equivalência comprovada com commit.\n\n' : '') +
        (graph ? graphLimitations + '\n\n' : '');
    const symbols = graph?.symbols ?? [];
    const symbolsByFile = new Map<string, GraphSymbol[]>();
    for (const symbol of symbols) {
        if (!symbolsByFile.has(symbol.file)) symbolsByFile.set(symbol.file, []);
        if (symbol.line !== null) symbolsByFile.get(symbol.file)!.push(symbol);
    }

    const evidence: Evidence[] = [];
    const evidenceByPath = new Map<string, Evidence[]>();
    function recordEvidence(block: Evidence): void {
        evidence.push(block);
        if (!evidenceByPath.has(block.path)) evidenceByPath.set(block.path, []);
        evidenceByPath.get(block.path)!.push(block);
    }

    function* codeRecords(fits: FitsSection): Generator<ArtifactRecord> {
        let previousModule;
        for (const file of [...selected.values()].sort((a, b) => compare(a.path, b.path))) {
            const module = task.moduleRoots.find((root) => file.path.startsWith(`${root}/`));
            const moduleHeading = module && module !== previousModule ? `### Módulo ${JSON.stringify(module)}\n\n` : '';
            previousModule = module;
            let prefix =
                moduleHeading +
                `Arquivo: ${JSON.stringify(file.path)} · ${file.line_count} linhas · SHA-256 ${file.raw_sha256}\n\n`;
            if (!file.line_count) yield { section: 'codigo', text: prefix };
            for (const block of codeBlocks(file, meta, symbolsByFile.get(file.path) ?? [], (text) =>
                fits('codigo', prefix + text),
            )) {
                yield { ...block, section: 'codigo', text: prefix + block.text };
                prefix = '';
            }
        }
    }

    function* contextRecords(fits: FitsSection): Generator<ArtifactRecord> {
        if (integrations) {
            for (const text of renderIntegrationRecords(integrations, (text) => fits('integracoes', text))) {
                yield { section: 'integracoes', text };
            }
        }
        if (graph) {
            yield* compactGraphRecords(graph, (text) => fits('grafo', compactGraphLegend + text));
            if (!symbols.length && !graph.relations.length)
                yield {
                    section: 'grafo',
                    text: 'Nenhum símbolo ou relação na cobertura publicável do analisador.\n\n',
                };
        }

        if (!inventory.length) yield { section: 'indice', text: 'Nenhum arquivo inventariado no snapshot.\n\n' };
        for (const entry of inventory) {
            const detail = entry.inclusion === 'included' ? `incluído, ${entry.line_count} linhas` : entry.reason;
            const module = task.moduleRoots.find((root) => entry.path.startsWith(root + '/'));
            if (module) yield { section: 'indice', text: 'Módulo ' + JSON.stringify(module) + '\n\n' };
            yield { section: 'indice', text: `Arquivo: ${JSON.stringify(entry.path)} · ${detail}\n\n` };
            for (const block of evidenceByPath.get(entry.path) ?? []) {
                const lines = `${lineLabel(block.first)}–${lineLabel(block.last)}`;
                const offsets = block.original_line ? ` · UTF-16 [${block.start_offset},${block.end_offset})` : '';
                yield {
                    section: 'indice',
                    text: `Evidência ${JSON.stringify(block.path)} · ${lines}${offsets} · ${block.id}\n\n`,
                };
            }
        }
        for (const symbol of symbols) {
            const matching = evidenceByPath
                .get(symbol.file)
                ?.find(({ first, last }) => symbol.line !== null && first <= symbol.line && symbol.line <= last);
            const reference = matching?.id ?? symbol.reference ?? 'coordenada indisponível';
            const line = symbol.line === null ? '' : ` · ${lineLabel(symbol.line)}`;
            yield {
                section: 'indice',
                text: `Símbolo: ${JSON.stringify(symbol.qualified_name ?? symbol.name)} · ${JSON.stringify(symbol.file)}${line} · ${reference}\n\n`,
            };
        }
    }

    // Collect evidence while writing code, then render its coordinates in the structural index.
    const artifacts: GeneratedArtifact[] = [];
    try {
        for (const [category, records] of [
            ['code', codeRecords],
            ['context', contextRecords],
        ] as const) {
            const parts = packProject(directory, meta, header, records, recordEvidence, category);
            for (const part of parts) artifacts.push(part);
        }
    } catch (error) {
        // Code parts have already been named when the context cannot fit.
        for (const part of artifacts) fs.rmSync(path.join(directory, part.localPath), { force: true });
        throw error;
    }
    const manifest = {
        ...meta,
        coverage,
        inventory,
        artifacts,
        evidence,
        ...(symbols.length && {
            symbols: symbols.map(({ name, qualified_name, file }) => ({
                name,
                qualified_name: qualified_name ?? null,
                file,
            })),
        }),
        ...(integrations ? { integrations } : {}),
    };
    writeJsonAtomic(path.join(directory, MANIFEST), manifest);
    return manifest;
}

export function validateCodeCoverage(value: unknown): void {
    const manifest = isRecord(value) ? value : {};
    const schema = manifest?.artifact_schema_version;
    if (schema !== 1 && schema !== SCHEMA_VERSION) throw new Error('Schema de artefatos desconhecido no manifesto.');
    const mode = manifest.coverage_mode;
    if (mode === 'graph_only') return;
    if (mode !== 'code_only' && mode !== 'code_and_graph') throw new Error('Modo de cobertura inválido no manifesto.');
    const coverage = isRecord(manifest['coverage']) ? manifest['coverage'] : {};
    const code = isRecord(coverage['code']) ? coverage['code'] : {};
    const inventory = manifest.inventory;
    if (
        code.enabled !== true ||
        typeof code.included !== 'number' ||
        !Number.isInteger(code.included) ||
        code.included <= 0 ||
        !Array.isArray(inventory) ||
        code.included !==
            inventory.filter((entry: unknown) => isRecord(entry) && entry['inclusion'] === 'included').length ||
        code.not_exported !== inventory.length - code.included ||
        !Array.isArray(manifest.artifacts) ||
        !manifest.artifacts.some((value: unknown) => {
            if (!isRecord(value)) return false;
            return schema === 1
                ? value['kind'] === 'codigo'
                : value['kind'] === 'projeto' &&
                      Array.isArray(value['sections']) &&
                      value['sections'].includes('codigo');
        })
    ) {
        throw emptyCodeCoverage('Cobertura de código ausente ou inconsistente no manifesto.');
    }
}

export function readManifest(directory: string): ManifestDocument {
    const file = path.join(directory, MANIFEST);
    if (!fs.lstatSync(directory).isDirectory() || !fs.lstatSync(file).isFile())
        throw new Error('Manifesto fora do diretório gerenciado.');
    let manifest: unknown;
    try {
        manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        throw new Error('Manifesto de artefatos inválido.');
    }
    return validateManifest(manifest, directory);
}

export function validateManifest(manifest: unknown, directory: string): ManifestDocument {
    if (
        !isRecord(manifest) ||
        typeof manifest.generation_id !== 'string' ||
        manifest.generation_id !== path.basename(directory) ||
        typeof manifest.snapshot_id !== 'string' ||
        !/^[a-f0-9]{64}$/.test(manifest.snapshot_id)
    ) {
        throw new Error('Identidade do manifesto inválida.');
    }
    validateCodeCoverage(manifest);
    if (!Array.isArray(manifest.artifacts) || !manifest.artifacts.length) throw new Error('Manifesto sem artefatos.');
    const keys = new Set<string>();
    const titles = new Set<string>();
    const artifacts = manifest.artifacts.map((value: unknown) => {
        if (!isRecord(value)) throw new Error('Metadados de artefato inválidos no manifesto.');
        const artifact = value;
        const name = relativePath(artifact.localPath);
        const title = name.normalize('NFC').toLowerCase();
        if (
            name.includes('/') ||
            name !== artifact.displayTitle ||
            !name.endsWith('.md') ||
            titles.has(title) ||
            typeof artifact.digest !== 'string' ||
            !/^[a-f0-9]{64}$/.test(artifact.digest) ||
            typeof artifact.artifactKey !== 'string' ||
            !/^[a-f0-9]{64}$/.test(artifact.artifactKey) ||
            keys.has(artifact.artifactKey)
        ) {
            throw new Error('Metadados de artefato inválidos no manifesto.');
        }
        titles.add(title);
        keys.add(artifact.artifactKey);
        return {
            ...artifact,
            artifactKey: artifact.artifactKey,
            digest: artifact.digest,
            displayTitle: name,
            localPath: name,
        };
    });
    // Legacy manifests may omit producer metadata. Only the validated publication
    // identity is exposed as typed data; remaining metadata deliberately stays unknown.
    return { ...manifest, generation_id: manifest.generation_id, snapshot_id: manifest.snapshot_id, artifacts };
}

export function cleanupArtifacts(
    territory: string,
    keep: string,
    warn: (message: string) => void,
    retire?: (generation: string) => boolean,
): void {
    for (const entry of fs.readdirSync(territory, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === keep || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
        const directory = path.join(territory, entry.name);
        try {
            const manifest = readManifest(directory);
            if (retire && !retire(entry.name)) continue;
            for (const { localPath } of manifest.artifacts) fs.rmSync(path.join(directory, localPath), { force: true });
            if (fs.readdirSync(directory).every((name) => name === MANIFEST)) {
                fs.unlinkSync(path.join(directory, MANIFEST));
                fs.rmdirSync(directory);
            }
        } catch (error) {
            warn(`Limpeza local pendente em ${entry.name}: ${errorMessage(error)}`);
        }
    }
}
