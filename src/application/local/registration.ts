import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_GRAPH_FORMAT, isSupportedPackaging, type GeneratedManifest } from '../../domain/artifact.ts';
import type { ResolvedTask } from '../../domain/config.ts';
import { localScope, type IntegrationProjection, type IntegrationReference } from '../../domain/integration.ts';
import { compare, repoIdentity } from '../../domain/paths.ts';
import { transaction } from '../../infrastructure/persistence/workflow-db.ts';
import { hashIdentity, sha256 } from '../../shared/identity.ts';
import { validateManifest } from '../generation/artifacts.ts';
import { integrationIdentity } from '../integration/reconcile.ts';
import { blockIndex, privatePath } from './blocks.ts';
import type { LocalCatalog, LocalProject, LocalRelation } from './catalog.ts';
import { ensure, verifyGenerationDirectory, verifiedFile } from './verified-file.ts';

export interface LocalGeneration {
    task: ResolvedTask;
    directory: string;
    manifestSha256: string;
    adoptedSnapshot?: string;
}
interface Prepared {
    project: LocalProject;
    projection?: IntegrationProjection;
}

// The digest comes from the trusted generator or a confirmed state entry.
// A self-consistent directory alone is never an import mechanism.
function prepare(db: DatabaseSync, root: string, input: LocalGeneration): Prepared {
    const { task, directory, manifestSha256, adoptedSnapshot } = input;
    const taskId = hashIdentity(task.stateKey),
        territory = taskId.slice(0, 16),
        generation = path.basename(directory);
    verifyGenerationDirectory(root, territory, generation, directory);
    const file = verifiedFile(root, territory, generation, 'manifest.json');
    const document = validateManifest(JSON.parse(file.bytes.toString()), directory);
    ensure(hashIdentity(document) === manifestSha256 && document.artifact_schema_version === 2);
    const manifest = document as unknown as GeneratedManifest;
    const meta = Object.fromEntries(
        Object.entries(document).filter(
            ([key]) =>
                ![
                    'generation_id',
                    'artifacts',
                    'coverage',
                    'inventory',
                    'evidence',
                    'integrations',
                    'symbols',
                ].includes(key),
        ),
    );
    ensure(
        hashIdentity(meta) === generation &&
            manifest.repo_identity === repoIdentity(task.url, root) &&
            manifest.source === task.sourceName &&
            manifest.branch === task.branch &&
            manifest.profile === task.profile &&
            isSupportedPackaging(manifest.packaging, manifest.coverage_mode) &&
            (task.packaging === undefined || task.packaging === manifest.packaging.policy) &&
            (task.graphFormat === undefined || task.graphFormat === DEFAULT_GRAPH_FORMAT) &&
            manifest.coverage.graph.enabled === task.enableCodegraph &&
            manifest.coverage.graph.enabled === (manifest.coverage_mode !== 'code_only') &&
            (manifest.snapshot_type === 'local'
                ? !manifest.commit
                : manifest.snapshot_type === 'git' &&
                  /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(manifest.commit ?? '') &&
                  hashIdentity(['git-tree', manifest.tree]) === manifest.snapshot_id),
    );
    const projection = manifest.integrations;
    if (adoptedSnapshot !== undefined) ensure(manifest.snapshot_id === adoptedSnapshot && projection);
    if (projection) {
        const { fingerprint, ...body } = projection;
        ensure(
            body.projectKey === task.stateKey &&
                body.environment === task.integrations.environment &&
                manifest.integration_fingerprint === fingerprint &&
                integrationIdentity(body) === fingerprint,
        );
    } else ensure(!manifest.integration_fingerprint);
    const id = hashIdentity([localScope(task), taskId, generation, manifestSha256]);
    // Incomplete indexing remains distinguishable from a catalog member. Only
    // builders hold pipeline.lock; the costly file verification takes no SQL lock.
    db.prepare(
        `INSERT OR IGNORE INTO local_generations(id,territory,generation,manifest_identity,status)
        VALUES(?,?,?,?,'indexing')`,
    ).run(id, territory, generation, file.stamp);
    const stored = db
        .prepare(
            `SELECT manifest_identity, filtered, block_count=(SELECT count(*) FROM local_blocks WHERE project=?) AS intact
        FROM local_generations WHERE id=? AND status='ready'`,
        )
        .get(id, id);
    const reusable = stored?.manifest_identity === file.stamp && stored.intact;
    const index = reusable ? undefined : blockIndex(id, manifest);
    const records = manifest.artifacts.map(({ localPath, artifactKey, digest }) => {
        const { bytes, stamp } = verifiedFile(root, territory, generation, localPath);
        ensure(sha256(bytes) === digest);
        if (index) index.index(artifactKey, bytes);
        else
            ensure(
                db
                    .prepare(
                        'SELECT 1 FROM local_artifacts WHERE project=? AND artifact=? AND filename=? AND digest=? AND identity=?',
                    )
                    .get(id, artifactKey, localPath, digest, stamp),
            );
        return { artifactKey, localPath, digest, stamp };
    });
    let filtered = !!stored?.filtered;
    if (index) {
        const result = index.finish();
        const { blocks } = result;
        filtered = result.filtered;
        transaction(db, () => {
            ensure(!db.prepare('SELECT 1 FROM local_pins WHERE project=?').get(id));
            db.prepare('DELETE FROM local_blocks WHERE project=?').run(id);
            db.prepare('DELETE FROM local_artifacts WHERE project=?').run(id);
            const artifact = db.prepare('INSERT INTO local_artifacts VALUES(?,?,?,?,?)');
            for (const item of records) artifact.run(id, item.artifactKey, item.localPath, item.digest, item.stamp);
            const block = db.prepare('INSERT INTO local_blocks VALUES(?,?,?,?)');
            for (const { ref, ...metadata } of blocks) block.run(ref, id, metadata.artifact, JSON.stringify(metadata));
            db.prepare(
                "UPDATE local_generations SET status='ready', manifest_identity=?,block_count=?,filtered=? WHERE id=?",
            ).run(file.stamp, blocks.length, Number(filtered), id);
        });
    }
    const limitations = [];
    if (filtered) limitations.push('filtered_blocks');
    if (!manifest.coverage.code.enabled) limitations.push('graph_only');
    if (manifest.coverage.code.not_exported) limitations.push('partial_inventory');
    if (!projection) limitations.push('no_integration_projection');
    if (projection?.filesUnsupported.length) limitations.push('unsupported_files');
    const project: LocalProject = {
        id,
        task: taskId,
        name: manifest.source,
        repo: manifest.repo_identity,
        branch: manifest.branch,
        ...(manifest.commit && { commit: manifest.commit }),
        snapshot: manifest.snapshot_id,
        generation,
        manifest: manifestSha256,
        profile: manifest.profile,
        profileFingerprint: manifest.profile_fingerprint,
        packaging: manifest.packaging.policy,
        coverage: manifest.coverage,
        limitations,
    };
    return { project, ...(projection && { projection }) };
}

