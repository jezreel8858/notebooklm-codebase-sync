import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { commandEnvironment, commandInvocation } from '../src/infrastructure/runtime/runtime.ts';
import { runtimeDirectory } from './consultation-paths.ts';
import { publishLocalExclusive, readLocalJson } from './consultation-journal.ts';
import { fingerprint } from './consultation-selection.ts';
import { contained } from './lt-evidence-core.ts';
import {
    implementationRequest,
    type Request,
    type Plan,
    type LocalPlanScope,
    type ResolvedTarget,
} from './implementation-resolution.ts';
import { isRecord } from '../src/shared/validation.ts';
import { isDeepStrictEqual } from 'node:util';

export type Context = { workspace: string; baseDir: string; root: string; executable: string };
function requireCondition(ok: unknown, reason: string): asserts ok {
    if (!ok) throw new CheckoutError(reason);
}
export class CheckoutError extends Error {}

function within(parent: string, child: string) {
    const relative = path.relative(parent, child);
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}
function rootDirectory(ctx: Context) {
    requireCondition(path.isAbsolute(ctx.root), 'IMPLEMENTATION_ROOT_REQUIRED');
    const root = fs.realpathSync.native(ctx.root);
    const workspace = fs.realpathSync.native(ctx.workspace);
    const managed = fs.realpathSync.native(path.join(ctx.baseDir, 'repos'));
    requireCondition(
        root === path.resolve(ctx.root) &&
            fs.lstatSync(root).isDirectory() &&
            ![workspace, managed].some((p) => within(p, root) || within(root, p)),
        'UNSAFE_IMPLEMENTATION_ROOT',
    );
    for (let dir = root; ; dir = path.dirname(dir)) {
        requireCondition(!fs.lstatSync(path.join(dir, '.git'), { throwIfNoEntry: false }), 'NESTED_REPOSITORY');
        if (dir === path.dirname(dir)) break;
    }
    return root;
}

// Never inherit agent credentials, hooks, filters, URL rewrites or an ambient Git work tree.
function run(ctx: Context, directory: string, args: string[], clone = false) {
    const invocation = commandInvocation(ctx.executable, [
        '--no-replace-objects',
        '--literal-pathspecs',
        '-c',
        'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'),
        '-c',
        'core.fsmonitor=false',
        '-c',
        'protocol.allow=never',
        ...(clone ? ['-c', 'protocol.file.allow=always'] : []),
        ...args,
    ]);
    const result = spawnSync(invocation.executable, invocation.args, {
        ...invocation.options,
        cwd: directory,
        windowsHide: true,
        shell: false,
        timeout: clone ? 300000 : 30000,
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 8 * 1024 * 1024,
        env: commandEnvironment('implementation', {
            GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_TERMINAL_PROMPT: '0',
            GIT_OPTIONAL_LOCKS: '0',
            GIT_NO_LAZY_FETCH: '1',
        }),
    });
    requireCondition(!result.error && result.status === 0, 'LOCAL_GIT_FAILED');
    return result.stdout.toString('utf8').trimEnd();
}

function destination(t: ResolvedTarget) {
    // Only canonical credential-free network identities. Keep the common SSH Git user.
    const url = new URL(t.repository);
    requireCondition(
        ['https:', 'ssh:'].includes(url.protocol) &&
            !url.username &&
            !url.password &&
            !url.search &&
            !url.hash &&
            url.href === t.repository,
        'UNSUPPORTED_ORIGIN',
    );
    if (url.protocol === 'ssh:') url.username = 'git';
    return url.href;
}

function privateGit(directory: string) {
    const dot = path.join(directory, '.git');
    return fs.lstatSync(dot, { throwIfNoEntry: false })?.isDirectory() && fs.realpathSync.native(dot) === dot;
}

