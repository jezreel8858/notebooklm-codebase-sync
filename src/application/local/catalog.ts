import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { ArtifactCoverage } from '../../domain/artifact.ts';
import { transaction } from '../../infrastructure/persistence/workflow-db.ts';
import { hashIdentity, sha256 } from '../../shared/identity.ts';
import type { LocalBlock } from './blocks.ts';
import { ensure, verifiedFile } from './verified-file.ts';
export { registerLocalCatalog, type LocalGeneration } from './registration.ts';
export { localScope } from '../../domain/integration.ts';
export type { LocalBlock } from './blocks.ts';

export interface LocalProject {
    id: string;
    task: string;
    name: string;
    repo: string;
    branch: string;
    commit?: string;
    snapshot: string;
    generation: string;
    manifest: string;
    profile: string;
    profileFingerprint: string;
    packaging: string;
    coverage: ArtifactCoverage;
    limitations: string[];
}

export interface LocalRelation {
    id: string;
    protocol: string;
    resolution: string;
    source: string;
    targets: string[];
    evidence: { project: string; path: string; first: number; last: number }[];
}

export interface LocalCatalog {
    id: string;
    scope: string;
    environment: string;
    partial: boolean;
    projects: LocalProject[];
    unavailable: string[];
    relations: LocalRelation[];
}

export function listLocalCatalogs(db: DatabaseSync) {
    return db
        .prepare(
            `SELECT c.id,c.scope,c.environment,c.partial,count(*) AS projects
        FROM local_catalogs c JOIN local_members m ON m.catalog=c.id
        JOIN local_generations g ON g.id=m.project
        GROUP BY c.id HAVING min(g.status='ready')=1 ORDER BY c.rowid DESC`,
        )
        .all()
        .map((row) => ({
            id: String(row.id),
            scope: String(row.scope),
            environment: String(row.environment),
            partial: !!row.partial,
            projects: Number(row.projects),
        }));
}

export function localCatalog(db: DatabaseSync, id: string): LocalCatalog {
    const row = db.prepare('SELECT body FROM local_catalogs WHERE id=?').get(id);
    if (!row) throw Error('LOCAL_CATALOG_NOT_FOUND');
    const data = JSON.parse(String(row.body)) as Omit<LocalCatalog, 'id'>;
    ensure(hashIdentity(data) === id);
    return { id, ...data };
}

function atomic<T>(db: DatabaseSync, action: () => T) {
    return db.isTransaction ? action() : transaction(db, action);
}

/** Serialize with retirement. A workflow may grow within its immutable catalog only. */
export function pinLocalCatalog(db: DatabaseSync, workflow: string, id: string, projectIds: string[]) {
    atomic(db, () => {
        const catalog = localCatalog(db, id);
        ensure(workflow && projectIds.length && new Set(projectIds).size === projectIds.length);
        ensure(!db.prepare('SELECT 1 FROM local_pins WHERE workflow=? AND catalog<>?').get(workflow, id));
        const pin = db.prepare(`INSERT OR IGNORE INTO local_pins(workflow,catalog,project)
            SELECT ?,m.catalog,m.project FROM local_members m JOIN local_generations g ON g.id=m.project
            WHERE m.catalog=? AND m.project=? AND g.status='ready'`);
        for (const project of projectIds) {
            ensure(catalog.projects.some((p) => p.id === project));
            pin.run(workflow, id, project);
            if (
                !db
                    .prepare('SELECT 1 FROM local_pins WHERE workflow=? AND catalog=? AND project=?')
                    .get(workflow, id, project)
            )
                throw Error('LOCAL_GENERATION_UNAVAILABLE');
        }
    });
}

export function releaseLocalCatalog(db: DatabaseSync, workflow: string) {
    db.prepare('DELETE FROM local_pins WHERE workflow=?').run(workflow);
}

/** The pipeline lock excludes other builders. Commit unavailability before unlinking,
 * so a concurrent reservation either wins or fails closed, even after a crash. */
export function retireGeneration(db: DatabaseSync, territory: string, generation: string) {
    ensure(!db.isTransaction);
    return transaction(db, () => {
        const task = path.basename(territory);
        const inUse = db
            .prepare(
                `SELECT 1 FROM local_generations g JOIN local_pins p ON p.project=g.id
            WHERE g.territory=? AND g.generation=?`,
            )
            .get(task, generation);
        if (inUse) return false;
        db.prepare("UPDATE local_generations SET status='retired' WHERE territory=? AND generation=?").run(
            task,
            generation,
        );
        return true;
    });
}

