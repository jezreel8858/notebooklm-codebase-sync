'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { commandEnvironment, commandInvocation } = require('./_lib_runtime');
const { hashIdentity } = require('./_lib_config');

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function relativePath(value) {
    if (typeof value !== 'string' || value.split('/').some((segment) =>
        !segment || segment === '.' || segment === '..' || segment.toLowerCase() === '.git' ||
        /[<>:"\\|?*\x00-\x1f]|[. ]$/.test(segment) ||
        /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(segment))) {
        throw new Error(`Caminho relativo incompatível com o snapshot: ${JSON.stringify(value)}`);
    }
    return value;
}

function repoIdentity(url, baseDir) {
    const scp = url.match(/^[^/@\\]+@([^:/\\]+):(.+)$/);
    if (scp) return `ssh://${scp[1]}/${scp[2].split(/[?#]/, 1)[0]}`;
    if (!/^[a-z][\w+.-]*:\/\//i.test(url)) return path.resolve(baseDir, url);
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.href;
}

function permalink(snapshot, file, first, last) {
    const github = snapshot.repo_identity.match(/^(?:https?|ssh):\/\/github\.com\/([^/]+)\/([^/]+)\/?$/i);
    if (snapshot.snapshot_type !== 'git' || !github) return null;
    const slug = github[2].replace(/\.git$/i, '');
    return `https://github.com/${github[1]}/${slug}/blob/${snapshot.commit}/` +
        `${file.split('/').map(encodeURIComponent).join('/')}#L${first}${last === first ? '' : `-L${last}`}`;
}

function gitTree(output) {
    const entries = utf8.decode(output).split('\0');
    if (entries.pop() !== '') throw new Error('Inventário Git sem terminador NUL.');
    return entries.map((entry) => {
        const match = /^(\d{6}) (blob|commit|tree) ([a-f0-9]{40}|[a-f0-9]{64})\t(.+)$/s.exec(entry);
        if (!match) throw new Error('Entrada do inventário Git inválida.');
        const [, mode, kind, oid, file] = match;
        const regular = kind === 'blob' && /^100(?:644|755)$/.test(mode);
        return {
            path: relativePath(file), mode, ...(kind === 'blob' ? { git_blob: oid } : { git_object: oid }),
            reason: regular ? null : mode === '120000' ? 'symlink' : mode === '160000' ? 'gitlink' : 'unsupported_type',
        };
    });
}

// Read binary batch frames without keeping the entire repository in memory.
async function readBlobs(executable, repoPath, entries, consume, signal) {
    if (!entries.length) return;
    const invocation = commandInvocation(executable, ['-C', repoPath, 'cat-file', '--batch']);
    const child = spawn(invocation.executable, invocation.args, {
        ...invocation.options, env: commandEnvironment('git'), stdio: ['pipe', 'pipe', 'ignore'],
        signal, windowsHide: true,
    });
    const closed = once(child, 'close').catch(() => [1]);
    child.stdin.on('error', () => child.kill());
    child.stdin.end(entries.map(({ git_blob }) => `${git_blob}\n`).join(''));
    let buffer = Buffer.alloc(0);
    let remaining = null;
    let index = 0;
    let parts = [];
    try {
        for await (let chunk of child.stdout) {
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
                    if (oid !== entry.git_blob || type !== 'blob' || extra !== undefined || !/^\d+$/.test(size) ||
                        !Number.isSafeInteger(Number(size))) throw new Error(`Blob indisponível: ${entry.path}`);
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

function* localEntries(root, prefix = '') {
    for (const entry of fs.readdirSync(path.join(root, prefix), { withFileTypes: true })) {
        if (entry.name.toLowerCase() === '.git') continue;
        const file = relativePath(prefix ? `${prefix}/${entry.name}` : entry.name);
        if (entry.isDirectory()) {
            yield* localEntries(root, file);
        } else {
            yield { path: file, reason: entry.isFile() ? null : entry.isSymbolicLink() ? 'symlink' : 'unsupported_type' };
        }
    }
}

async function resolveGitSnapshot({ task, baseDir, repoPath, run }) {
    const args = ['-C', repoPath];
    const refs = await run([...args, 'rev-parse', '--verify', 'HEAD^{commit}']);
    const commit = refs.stdout.trim();
    const fullOid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
    if (refs.code || !fullOid.test(commit)) throw new Error('Commit Git indisponível.');
    const revision = await run([...args, 'rev-parse', '--verify', `${commit}^{tree}`]);
    const tree = revision.stdout.trim();
    if (revision.code || !fullOid.test(tree)) throw new Error('Árvore Git indisponível.');
    return {
        repo_identity: repoIdentity(task.url, baseDir), branch: task.branch, snapshot_type: 'git',
        commit, tree, snapshot_id: hashIdentity(['git-tree', tree]),
    };
}

async function captureSnapshot({ task, baseDir, repoPath, root, local, git, run, signal, gitMetadata }) {
    const meta = local
        ? { repo_identity: repoIdentity(task.url, baseDir), branch: task.branch, snapshot_type: 'local' }
        : gitMetadata ?? await resolveGitSnapshot({ task, baseDir, repoPath, run });
    let entries;
    if (local) {
        entries = [...localEntries(repoPath)];
    } else {
        const listing = await run(['-C', repoPath, 'ls-tree', '-r', '-z', meta.tree], { binary: true });
        if (listing.code) throw new Error('Não foi possível inventariar a árvore Git.');
        entries = gitTree(listing.stdout);
    }
    entries.sort((a, b) => compare(a.path, b.path));
    const locations = new Map();
    for (const entry of entries) {
        const segments = entry.path.split('/');
        for (let index = 1; index <= segments.length; index++) {
            const location = segments.slice(0, index).join('/');
            const key = location.normalize('NFC').toLowerCase();
            const previous = locations.get(key);
            if (previous && previous !== location) throw new Error(`Colisão de caminhos no snapshot: ${previous}, ${location}`);
            locations.set(key, location);
        }
    }
    const store = (entry, bytes) => {
        signal?.throwIfAborted();
        entry.raw_sha256 = sha256(bytes);
        if (/^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\n/.test(bytes.subarray(0, 48).toString())) {
            entry.reason = 'git_lfs_pointer';
            return;
        }
        const target = path.join(root, entry.path);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 });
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
        await readBlobs(git, repoPath, regular, store, signal);
    }
    if (local) meta.snapshot_id = hashIdentity(entries);
    return { meta, root, inventory: new Map(entries.map((entry) => [entry.path, entry])) };
}

async function withRepomixBoundary(root, operation) {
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

module.exports = { captureSnapshot, compare, relativePath, repoIdentity, permalink, resolveGitSnapshot, sha256, withRepomixBoundary };
