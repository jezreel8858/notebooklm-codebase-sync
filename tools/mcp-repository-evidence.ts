import fs from 'node:fs';
import path from 'node:path';
import { privatePath } from '../src/application/local/blocks.ts';
import { repoIdentity } from '../src/domain/paths.ts';
import { sha256 } from '../src/shared/identity.ts';
import { sourceBytes, sourceEncoding } from '../src/infrastructure/filesystem/source-encoding.ts';
import { createDiagnosticSanitizer } from '../src/infrastructure/runtime/process-diagnostics.ts';
import { contained, physicalLines, safeSourcePath, type GitRead } from './lt-evidence-core.ts';
import type { Finding, Location } from './mcp-citations.ts';
import type { RepositoryPin } from './mcp-citation-scope.ts';

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export function checkedClone(root: string, pin: RepositoryPin, git: GitRead) {
    if (!oid.test(pin.commit) || !oid.test(pin.tree) || !/^repo-[\w.-]+$/.test(pin.clone)) return;
    const dir = contained(root, 'repos/' + pin.clone);
    if (!dir || !fs.lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false })?.isDirectory()) return;
    const read = (args: string[]) => git(dir, args)?.toString('utf8').trim();
    const top = read(['rev-parse', '--show-toplevel']);
    const origin = read(['config', '--local', '--get', 'remote.origin.url']);
    if (
        !top ||
        fs.realpathSync.native(top) !== fs.realpathSync.native(dir) ||
        !origin ||
        repoIdentity(origin, root) !== pin.identity ||
        read(['rev-parse', '--verify', pin.commit + '^{tree}']) !== pin.tree
    )
        return;
    return dir;
}