function clean(ctx: Context, directory: string, branch: string, target: ResolvedTarget) {
    const git = (...args: string[]) => run(ctx, directory, args);
    requireCondition(
        privateGit(directory) && !fs.existsSync(path.join(directory, '.git', 'objects', 'info', 'alternates')),
        'UNSAFE_GIT_DIR',
    );
    requireCondition(
        fs.realpathSync.native(git('rev-parse', '--show-toplevel')) === directory &&
            git('config', '--local', '--get-all', 'remote.origin.url') === destination(target) &&
            git('remote', 'get-url', '--push', '--all', 'origin') === destination(target) &&
            git('symbolic-ref', '--short', 'HEAD') === branch,
        'CHECKOUT_MISMATCH',
    );
    const head = git('rev-parse', '--verify', 'HEAD^{commit}');
    for (const file of [...target.files, ...target.new_files]) {
        const full = path.join(directory, file);
        const stat = fs.lstatSync(full, { throwIfNoEntry: false });
        if (stat) requireCondition(stat.nlink === 1 && contained(directory, file, true) === full, 'UNSAFE_FILE');
        let parent = path.dirname(full);
        while (parent !== directory) {
            const dir = fs.lstatSync(parent, { throwIfNoEntry: false });
            if (dir)
                requireCondition(dir.isDirectory() && fs.realpathSync.native(parent) === parent, 'UNSAFE_DIRECTORY');
            const next = path.dirname(parent);
            requireCondition(next !== parent, 'UNSAFE_DIRECTORY');
            parent = next;
        }
    }
    git('merge-base', '--is-ancestor', target.head, head);
    requireCondition(!git('status', '--porcelain=v1', '-z', '--untracked-files=all'), 'UNCOMMITTED_CHANGES');
    return head;
}

function verifyCommit(ctx: Context, directory: string, base: string, head: string, allowed: Set<string>) {
    const git = (...args: string[]) => run(ctx, directory, args);
    // Check every commit that would be pushed, including files added and then removed.
    const commits = git('rev-list', '--reverse', '--parents', base + '..' + head).split('\n');
    requireCondition(commits.length <= 64, 'COMMIT_LIMIT');
    let parent = base;
    for (const entry of commits) {
        const parts = entry.split(' ');
        requireCondition(parts.length === 2 && parts[1] === parent, 'NON_LINEAR_HISTORY');
        const commit = parts[0]!;
        const raw = git(
            'diff-tree',
            '--no-commit-id',
            '--no-renames',
            '--no-ext-diff',
            '--no-textconv',
            '-r',
            '--raw',
            '-z',
            parent,
            commit,
        );
        const records = raw.split('\0');
        for (let i = 0; i < records.length - 1; i += 2) {
            const header = records[i]!;
            const file = records[i + 1]!;
            requireCondition(
                /^:100(?:644|755) (?:100(?:644|755)|000000) |^:000000 100(?:644|755) /.test(header) &&
                    allowed.has(file),
                'OUT_OF_SCOPE',
            );
        }
        parent = commit;
    }
    const paths = git('diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--name-only', '-z', base, head)
        .split('\0')
        .filter(Boolean);
    requireCondition(paths.length && paths.every((p) => allowed.has(p)), 'EMPTY_OR_FOREIGN_DIFF');
    return paths;
}

/** Inspect an immutable reservation even if a subsequent sync changed the published generation. */
export function inspectReserved(
    ctx: Context,
    request: Request,
    identity: string | LocalPlanScope,
    key: string,
    operation: 'resume' | 'inspect',
    currentHash: string | null,
) {
    requireCondition(/^[a-f0-9]{64}$/.test(key), 'INVALID_RESERVATION');
    const journal = runtimeDirectory(ctx.workspace, ['.pipeline-runtime', 'implementations'], false);
    const record = readLocalJson(path.join(journal, key + '.json'), 256 * 1024);
    requireCondition(
        isRecord(record) &&
            isRecord(record.plan) &&
            fingerprint(record.plan) === key &&
            (typeof identity === 'string'
                ? record.plan.notebook === identity && !('provider' in record.plan)
                : record.plan.provider === 'local' &&
                  record.plan.scope === identity.scope &&
                  record.plan.catalog_id === identity.catalog_id &&
                  !('notebook' in record.plan)) &&
            Array.isArray(record.plan.targets),
        'INVALID_RESERVATION',
    );
    const plan = record.plan as Plan;
    const scope = implementationRequest({
        checkpoint: plan.checkpoint,
        finding_ids: plan.finding_ids,
        targets: plan.targets.map(({ source_id, head, files, new_files }) => ({ source_id, head, files, new_files })),
    });
    requireCondition(isDeepStrictEqual(request, scope), 'PLAN_CHANGED');
    return {
        ...implementationCheckout(ctx, plan, key, operation),
        baseline_status: currentHash === key ? 'CURRENT' : 'REVALIDATION_REQUIRED',
    };
}

