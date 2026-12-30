import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { gitTree, readBlobs } from '../src/infrastructure/git/snapshot.ts';
import { commandEnvironment, resolvePipelineExecutable } from '../src/infrastructure/runtime/runtime.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import { hashIdentity } from '../src/shared/identity.ts';
import { createGitReader } from './lt-evidence-core.ts';
import { checkedClone, lineFilter, sourceRows } from './mcp-repository-evidence.ts';
import type { RepositoryPin } from './mcp-citation-scope.ts';
import type { Location } from './mcp-citations.ts';
import { eligible } from './mcp-git-lookup.ts';
import { graphLookup, nativeTools } from './mcp-graph-lookup.ts';

const version = '3.17.0';

// Resolve the pinned npm CLI behind the project-local or global bin shim.
// Start Node directly, without a shell, package downloads or user arguments.
function codegraphCli() {
    const bin = resolvePipelineExecutable('codegraph', 'codegraph', projectRoot);
    if (bin) {
        const dir = path.dirname(fs.realpathSync.native(bin));
        for (const relative of ['..', '../@optave/codegraph', 'node_modules/@optave/codegraph']) {
            const pkg = path.resolve(dir, relative);
            const info = path.join(pkg, 'package.json');
            if (!fs.existsSync(info)) continue;
            const p = JSON.parse(fs.readFileSync(info, 'utf8'));
            const cli = path.join(pkg, 'dist', 'cli.js');
            if (p.name === '@optave/codegraph' && p.version === version && fs.existsSync(cli)) return cli;
        }
    }
    throw Error('CODEGRAPH_UNAVAILABLE');
}

interface Project {
    pin: RepositoryPin;
    alias: string;
    files: Set<string>;
    dbPath: string;
}

export async function buildIndex(
    project: Project,
    root: string,
    git: string,
    work: string,
    cli: string,
    env: NodeJS.ProcessEnv,
    visible: ReturnType<typeof lineFilter>,
) {
    const start = Date.now();
    const { pin, files, alias, dbPath } = project;
    const reader = createGitReader(git);
    const clone = checkedClone(root, pin, reader);
    const listing = clone && reader(clone, ['ls-tree', '-r', '-z', pin.commit]);
    if (!clone || !listing) throw Error('CODEGRAPH_PIN');
    const selected = gitTree(listing).filter((e) => !e.reason && files.has(e.path));
    const source = path.join(work, alias);
    fs.mkdirSync(source, { mode: 0o700 });
    const indexed = new Map<string, number>();
    try {
        await readBlobs(
            git,
            clone,
            selected,
            (entry, bytes) => {
                const rows = sourceRows(bytes, pin, entry.path);
                if (!rows?.length) return;
                const target = { repository: pin.source, commit: pin.commit, path: entry.path };
                // Keep physical line numbers even when a mask removes a declaration.
                const code = rows.map((l, i) => (visible(target, i + 1, l) ? l : '')).join('\n');
                const filename = path.join(source, entry.path);
                fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
                fs.writeFileSync(filename, code, { flag: 'wx', mode: 0o600 });
                indexed.set(entry.path, rows.length);
            },
            AbortSignal.timeout(60000),
            true,
        );
        if (!indexed.size) throw Error('CODEGRAPH_EMPTY');
        await promisify(execFile)(
            process.execPath,
            [
                cli,
                '--user-config',
                path.join(work, 'profile.json'),
                'build',
                source,
                '--db',
                dbPath,
                '--no-incremental',
                '--no-dataflow',
                '--no-complexity',
                '--no-cfg',
            ],
            {
                cwd: work,
                windowsHide: true,
                timeout: 90000,
                env: { ...env, CODEGRAPH_REGISTRY_PATH: path.join(work, alias + '.build.json') },
            },
        ).catch(() => {
            throw Error('CODEGRAPH_INDEX');
        });
        if (!fs.existsSync(dbPath)) throw Error('CODEGRAPH_INDEX');
        return {
            indexed,
            info: {
                repository: pin.source,
                commit: pin.commit,
                tree: pin.tree,
                files: indexed.size,
                inventory: hashIdentity([...indexed]),
                ms: Date.now() - start,
            },
        };
    } finally {
        fs.rmSync(source, { recursive: true, force: true, maxRetries: 3 });
    }
}

