import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { commandEnvironment, commandInvocation } from '../runtime/runtime.ts';
import { sourceBytes } from '../filesystem/source-encoding.ts';
import { hashIdentity, sha256 } from '../../shared/identity.ts';
import { compare, relativePath, repoIdentity } from '../../domain/paths.ts';
import type {
    Snapshot,
    SnapshotMetadata,
    SnapshotTask,
    InventoryEntry,
    SourceProjection,
} from '../../domain/snapshot.ts';
export { compare, relativePath, repoIdentity, permalink } from '../../domain/paths.ts';
export { sha256 } from '../../shared/identity.ts';

export type GitRunner = (
    args: string[],
    options?: { binary?: boolean },
) => { code: number; stdout: string | Buffer } | Promise<{ code: number; stdout: string | Buffer }>;
interface ResolveGitOptions {
    task: SnapshotTask;
    baseDir: string;
    repoPath: string;
    run: GitRunner;
}
interface CaptureSnapshotOptions {
    task: SnapshotTask;
    baseDir: string;
    repoPath: string;
    root: string;
    local?: boolean;
    git?: string;
    run?: GitRunner;
    signal?: AbortSignal | undefined;
    gitMetadata?: SnapshotMetadata | undefined;
}
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function gitTree(output: Uint8Array): InventoryEntry[] {
    const entries = utf8.decode(output).split('\0');
    if (entries.pop() !== '') throw new Error('Inventário Git sem terminador NUL.');
    return entries.map((entry) => {
        const match = /^(\d{6}) (blob|commit|tree) ([a-f0-9]{40}|[a-f0-9]{64})\t(.+)$/s.exec(entry);
        if (!match) throw new Error('Entrada do inventário Git inválida.');
        const mode = match[1]!;
        const kind = match[2]!;
        const oid = match[3]!;
        const file = match[4]!;
        const regular = kind === 'blob' && /^100(?:644|755)$/.test(mode);
        return {
            path: relativePath(file),
            mode,
            ...(kind === 'blob' ? { git_blob: oid } : { git_object: oid }),
            reason: regular ? null : mode === '120000' ? 'symlink' : mode === '160000' ? 'gitlink' : 'unsupported_type',
        };
    });
}

// Read binary batch frames without keeping the entire repository in memory.
export async function readBlobs(
    executable: string,
    repoPath: string,
    entries: InventoryEntry[],
    consume: (entry: InventoryEntry, bytes: Buffer) => void,
    signal?: AbortSignal,
    offline = false,
): Promise<void> {
    if (!entries.length) return;
    const invocation = commandInvocation(executable, [
        '-C',
        repoPath,
        ...(offline ? ['--no-replace-objects', '-c', 'protocol.allow=never'] : []),
        'cat-file',
        '--batch',
    ]);
    const child = spawn(invocation.executable, invocation.args, {
        ...invocation.options,
        env: commandEnvironment(
            'git',
            offline ? { GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } : {},
        ),
        stdio: ['pipe', 'pipe', 'ignore'],
        ...(signal ? { signal } : {}),
        windowsHide: true,
    });
    const closed = once(child, 'close').catch(() => [1]);
    child.stdin.on('error', () => child.kill());
    child.stdin.end(entries.map(({ git_blob }) => `${git_blob}\n`).join(''));
    let buffer = Buffer.alloc(0);
    let remaining: number | null = null;
    let index = 0;
    let parts: Buffer[] = [];
    try {
        for await (const rawChunk of child.stdout) {
            let chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(String(rawChunk));
            while (chunk.length) {
                const entry = entries[index];
                if (!entry) throw new Error('Resposta extra de git cat-file.');
                if (remaining === null) {
                    const end = chunk.indexOf(10);
                    if (end < 0) {
                        buffer = Buffer.concat([buffer, chunk]);
                        if (buffer.length > 128) throw new Error('Cabeçalho git cat-file inválido.');
                        break;
                    }
                    const header = Buffer.concat([buffer, chunk.subarray(0, end)]).toString('ascii');
                    const [oid, type, size, extra] = header.split(' ');
                    if (
                        oid !== entry.git_blob ||
                        type !== 'blob' ||
                        extra !== undefined ||
                        size === undefined ||
                        !/^\d+$/.test(size) ||
                        !Number.isSafeInteger(Number(size))
                    )
                        throw new Error(`Blob indisponível: ${entry.path}`);
                    remaining = Number(size);
                    buffer = Buffer.alloc(0);
                    chunk = chunk.subarray(end + 1);
                }
                const take = Math.min(chunk.length, remaining);
                if (take) parts.push(chunk.subarray(0, take));
                remaining -= take;
                if (remaining === 0 && chunk.length > take) {
                    if (chunk[take] !== 10) throw new Error(`Blob mal delimitado: ${entry.path}`);
                    consume(entry, Buffer.concat(parts));
                    parts = [];
                    remaining = null;
                    index++;
                    chunk = chunk.subarray(take + 1);
                } else {
                    break;
                }
            }
        }
        const [status] = await closed;
        if (status !== 0 || index !== entries.length) throw new Error('Leitura incompleta dos blobs Git.');
    } finally {
        if (child.exitCode === null) child.kill();
        await closed;
    }
}

function* localEntries(root: string, prefix = ''): Generator<InventoryEntry> {
    for (const entry of fs.readdirSync(path.join(root, prefix), { withFileTypes: true })) {
        if (entry.name.toLowerCase() === '.git') continue;
        const file = relativePath(prefix ? `${prefix}/${entry.name}` : entry.name);
        if (entry.isDirectory()) {
            yield* localEntries(root, file);
        } else {
            yield {
                path: file,
                reason: entry.isFile() ? null : entry.isSymbolicLink() ? 'symlink' : 'unsupported_type',
            };
        }
    }
}

