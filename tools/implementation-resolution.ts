import path from 'node:path';
import { loadPipelineConfig } from '../src/infrastructure/config/config.ts';
import { hashIdentity } from '../src/shared/identity.ts';
import { isRecord } from '../src/shared/validation.ts';
import { localScope } from '../src/domain/integration.ts';
import type { LocalProject } from '../src/application/local/catalog.ts';
import { repoIdentity } from '../src/domain/paths.ts';
import { privatePath } from '../src/application/local/blocks.ts';
import type { ResolvedTask } from '../src/domain/config.ts';
import { validId } from '../src/domain/publication.ts';
import { fingerprint, publicationIndex } from './consultation-selection.ts';
import type { reviewSources } from './consultation-preparation.ts';
import {
    inspectRepository,
    loadManifest,
    safeSourcePath,
    verifyEvidence,
    type GitRead,
    type LocalRepository,
} from './lt-evidence-core.ts';

/** Only parse configuration. skipUpload would erase the publication eligibility of every task. */
export function loadEvidenceConfig(workspace: string, implementation: boolean) {
    return loadPipelineConfig(path.join(workspace, 'pipeline.config.ts'), {
        dryRun: true,
        skipUpload: !implementation,
    });
}

export type LocalPlanScope = { provider: 'local'; scope: string; catalog_id: string };
export type LocalSelection = LocalPlanScope & { projects: LocalProject[] };
type RemoteSelection = ReturnType<typeof reviewSources>;
export type Selection = RemoteSelection | LocalSelection;

function matchesLocal(task: ResolvedTask, selection: LocalSelection, project: LocalProject, baseDir: string) {
    return (
        localScope(task) === selection.scope &&
        hashIdentity(task.stateKey) === project.task &&
        task.branch === project.branch &&
        task.profile === project.profile &&
        task.sourceName === project.name &&
        repoIdentity(task.url, baseDir) === project.repo
    );
}

export function localTasks(selection: LocalSelection, tasks: ResolvedTask[], baseDir: string) {
    return tasks.filter((task) =>
        selection.projects.some((project) => matchesLocal(task, selection, project, baseDir)),
    );
}

/** Re-open only manifests for pinned projects, never publication state or unrelated clones. */
function localManifest(repo: LocalRepository, project: LocalProject) {
    const manifest = loadManifest(repo, project.generation);
    return manifest &&
        hashIdentity(manifest) === project.manifest &&
        manifest.commit === project.commit &&
        manifest.snapshot_id === project.snapshot &&
        manifest.profile_fingerprint === project.profileFingerprint
        ? manifest
        : null;
}

export function reviewManifests(selection: LocalSelection, repositories: LocalRepository[], baseDir: string) {
    const pins = new Map<string, Record<string, unknown>>();
    for (const repo of repositories) {
        const matches = selection.projects.filter((project) => matchesLocal(repo.task, selection, project, baseDir));
        const manifest = matches.length === 1 && localManifest(repo, matches[0]!);
        if (manifest) pins.set(repo.task.stateKey, manifest);
    }
    return pins;
}
export type Target = { source_id: string; head: string; files: string[]; new_files: string[] };
export type Request = { checkpoint: string; finding_ids: string[]; targets: Target[] };

function uniqueStrings(value: unknown, max: number, optional = false): string[] {
    if (
        !Array.isArray(value) ||
        (!optional && !value.length) ||
        value.length > max ||
        value.some((v) => typeof v !== 'string' || !v || v.length > 512) ||
        new Set(value).size !== value.length
    )
        throw Error('INVALID_SCOPE');
    return [...value].sort();
}

