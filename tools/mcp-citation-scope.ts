import path from 'node:path';
import { z } from 'zod';
import { validateManifest } from '../src/application/generation/artifacts.ts';
import { blockIndex } from '../src/application/local/blocks.ts';
import { ensure, verifiedFile } from '../src/application/local/verified-file.ts';
import type { GeneratedManifest } from '../src/domain/artifact.ts';
import { repoIdentity } from '../src/domain/paths.ts';
import { hashIdentity, sha256 } from '../src/shared/identity.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import { isRecord } from '../src/shared/validation.ts';
import { loadEvidenceConfig } from './implementation-resolution.ts';
import { contained, loadLocalState } from './lt-evidence-core.ts';
import { readLocalBytes } from './consultation-journal.ts';
import type { CitationFile } from './mcp-citations.ts';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const scopeSchema = z.strictObject({
    notebookId: z.string().uuid(),
    root: z.string().refine((p) => path.isAbsolute(p)),
    upload: z
        .strictObject({
            directory: z.string().refine((p) => path.isAbsolute(p)),
            digests: z.record(z.string(), digest),
        })
        .optional(),
    projects: z
        .array(
            z.strictObject({
                territory: z.string().regex(/^[a-f0-9]{16}$/),
                generation: digest,
                manifest: digest,
                clone: z
                    .string()
                    .regex(/^[\w.-]+$/)
                    .refine((x) => !x.startsWith('.')),
                source: z.string().min(1),
                identity: z.string().min(1),
            }),
        )
        .min(1)
        .max(100),
});
export type ReviewScope = z.infer<typeof scopeSchema>;
type PinnedFile = { encoding: string | undefined; raw_sha256: string; line_count: number };
export type RepositoryPin = {
    source: string;
    identity: string;
    clone: string;
    commit: string;
    tree: string;
    sources?: ReadonlyMap<string, PinnedFile>;
};

// Only the operator can bind a frozen batch. The answer and the request cannot
// supply directories, generation IDs or instructions for selecting a checkout.
export function pinnedScope(input: unknown, notebookId: string): ReviewScope {
    const scope = scopeSchema.parse(input);
    ensure(scope.notebookId === notebookId);
    ensure(new Set(scope.projects.map((p) => p.source)).size === scope.projects.length);
    return scope;
}
export async function publishedScope(notebookId: string): Promise<ReviewScope | undefined> {
    const { config, tasks } = await loadEvidenceConfig(projectRoot, false);
    const selected = tasks.filter((t) => t.notebookId === notebookId);
    if (!selected.length) return;
    const state = loadLocalState(config.runtime.stateFile);
    ensure(isRecord(state));
    const projects = selected.map((t) => {
        const row = state[t.stateKey];
        ensure(isRecord(row) && row.status === 'OK' && !row.pending && row.notebookId === notebookId);
        return {
            territory: hashIdentity(t.stateKey).slice(0, 16),
            generation: row.generationId,
            manifest: row.manifestSha256,
            clone: t.localDirName,
            source: t.sourceName,
            identity: repoIdentity(t.url, config.baseDir),
        };
    });
    return pinnedScope({ notebookId, root: config.baseDir, projects }, notebookId);
}

// Reuse the same block parser and exclusion rules as local retrieval. Never
// treat inventory, graphs or a Markdown heading alone as proof of a code line.
export function citationIndex(scope: ReviewScope) {
    const files: CitationFile[] = [],
        repositories: RepositoryPin[] = [];
    let parts = 0;
    const withheld = new Set<string>();
    const remaining = new Set(Object.keys(scope.upload?.digests ?? {}));
    for (const p of scope.projects) {
        const get = (file: string) => verifiedFile(scope.root, p.territory, p.generation, file).bytes;
        const doc = validateManifest(JSON.parse(get('manifest.json').toString('utf8')), p.generation);
        ensure(hashIdentity(doc) === p.manifest && doc.artifact_schema_version === 2);
        const m = doc as unknown as GeneratedManifest;
        ensure(
            m.source === p.source &&
                m.repo_identity === p.identity &&
                m.snapshot_type === 'git' &&
                m.commit &&
                /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(m.commit) &&
                m.tree &&
                hashIdentity(['git-tree', m.tree]) === m.snapshot_id,
        );
        const sources = new Map<string, PinnedFile>();
        repositories.push({
            source: p.source,
            identity: p.identity,
            clone: p.clone,
            commit: m.commit,
            tree: m.tree,
            sources,
        });
        const index = blockIndex(p.territory, m);
        const bytes = new Map<string, Buffer>();
        for (const a of m.artifacts) {
            let body: Buffer = get(a.localPath);
            ensure(sha256(body) === a.digest);
            if (scope.upload) {
                const file = contained(scope.upload.directory, a.localPath, true);
                ensure(file && remaining.delete(a.localPath));
                const copy = readLocalBytes(file, 200 * 1024 * 1024);
                ensure(sha256(copy) === scope.upload.digests[a.localPath]);
                if (!copy.equals(body)) {
                    // A sanitized upload may only differ inside numbered code
                    // lines. Never restore these lines from the underlying Git blob.
                    ensure(a.category === 'code');
                    const rows = copy.toString('utf8').split('\n');
                    const original = body.toString('utf8').split('\n');
                    ensure(rows.length === original.length);
                    let current = '';
                    for (const [i, row] of rows.entries()) {
                        if (row.startsWith('Caminho: ')) current = JSON.parse(row.slice(9));
                        if (row === original[i]) continue;
                        const prefix = /^L(\d+) \| /.exec(row);
                        ensure(current && prefix && original[i]?.startsWith(prefix[0]));
                        withheld.add(JSON.stringify([m.source, current, Number(prefix[1])]));
                    }
                    body = copy;
                }
            }
            index.index(a.artifactKey, body);
            if (a.category === 'code') bytes.set(a.artifactKey, body);
            parts++;
        }
        const inventory = new Map(m.inventory.map((f) => [f.path, f]));
        ensure(inventory.size === m.inventory.length);
        const selected = new Map<string, CitationFile>();
        for (const b of index.finish().blocks) {
            if ((b.kind !== 'configuration' && b.kind !== 'code') || b.original_line !== undefined) continue;
            const file = inventory.get(b.path);
            ensure(file?.inclusion === 'included');
            const { encoding, raw_sha256, line_count } = file;
            if (raw_sha256 && line_count !== undefined) sources.set(b.path, { encoding, raw_sha256, line_count });
            const entry = selected.get(b.path) ?? {
                repository: m.source,
                commit: m.commit,
                path: b.path,
                lineCount: line_count ?? 0,
                lines: new Map<number, string>(),
                symbols: new Set<string>(),
            };
            const segment = bytes.get(b.artifact)!.toString('utf8', b.offset, b.offset + b.size);
            for (const row of segment.split('\n')) {
                if (!row) continue;
                const match = /^L(\d+) \| (.*)$/s.exec(row);
                ensure(match && !entry.lines.has(Number(match[1])));
                if (!withheld.has(JSON.stringify([m.source, b.path, Number(match[1])])))
                    entry.lines.set(Number(match[1]), match[2]!);
            }
            selected.set(b.path, entry);
        }
        for (const s of m.symbols ?? []) {
            const file = selected.get(s.file);
            file?.symbols.add(s.name);
            if (s.qualified_name) file?.symbols.add(s.qualified_name);
        }
        files.push(...selected.values());
    }
    ensure(!remaining.size);
    return { files, repositories, parts, withheld };
}
