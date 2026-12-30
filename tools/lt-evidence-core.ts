import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { privatePath } from '../src/application/local/blocks.ts';
import type { ResolvedTask } from '../src/domain/config.ts';
import { relativePath, repoIdentity } from '../src/domain/paths.ts';
import { hashIdentity, sha256 } from '../src/shared/identity.ts';
import { isRecord } from '../src/shared/validation.ts';
import { sourceBytes, sourceEncoding } from '../src/infrastructure/filesystem/source-encoding.ts';
import { commandEnvironment, commandInvocation } from '../src/infrastructure/runtime/runtime.ts';
import { readPipelineState } from '../src/infrastructure/persistence/state-repository.ts';

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const digest = /^[a-f0-9]{64}$/;
const maxFileBytes = 2 * 1024 * 1024;
const maxManifestBytes = 32 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export type GitRead = (directory: string, args: string[]) => Buffer | null;

export function createGitReader(executable: string): GitRead {
    return (directory, args) => {
        try {
            const invocation = commandInvocation(executable, [
                '-C',
                directory,
                '--no-replace-objects',
                '--literal-pathspecs',
                '-c',
                'protocol.allow=never',
                ...args,
            ]);
            const result = spawnSync(invocation.executable, invocation.args, {
                ...invocation.options,
                shell: false,
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe'],
                timeout: 10000,
                maxBuffer: maxFileBytes + 4096,
                env: commandEnvironment('git', {
                    GIT_NO_LAZY_FETCH: '1',
                    GIT_OPTIONAL_LOCKS: '0',
                    GIT_TERMINAL_PROMPT: '0',
                }),
            });
            return result.status === 0 && !result.error ? result.stdout : null;
        } catch {
            return null;
        }
    };
}

function gitText(git: GitRead, directory: string, args: string[]): string | null {
    const bytes = git(directory, args);
    if (bytes === null) return null;
    try {
        return decoder.decode(bytes).trim();
    } catch {
        return null;
    }
}

function samePath(a: string, b: string): boolean {
    const normalize = (value: string): string => {
        const resolved = path.resolve(value);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    return normalize(a) === normalize(b);
}

/** Resolve regular entries only, with no symlink/junction traversal below the trusted base. */
export function contained(root: string, relative: string, file = false): string | null {
    try {
        let current = root;
        const segments = relativePath(relative).split('/');
        for (const [index, segment] of segments.entries()) {
            current = path.join(current, segment);
            const stat = fs.lstatSync(current);
            const isFile = file && index === segments.length - 1;
            if (stat.isSymbolicLink() || (isFile ? !stat.isFile() : !stat.isDirectory())) return null;
        }
        const expected = path.join(fs.realpathSync.native(root), ...segments);
        return samePath(fs.realpathSync.native(current), expected) ? current : null;
    } catch {
        return null;
    }
}

export function safeSourcePath(value: unknown): string {
    const result = relativePath(value);
    if (
        result
            .split('/')
            .some(
                (segment) =>
                    /^(?:\.env(?:\.|$)|\.pipeline-|node_modules$|\.ssh$|\.aws$|\.gnupg$|credentials(?:\.|$)|secrets(?:\.|$)|id_(?:rsa|ed25519|ecdsa)(?:\.|$))/i.test(
                        segment,
                    ) || /\.(?:pem|key|pfx|p12|jks|keystore)$/i.test(segment),
            )
    ) {
        throw new Error('Caminho sensível ou fora do escopo de código.');
    }
    return result;
}

function boundedBytes(filename: string, limit: number): Buffer | null {
    try {
        const stat = fs.lstatSync(filename);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) return null;
        const bytes = fs.readFileSync(filename);
        return bytes.length <= limit ? bytes : null;
    } catch {
        return null;
    }
}

function localJson(filename: string, limit: number): unknown {
    const bytes = boundedBytes(filename, limit);
    if (!bytes) return null;
    try {
        return JSON.parse(decoder.decode(bytes).replace(/^\uFEFF/, ''));
    } catch {
        return null;
    }
}

export interface LocalRepository {
    task: ResolvedTask;
    repository: string;
    reposRoot: string | null;
    directory: string | null;
    checkout: 'GIT' | 'LOCAL' | 'MISSING' | 'UNAVAILABLE' | 'ORIGIN_MISMATCH';
    head: string | null;
    actualBranch: string | null;
}