export async function resolveGitSnapshot({
    task,
    baseDir,
    repoPath,
    run,
}: ResolveGitOptions): Promise<SnapshotMetadata> {
    const args = ['-C', repoPath];
    const refs = await run([...args, 'rev-parse', '--verify', 'HEAD^{commit}']);
    const commit = refs.stdout.toString().trim();
    const fullOid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
    if (refs.code || !fullOid.test(commit)) throw new Error('Commit Git indisponível.');
    const revision = await run([...args, 'rev-parse', '--verify', `${commit}^{tree}`]);
    const tree = revision.stdout.toString().trim();
    if (revision.code || !fullOid.test(tree)) throw new Error('Árvore Git indisponível.');
    return {
        repo_identity: repoIdentity(task.url, baseDir),
        branch: task.branch,
        snapshot_type: 'git',
        commit,
        tree,
        snapshot_id: hashIdentity(['git-tree', tree]),
    };
}

export async function captureSnapshot({
    task,
    baseDir,
    repoPath,
    root,
    local,
    git,
    run,
    signal,
    gitMetadata,
}: CaptureSnapshotOptions): Promise<Snapshot> {
    const runner: GitRunner =
        run ??
        (() => {
            throw new Error('Executor Git indisponível.');
        });
    const meta: SnapshotMetadata = local
        ? {
              repo_identity: repoIdentity(task.url, baseDir),
              branch: task.branch,
              snapshot_type: 'local',
              snapshot_id: '',
          }
        : (gitMetadata ?? (await resolveGitSnapshot({ task, baseDir, repoPath, run: runner })));
    let entries: InventoryEntry[];
    if (local) {
        entries = [...localEntries(repoPath)];
    } else {
        if (!meta.tree) throw new Error('Árvore Git indisponível.');
        const listing = await runner(['-C', repoPath, 'ls-tree', '-r', '-z', meta.tree], { binary: true });
        if (listing.code) throw new Error('Não foi possível inventariar a árvore Git.');
        entries = gitTree(Buffer.isBuffer(listing.stdout) ? listing.stdout : Buffer.from(listing.stdout));
    }
    entries.sort((a, b) => compare(a.path, b.path));
    const locations = new Map<string, string>();
    for (const entry of entries) {
        const segments = entry.path.split('/');
        for (let index = 1; index <= segments.length; index++) {
            const location = segments.slice(0, index).join('/');
            const key = location.normalize('NFC').toLowerCase();
            const previous = locations.get(key);
            if (previous && previous !== location)
                throw new Error(`Colisão de caminhos no snapshot: ${previous}, ${location}`);
            locations.set(key, location);
        }
    }
    const projections = new Map<string, SourceProjection | null>();
    const store = (entry: InventoryEntry, bytes: Buffer) => {
        signal?.throwIfAborted();
        entry.raw_sha256 = sha256(bytes);
        if (/^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\n/.test(bytes.subarray(0, 48).toString())) {
            entry.reason = 'git_lfs_pointer';
            return;
        }
        const target = path.join(root, entry.path);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        // Repomix reads these rules as UTF-8 even when the code uses another charset.
        // Never guess at an exclusion pattern or override one that is already readable.
        const control = /(?:^|\/)\.(?:gitignore|ignore|repomixignore)$/i.test(entry.path);
        let source = sourceBytes(bytes, control ? 'utf-8' : task.sourceEncoding);
        if (control && !source) {
            if (task.sourceEncoding && task.sourceEncoding !== 'auto') source = sourceBytes(bytes, task.sourceEncoding);
            if (!source)
                throw new Error(`Codificação de regras de exclusão inválida: ${entry.path}. Confira sourceEncoding.`);
        }
        // Keep unsupported bytes untouched. Reject them only if selected for evidence.
        if (!source) projections.set(entry.path, null);
        else if (source.utf8 !== bytes) {
            projections.set(entry.path, { encoding: source.encoding, utf8Sha256: sha256(source.utf8) });
        }
        fs.writeFileSync(target, source?.utf8 ?? bytes, { flag: 'wx', mode: 0o600 });
    };
    const regular = entries.filter(({ reason }) => !reason);
    if (local) {
        for (const entry of regular) {
            const filename = path.join(repoPath, entry.path);
            const actual = fs.realpathSync(filename);
            if (path.relative(repoPath, actual) !== path.normalize(entry.path) || !fs.lstatSync(filename).isFile()) {
                throw new Error(`O arquivo local mudou de tipo ou destino: ${entry.path}`);
            }
            store(entry, fs.readFileSync(filename));
        }
    } else {
        await readBlobs(git ?? 'git', repoPath, regular, store, signal);
    }
    if (local) meta.snapshot_id = hashIdentity(entries);
    return { meta, root, projections, inventory: new Map(entries.map((entry) => [entry.path, entry])) };
}

export async function withRepomixBoundary<T>(root: string, operation: () => T | Promise<T>): Promise<T> {
    // globby stops looking for ancestor ignores at .git. This empty directory
    // is neither a Git repository nor evidence of a commit.
    const boundary = path.join(root, '.git');
    fs.mkdirSync(boundary, { mode: 0o700 });
    try {
        return await operation();
    } finally {
        fs.rmdirSync(boundary);
    }
}