/** Reserve once, even if cloning fails. Recovery never resets, reclones or deletes existing work. */
export function implementationCheckout(
    ctx: Context,
    plan: Plan,
    expected: string,
    operation: 'isolate' | 'inspect' | 'resume',
) {
    const key = fingerprint(plan);
    requireCondition(expected === key, 'PLAN_CHANGED');
    const root = rootDirectory(ctx);
    const create = operation === 'isolate';
    const branch = 'codex/fix-' + key.slice(0, 20);
    const rootPath = path.join(root, key);
    const targets = plan.targets.map((t, i) => ({
        target: t,
        name: 'r' + String(i + 1).padStart(2, '0'),
        origin: destination(t),
    }));
    const journal = runtimeDirectory(ctx.workspace, ['.pipeline-runtime', 'implementations'], create);
    const reference = path.join(journal, key + '.json');
    const record = { root, branch, plan };
    if (create) {
        requireCondition(
            !fs.lstatSync(rootPath, { throwIfNoEntry: false }) &&
                publishLocalExclusive(reference, JSON.stringify(record)),
            'ALREADY_RESERVED',
        );
        fs.mkdirSync(rootPath, { mode: 0o700 });
    } else {
        requireCondition(
            fingerprint(readLocalJson(reference, 256 * 1024)) === fingerprint(record) &&
                contained(root, key) === rootPath,
            'INVALID_RESERVATION',
        );
    }
    const results = targets.map(({ target: t, name, origin }) => {
        const folder = path.join(rootPath, name);
        if (create) {
            requireCondition(!fs.lstatSync(folder, { throwIfNoEntry: false }), 'DESTINATION_EXISTS');
            run(
                ctx,
                rootPath,
                [
                    'clone',
                    '--no-local',
                    '--no-tags',
                    '--no-checkout',
                    '--single-branch',
                    '--branch',
                    t.branch,
                    '--',
                    t.directory,
                    name,
                ],
                true,
            );
        }
        requireCondition(contained(rootPath, name) === folder && privateGit(folder), 'UNSAFE_DESTINATION');
        if (create) {
            requireCondition(run(ctx, folder, ['rev-parse', '--verify', 'HEAD^{commit}']) === t.head, 'BASE_CHANGED');
            const modes = run(ctx, folder, ['ls-tree', '-r', '--format=%(objectmode)', t.head]);
            requireCondition(
                modes.split(/\r?\n/).every((m) => /^100(644|755)$/.test(m)),
                'LINK_OR_SUBMODULE',
            );
            run(ctx, folder, ['remote', 'set-url', 'origin', origin]);
            run(ctx, folder, ['checkout', '--no-track', '-b', branch, t.head]);
        }
        const head = clean(ctx, folder, branch, t);
        requireCondition(!create || head === t.head, 'BASE_CHANGED');
        const paths =
            head === t.head ? [] : verifyCommit(ctx, folder, t.head, head, new Set([...t.files, ...t.new_files]));
        requireCondition(operation !== 'inspect' || paths.length, 'EMPTY_DIFF');
        return { directory: folder, repository: t.repository, base: t.branch, baseline: t.head, branch, head, paths };
    });
    return {
        status: create ? 'ISOLATED' : operation === 'resume' ? 'RESUMABLE' : 'INSPECTED',
        plan_sha256: key,
        repositories: results,
        revision_sha256: fingerprint([key, results]),
    };
}