export function inspectRepository(baseDir: string, task: ResolvedTask, git: GitRead): LocalRepository {
    const repository = repoIdentity(task.url, baseDir);
    let reposRoot: string | null = null;
    try {
        reposRoot = contained(fs.realpathSync.native(baseDir), 'repos');
    } catch {
        // A missing base is an unavailable clone, not an empty codebase.
    }
    const result: LocalRepository = {
        task,
        repository,
        reposRoot,
        directory: null,
        checkout: 'MISSING',
        head: null,
        actualBranch: null,
    };
    if (!reposRoot) return result;
    const canonical = path.join(reposRoot, task.localDirName);
    const legacy = task.legacyDirName;
    const canonicalPresent = fs.lstatSync(canonical, { throwIfNoEntry: false }) !== undefined;
    const name = canonicalPresent || !legacy ? task.localDirName : legacy;
    const directory = contained(reposRoot, name);
    if (!directory) {
        if (fs.lstatSync(path.join(reposRoot, name), { throwIfNoEntry: false })) result.checkout = 'UNAVAILABLE';
        return result;
    }
    result.directory = directory;
    const gitDirectory = fs.lstatSync(path.join(directory, '.git'), { throwIfNoEntry: false });
    if (!gitDirectory) {
        result.checkout = 'LOCAL';
        return result;
    }
    // Pipeline-managed clones use regular .git directories; do not follow external worktree pointers.
    if (!gitDirectory.isDirectory() || gitDirectory.isSymbolicLink()) {
        result.checkout = 'UNAVAILABLE';
        return result;
    }
    const top = gitText(git, directory, ['rev-parse', '--show-toplevel']);
    const origin = gitText(git, directory, ['config', '--local', '--get', 'remote.origin.url']);
    let verifiedTop = false;
    try {
        // Native realpath resolves Windows 8.3 aliases; the JS variant can retain the short spelling.
        verifiedTop = top !== null && samePath(fs.realpathSync.native(top), fs.realpathSync.native(directory));
    } catch {
        // A non-resolvable Git worktree is not a verified repository.
    }
    if (!verifiedTop || !origin) {
        result.checkout = 'UNAVAILABLE';
        return result;
    }
    try {
        if (repoIdentity(origin, baseDir) !== repository) {
            result.checkout = 'ORIGIN_MISMATCH';
            return result;
        }
    } catch {
        result.checkout = 'ORIGIN_MISMATCH';
        return result;
    }
    const head = gitText(git, directory, ['rev-parse', '--verify', 'HEAD^{commit}']);
    if (!head || !oid.test(head)) {
        result.checkout = 'UNAVAILABLE';
        return result;
    }
    result.checkout = 'GIT';
    result.head = head;
    result.actualBranch = gitText(git, directory, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    return result;
}

function recordedGenerations(state: unknown, repo: LocalRepository): string[] {
    const item = isRecord(state) ? state[repo.task.stateKey] : null;
    if (!isRecord(item) || item.notebookId !== repo.task.notebookId) return [];
    const pending = isRecord(item.pending) ? item.pending.generationId : null;
    return [
        ...new Set(
            [item.generationId, pending].filter((id): id is string => typeof id === 'string' && digest.test(id)),
        ),
    ];
}

export function loadManifest(repo: LocalRepository, generationId: string): Record<string, unknown> | null {
    if (!repo.reposRoot || !digest.test(generationId)) return null;
    const territory = hashIdentity(repo.task.stateKey).slice(0, 16);
    const filename = contained(repo.reposRoot, '.artifacts/' + territory + '/' + generationId + '/manifest.json', true);
    if (!filename) return null;
    const manifest = localJson(filename, maxManifestBytes);
    if (
        !isRecord(manifest) ||
        manifest.generation_id !== generationId ||
        manifest.repo_identity !== repo.repository ||
        manifest.branch !== repo.task.branch ||
        manifest.source !== repo.task.sourceName ||
        (manifest.artifact_schema_version !== 1 && manifest.artifact_schema_version !== 2) ||
        typeof manifest.snapshot_id !== 'string' ||
        !digest.test(manifest.snapshot_id)
    ) {
        return null;
    }
    return manifest;
}

export function inventoryEntry(repo: LocalRepository, state: unknown): Record<string, unknown> {
    return {
        repository: repo.repository,
        sourceName: repo.task.sourceName,
        branch: repo.task.branch,
        directory: repo.directory,
        checkout: repo.checkout,
        head: repo.head,
        actualBranch: repo.actualBranch,
        branchMatches: repo.actualBranch === null ? null : repo.actualBranch === repo.task.branch,
        recordedGenerations: recordedGenerations(state, repo).map((generationId) => {
            const manifest = loadManifest(repo, generationId);
            return {
                generationId,
                snapshotId: manifest?.snapshot_id ?? null,
                snapshotType: manifest?.snapshot_type ?? null,
                commit: manifest?.commit ?? null,
                manifestAvailable: manifest !== null,
            };
        }),
    };
}

export interface EvidenceCheck {
    id: string;
    repository: string;
    branch: string;
    sourceName?: string;
    path: string;
    first: number;
    last: number;
    basis?: 'HEAD';
    commit?: string;
    snapshotId?: string;
    generationId?: string;
    excerpt?: string;
}

function optionalString(input: Record<string, unknown>, key: string, max: number): string | undefined {
    const value = input[key];
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !value || value.length > max) throw new Error('Campo inválido: ' + key);
    return value;
}