function localRelations(members: Prepared[]): LocalRelation[] {
    const projects = new Map(members.map((item) => [item.projection?.projectKey, item]));
    const result: LocalRelation[] = [];
    for (const { project, projection } of members) {
        if (!projection) continue;
        for (const relation of projection.relations) {
            if (relation.source.projectKey !== projection.projectKey) continue;
            const { id, ...body } = relation;
            ensure(integrationIdentity(body) === id);
            const resolve = (ref: IntegrationReference) => {
                const entry = projects.get(ref.projectKey);
                if (!entry) return;
                const p = entry.project;
                ensure(
                    p.snapshot === ref.snapshotId &&
                        p.repo === ref.repoIdentity &&
                        p.commit === ref.commit &&
                        entry.projection?.relations.some((r) => r.id === id) &&
                        entry.projection.facts.some((f) => f.id === ref.factId),
                );
                return p;
            };
            ensure(resolve(relation.source) === project);
            const targets = relation.targets.map(resolve).filter((p) => p !== undefined);
            const evidence = relation.evidence.flatMap((e) => {
                if (privatePath(e.path)) return [];
                const matches = members.filter(
                    ({ project: p }) =>
                        p.repo === e.repoIdentity && p.snapshot === e.snapshotId && p.commit === e.commit,
                );
                return matches.length === 1
                    ? [{ project: matches[0]!.project.id, path: e.path, first: e.first, last: e.last }]
                    : [];
            });
            const incomplete =
                targets.length !== relation.targets.length ||
                evidence.length !== relation.evidence.length ||
                ![project, ...targets].every((p) => evidence.some((e) => e.project === p.id));
            result.push({
                id,
                protocol: relation.protocol,
                resolution: incomplete ? 'unavailable' : relation.resolution,
                source: project.id,
                targets: targets.map((p) => p.id),
                evidence,
            });
        }
    }
    return result.sort((a, b) => compare(a.id, b.id));
}

/** One run, never a union with old generations. Publish all catalog memberships atomically. */
export function registerLocalCatalog(
    db: DatabaseSync,
    root: string,
    tasks: ResolvedTask[],
    generations: LocalGeneration[],
    partial: boolean,
): string[] {
    ensure(new Set(generations.map((entry) => entry.task.stateKey)).size === generations.length);
    const groups = new Map<string, LocalGeneration[]>();
    for (const entry of generations) {
        const scope = localScope(entry.task);
        ensure(tasks.some((task) => task.stateKey === entry.task.stateKey && localScope(task) === scope));
        if (!groups.has(scope)) groups.set(scope, []);
        groups.get(scope)!.push(entry);
    }
    const catalogs: Omit<LocalCatalog, 'id'>[] = [];
    for (const [scope, items] of groups) {
        const members = items
            .map((entry) => prepare(db, root, entry))
            .sort((a, b) => compare(a.project.id, b.project.id));
        const keys = new Set(items.map((entry) => entry.task.stateKey));
        const unavailable = tasks
            .filter((task) => localScope(task) === scope && !keys.has(task.stateKey))
            .map((task) => task.sourceName)
            .sort();
        catalogs.push({
            scope,
            environment: items[0]!.task.integrations.environment,
            partial: partial || unavailable.length > 0,
            projects: members.map((m) => m.project),
            unavailable,
            relations: localRelations(members),
        });
    }
    return transaction(db, () =>
        catalogs.map((body) => {
            const id = hashIdentity(body);
            db.prepare('INSERT OR IGNORE INTO local_catalogs VALUES(?,?,?,?,?)').run(
                id,
                body.scope,
                body.environment,
                Number(body.partial),
                JSON.stringify(body),
            );
            const member = db.prepare('INSERT OR IGNORE INTO local_members VALUES(?,?)');
            for (const project of body.projects) member.run(id, project.id);
            return id;
        }),
    );
}