export function implementationRequest(raw: unknown): Request {
    if (
        !isRecord(raw) ||
        typeof raw.checkpoint !== 'string' ||
        !raw.checkpoint ||
        !Array.isArray(raw.targets) ||
        !raw.targets.length ||
        raw.targets.length > 24 ||
        Object.keys(raw).length !== 3
    )
        throw Error('INVALID_REQUEST');
    const finding_ids = uniqueStrings(raw.finding_ids, 24);
    if (finding_ids.some((id) => !/^A[0-9]{1,6}$/.test(id))) throw Error('INVALID_FINDING');
    const targets = raw.targets.map((t) => {
        if (
            !isRecord(t) ||
            !validId(t.source_id) ||
            typeof t.head !== 'string' ||
            !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(t.head) ||
            Object.keys(t).some((k) => !['head', 'source_id', 'files', 'new_files'].includes(k))
        )
            throw Error('INVALID_TARGET');
        const files = uniqueStrings(t.files, 24).map(safeSourcePath);
        const new_files = uniqueStrings(t.new_files === undefined ? [] : t.new_files, 24, true).map(safeSourcePath);
        if (new Set([...files, ...new_files].map((f) => f.toLowerCase())).size !== files.length + new_files.length)
            throw Error('DUPLICATE_PATH');
        return { source_id: t.source_id, head: t.head, files, new_files };
    });
    if (
        new Set(targets.map((t) => t.source_id)).size !== targets.length ||
        targets.reduce((n, t) => n + t.files.length + t.new_files.length, 0) > 24
    )
        throw Error('INVALID_SCOPE');
    return { checkpoint: raw.checkpoint, finding_ids, targets };
}

type Status = 'MATCHED_COMMIT' | 'MATCHED_CONTENT' | 'STALE' | 'UNVERIFIED' | 'AMBIGUOUS';
function revision(
    repo: LocalRepository,
    manifest: Record<string, unknown>,
    git: GitRead,
    target?: Target,
    pinned = false,
): Status {
    if (!repo.directory || repo.checkout !== 'GIT' || !repo.head) return 'UNVERIFIED';
    if (repo.task.branch !== repo.actualBranch || (target && target.head !== repo.head)) return 'STALE';
    const local = manifest.snapshot_type === 'local';
    if (pinned && (local || !manifest.commit)) return 'UNVERIFIED';
    if (!local) {
        if (manifest.snapshot_type !== 'git' || typeof manifest.commit !== 'string') return 'UNVERIFIED';
        if (manifest.commit !== repo.head) return 'STALE';
        const tree = git(repo.directory, ['rev-parse', '--verify', repo.head + '^{tree}'])
            ?.toString()
            .trim();
        if (!tree) return 'UNVERIFIED';
        if (hashIdentity(['git-tree', tree]) !== manifest.snapshot_id) return 'STALE';
    }
    if (!target) return local ? 'UNVERIFIED' : 'MATCHED_COMMIT';
    for (const file of target.files) {
        const blob = verifyEvidence(
            [repo],
            {
                id: 'V01',
                repository: repo.repository,
                branch: repo.task.branch,
                commit: target.head,
                path: file,
                first: 1,
                last: 1,
            },
            git,
            () => '',
            pinned ? new Map([[repo.task.stateKey, manifest]]) : undefined,
        );
        if (blob.status !== 'MATCHED' || !blob.targetMatchesCheckout) return 'UNVERIFIED';
        if (local) {
            if (!Array.isArray(manifest.inventory)) return 'UNVERIFIED';
            const entries = manifest.inventory.filter((v: unknown) => isRecord(v) && v.path === file);
            if (
                entries.length !== 1 ||
                entries[0]?.inclusion !== 'included' ||
                typeof entries[0].raw_sha256 !== 'string'
            )
                return 'UNVERIFIED';
            // Compare the published bytes with the immutable blob, never just the mutable working tree.
            if (entries[0].raw_sha256 !== blob.rawSha256) return 'STALE';
        }
    }
    for (const file of target.new_files) {
        if (pinned && privatePath(file)) return 'UNVERIFIED';
        if (git(repo.directory, ['ls-tree', '-z', target.head, '--', file])?.length !== 0) return 'UNVERIFIED';
    }
    return local ? 'MATCHED_CONTENT' : 'MATCHED_COMMIT';
}

export type ResolvedTarget = Target & {
    repository: string;
    branch: string;
    directory: string;
    source_name: string;
    generation: string;
    snapshot: string;
    revision_status: Status;
};
export type Plan = { checkpoint: string; finding_ids: string[]; targets: ResolvedTarget[] } & (
    | { notebook: string }
    | LocalPlanScope
);

type Binding = {
    generation: string;
    snapshot: string;
    tasks: ResolvedTask[];
    project?: LocalProject;
};