export function parseEvidenceCheck(input: unknown): EvidenceCheck {
    if (!isRecord(input)) throw new Error('Check inválido.');
    const id = optionalString(input, 'id', 64);
    const repository = optionalString(input, 'repository', 2048);
    const branch = optionalString(input, 'branch', 255);
    const sourceName = optionalString(input, 'sourceName', 240);
    const commit = optionalString(input, 'commit', 64);
    const snapshotId = optionalString(input, 'snapshotId', 64);
    const generationId = optionalString(input, 'generationId', 64);
    const excerpt = optionalString(input, 'excerpt', 8000);
    const { first, last, basis } = input;
    if (
        !id ||
        !/^[A-Za-z][A-Za-z0-9_-]*$/.test(id) ||
        !repository ||
        !branch ||
        typeof first !== 'number' ||
        typeof last !== 'number' ||
        !Number.isSafeInteger(first) ||
        !Number.isSafeInteger(last) ||
        first < 1 ||
        last < first ||
        last - first >= 60
    ) {
        throw new Error('Identidade ou intervalo de evidência inválido.');
    }
    if (
        (basis !== undefined && basis !== 'HEAD') ||
        (commit !== undefined && !oid.test(commit)) ||
        (snapshotId !== undefined && !digest.test(snapshotId)) ||
        (generationId !== undefined && !digest.test(generationId)) ||
        (basis === 'HEAD' && (commit || snapshotId || generationId)) ||
        (commit && generationId) ||
        (!basis && !commit && !(snapshotId && generationId))
    ) {
        throw new Error('Use SHA completo, HEAD explícito ou snapshotId e generationId locais.');
    }
    return {
        id,
        repository,
        branch,
        path: safeSourcePath(input.path),
        first,
        last,
        ...(sourceName ? { sourceName } : {}),
        ...(basis === 'HEAD' ? { basis } : {}),
        ...(commit ? { commit } : {}),
        ...(snapshotId ? { snapshotId } : {}),
        ...(generationId ? { generationId } : {}),
        ...(excerpt ? { excerpt } : {}),
    };
}

/** Match the generator's physical line convention (BOM, LF, CRLF, final newline). */
export function physicalLines(bytes: Uint8Array): string[] {
    let content = decoder.decode(bytes);
    if (content.startsWith('\uFEFF')) content = content.slice(1);
    if (content.includes('\0')) throw new Error('Arquivo binário.');
    if (!content) return [];
    const terminal = content.endsWith('\n');
    const lines = content.split('\n');
    if (terminal) lines.pop();
    for (let index = 0; index < lines.length - Number(!terminal); index++) {
        const line = lines[index]!;
        if (line.endsWith('\r')) lines[index] = line.slice(0, -1);
    }
    return lines;
}

type CheckStatus = 'MATCHED' | 'MISMATCH' | 'UNAVAILABLE';
interface CheckResult extends Record<string, unknown> {
    id: string;
    status: CheckStatus;
    reason?: string;
}

/** Coordinate verification denominator includes unavailable checks; never call this semantic accuracy. */
export function summarizeEvidenceChecks(results: readonly { status: CheckStatus }[]) {
    const matched = results.filter((result) => result.status === 'MATCHED').length;
    return {
        total: results.length,
        matched,
        conflicting: results.filter((result) => result.status === 'MISMATCH').length,
        unavailable: results.filter((result) => result.status === 'UNAVAILABLE').length,
        verification_percent: results.length ? (matched * 100) / results.length : null,
    };
}

function failure(check: EvidenceCheck, status: CheckStatus, reason: string): CheckResult {
    return { id: check.id, status, reason };
}

function workingBytes(repo: LocalRepository, file: string): Buffer | null {
    if (!repo.directory) return null;
    const filename = contained(repo.directory, file, true);
    return filename ? boundedBytes(filename, maxFileBytes) : null;
}