function readSource(dir: string, pin: RepositoryPin, target: Location, git: GitRead) {
    const file = safeSourcePath(target.path);
    if (privatePath(file)) return;
    const listing = git(dir, ['ls-tree', '-z', target.commit, '--', file]);
    const match =
        listing && /^100(?:644|755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t([^\0]+)\0$/.exec(listing.toString('utf8'));
    if (!match || match[2] !== file) return;
    const bytes = git(dir, ['cat-file', 'blob', match[1]!]);
    return bytes && sourceRows(bytes, pin, file);
}

export function sourceRows(bytes: Buffer, pin: RepositoryPin, file: string) {
    if (bytes.length > 2 * 1024 * 1024) return;
    const entry = pin.sources?.get(file);
    if (pin.sources && (!entry || entry.raw_sha256 !== sha256(bytes))) return;
    let rows: string[];
    try {
        // Frozen batches pre-dating encoding metadata were strictly UTF-8. Never re-detect a blob.
        const encoding = sourceEncoding(entry?.encoding === undefined ? 'utf-8' : entry.encoding);
        if (encoding === 'auto') return;
        const source = sourceBytes(bytes, encoding);
        if (!source || source.encoding !== encoding) return;
        rows = physicalLines(source.utf8);
        if (entry && entry.line_count !== rows.length) return;
    } catch {
        return;
    }
    if (
        rows.some((l) =>
            /-----BEGIN .*PRIVATE KEY-----|(?:gh[pousr]_|github_pat_|sk-)[\w-]{20,}|AKIA[A-Z0-9]{16}|:\/\/[^/\s]+:[^/\s]+@/i.test(
                l,
            ),
        )
    )
        return;
    return rows;
}

export type Excerpt = Location & { lines: [number, string][] };

// Graph indexing, literal search and excerpts all respect the same masks.
export function lineFilter(withheld: Set<string>) {
    const sanitize = createDiagnosticSanitizer();
    return (target: Location, n: number, line: string) =>
        !withheld.has(JSON.stringify([target.repository, target.path, n])) &&
        line.length <= 480 &&
        sanitize(line) === line &&
        !/(?:password|passwd|api[_-]?key|client[_-]?secret|access[_-]?token|secret|token|authorization)["']?\s*[:=]\s*["']?[^\s]{4,}|bearer\s+[\w.-]{12,}/i.test(
            line,
        );
}

export function gitSources(root: string, pins: RepositoryPin[], withheld: Set<string>, git: GitRead) {
    const clones = new Map<RepositoryPin, string | undefined>();
    const permitted = lineFilter(withheld);
    return (target: Location) => {
        const pin = pins.find((p) => p.source === target.repository && p.commit === target.commit);
        if (!pin) return;
        if (!clones.has(pin)) clones.set(pin, checkedClone(root, pin, git));
        const directory = clones.get(pin);
        const rows = directory && readSource(directory, pin, target, git);
        if (!rows) return;
        const visible = (n: number, line: string) => permitted(target, n, line);
        return { rows, visible };
    };
}

export function verifyExcerpt({ lines, repository, path, commit }: Excerpt) {
    return { repository, commit, path, lines: lines.map((l) => l[0]), sha256: sha256(JSON.stringify(lines)) };
}

type Anchor = Pick<Finding, 'first' | 'last' | 'symbol'> & { priority: number };
type Candidate = { target: Location; anchors: Map<string, Anchor> };
const keyOf = ({ repository, commit, path }: Location) => JSON.stringify([repository, commit, path]);
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const ownerPath = (t: Location) => '/' + t.path.replace(/\.[^./]+$/, '');
const maxSources = 40;
const maxBytes = 48000;

function candidatesFor(findings: Finding[], catalog: Location[]) {
    const sources = new Map<string, Candidate>();
    const hints = new Map<string, Finding>();
    function add(target: Location, f: Finding, priority: number) {
        const { repository, commit, path } = target;
        const key = keyOf(target);
        const entry = sources.get(key) ?? { target: { repository, commit, path }, anchors: new Map<string, Anchor>() };
        const { first, last, symbol } = f;
        const id = JSON.stringify([first, last, symbol]);
        if ((entry.anchors.get(id)?.priority ?? Infinity) > priority)
            entry.anchors.set(id, { first, last, symbol, priority });
        sources.set(key, entry);
    }
    for (const f of findings) {
        if (
            !Number.isSafeInteger(f.first) ||
            !Number.isSafeInteger(f.last) ||
            f.first < 1 ||
            f.last < f.first ||
            f.last - f.first >= 500
        )
            continue;
        if (f.target && (f.status === 'LOCATED' || f.status === 'PARTIAL')) add(f.target, f, 0);
        else if (f.status === 'AMBIGUOUS') for (const target of f.candidates ?? []) add(target, f, 1);
        else if (
            f.status === 'UNRESOLVED' &&
            f.reasons.includes('MISSING_FILE') &&
            !f.file &&
            f.symbol &&
            /^[\p{L}_$][\p{L}\d_$]*(?:\.[\p{L}_$][\p{L}\d_$]*)+$/u.test(f.symbol) &&
            (!f.commit || /^[a-f0-9]{7,64}$/.test(f.commit)) &&
            f.last - f.first < 40
        )
            hints.set(JSON.stringify([f.repository, f.commit, f.symbol, f.first, f.last]), f);
    }
    // Unbound coordinates are search hints only. Limit them to cited files or a
    // unique qualified owner within the permitted catalog. Never use indexed text.
    const rank = () =>
        [...sources]
            .map(([key, entry]) => ({
                key,
                ...entry,
                rank: Math.min(...[...entry.anchors.values()].map((a) => a.priority)),
            }))
            .sort((a, b) => a.rank - b.rank || order(a.key, b.key));
    const cited = rank()
        .slice(0, maxSources)
        .map((s) => s.target);
    for (const f of hints.values()) {
        const parts = f.symbol!.split('.');
        parts.pop();
        const owner = parts.join('/');
        const compatible = (t: Location) =>
            (!f.repository || t.repository === f.repository) && (!f.commit || t.commit.startsWith(f.commit));
        for (const t of cited) if (compatible(t)) add(t, f, 2);
        if (cited.length >= maxSources) continue;
        const matches = catalog.filter((t) => compatible(t) && ownerPath(t).endsWith('/' + owner));
        if (matches.length === 1) add(matches[0]!, f, 2);
    }
    return rank();
}

// Spend the budget first on anchors across files, then on wider intervals and
// neighbouring lines. A missing or masked line never contributes to ranking.
function rankedLines(candidate: Candidate, source: { rows: string[]; visible: (n: number, line: string) => boolean }) {
    const { rows, visible } = source;
    const weights = new Map<number, number>();
    const safe = new Map<number, boolean>();
    const allowed = (n: number) => {
        if (n < 1 || n > rows.length) return false;
        if (!safe.has(n)) safe.set(n, visible(n, rows[n - 1]!));
        return safe.get(n)!;
    };
    const mark = (n: number, weight: number) => {
        if (n >= 1 && n <= rows.length) weights.set(n, Math.min(weight, weights.get(n) ?? Infinity));
    };
    const words = (n: number) => (allowed(n) ? rows[n - 1]!.split(/[^\p{L}\d_$]+/u) : []);
    for (const { first, last, symbol, priority } of candidate.anchors.values()) {
        const parts = symbol?.split('.') ?? [];
        const word = parts.at(-1);
        if (priority === 2) {
            const owner = parts.at(-2)!;
            const ownerFile = ownerPath(candidate.target).endsWith('/' + parts.slice(0, -1).join('/'));
            for (let n = first; n <= last; n++) {
                const tokens = words(n);
                if (!tokens.some((token, i) => token === word && (ownerFile || tokens[i - 1] === owner))) continue;
                for (let i = n - 3; i <= n + 3; i++) mark(i, i === n ? 1 : 4);
            }
            continue;
        }
        for (let n = first - 3; n <= last + 3; n++) {
            const distance = Math.min(n - first, last - n);
            mark(n, distance < 0 ? 5 : distance === 0 ? priority : distance < 22 ? 2 : 3);
        }
        if (!word || word.length < 5) continue;
        for (let offset = 0; offset <= 40; offset++) {
            const hit = [first - offset, first + offset].find((n) => words(n).includes(word));
            if (hit === undefined) continue;
            for (let i = hit - 2; i <= hit + 6; i++) mark(i, i === hit ? 1 : 4);
            break;
        }
    }
    const lines = [...weights]
        .filter(([n]) => allowed(n))
        .sort(([a, x], [b, y]) => x - y || a - b)
        .map(([n, rank]) => ({ n, rank, text: rows[n - 1]! }));
    return { lines, omitted: weights.size - lines.length };
}

export function repositoryEvidence(
    root: string,
    pins: RepositoryPin[],
    findings: Finding[],
    withheld: Set<string>,
    git: GitRead,
    catalog: Location[] = [],
) {
    const load = gitSources(root, pins, withheld, git);
    const candidates = candidatesFor(findings, catalog);
    const queues: {
        target: Location;
        lines: ReturnType<typeof rankedLines>['lines'];
        index: number;
        selected: Excerpt['lines'];
    }[] = [];
    let omitted = 0;
    for (const candidate of candidates.slice(0, maxSources)) {
        const { target } = candidate;
        try {
            const source = load(target);
            if (source) {
                const result = rankedLines(candidate, source);
                omitted += result.omitted;
                queues.push({ target, lines: result.lines, index: 0, selected: [] });
                continue;
            }
        } catch {
            // Treat unavailable Git snapshots as missing evidence.
        }
        omitted += candidate.anchors.size;
    }
    for (const candidate of candidates.slice(maxSources)) omitted += candidate.anchors.size;
    let bytes = 0;
    for (let rank = 0; rank <= 5; rank++) {
        let progress: boolean;
        do {
            progress = false;
            for (const queue of queues) {
                const line = queue.lines[queue.index];
                if (!line || line.rank !== rank) continue;
                queue.index++;
                progress = true;
                const cost = Buffer.byteLength(line.text) + 12;
                if (bytes + cost > maxBytes) {
                    omitted++;
                    continue;
                }
                bytes += cost;
                queue.selected.push([line.n, line.text]);
            }
        } while (progress);
    }
    const excerpts = queues
        .filter((q) => q.selected.length)
        .map(({ target, selected }) => ({ ...target, lines: selected.sort(([a], [b]) => a - b) }));
    return { excerpts, omitted, verification: excerpts.map(verifyExcerpt) };
}
