import path from 'node:path';
import { privatePath } from '../src/application/local/blocks.ts';
import { safeSourcePath } from './lt-evidence-core.ts';

export interface CitationFile {
    repository: string;
    commit: string;
    path: string;
    symbols: Set<string>;
    // Original coordinates, never the physical offsets in a Markdown part.
    lines: Map<number, string>;
    lineCount: number;
}

export interface Citation {
    row: number;
    first: number;
    last: number;
    file?: string | undefined;
    repository?: string | undefined;
    commit?: string | undefined;
    symbol?: string | undefined;
}
export type Location = Pick<CitationFile, 'repository' | 'commit' | 'path'>;
export type Finding = Citation & {
    status: 'LOCATED' | 'PARTIAL' | 'INVALID' | 'AMBIGUOUS' | 'UNRESOLVED';
    reasons: string[];
    target?: Location;
    candidates?: Location[];
};

const filename = /(?:^|[\s(`"'[,;|])([\p{L}\d_@./\\:-]+\.[\p{L}\d_-]{1,16})(?=[\s)`"',;:|#\]]|$)/gu;
const coordinate =
    /(?:\bL|\blinhas?\s*[:#]?\s*|(?<=\.\w{1,16}[:#])L?)(\d{1,9})\b(?:\s*(?:[-–—]|\ba(?:té)?\b)\s*L?(\d{1,9})\b)?/gi;
const lastMatch = (s: string, re: RegExp) => Array.from(s.matchAll(re)).at(-1)?.[1];

function explicitContext(s: string, names: Set<string>) {
    const commit =
        lastMatch(s, /\b(?:commit|sha|revisão)\s*[:=]?\s*[`"']?([a-f0-9]{4,64})\b/gi) ??
        lastMatch(s, /(?:@|`)([a-f\d]{7,64})\b(?=[`),\s]|$)/gi);
    const label = lastMatch(s, /\b(?:reposit[oó]rio|repo|repository)\s*[:=]\s*[`"']?([\w.@/-]+)/gi);
    const known = s
        .split(/[^\p{L}\d_.-]+/u)
        .filter((x) => names.has(x))
        .at(-1);
    const repository = label ?? known ?? lastMatch(s, /[`"']([\w.-]+)[`"']\s*[,(@ ]+\s*(?:commit\b|[a-f\d]{7,64}\b)/gi);
    return { repository, commit: commit?.toLowerCase() };
}

// Only bind coordinates in the same clause or an explicit list of ranges.
// An isolated Lnnn is a gap. Never propagate the last file across paragraphs.
export function extractCitations(answer: string, names: Set<string>, extensions: Set<string>) {
    const items: Citation[] = [];
    let truncated = false;
    let heading: ReturnType<typeof explicitContext> | undefined;
    let fence = '';
    for (const [index, line] of answer.split(/\r?\n/).entries()) {
        const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
        if (mark) {
            if (!fence) fence = mark;
            else if (mark.startsWith(fence)) fence = '';
            continue;
        }
        if (fence) continue;
        if (line.length > 16384) {
            truncated = true;
            continue;
        }
        if (/^#{1,6}\s/.test(line)) heading = explicitContext(line, names);
        let end = 0;
        let prior: Citation | undefined;
        for (const match of line.matchAll(coordinate)) {
            if (items.length >= 512) return { items, truncated: true };
            const fragment = line.slice(end, match.index);
            const list = prior && /^[`\s*,;/]*(?:(?:e|and|ou)\s+)?`?$/i.test(fragment) && !fragment.includes(';');
            end = match.index + match[0].length;
            const local = fragment.split(/\s(?:→|->|\|)\s|;\s+/).at(-1)!;
            const before = local.replace(/[:#]$/, '');
            const candidates = Array.from(before.matchAll(filename)).filter((m) => {
                const value = m[1]!;
                // A qualified symbol is not a file just because it contains a dot.
                return (
                    !names.has(value) &&
                    !/^\d+(?:\.\d+)+$/.test(value) &&
                    (value.includes('/') ||
                        extensions.has(path.posix.extname(value)) ||
                        /(?:file|arquivo)\s*[:=]/i.test(before))
                );
            });
            const selected = candidates.at(-1);
            const file = selected?.[1];
            const prefix = selected ? before.slice(0, selected.index) : before;
            const symbol =
                lastMatch(before, /\b(?:s[ií]mbolo|symbol)\s*[:=]\s*`?([\w$.]+)/gi) ??
                lastMatch(prefix, /`([A-Za-z_$][\w$]*(?:\.[\w$]+)+)(?:\([^\x60]*\))?`/g) ??
                lastMatch(prefix, /`([A-Za-z_$][\w$]{3,})`\s*\(?\s*$/g);
            const ctx = explicitContext(before, names);
            const inherited =
                (!ctx.repository || ctx.repository === heading?.repository) &&
                (!ctx.commit || ctx.commit === heading?.commit);
            prior = {
                ...(list
                    ? prior
                    : {
                          file,
                          repository: ctx.repository ?? (inherited ? heading?.repository : undefined),
                          commit: ctx.commit ?? (inherited ? heading?.commit : undefined),
                          symbol,
                      }),
                row: index + 1,
                first: Number(match[1]),
                last: Number(match[2] ?? match[1]),
            };
            items.push(prior);
        }
    }
    return { items, truncated };
}

export function checkCitations(answer: string, files: CitationFile[]) {
    const names = new Set(files.map((f) => f.repository));
    const extensions = new Set(files.map((f) => path.posix.extname(f.path)));
    const { items, truncated } = extractCitations(answer, names, extensions);
    const findings = items.map((item): Finding => {
        const { file, repository, commit, symbol, first, last } = item;
        const finish = (status: Finding['status'], ...reasons: string[]): Finding => ({ ...item, status, reasons });
        if (first < 1 || last < first) return finish('INVALID', 'INVALID_RANGE');
        if (!file && !symbol) return finish('UNRESOLVED', 'MISSING_FILE');
        try {
            if (file && privatePath(safeSourcePath(file))) return finish('UNRESOLVED', 'RESTRICTED_FILE');
        } catch {
            return finish('UNRESOLVED', 'UNSAFE_PATH');
        }
        if (repository && !names.has(repository)) return finish('UNRESOLVED', 'UNKNOWN_REPOSITORY');
        let pool = files.filter((f) => !repository || repository === f.repository);
        if (commit) {
            if (commit.length < 7) return finish('UNRESOLVED', 'SHORT_COMMIT');
            pool = pool.filter((f) => f.commit.startsWith(commit));
            if (!pool.length) return finish('INVALID', 'COMMIT_MISMATCH');
        }
        pool = pool.filter((f) =>
            file
                ? f.path === file || (!file.includes('/') && path.posix.basename(f.path) === file)
                : !!symbol && symbol.includes('.') && f.symbols.has(symbol),
        );
        if (!pool.length) return finish('UNRESOLVED', file ? 'FILE_NOT_IN_SCOPE' : 'MISSING_FILE');
        if (pool.length > 1 && symbol) {
            const exact = pool.filter((f) => f.symbols.has(symbol));
            if (exact.length === 1) pool = exact;
        }
        if (pool.length !== 1)
            return {
                ...finish('AMBIGUOUS', 'MULTIPLE_FILES'),
                ...(file && pool.length <= 3 && last - first < 40
                    ? { candidates: pool.map(({ repository, commit, path }) => ({ repository, commit, path })) }
                    : {}),
            };
        const f = pool[0]!;
        const target = { repository: f.repository, commit: f.commit, path: f.path };
        // An unqualified range next to a symbol might refer to a use site in
        // another file. Its definition cannot establish that the range is wrong.
        if (!file && last > f.lineCount) return finish('UNRESOLVED', 'UNBOUND_SYMBOL_RANGE');
        if (last > f.lineCount) return { ...finish('INVALID', 'OUT_OF_BOUNDS'), target };
        if (last - first >= 500) return { ...finish('UNRESOLVED', 'RANGE_LIMIT'), target };
        const lines: string[] = [];
        for (let n = first; n <= last; n++) {
            if (!f.lines.has(n)) return { ...finish('UNRESOLVED', 'NOT_COVERED'), target };
            lines.push(f.lines.get(n)!);
        }
        const reasons: string[] = [];
        if (!repository) reasons.push('MISSING_REPOSITORY');
        if (!commit) reasons.push('MISSING_COMMIT');
        if (!file) reasons.push('INFERRED_FROM_SYMBOL');
        else if (file !== f.path) reasons.push('ABBREVIATED_PATH');
        if (!symbol) reasons.push('MISSING_SYMBOL');
        else {
            const name = symbol.split('.').at(-1)!;
            if (!f.symbols.has(symbol) && !f.symbols.has(name)) reasons.push('SYMBOL_NOT_INDEXED');
            if (!lines.some((l) => l.split(/[^\p{L}\d_$]+/u).includes(name))) reasons.push('SYMBOL_NOT_IN_RANGE');
        }
        if (!lines.some((l) => l.trim())) reasons.push('BLANK_RANGE');
        return { ...finish(reasons.length ? 'PARTIAL' : 'LOCATED', ...reasons), target };
    });
    const counts = { LOCATED: 0, PARTIAL: 0, INVALID: 0, AMBIGUOUS: 0, UNRESOLVED: 0 };
    for (const finding of findings) counts[finding.status]++;
    return { counts, findings, truncated, semanticSupport: 'NOT_EVALUATED' as const };
}
