import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { gitLookup, lookupLimits, lookupName } from '../tools/mcp-git-lookup.ts';
import { restrictedSession } from '../tools/mcp-code-review.ts';
import type { GitRead } from '../tools/lt-evidence-core.ts';

const pin = {
    source: 'alpha',
    identity: 'https://example.invalid/alpha.git',
    clone: 'repo-alpha',
    commit: 'a'.repeat(40),
    tree: 'b'.repeat(40),
};
const target = { repository: pin.source, commit: pin.commit, path: 'lib/entry.ts' };
const query = { file: target.path, line: 20 };
function fixture(t: TestContext, content: string, mode = '100644') {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-git-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const clone = path.join(root, 'repos', pin.clone);
    fs.mkdirSync(path.join(clone, '.git'), { recursive: true });
    fs.writeFileSync(path.join(clone, 'entry.ts'), 'uncommitted');
    const calls: string[][] = [];
    const git: GitRead = (dir, args) => {
        calls.push(args);
        if (dir !== clone) return null;
        if (args.includes('--show-toplevel')) return Buffer.from(clone);
        if (args.includes('remote.origin.url')) return Buffer.from(pin.identity);
        if (args.includes(pin.commit + '^{tree}')) return Buffer.from(pin.tree);
        if (args.join(' ') === 'ls-tree -z ' + pin.commit + ' -- ' + target.path)
            return Buffer.from(mode + ' blob ' + pin.tree + '\t' + target.path + '\0');
        if (args.join(' ') === 'cat-file blob ' + pin.tree) return Buffer.from(content);
        return null;
    };
    const lookup = gitLookup(
        root,
        [pin],
        [target, { ...target, repository: 'beta' }, { ...target, path: '.env' }, { ...target, path: 'generated.md' }],
        new Set(),
        git,
    );
    return { calls, lookup };
}
test('single SDK tool enforces repository, path and attempt limits before touching Git', async (t) => {
    const { calls, lookup } = fixture(t, 'allowed');
    const opts = restrictedSession('empty', undefined, lookup);
    assert.deepEqual(opts.tools?.availableTools, ['custom:' + lookupName]);
    assert.deepEqual(
        opts.tools?.definitions?.map((d) => d.name),
        [lookupName],
    );
    assert.deepEqual(opts.agents?.definitions?.[0]?.tools, [lookupName]);
    assert.equal(opts.git?.enableHostGitOperations, false);
    for (const input of [
        { file: '../entry.ts' },
        { file: '.env' },
        { file: 'generated.md' },
        { commit: 'HEAD' },
        { file: 'C:\\work\\entry.ts' },
        { repository: 'other' },
        { file: 'untracked.ts' },
    ]) {
        assert.equal(JSON.parse(lookup.lookup({ ...query, ...input })).status, 'DENIED');
    }
    assert.equal(JSON.parse(lookup.lookup(query)).status, 'AMBIGUOUS');
    const replies = await Promise.all(
        Array.from({ length: 5 }, async () => lookup.lookup({ ...query, repository: 'alpha' })),
    );
    assert(replies.every((r) => JSON.parse(r).status === 'LIMIT'));
    assert.equal(calls.length, 0);
    assert.equal(lookup.receipt().refused, 5);
    assert.equal(lookup.receipt().decisions.length, lookupLimits.queries);
});
test('only a bounded visible range of the pinned blob is returned and hashed', (t) => {
    const rows = Array.from({ length: 130 }, (_, i) => 'record ' + i);
    rows[2] = 'needle';
    rows[95] = 'needle';
    rows[97] = 'password = "do-not-disclose"';
    const { lookup } = fixture(t, rows.join('\n'));
    const raw = lookup.lookup({ file: 'entry.ts', repository: 'alpha', line: 97, text: 'needle' });
    const { lines, commit } = JSON.parse(raw);
    assert.equal(commit, pin.commit);
    assert.equal(lines.length, lookupLimits.lines - 1);
    assert.equal(lines[0][0], 81);
    assert.doesNotMatch(raw, /uncommitted|do-not-disclose/);
    assert.equal(lookup.receipt().bytes, Buffer.byteLength(raw));
    assert.doesNotMatch(JSON.stringify(lookup.receipt()), /needle|record /);
    const link = fixture(t, 'secret', '120000');
    assert.equal(JSON.parse(link.lookup.lookup({ ...query, repository: 'alpha' })).status, 'DENIED');
    assert(!link.calls.some((args) => args[0] === 'cat-file'));
});
test('byte limit applies to encoded data across all calls and stops later reads', (t) => {
    const { lookup, calls } = fixture(t, ('ç'.repeat(220) + '\n').repeat(80));
    const read = () => JSON.parse(lookup.lookup({ ...query, repository: 'alpha' }));
    assert.equal(read().status, 'OK');
    assert.equal(read().status, 'LIMIT');
    const count = calls.length;
    assert.equal(read().status, 'LIMIT');
    assert.equal(calls.length, count);
    assert(lookup.receipt().bytes <= lookupLimits.bytes);
});
