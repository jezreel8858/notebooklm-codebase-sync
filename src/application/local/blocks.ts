import { isSupportedPackaging, type GeneratedManifest, type Evidence } from '../../domain/artifact.ts';
import { relativePath } from '../../domain/paths.ts';
import { hashIdentity, sha256 } from '../../shared/identity.ts';
import { isRecord } from '../../shared/validation.ts';
import { lineLabel } from '../generation/artifacts.ts';
import { maxContainsTargets } from '../generation/compact-graph.ts';
import { ensure } from './verified-file.ts';

export interface LocalBlock {
    ref: string;
    project: string;
    artifact: string;
    path: string;
    first: number;
    last: number;
    kind: 'code' | 'configuration' | 'inventory' | 'coverage' | 'symbol' | 'graph' | 'fact' | 'relation';
    id?: string;
    symbol?: string;
    original_line?: number;
    start_offset?: number;
    end_offset?: number;
    offset: number;
    size: number;
    digest: string;
}

type Location = Pick<
    LocalBlock,
    'kind' | 'path' | 'first' | 'last' | 'symbol' | 'id' | 'original_line' | 'start_offset' | 'end_offset'
>;
const maxBytes = 3072;
const forbidden =
    /(?:^|\/)(?:\.env(?:\..*)?|\.aws|\.ssh|\.gnupg|\.npmrc|\.netrc|\.git-credentials|\.docker|\.pipeline-runtime|\.artifacts|\.integrations|\.kube|\.pypirc|id_(?:rsa|ed25519)|(?:secrets?|credentials?)(?:\..*)?|.*\.(?:pem|key|p12|pfx|jks|keystore)|pipeline\.config\.ts)(?:\/|$)/i;
