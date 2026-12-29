import { z } from 'zod';
import { privatePath } from '../src/application/local/blocks.ts';
import { safeSourcePath, type GitRead } from './lt-evidence-core.ts';
import type { Location } from './mcp-citations.ts';
import type { RepositoryPin } from './mcp-citation-scope.ts';
import { gitSources, verifyExcerpt, type Excerpt } from './mcp-repository-evidence.ts';
import { identifiedExcerpts } from './mcp-evidence-ids.ts';

export const lookupLimits = { queries: 8, lines: 40, bytes: 24 * 1024 } as const;
export const lookupName = 'git_evidence';
export const lookupParams = z.strictObject({
    file: z.string().min(1).max(512).describe('Caminho relativo exato ou nome do arquivo com extensão.'),
    repository: z.string().min(1).max(200).optional().describe('Repositório exato. Obrigatório para homônimos.'),
    line: z.number().int().min(1).max(2000000).optional().describe('Linha central original, começando em 1.'),
    text: z
        .string()
        .min(3)
        .max(120)
        .regex(/^[^\x00-\x1f]+$/)
        .optional()
        .describe('Trecho literal, sensível a maiúsculas. Se houver linha, busca a ocorrência mais próxima.'),
});

type Decision = {
    status: 'DENIED' | 'AMBIGUOUS' | 'NO_MATCH' | 'LIMIT' | 'OK';
    bytes: number;
    git?: ReturnType<typeof verifyExcerpt>;
};

export function deliveredGit(decisions: Decision[]) {
    return decisions.flatMap((d) => (d.status === 'OK' && d.git ? [d.git] : []));
}

export function eligible(file: string) {
    try {
        return (
            safeSourcePath(file) === file &&
            !privatePath(file) &&
            !/(?:^|\/)\.|[\\:\x00-\x1f]|\.(?:md|mdx|markdown|zip|jsonl)$/i.test(file)
        );
    } catch {
        return false;
    }
}

// Only copy authorized Git coordinates. Neither the index nor the raw files
// are tool arguments. A caller cannot choose a revision, clone or command.
export function gitLookup(
    root: string,
    pins: RepositoryPin[],
    locations: Location[],
    withheld: Set<string>,
    git: GitRead,
    initial: ReturnType<typeof verifyExcerpt>[] = [],
) {
    const allowed = locations
        .filter((x) => eligible(x.path))
        .map(({ repository, commit, path }) => ({ repository, commit, path }));
    const load = gitSources(root, pins, withheld, git);
    const decisions: Decision[] = [];
    const delivered: Excerpt[] = [];
    let bytes = 0;
    let refused = 0;
    let exhausted = false;

    function lookup(input: unknown) {
        if (decisions.length >= lookupLimits.queries || bytes >= lookupLimits.bytes || exhausted) {
            refused++;
            return JSON.stringify({ status: 'LIMIT', remaining: 0 });
        }
        // Reserve synchronously. Malformed and unsuccessful calls also cost
        // one slot, including calls issued in parallel in a single model turn.
        const decision: Decision = { status: 'DENIED', bytes: 0 };
        decisions.push(decision);
        const remaining = lookupLimits.queries - decisions.length;
        const reply = (status: Decision['status'], payload: object = {}) => {
            decision.status = status;
            return JSON.stringify({ status, remaining, ...payload });
        };
        try {
            const parsed = lookupParams.safeParse(input);
            if (!parsed.success) return reply('DENIED');
            const { file, repository, line, text } = parsed.data;
            if ((!line && !text) || !eligible(file)) return reply('DENIED');
            const matches = allowed.filter(
                (t) =>
                    (!repository || t.repository === repository) &&
                    (t.path === file || (!file.includes('/') && t.path.endsWith('/' + file))),
            );
            const target = matches[0];
            if (!target) return reply('DENIED');
            if (matches.length !== 1) return reply('AMBIGUOUS');
            const source = load(target);
            if (!source) return reply('DENIED');
            const { rows, visible } = source;
            let center = line;
            if (text) {
                center = undefined;
                for (const [i, row] of rows.entries()) {
                    if (!row.includes(text) || !visible(i + 1, row)) continue;
                    if (!center || (line && Math.abs(i + 1 - line) < Math.abs(center - line))) center = i + 1;
                    if (!line) break;
                }
            }
            if (!center) return reply('NO_MATCH');
            const start = Math.max(1, center - 15);
            if (center > rows.length) {
                // A requested continuation can have fewer than 16 lines left.
                // Only allow an adjacent window for this exact prior delivery.
                const continuation =
                    !text &&
                    start <= rows.length &&
                    [...initial, ...deliveredGit(decisions)].some(
                        (prev) =>
                            prev.repository === target.repository &&
                            prev.commit === target.commit &&
                            prev.path === target.path &&
                            prev.lines.at(-1) === start - 1,
                    );
                if (!continuation) return reply('NO_MATCH');
            }
            const lines: Excerpt['lines'] = [];
            for (let i = start; i < start + lookupLimits.lines && i <= rows.length; i++) {
                const row = rows[i - 1]!;
                if (visible(i, row)) lines.push([i, row]);
            }
            if (!lines.length) return reply('NO_MATCH');
            const excerpt = { ...target, lines };
            const [delivery] = identifiedExcerpts([excerpt], [...initial, ...deliveredGit(decisions)]);
            const result = reply('OK', delivery);
            const size = Buffer.byteLength(result);
            if (bytes + size > lookupLimits.bytes) {
                exhausted = true;
                return reply('LIMIT', { remaining: 0 });
            }
            bytes += size;
            decision.bytes = size;
            decision.git = verifyExcerpt(excerpt);
            delivered.push(excerpt);
            return result;
        } catch {
            return reply('DENIED');
        }
    }
    // Ephemeral, for the local verifier only. Never include source text in receipt().
    return {
        lookup,
        delivered: () => delivered.slice(),
        receipt: () => ({ limits: lookupLimits, bytes, refused, decisions }),
    };
}

export type GitLookup = ReturnType<typeof gitLookup>;