// The model never controls the server, paths, revision, registry or native
// arguments. The private registry contains only aliases issued for this run.
export async function openCodeGraph(
    root: string,
    pins: RepositoryPin[],
    locations: Location[],
    withheld: Set<string>,
    git: string,
) {
    const cli = codegraphCli();
    const base = fs.realpathSync.native(os.tmpdir());
    const work = fs.mkdtempSync(path.join(base, 'mcp-graph-'));
    const client = new Client({ name: 'notebooklm-codebase-sync-review', version: '1.0.0' });
    const indexes = new Map<string, ReturnType<typeof buildIndex>>();
    let closing = false;
    let drain = () => Promise.resolve();
    const close = async () => {
        try {
            closing = true;
            await drain();
            await client.close();
        } finally {
            if (path.dirname(work) === base && fs.realpathSync.native(work) === work)
                fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
        }
    };
    try {
        const registry = path.join(work, 'registry.json');
        const profile = path.join(work, 'profile.json');
        const visible = lineFilter(withheld);
        const repos = new Map<string, Project>();
        for (const [i, pin] of pins.entries()) {
            const alias = 'r' + i;
            const files = new Set(
                locations
                    .filter(
                        (t) =>
                            t.repository === pin.source &&
                            t.commit === pin.commit &&
                            eligible(t.path) &&
                            !/(^|\/)codegraph\.config\.json$/i.test(t.path),
                    )
                    .map((t) => t.path),
            );
            if (files.size) repos.set(pin.source, { pin, alias, files, dbPath: path.join(work, alias + '.db') });
        }
        if (!repos.size) throw Error('CODEGRAPH_EMPTY');
        const entries = [...repos.values()].map(({ alias, dbPath }) => [alias, { path: work, dbPath }]);
        fs.writeFileSync(registry, JSON.stringify({ repos: Object.fromEntries(entries) }), { flag: 'wx', mode: 0o600 });
        fs.writeFileSync(profile, '{}', { flag: 'wx', mode: 0o600 });
        const env = commandEnvironment('review', {
            HOME: work,
            USERPROFILE: work,
            XDG_CONFIG_HOME: work,
            CODEGRAPH_REGISTRY_PATH: registry,
        }) as Record<string, string>;
        const aliases = [...repos.values()].map((p) => p.alias).join(',');
        const transport = new StdioClientTransport({
            command: process.execPath,
            args: [cli, '--user-config', profile, 'mcp', '--repos', aliases],
            env,
            cwd: work,
            stderr: 'ignore',
        });
        await client.connect(transport, { timeout: 15000 });
        const server = client.getServerVersion();
        const tools = (await client.listTools(undefined, { timeout: 10000 })).tools;
        if (
            server?.name !== 'codegraph' ||
            server.version !== version ||
            nativeTools.some((name) => !tools.some((t) => t.name === name))
        )
            throw Error('CODEGRAPH_MCP_INCOMPATIBLE');
        const graph = graphLookup(version, async (repository, tool, args) => {
            if (closing) return;
            const p = repos.get(repository);
            if (!p) return;
            let build = indexes.get(repository);
            if (!build) {
                build = buildIndex(p, root, git, work, cli, env, visible);
                indexes.set(repository, build);
            }
            const { info, indexed } = await build;
            const result = await client.callTool({ name: tool, arguments: { ...args, repo: p.alias } }, undefined, {
                timeout: 60000,
            });
            const content = result.content;
            if (
                result.isError ||
                !Array.isArray(content) ||
                content.length !== 1 ||
                content[0]?.type !== 'text' ||
                typeof content[0].text !== 'string' ||
                content[0].text.length > 2000000
            )
                throw Error('CODEGRAPH_RESPONSE');
            return { info, indexed, body: JSON.parse(content[0].text) };
        });
        drain = graph.drain;
        return { graph, close };
    } catch (err) {
        await close();
        throw err;
    }
}
