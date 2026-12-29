import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolvePipelineExecutable } from '../src/infrastructure/runtime/runtime.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import { graphLookup, graphNames, graphLimits } from '../tools/mcp-graph-lookup.ts';
import { gitLookup, lookupName } from '../tools/mcp-git-lookup.ts';
import { restrictedSession } from '../tools/mcp-code-review.ts';
import { openCodeGraph } from '../tools/mcp-codegraph.ts';

const info = {
    repository: 'alpha',
    commit: 'a'.repeat(40),
    tree: 'b'.repeat(40),
    files: 1,
    inventory: 'c'.repeat(64),
    ms: 2,
};
const file = 'lib/Runner.ts';
const indexed = new Map([[file, 20]]);
const input = { repository: 'alpha', symbol: 'run' };
const hit = { file, name: 'run', line: 3 };
test('native calls are pinned, projected to known coordinates and bounded across all four operations', async () => {
    const calls: string[] = [];
    let active = 0;
    let peak = 0;
    const graph = graphLookup('test', async (repo, tool, args) => {
        calls.push(tool);
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active--;
        assert.equal(repo, info.repository);
        assert.equal(args.limit, 5);
        const callers = [
            { ...hit, name: 'caller', line: 6, raw: 'PRIVATE' },
            { ...hit, file: '../leak.ts' },
            { ...hit, file: 'docs.md' },
            { ...hit, line: 500 },
        ];
        return {
            info,
            indexed,
            body: {
                results: [
                    {
                        ...hit,
                        source: 'PRIVATE',
                        callers,
                        callees: callers,
                        levels: { 1: callers, 2: [], 3: [{ ...hit, name: 'PRIVATE' }] },
                    },
                ],
            },
        };
    });
    const responses = await Promise.all(graphNames.map((op) => graph.lookup(op, input)));
    assert.deepEqual(calls, ['where', 'query', 'query', 'fn_impact']);
    assert.equal(peak, 1);
    assert.doesNotMatch(JSON.stringify([responses, graph.receipt()]), /PRIVATE|leak|docs|500/);
    assert.deepEqual(JSON.parse(responses[1]!).results[0].callers, [{ ...hit, name: 'caller', line: 6 }]);
    for (const extra of [{ file: '../outside' }, { symbol: '*' }, { repo: 'beta' }, { commit: 'HEAD' }])
        assert.equal(JSON.parse(await graph.lookup('graph_callers', { ...input, ...extra })).status, 'DENIED');
    assert.equal(JSON.parse(await graph.lookup('graph_find_symbol', input)).status, 'LIMIT');
    assert.equal(calls.length, 4);
    assert.equal(graph.receipt().decisions.length, graphLimits.queries);
    const git = gitLookup('empty', [], [], new Set(), () => null);
    const opts = restrictedSession('empty', undefined, git, graph);
    assert.deepEqual(
        opts.tools?.availableTools,
        [lookupName, ...graphNames].map((x) => 'custom:' + x),
    );
    assert.deepEqual(opts.mcp?.servers, {});
    assert.equal(git.receipt().decisions.length, 0);
    assert.throws(() => restrictedSession('empty', undefined, undefined, graph), /SESSION_NOT_RESTRICTED/);
});
test('unknown repositories, failures and oversized responses cannot leak raw native content', async () => {
    const graph = graphLookup('test', async (repo) => {
        if (repo === 'error') throw Error('PRIVATE');
        if (repo !== 'alpha') return;
        const neighbor = { ...hit, name: 'x'.repeat(170) };
        return { info, indexed, body: { results: Array(5).fill({ ...hit, callers: Array(6).fill(neighbor) }) } };
    });
    const query = async (repository: string) =>
        JSON.parse(await graph.lookup('graph_callers', { ...input, repository }));
    assert.equal((await query('error')).status, 'UNAVAILABLE');
    assert.equal((await query('other')).status, 'DENIED');
    const responses = await Promise.all(Array.from({ length: 6 }, () => query('alpha')));
    assert(responses.some((x) => x.status === 'LIMIT'));
    assert(graph.receipt().bytes <= graphLimits.bytes);
    assert(!JSON.stringify(graph.receipt()).includes('PRIVATE'));
});

const installed = resolvePipelineExecutable('codegraph', 'codegraph', projectRoot);
test(
    'real CodeGraph MCP reads the pinned tree only, excluding masks and local edits',
    { skip: !installed },
    async (t) => {
        const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-native-test-')));
        t.after(() => fs.rmSync(root, { recursive: true, force: true }));
        const clone = 'repo-alpha',
            cwd = path.join(root, 'repos', clone);
        fs.mkdirSync(path.join(cwd, 'lib'), { recursive: true });
        const exe = resolvePipelineExecutable('git', 'git', projectRoot)!;
        const git = (...args: string[]) => {
            const r = spawnSync(exe, ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args], {
                cwd,
                encoding: 'utf8',
                windowsHide: true,
            });
            assert.equal(r.status, 0);
            return r.stdout.trim();
        };
        const identity = 'https://example.invalid/alpha.git';
        git('init', '--quiet');
        git('remote', 'add', 'origin', identity);
        fs.writeFileSync(
            path.join(cwd, file),
            'export function before() { return run(); }\nexport function suppressed() {}\nexport function run(){ return 1; }\n',
        );
        fs.writeFileSync(path.join(cwd, 'other.ts'), 'export function outside(){}');
        git('add', '--', 'lib/Runner.ts', 'other.ts');
        git('commit', '--quiet', '-m', 'example');
        const pin = {
            source: 'alpha',
            clone,
            identity,
            commit: git('rev-parse', 'HEAD'),
            tree: git('rev-parse', 'HEAD^{tree}'),
        };
        fs.writeFileSync(path.join(cwd, file), 'export function uncommitted(){}');
        const h = await openCodeGraph(
            root,
            [pin],
            [{ repository: 'alpha', commit: pin.commit, path: file }],
            new Set([JSON.stringify(['alpha', file, 2])]),
            exe,
        );
        try {
            const result = JSON.parse(await h.graph.lookup('graph_callers', input));
            assert.equal(result.status, 'OK');
            assert.equal(result.results[0].line, 3);
            assert.equal(result.results[0].callers[0].name, 'before');
            for (const symbol of ['suppressed', 'outside', 'uncommitted'])
                assert.equal(
                    JSON.parse(await h.graph.lookup('graph_find_symbol', { ...input, symbol })).status,
                    'NO_MATCH',
                );
            assert.equal(
                JSON.parse(await h.graph.lookup('graph_find_symbol', { ...input, repository: 'beta' })).status,
                'DENIED',
            );
        } finally {
            await h.close();
        }
    },
);
