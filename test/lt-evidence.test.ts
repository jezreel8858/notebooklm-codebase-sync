import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import type { ResolvedTask } from '../src/domain/config.ts';
import { hashIdentity, sha256 } from '../src/shared/identity.ts';
import { resolveExecutable } from '../src/infrastructure/runtime/runtime.ts';
import {
    createGitReader,
    inspectRepository,
    inventoryEntry,
    parseEvidenceCheck,
    physicalLines,
    verifyEvidence,
    summarizeEvidenceChecks,
} from '../tools/lt-evidence-core.ts';

const repository = 'https://git.example.invalid/team/orders.git';
const notebookId = '11111111-2222-3333-4444-555555555555';
const snapshotId = 'b'.repeat(64);
const generationId = 'a'.repeat(64);

function task(): ResolvedTask {
    return {
        groupId: 'backend',
        groupDescription: '',
        repoSlug: 'orders',
        url: repository,
        branch: 'develop',
        profile: 'springboot',
        notebookId,
        enableCodegraph: true,
        enableRepomix: true,
        enableUpload: true,
        includeBranchInSourceName: false,
        sourcePrefix: '',
        gitAuthFromEnv: false,
        gitShallowClone: false,
        repomixMaxOldSpaceMb: 4096,
        uploadRetries: 0,
        uploadRetryDelayMs: 0,
        notebookSourceLimit: 50,
        moduleRoots: [],
        integrations: {
            enabled: false,
            environment: 'default',
            serviceId: '',
            httpBaseUrls: [],
            properties: {},
            rabbitmq: { broker: null, virtualHost: null },
        },
        limits: { dbMaxBytes: 100, dbMaxWords: 100, rmMaxBytes: 100, rmMaxWords: 100 },
        legacyDirName: null,
        localDirName: 'repo-orders__fixture',
        sourceName: 'orders',
        stateKey: 'task:fixture',
    };
}

const noGit = () => null;
const identity = (value: string) => value;
const baseCheck = { id: 'E01', repository, branch: 'develop', path: 'service.ts', first: 1, last: 2 };

test('physical lines preserve original BOM, CRLF, blank lines and final non-newline CR', () => {
    assert.deepEqual(physicalLines(Buffer.from('\uFEFFfirst\r\n\r\nlast\r')), ['first', '', 'last\r']);
    assert.deepEqual(physicalLines(Buffer.from('a\n')), ['a']);
    assert.throws(() => physicalLines(Buffer.from([0, 1])));
});

test('evidence input requires explicit revision and rejects escape paths and sensitive paths', () => {
    assert.throws(() => parseEvidenceCheck(baseCheck));
    assert.throws(() => parseEvidenceCheck({ ...baseCheck, basis: 'HEAD', commit: 'a'.repeat(40) }));
    for (const file of ['../secret', '.git/config', '.env.local', 'keys/id_rsa', 'private.pem']) {
        assert.throws(() => parseEvidenceCheck({ ...baseCheck, basis: 'HEAD', path: file }));
    }
    assert.throws(() => parseEvidenceCheck({ ...baseCheck, basis: 'HEAD', last: 61 }));
    assert.throws(() => parseEvidenceCheck({ ...baseCheck, commit: 'develop' }));
});

test('local snapshot validates selected file bytes but never claims equivalence to Git', (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-local-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const configured = task();
    const clone = path.join(base, 'repos', configured.localDirName);
    fs.mkdirSync(clone, { recursive: true });
    const bytes = Buffer.from('\uFEFFfirst\r\nsecond\r\n');
    fs.writeFileSync(path.join(clone, 'service.ts'), bytes);
    const directory = path.join(
        base,
        'repos',
        '.artifacts',
        hashIdentity(configured.stateKey).slice(0, 16),
        generationId,
    );
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
        path.join(directory, 'manifest.json'),
        JSON.stringify({
            artifact_schema_version: 2,
            generation_id: generationId,
            snapshot_id: snapshotId,
            snapshot_type: 'local',
            repo_identity: repository,
            branch: 'develop',
            source: configured.sourceName,
            inventory: [{ path: 'service.ts', inclusion: 'included', raw_sha256: sha256(bytes) }],
        }),
    );
    const repo = inspectRepository(base, configured, noGit);
    assert.equal(repo.checkout, 'LOCAL');
    const state = { [configured.stateKey]: { notebookId, generationId } };
    const entry = inventoryEntry(repo, state);
    assert.deepEqual(entry.recordedGenerations, [
        { generationId, snapshotId, snapshotType: 'local', commit: null, manifestAvailable: true },
    ]);
    const check = parseEvidenceCheck({ ...baseCheck, snapshotId, generationId, excerpt: 'first\nsecond' });
    const result = verifyEvidence([repo], check, noGit, identity);
    assert.equal(result.status, 'MATCHED');
    assert.equal(result.commit, null);
    assert.equal(result.targetMatchesCheckout, null);
    assert.equal(result.literalMatches, true);
    fs.appendFileSync(path.join(clone, 'service.ts'), 'changed');
    assert.equal(verifyEvidence([repo], check, noGit, identity).reason, 'LOCAL_FILE_DIGEST_CHANGED');
});