export function verifyEvidence(
    repositories: LocalRepository[],
    check: EvidenceCheck,
    git: GitRead,
    sanitize: (value: string) => string,
    pins?: ReadonlyMap<string, Record<string, unknown>>,
): CheckResult {
    const candidates = repositories.filter(
        (repo) =>
            repo.repository === check.repository &&
            repo.task.branch === check.branch &&
            (!check.sourceName || repo.task.sourceName === check.sourceName),
    );
    if (candidates.length !== 1) return failure(check, 'UNAVAILABLE', 'REPOSITORY_NOT_UNIQUE');
    const repo = candidates[0]!;
    if (!repo.directory || (repo.checkout !== 'GIT' && repo.checkout !== 'LOCAL')) {
        return failure(check, 'UNAVAILABLE', 'CHECKOUT_NOT_VERIFIED');
    }
    let bytes: Buffer | null;
    let verifiedCommit: string | null = null;
    let verifiedSnapshot: string | null;
    let worktreeMatches: boolean | null;
    const basis = check.commit || check.basis === 'HEAD' ? 'git' : 'local_snapshot';
    const review = pins?.get(repo.task.stateKey);
    if (pins && !review) return failure(check, 'UNAVAILABLE', 'REVIEW_MANIFEST_UNVERIFIED');
    let expectedDigest: string | undefined;
    let encoding: unknown = repo.task.sourceEncoding;
    if (review) {
        if (privatePath(check.path) || !Array.isArray(review.inventory))
            return failure(check, 'UNAVAILABLE', 'FILE_NOT_VERIFIED_IN_MANIFEST');
        const selected = review.inventory.filter((v: unknown) => isRecord(v) && v.path === check.path);
        const entry: unknown = selected.length === 1 ? selected[0] : undefined;
        if (
            !isRecord(entry) ||
            entry.inclusion !== 'included' ||
            typeof entry.raw_sha256 !== 'string' ||
            !digest.test(entry.raw_sha256)
        )
            return failure(check, 'UNAVAILABLE', 'FILE_NOT_VERIFIED_IN_MANIFEST');
        expectedDigest = entry.raw_sha256;
        encoding = entry.encoding ?? 'utf-8';
        if (
            review.snapshot_type === 'git'
                ? basis !== 'git' ||
                  repo.head !== review.commit ||
                  repo.actualBranch !== repo.task.branch ||
                  (check.commit !== undefined && check.commit !== review.commit) ||
                  (check.snapshotId !== undefined && check.snapshotId !== review.snapshot_id)
                : basis !== 'local_snapshot' ||
                  check.generationId !== review.generation_id ||
                  check.snapshotId !== review.snapshot_id
        )
            return failure(check, 'MISMATCH', 'REVIEW_REVISION_CHANGED');
    }
    if (basis === 'git') {
        if (repo.checkout !== 'GIT') return failure(check, 'UNAVAILABLE', 'GIT_NOT_VERIFIED');
        const commit = check.commit ?? repo.head;
        if (!commit || gitText(git, repo.directory, ['rev-parse', '--verify', commit + '^{commit}']) !== commit) {
            return failure(check, 'UNAVAILABLE', 'COMMIT_NOT_AVAILABLE');
        }
        const tree = gitText(git, repo.directory, ['rev-parse', '--verify', commit + '^{tree}']);
        if (!tree || !oid.test(tree)) return failure(check, 'UNAVAILABLE', 'TREE_NOT_AVAILABLE');
        verifiedCommit = commit;
        verifiedSnapshot = hashIdentity(['git-tree', tree]);
        if (check.snapshotId && check.snapshotId !== verifiedSnapshot) {
            return failure(check, 'MISMATCH', 'SNAPSHOT_DOES_NOT_MATCH_COMMIT');
        }
        const listing = git(repo.directory, ['ls-tree', '-z', commit, '--', check.path]);
        if (listing === null) return failure(check, 'UNAVAILABLE', 'TREE_READ_FAILED');
        if (!listing.length) return failure(check, 'MISMATCH', 'PATH_NOT_FOUND_AT_COMMIT');
        let entry: RegExpExecArray | null;
        try {
            entry = /^100(?:644|755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t([^\0]+)\0$/.exec(decoder.decode(listing));
        } catch {
            return failure(check, 'UNAVAILABLE', 'TREE_ENTRY_NOT_SUPPORTED');
        }
        if (!entry || entry[2] !== check.path) return failure(check, 'UNAVAILABLE', 'NOT_REGULAR_BLOB');
        const blob = entry[1]!;
        const size = gitText(git, repo.directory, ['cat-file', '-s', blob]);
        if (size === null || !/^\d+$/.test(size) || Number(size) > maxFileBytes) {
            return failure(check, 'UNAVAILABLE', 'BLOB_TOO_LARGE_OR_MISSING');
        }
        bytes = git(repo.directory, ['cat-file', 'blob', blob]);
        if (!bytes || bytes.length !== Number(size)) return failure(check, 'UNAVAILABLE', 'BLOB_READ_FAILED');
        const worktree = workingBytes(repo, check.path);
        worktreeMatches = worktree === null ? null : sha256(worktree) === sha256(bytes);
    } else {
        const manifest = review ?? (check.generationId ? loadManifest(repo, check.generationId) : null);
        if (
            !manifest ||
            manifest.snapshot_type !== 'local' ||
            manifest.snapshot_id !== check.snapshotId ||
            !Array.isArray(manifest.inventory)
        ) {
            return failure(check, 'UNAVAILABLE', 'LOCAL_MANIFEST_NOT_VERIFIED');
        }
        const entries = manifest.inventory.filter((entry: unknown) => isRecord(entry) && entry.path === check.path);
        const entry: unknown = entries.length === 1 ? entries[0] : null;
        if (
            !isRecord(entry) ||
            entry.inclusion !== 'included' ||
            typeof entry.raw_sha256 !== 'string' ||
            !digest.test(entry.raw_sha256)
        ) {
            return failure(check, 'UNAVAILABLE', 'FILE_NOT_VERIFIED_IN_MANIFEST');
        }
        bytes = workingBytes(repo, check.path);
        if (!bytes) return failure(check, 'UNAVAILABLE', 'LOCAL_FILE_NOT_AVAILABLE');
        if (sha256(bytes) !== entry.raw_sha256) return failure(check, 'MISMATCH', 'LOCAL_FILE_DIGEST_CHANGED');
        encoding = entry.encoding ?? 'utf-8';
        verifiedSnapshot = check.snapshotId ?? null;
        worktreeMatches = true;
    }

    if (review && (verifiedSnapshot !== review.snapshot_id || sha256(bytes) !== expectedDigest))
        return failure(check, 'MISMATCH', 'REVIEW_REVISION_CHANGED');
    let lines: string[];
    try {
        // A pinned manifest describes the original bytes, even if configuration has changed.
        const requested = sourceEncoding(encoding);
        const source = sourceBytes(bytes, requested);
        const fromManifest = review !== undefined || basis === 'local_snapshot';
        if (!source || (fromManifest && source.encoding !== requested))
            return failure(check, 'UNAVAILABLE', 'SOURCE_ENCODING_NOT_SUPPORTED');
        lines = physicalLines(source.utf8);
    } catch {
        return failure(check, 'UNAVAILABLE', 'SOURCE_ENCODING_NOT_SUPPORTED');
    }
    if (check.last > lines.length) return failure(check, 'MISMATCH', 'LINE_RANGE_NOT_FOUND');
    const excerpt = lines.slice(check.first - 1, check.last).join('\n');
    const literalMatches = check.excerpt === undefined ? null : check.excerpt === excerpt;
    const redacted = sanitize(excerpt);
    const checkoutChanged =
        repo.checkout === 'GIT' &&
        (gitText(git, repo.directory, ['rev-parse', '--verify', 'HEAD^{commit}']) !== repo.head ||
            gitText(git, repo.directory, ['symbolic-ref', '--quiet', '--short', 'HEAD']) !== repo.actualBranch);
    if (review && checkoutChanged) return failure(check, 'MISMATCH', 'REVIEW_REVISION_CHANGED');
    return {
        id: check.id,
        status: literalMatches === false ? 'MISMATCH' : 'MATCHED',
        ...(literalMatches === false ? { reason: 'EXCERPT_DIFFERS' } : {}),
        repository: repo.repository,
        branch: repo.task.branch,
        sourceName: repo.task.sourceName,
        directory: repo.directory,
        basis,
        commit: verifiedCommit,
        snapshotId: verifiedSnapshot,
        rawSha256: sha256(bytes),
        path: check.path,
        first: check.first,
        last: check.last,
        head: repo.head,
        actualBranch: repo.actualBranch,
        checkoutChanged,
        targetMatchesCheckout:
            basis === 'git'
                ? !checkoutChanged && repo.actualBranch === repo.task.branch && verifiedCommit === repo.head
                : null,
        workingBytesMatch: worktreeMatches,
        literalMatches,
        excerpt: redacted.slice(0, 1600),
        excerptLimited: redacted !== excerpt || redacted.length > 1600,
    };
}

export function loadLocalState(filename: string): unknown {
    return readPipelineState(filename, maxManifestBytes) ?? localJson(filename, maxManifestBytes);
}