const secret =
    /-----BEGIN [\w ]*PRIVATE KEY-----|(?:gh[pousr]_|github_pat_|sk-)[\w-]{20,}|AKIA[A-Z0-9]{16}|:\/\/[^/\s]+:[^/\s]+@|(?:password|passwd|client[_-]?secret|api[_-]?key|access[_-]?token|secret|token)["']?\s*[:=]\s*["']?[\w+/_.-]{4,}|bearer\s+[\w.-]{12,}/i;
export function privatePath(file: string) {
    return forbidden.test(relativePath(file));
}

function graphObject(json: string) {
    let value: unknown;
    try {
        value = JSON.parse(json);
    } catch {
        throw Error('LOCAL_ARTIFACT_INTEGRITY');
    }
    ensure(isRecord(value));
    return value;
}

function graphSymbol(json: string) {
    const value = graphObject(json);
    const { file, name, line, end_line, qualified_name, parent } = value;
    ensure(typeof file === 'string' && file.length && typeof name === 'string' && name.length);
    ensure(line === null || (typeof line === 'number' && Number.isSafeInteger(line) && line > 0));
    ensure(
        end_line == null ||
            (line !== null && typeof end_line === 'number' && Number.isSafeInteger(end_line) && end_line >= line),
    );
    ensure(qualified_name == null || typeof qualified_name === 'string');
    ensure(parent == null || (isRecord(parent) && typeof parent.name === 'string'));
    let sensitive = secret.test(json) || privatePath(file);
    if (parent != null) {
        ensure(typeof parent.file === 'string');
        sensitive ||= privatePath(parent.file);
    }
    return { file, name, line, end_line, qualified_name, parentName: parent?.name, sensitive };
}

function graphFields(fields: Record<string, unknown>) {
    const { analyzer_confidence, dynamic, limitation, technique, dynamic_kind } = fields;
    ensure(analyzer_confidence === null || typeof analyzer_confidence === 'number');
    ensure(dynamic === null || typeof dynamic === 'number');
    for (const value of [limitation, technique, dynamic_kind]) ensure(value == null || typeof value === 'string');
}

// The ID is stable across the generation, but only definitions in this part may resolve an edge.
function graphPart(digests: Map<string, string>) {
    const definitions = new Map<string, ReturnType<typeof graphSymbol>>();
    function endpoint(value: unknown) {
        ensure(typeof value === 'string');
        const id = value.split(' ', 1)[0]!;
        const node = definitions.get(id);
        ensure(node);
        const prefix = `${id} ${node.parentName ? node.parentName + '.' : ''}${node.name} `;
        const line = node.line === null ? '' : ` L${node.line}`;
        ensure(value.startsWith(prefix) && value.endsWith(line));
        const suffix = value.slice(prefix.length, value.length - line.length);
        ensure(suffix && (suffix === './' + node.file || ('/' + node.file).endsWith('/' + suffix)));
        return node;
    }
    return (record: string) => {
        if (record.startsWith('Relação ')) {
            const { source, target, targets, kind, ...fields } = graphObject(record.slice(8));
            ensure(typeof kind === 'string' && kind.length);
            const node = endpoint(source);
            if (targets === undefined) {
                graphFields(fields);
                return [
                    {
                        node,
                        target: target === null ? null : endpoint(target),
                        kind,
                        offset: 0,
                        size: Buffer.byteLength(record),
                    },
                ];
            }
            ensure(kind === 'contains' && target === undefined && !Object.keys(fields).length);
            ensure(Array.isArray(targets) && targets.length >= 2 && targets.length <= maxContainsTargets);
            // Index only the physical bytes of one child. The descriptor carries the shared origin
            // and kind. Reading a public edge must never expose any neighbouring private target.
            const prefix = `Relação {"source":${JSON.stringify(source)},"kind":"contains","targets":[`;
            ensure(record === prefix + JSON.stringify(targets).slice(1) + '}');
            let offset = Buffer.byteLength(prefix);
            return targets.map((item) => {
                ensure(isRecord(item) && !('source' in item || 'kind' in item || 'targets' in item));
                graphFields(item);
                const target = item.target === null ? null : endpoint(item.target);
                const size = Buffer.byteLength(JSON.stringify(item));
                const edge = { node, target, kind, offset, size };
                offset += size + 1;
                return edge;
            });
        }
        const body = record.slice(8);
        const id = body.split(' ', 1)[0]!;
        ensure(/^S[1-9]\d*$/.test(id) && !definitions.has(id));
        const json = body.slice(id.length + 1);
        const node = graphSymbol(json);
        const digest = sha256(json);
        ensure(!digests.has(id) || digests.get(id) === digest);
        digests.set(id, digest);
        definitions.set(id, node);
        return [{ node, target: null, kind: null, offset: 0, size: Buffer.byteLength(record) }];
    };
}

// One parser for new and adopted schema-2 generations. Numbered source lines cannot
// start a heading, a fence or an empty record. Consume the complete declared block.
function code(
    bytes: Buffer,
    offset: number,
    evidence: Evidence,
    add: (where: Location, offset: number, size: number) => void,
    excluded: Set<string>,
    previous: { tail: string },
) {
    const { id, path, first, last, start_offset, end_offset } = evidence;
    const kind = /\.(?:json|ya?ml|properties|toml|ini|xml)$/i.test(path) ? 'configuration' : 'code';
    const line = () => {
        const end = bytes.indexOf(10, offset);
        ensure(end >= offset);
        const body = bytes.toString('utf8', offset, end);
        offset = end + 1;
        return body;
    };
    ensure(line() === 'Evidência: ' + id && line().startsWith('Repositório: ') && line().startsWith('Snapshot: '));
    ensure(
        line() === 'Caminho: ' + JSON.stringify(path) &&
            line() === 'Linhas originais: ' + lineLabel(first) + '–' + lineLabel(last),
    );
    if (start_offset !== undefined)
        ensure(
            line() ===
                `Continuação da linha original ${lineLabel(first)} · offsets UTF-16 [${start_offset},${end_offset})`,
        );
    let header = line();
    const symbol = header.startsWith('Símbolos: ') ? header.slice(10, 522) : undefined;
    if (symbol) header = line();
    if (header.startsWith('Permalink: ')) header = line();
    ensure(!header);
    const fence = line();
    ensure(/^`{3,}$/.test(fence));
    const common = { id, path, kind, ...(symbol && { symbol }) } as const;
    let from = first,
        start = offset,
        budget = 0;
    function flush(until: number, end: number) {
        if (end > start) add({ ...common, first: from, last: until }, start, end - start);
        from = until + 1;
        start = end;
        budget = 0;
    }
    for (let n = first; n <= last; n++) {
        const position = offset;
        const body = line(),
            prefix = lineLabel(n) + ' | ';
        ensure(body.startsWith(prefix));
        const content = body.slice(prefix.length);
        // A physical part can split a sensitive pattern in the middle of a line.
        const probe = (start_offset ? previous.tail : '') + content;
        if (secret.test(probe)) excluded.add(path);
        previous.tail = start_offset === undefined ? '' : probe.slice(-256);
        const cost = Buffer.byteLength(JSON.stringify(body)) + 2;
        if (cost + budget > maxBytes || start_offset !== undefined) flush(n - 1, position);
        if (cost <= maxBytes && start_offset === undefined) {
            budget += cost;
            continue;
        }
        // Fragments are UTF-16 coordinates in the original line. Physical seeks
        // always count the UTF-8 bytes written after the numbered prefix.
        const origin = start_offset ?? 0;
        ensure(start_offset === undefined || (first === last && origin + content.length === end_offset));
        let at = position + Buffer.byteLength(prefix),
            begin = origin,
            consumed = 0,
            size = 0;
        const fragment = () => {
            add(
                { ...common, first: n, last: n, original_line: n, start_offset: begin, end_offset: origin + consumed },
                at,
                size,
            );
            at += size;
            begin = origin + consumed;
            size = budget = 0;
        };
        for (const character of content) {
            const length = Buffer.byteLength(JSON.stringify(character)) - 2;
            if (budget + length > maxBytes) fragment();
            size += Buffer.byteLength(character);
            budget += length;
            consumed += character.length;
        }
        if (size) fragment();
        from = n + 1;
        start = offset;
    }
    flush(last, offset);
    ensure(line() === fence && line() === '');
    return offset;
}

/** Only physical coordinates, digests and structural descriptors survive in SQLite. */
export function blockIndex(project: string, manifest: GeneratedManifest) {
    ensure(isSupportedPackaging(manifest.packaging, manifest.coverage_mode));
    const graphDigests = new Map<string, string>();
    const graphTargets = new Map<LocalBlock, string>();
    const categories = new Map(manifest.artifacts.map((part) => [part.artifactKey, part.category]));
    const inventory = new Map(manifest.inventory.map((item) => [item.path, item]));
    const excluded = new Set(manifest.inventory.filter((item) => privatePath(item.path)).map((item) => item.path));
    const facts = new Map(manifest.integrations?.facts.map((item) => [item.id, item]));
    const relations = new Map(manifest.integrations?.relations.map((item) => [item.id, item]));
    const evidence = new Map<string, Evidence[]>();
    const ids = new Set<string>();
    const continuation = { tail: '' };
    let filtered = manifest.inventory.some((item) => item.inclusion === 'included' && excluded.has(item.path));
    function skip() {
        filtered = true;
    }
    const indexed: LocalBlock[] = [];
    const seen = new Set<string>();
    for (const e of manifest.evidence) {
        const file = inventory.get(e.path);
        const fragment = e.original_line === undefined ? '' : ` UTF-16 [${e.start_offset},${e.end_offset})`;
        ensure(file?.inclusion === 'included' && e.first > 0 && e.first <= e.last && e.last <= (file.line_count ?? 0));
        ensure(
            !ids.has(e.id) &&
                hashIdentity([manifest.repo_identity, manifest.snapshot_id, e.path, e.first, e.last, fragment]) ===
                    e.id,
        );
        ids.add(e.id);
        if (!evidence.has(e.artifactKey)) evidence.set(e.artifactKey, []);
        evidence.get(e.artifactKey)!.push(e);
    }
    function index(artifact: string, bytes: Buffer) {
        const category = categories.get(artifact);
        ensure(category === 'code' || category === 'context');
        const graph = category === 'context' && manifest.packaging.graphFormat ? graphPart(graphDigests) : undefined;
        const add = (where: Location, offset: number, size: number) => {
            if (
                where.path &&
                (privatePath(where.path) ||
                    excluded.has(where.path) ||
                    (manifest.coverage.code.enabled && inventory.get(where.path)?.inclusion !== 'included'))
            )
                return skip();
            if (size <= 0 || size > maxBytes || secret.test(where.symbol ?? '')) return skip();
            const segment = bytes.subarray(offset, offset + size);
            if (where.kind !== 'code' && where.kind !== 'configuration') {
                const text = segment.toString();
                if (secret.test(text) || Buffer.byteLength(JSON.stringify(text)) > maxBytes) return skip();
            }
            const metadata = { project, artifact, ...where, offset, size, digest: sha256(segment) };
            const block = { ref: hashIdentity(metadata), ...metadata };
            indexed.push(block);
            return block;
        };
        const records = evidence.get(artifact) ?? [];
        let ordinal = 0;
        for (let offset = 0; offset < bytes.length; ) {
            const start = offset,
                end = bytes.indexOf('\n\n', offset);
            ensure(end >= offset);
            const record = bytes.toString('utf8', start, end);
            offset = end + 2;
            const save = (where: Location, length = end - start) => add(where, start, length);
            const heading = record.split('\n', 1)[0]!;
            if (record.startsWith('### "')) {
                const e = records[ordinal++];
                ensure(
                    category === 'code' &&
                        e &&
                        record === `### ${JSON.stringify(e.path)} · ${lineLabel(e.first)}–${lineLabel(e.last)}`,
                );
                offset = code(bytes, offset, e, add, excluded, continuation);
            } else if (record.startsWith('Cobertura: ') && !seen.has('coverage')) {
                ensure(record === 'Cobertura: ' + JSON.stringify(manifest.coverage));
                save({ kind: 'coverage', path: '', first: 0, last: 0 });
                seen.add('coverage');
            } else if (record.startsWith('Arquivo: ')) {
                if (record.includes(' · SHA-256 ')) continue;
                const path = JSON.parse(record.slice(9, record.lastIndexOf(' · '))) as string;
                if (inventory.get(path)?.inclusion === 'included') save({ kind: 'inventory', path, first: 0, last: 0 });
            } else if (record.startsWith('Símbolo ') || record.startsWith('Relação ')) {
                ensure(graph);
                for (const { node, target, kind, offset: relative, size } of graph(record)) {
                    if (
                        node.sensitive ||
                        target?.sensitive ||
                        (target &&
                            manifest.coverage.code.enabled &&
                            inventory.get(target.file)?.inclusion !== 'included')
                    ) {
                        skip();
                        continue;
                    }
                    const symbol = node.qualified_name ?? node.name;
                    const block = add(
                        {
                            kind: kind ? 'graph' : 'symbol',
                            path: node.file,
                            first: node.line ?? 0,
                            last: node.end_line ?? node.line ?? 0,
                            symbol: kind ? `${symbol} ${kind} ${target?.name ?? ''}` : symbol,
                        },
                        start + relative,
                        size,
                    );
                    if (block && target) graphTargets.set(block, target.file);
                }
            } else if (
                heading.startsWith('### Fato de integração ') &&
                !record.includes('\nEvidência de integração: ')
            ) {
                const id = heading.slice(heading.lastIndexOf(' ') + 1);
                const fact = facts.get(id),
                    e = fact?.evidence[0];
                if (
                    fact &&
                    e?.repoIdentity === manifest.repo_identity &&
                    e.snapshotId === manifest.snapshot_id &&
                    !fact.evidence.some((ev) => privatePath(ev.path))
                ) {
                    save({
                        kind: 'fact',
                        id,
                        path: e.path,
                        first: e.first,
                        last: e.last,
                        symbol: [fact.kind, fact.symbol, ...record.split('\n').slice(1)]
                            .filter(Boolean)
                            .join(' ')
                            .slice(0, 512),
                    });
                }
            } else if (heading.startsWith('### Integração ')) {
                const id = heading.slice(heading.lastIndexOf(' ') + 1);
                const relation = relations.get(id);
                if (relation && !seen.has(id)) {
                    // Never expose excerpts from a different participant through this project.
                    save(
                        {
                            kind: 'relation',
                            id,
                            path: '',
                            first: 0,
                            last: 0,
                            symbol: relation.protocol + ' ' + relation.resolution,
                        },
                        Buffer.byteLength(heading),
                    );
                    seen.add(id);
                }
            }
        }
        ensure(ordinal === records.length);
        evidence.delete(artifact);
    }
    return {
        index,
        finish() {
            ensure(!evidence.size && seen.has('coverage'));
            const blocks = indexed.filter(
                (item) => !excluded.has(item.path) && !excluded.has(graphTargets.get(item) ?? ''),
            );
            return { blocks, filtered: filtered || blocks.length !== indexed.length };
        },
    };
}