function decode(row: Record<string, unknown>): LocalBlock {
    const metadata = JSON.parse(String(row.metadata)) as Omit<LocalBlock, 'ref'>;
    ensure(
        hashIdentity(metadata) === row.ref && metadata.project === row.project && metadata.artifact === row.artifact,
    );
    return { ref: String(row.ref), ...metadata };
}

const blocks = `SELECT b.* FROM local_blocks b JOIN local_generations g ON g.id=b.project AND g.status='ready'`;

/** Keyset scans use local_blocks_project. Never materialize a whole project in a SQLite call. */
export function* localBlockBatches(db: DatabaseSync, projectIds: string[], check?: () => void) {
    const query = db.prepare(blocks + ' WHERE b.project=? AND b.ref>? ORDER BY b.ref LIMIT 64');
    for (const id of [...new Set(projectIds)].sort()) {
        let cursor = '';
        for (;;) {
            check?.();
            const batch = query.all(id, cursor).map(decode);
            if (!batch.length) break;
            check?.();
            yield batch;
            cursor = batch.at(-1)!.ref;
        }
    }
}

export function localBlocks(db: DatabaseSync, projectIds: string[]) {
    return [...localBlockBatches(db, projectIds)].flat();
}

export function localBlock(db: DatabaseSync, ref: string) {
    const row = db.prepare(blocks + ' WHERE b.ref=?').get(ref);
    if (!row) throw Error('LOCAL_BLOCK_UNAVAILABLE');
    return decode(row);
}

/** Internal primitive. The workflow checks authorization, membership and budgets
 * before supplying descriptors. Group seeks only during this operation, with no
 * persistent file handles, cached authorization or client-controlled ranges. */
function verifiedRanges(db: DatabaseSync, root: string, requested: LocalBlock[] | string[], check?: () => void) {
    ensure(requested.length <= 96);
    const query = db.prepare(blocks + ' WHERE b.ref=?');
    const groups = new Map<string, Array<{ block: LocalBlock; position: number }>>();
    const descriptors: LocalBlock[] = [];
    for (const [position, entry] of requested.entries()) {
        if (position % 16 === 0) check?.();
        const row = query.get(typeof entry === 'string' ? entry : entry.ref);
        if (!row) throw Error('LOCAL_BLOCK_UNAVAILABLE');
        const block = decode(row);
        if (typeof entry !== 'string') ensure(isDeepStrictEqual(entry, block));
        descriptors.push(block);
        const key = block.project + ':' + block.artifact;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key)!.push({ block, position });
    }
    const files = db.prepare(`SELECT a.filename,a.identity,g.manifest_identity,g.generation,g.territory
        FROM local_artifacts a JOIN local_generations g ON g.id=a.project AND g.status='ready'
        WHERE a.project=? AND a.artifact=?`);
    const manifests = new Set<string>();
    const result: string[] = [];
    for (const group of groups.values()) {
        check?.();
        const { project, artifact } = group[0]!.block;
        const record = files.get(project, artifact);
        ensure(record);
        const territory = String(record.territory),
            generation = String(record.generation);
        if (!manifests.has(project)) {
            verifiedFile(root, territory, generation, 'manifest.json', String(record.manifest_identity));
            manifests.add(project);
        }
        for (let start = 0; start < group.length; start += 32) {
            check?.();
            const batch = group.slice(start, start + 32);
            const { chunks } = verifiedFile(
                root,
                territory,
                generation,
                String(record.filename),
                String(record.identity),
                batch.map((r) => r.block),
            );
            for (const [i, bytes] of chunks.entries()) {
                const { block, position } = batch[i]!;
                ensure(sha256(bytes) === block.digest);
                result[position] = bytes.toString();
            }
        }
    }
    return { descriptors, texts: result };
}

export function readLocalExcerpts(db: DatabaseSync, root: string, refs: string[], check: () => void) {
    return verifiedRanges(db, root, refs, check);
}

export function readLocalBlocks(db: DatabaseSync, root: string, requested: LocalBlock[]): string[] {
    return verifiedRanges(db, root, requested).texts;
}

export function readLocalBlock(db: DatabaseSync, root: string, block: LocalBlock) {
    return readLocalBlocks(db, root, [block])[0]!;
}