/** Both sources converge on the same clone, revision and checkout checks. */
function bindings(selection: Selection, state: unknown, tasks: ResolvedTask[], baseDir: string) {
    if ('provider' in selection) {
        return {
            ids: selection.projects.map((p) => p.id),
            resolve(id: string): Binding | Status {
                const found = selection.projects.filter((p) => p.id === id);
                if (found.length !== 1) return found.length ? 'AMBIGUOUS' : 'UNVERIFIED';
                const project = found[0]!;
                return {
                    project,
                    generation: project.generation,
                    snapshot: project.snapshot,
                    tasks: tasks.filter((t) => matchesLocal(t, selection, project, baseDir)),
                };
            },
        };
    }
    const publications = publicationIndex(state, selection.notebook);
    return {
        ids: selection.ids,
        resolve(id: string): Binding | Status {
            const item = publications.get(id);
            if (!selection.ids.includes(id)) return 'UNVERIFIED';
            if (item === null) return 'AMBIGUOUS';
            if (!Object.hasOwn(selection.publications, id)) return 'UNVERIFIED';
            if (!item || selection.publications[id] !== item.pin) return 'STALE';
            return {
                generation: item.generation,
                snapshot: item.snapshot,
                tasks: tasks.filter(
                    (t) => t.notebookId === selection.notebook && t.stateKey === item.key && t.enableUpload,
                ),
            };
        },
    };
}

export function resolveImplementation(
    selection: Selection,
    state: unknown,
    tasks: ResolvedTask[],
    baseDir: string,
    git: GitRead,
    request?: Request,
) {
    const selected = bindings(selection, state, tasks, baseDir);
    const repositories = new Map<string, LocalRepository>();
    const targets: ResolvedTarget[] = [];
    const projections = new Map<string, { snapshot_type: unknown; revision_status: Status }>();
    const ids = request ? request.targets.map((t) => t.source_id) : selected.ids;
    const sources = ids.map((source_id, i) => {
        const missing = (revision_status: Status) => ({ source_id, revision_status });
        const item = selected.resolve(source_id);
        if (typeof item === 'string') return missing(item);
        if (item.tasks.length !== 1) return missing(item.tasks.length ? 'AMBIGUOUS' : 'UNVERIFIED');
        const task = item.tasks[0]!;
        const repo = repositories.get(task.stateKey) ?? inspectRepository(baseDir, task, git);
        repositories.set(task.stateKey, repo);
        const target = request?.targets[i];
        let projection = target ? undefined : projections.get(task.stateKey);
        if (!projection) {
            const manifest = item.project ? localManifest(repo, item.project) : loadManifest(repo, item.generation);
            projection = {
                snapshot_type: manifest?.snapshot_type ?? null,
                revision_status:
                    !manifest || manifest.snapshot_id !== item.snapshot
                        ? 'UNVERIFIED'
                        : revision(repo, manifest, git, target, !!item.project),
            };
            if (!target) projections.set(task.stateKey, projection);
        }
        const { snapshot_type, revision_status } = projection;
        const identity = {
            repository: repo.repository,
            branch: task.branch,
            source_name: task.sourceName,
            generation: item.generation,
            snapshot: item.snapshot,
            revision_status,
        };
        if (
            target &&
            repo.directory &&
            (revision_status === 'MATCHED_COMMIT' || revision_status === 'MATCHED_CONTENT')
        ) {
            targets.push({ ...target, ...identity, directory: repo.directory });
        }
        return {
            source_id,
            ...identity,
            head: repo.head,
            checkout: repo.checkout,
            directory: repo.checkout === 'GIT' ? repo.directory : null,
            snapshot_type,
            ...(target ? { files: target.files, new_files: target.new_files } : {}),
        };
    });
    let plan: Plan | undefined;
    if (request && targets.length === ids.length && new Set(targets.map((t) => t.repository)).size === targets.length) {
        plan = {
            checkpoint: request.checkpoint,
            finding_ids: request.finding_ids,
            targets,
            ...('provider' in selection
                ? { provider: selection.provider, scope: selection.scope, catalog_id: selection.catalog_id }
                : { notebook: selection.notebook }),
        };
    }
    return { sources, plan, plan_sha256: plan ? fingerprint(plan) : null };
}
