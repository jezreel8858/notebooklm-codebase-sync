import fs from 'node:fs';
import path from 'node:path';
import { privatePath } from '../src/application/local/blocks.ts';
import { repoIdentity } from '../src/domain/paths.ts';
import { sha256 } from '../src/shared/identity.ts';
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

function readSource(dir: string, target: Location, git: GitRead) {
    const file = safeSourcePath(target.path);
    if (privatePath(file)) return;
    const listing = git(dir, ['ls-tree', '-z', target.commit, '--', file]);
    const match =
        listing && /^100(?:644|755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t([^\0]+)\0$/.exec(listing.toString('utf8'));
    if (!match || match[2] !== file) return;
    const bytes = git(dir, ['cat-file', 'blob', match[1]!]);
    return bytes && sourceRows(bytes);
}

export function sourceRows(bytes: Buffer) {
    if (bytes.length > 2 * 1024 * 1024) return;
    const rows = physicalLines(bytes);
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
        const rows = directory && readSource(directory, target, git);
        if (!rows) return;
        const visible = (n: number, line: string) => permitted(target, n, line);
        return { rows, visible };
    };
}

export function verifyExcerpt({ lines, repository, path, commit }: Excerpt) {
    return { repository, commit, path, lines: lines.map((l) => l[0]), sha256: sha256(JSON.stringify(lines)) };
}

export function repositoryEvidence(
    root: string,
    pins: RepositoryPin[],
    findings: Finding[],
    withheld: Set<string>,
    git: GitRead,
) {
    const sources = new Map<string, { target: Location; numbers: Set<number> }>();
    let omitted = 0;
    for (const f of findings) {
        const candidates =
            f.status === 'AMBIGUOUS'
                ? f.candidates
                : f.target && ['PARTIAL', 'LOCATED'].includes(f.status)
                  ? [f.target]
                  : undefined;
        for (const target of candidates ?? []) {
            const id = JSON.stringify(target);
            const source = sources.get(id) ?? { target, numbers: new Set<number>() };
            // Three neighbouring lines help spot a shifted anchor. Keep long
            // ranges bounded, start at both ends, preserve original line numbers.
            for (let n = Math.max(1, f.first - 3); n <= f.last + 3; n++) {
                if (n < f.first + 22 || n > f.last - 22) source.numbers.add(n);
                else omitted++;
            }
            sources.set(id, source);
        }
    }
    const load = gitSources(root, pins, withheld, git);
    const excerpts: Excerpt[] = [];
    let bytes = 0;
    for (const { target, numbers } of sources.values()) {
        try {
            if (excerpts.length >= 40) {
                omitted += numbers.size;
                continue;
            }
            const source = load(target);
            if (!source) {
                omitted += numbers.size;
                continue;
            }
            const { rows, visible } = source;
            // Check the nearest occurrence of an explicitly named symbol independently
            // of the model's line number. Keep the evidence small even for a common name.
            for (const f of findings) {
                const word = f.symbol?.split('.').at(-1);
                if (
                    !word ||
                    word.length < 5 ||
                    ![f.target, ...(f.candidates ?? [])].some(
                        (t) => t?.path === target.path && t.repository === target.repository,
                    )
                )
                    continue;
                for (let offset = 0; offset <= 40; offset++) {
                    const hit = [f.first - offset, f.first + offset].find(
                        (n) => rows[n - 1]?.split(/[^\p{L}\d_$]+/u).includes(word) && visible(n, rows[n - 1]!),
                    );
                    if (!hit) continue;
                    if (!numbers.has(hit)) for (let n = Math.max(1, hit - 2); n <= hit + 6; n++) numbers.add(n);
                    break;
                }
            }
            const lines: Excerpt['lines'] = [];
            for (const n of [...numbers].sort((a, b) => a - b)) {
                const line = rows[n - 1];
                if (line === undefined) continue;
                if (!visible(n, line)) {
                    omitted++;
                    continue;
                }
                const size = Buffer.byteLength(line) + 12;
                if (bytes + size > 48000) {
                    omitted++;
                    continue;
                }
                bytes += size;
                lines.push([n, line]);
            }
            if (lines.length) excerpts.push({ ...target, lines });
        } catch {
            omitted += numbers.size;
        }
    }
    return {
        excerpts,
        omitted,
        verification: excerpts.map(verifyExcerpt),
    };
}