function gitCommand(directory: string, args: string[]): string {
    const result = spawnSync('git', ['-C', directory, ...args], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
}

test('Git citations are checked against immutable blobs and historical revisions remain distinct from HEAD', (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-git-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const configured = task();
    const clone = path.join(base, 'repos', configured.localDirName);
    fs.mkdirSync(clone, { recursive: true });
    gitCommand(clone, ['init', '-b', 'develop']);
    gitCommand(clone, ['config', 'user.email', 'fixture@example.invalid']);
    gitCommand(clone, ['config', 'user.name', 'fixture']);
    gitCommand(clone, ['config', 'core.autocrlf', 'false']);
    gitCommand(clone, ['remote', 'add', 'origin', repository]);
    fs.writeFileSync(path.join(clone, 'service.ts'), 'first\nold\n');
    gitCommand(clone, ['add', 'service.ts']);
    gitCommand(clone, ['commit', '-m', 'first']);
    const oldCommit = gitCommand(clone, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(clone, 'service.ts'), 'first\nnew\n');
    gitCommand(clone, ['commit', '-am', 'second']);
    const executable = resolveExecutable('git', base);
    assert.ok(executable, 'Git executable is required for this fixture');
    const git = createGitReader(executable);
    const repo = inspectRepository(base, configured, git);
    if (repo.checkout !== 'GIT') {
        const top = git(clone, ['rev-parse', '--show-toplevel'])?.toString('utf8').trim();
        const origin = git(clone, ['config', '--local', '--get', 'remote.origin.url'])?.toString('utf8').trim();
        const head = git(clone, ['rev-parse', '--verify', 'HEAD^{commit}'])?.toString('utf8').trim();
        assert.fail(JSON.stringify({ checkout: repo.checkout, directory: repo.directory, top, origin, head }));
    }
    const wrongTop = (directory: string, args: string[]) =>
        args[0] === 'rev-parse' && args[1] === '--show-toplevel' ? Buffer.from(base) : git(directory, args);
    assert.equal(inspectRepository(base, configured, wrongTop).checkout, 'UNAVAILABLE');
    const historical = parseEvidenceCheck({ ...baseCheck, commit: oldCommit, excerpt: 'first\nold' });
    const previous = verifyEvidence([repo], historical, git, identity);
    assert.equal(previous.status, 'MATCHED');
    assert.equal(previous.targetMatchesCheckout, false);
    assert.equal(previous.workingBytesMatch, false);
    const head = parseEvidenceCheck({ ...baseCheck, basis: 'HEAD', excerpt: 'first\nnew' });
    const current = verifyEvidence([repo], head, git, identity);
    assert.equal(current.status, 'MATCHED');
    assert.equal(current.targetMatchesCheckout, true);
    assert.equal(verifyEvidence([repo], { ...head, excerpt: 'invented' }, git, identity).reason, 'EXCERPT_DIFFERS');
    assert.equal(
        verifyEvidence([repo], { ...head, path: 'missing.ts' }, git, identity).reason,
        'PATH_NOT_FOUND_AT_COMMIT',
    );
    assert.equal(verifyEvidence([repo], { ...head, last: 3 }, git, identity).reason, 'LINE_RANGE_NOT_FOUND');
    assert.equal(verifyEvidence([repo, repo], head, git, identity).reason, 'REPOSITORY_NOT_UNIQUE');
    const inconsistent = parseEvidenceCheck({ ...historical, snapshotId });
    assert.equal(verifyEvidence([repo], inconsistent, git, identity).reason, 'SNAPSHOT_DOES_NOT_MATCH_COMMIT');
    gitCommand(clone, ['checkout', '-b', 'different']);
    const changed = verifyEvidence([repo], head, git, identity);
    assert.equal(changed.checkoutChanged, true);
    assert.equal(changed.targetMatchesCheckout, false);
    const differentBranch = inspectRepository(base, configured, git);
    assert.equal(verifyEvidence([differentBranch], head, git, identity).targetMatchesCheckout, false);
    gitCommand(clone, ['remote', 'set-url', 'origin', 'https://git.example.invalid/team/other.git']);
    const wrongOrigin = inspectRepository(base, configured, git);
    assert.equal(wrongOrigin.checkout, 'ORIGIN_MISMATCH');
    assert.equal(verifyEvidence([wrongOrigin], head, git, identity).reason, 'CHECKOUT_NOT_VERIFIED');
});

test('coordinate verification percent includes mismatches and unavailable checks, not semantic accuracy', () => {
    assert.deepEqual(
        summarizeEvidenceChecks([{ status: 'MATCHED' }, { status: 'MISMATCH' }, { status: 'UNAVAILABLE' }]),
        { total: 3, matched: 1, conflicting: 1, unavailable: 1, verification_percent: 100 / 3 },
    );
    assert.equal(summarizeEvidenceChecks([]).verification_percent, null);
});
