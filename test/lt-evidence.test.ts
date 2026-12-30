import { localTasks, reviewManifests } from '../tools/implementation-resolution.ts';
import { localScope } from '../src/domain/integration.ts';
import { localCatalog, listLocalCatalogs } from '../src/application/local/catalog.ts';
import { withWorkflowDb } from '../src/infrastructure/persistence/workflow-db.ts';
import { initializeWorkflowDb } from '../tools/workflow-storage.ts';
import { generateLocalFixture } from './helpers/local-pipeline.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test, { type TestContext } from 'node:test';
import { sourceCatalog } from '../tools/consultation-selection.ts';
import {
    implementationRequest,
    resolveImplementation,
    loadEvidenceConfig,
} from '../tools/implementation-resolution.ts';
import { implementationCheckout, inspectReserved } from '../tools/implementation-checkout.ts';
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
    const legacy = Buffer.from('Ação\r\nnão permitida\r\n', 'latin1');
    fs.writeFileSync(path.join(clone, 'ClienteEJB.java'), legacy);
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
            inventory: [
                { path: 'service.ts', inclusion: 'included', raw_sha256: sha256(bytes) },
                { path: 'ClienteEJB.java', inclusion: 'included', raw_sha256: sha256(legacy), encoding: 'iso-8859-1' },
            ],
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
    const legacyCheck = { ...check, path: 'ClienteEJB.java', excerpt: 'Ação\nnão permitida' };
    configured.sourceEncoding = 'utf-8';
    assert.equal(verifyEvidence([repo], legacyCheck, noGit, identity).status, 'MATCHED');
    const manifest = path.join(directory, 'manifest.json');
    const saved = fs.readFileSync(manifest, 'utf8');
    fs.writeFileSync(manifest, saved.replace('iso-8859-1', 'auto:iso-8859-1'));
    assert.equal(verifyEvidence([repo], legacyCheck, noGit, identity).reason, 'SOURCE_ENCODING_NOT_SUPPORTED');
    fs.writeFileSync(manifest, saved);
    fs.appendFileSync(path.join(clone, 'ClienteEJB.java'), 'changed');
    assert.equal(verifyEvidence([repo], legacyCheck, noGit, identity).reason, 'LOCAL_FILE_DIGEST_CHANGED');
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

async function setupImplementation(t: TestContext) {
    const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lt-implementation-')));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const workspace = path.join(base, 'pipeline'),
        root = path.join(base, 'development');
    fs.mkdirSync(root);
    fs.mkdirSync(workspace);
    const config = {
        defaults: { notebookId, enableCodegraph: false, enableRepomix: false },
        groups: [
            {
                id: 'backend',
                repos: [
                    { url: repository, enableUpload: true },
                    { url: 'https://git.example.invalid/disabled.git', enableUpload: false },
                ],
            },
        ],
    };
    fs.writeFileSync(path.join(workspace, 'pipeline.config.ts'), 'export default ' + JSON.stringify(config) + ';');
    const { tasks } = await loadEvidenceConfig(workspace, true);
    const configured = tasks[0]!;
    assert(configured.enableUpload);
    assert.equal(tasks[1]?.enableUpload, false);
    assert.match(configured.localDirName, /^repo-orders__[0-9a-f]{20}$/);
    const clone = path.join(workspace, 'repos', configured.localDirName);
    fs.mkdirSync(clone, { recursive: true });
    const executable = resolveExecutable('git', base);
    assert(executable);
    const ctx = { workspace, root, baseDir: workspace, executable };
    const git = createGitReader(executable);
    const run = (...args: string[]) => gitCommand(clone, args);
    run('init', '-b', 'develop');
    run('config', 'core.autocrlf', 'false');
    run('remote', 'add', 'origin', repository);
    const contents = 'first\n';
    fs.writeFileSync(path.join(clone, 'service.ts'), contents);
    run('add', 'service.ts');
    run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'base');
    const head = run('rev-parse', 'HEAD');
    const directory = path.join(
        workspace,
        'repos',
        '.artifacts',
        hashIdentity(configured.stateKey).slice(0, 16),
        generationId,
    );
    fs.mkdirSync(directory, { recursive: true });
    const entry = {
        notebookId,
        generationId,
        snapshotId,
        status: 'OK',
        state_version: 2,
        active: {
            primary: {
                phase: 'confirmed',
                sourceId: 'source-a',
                generationId,
                snapshotId,
                displayTitle: 'orders.md',
                digest: 'c'.repeat(64),
            },
        },
    };
    const state = { [configured.stateKey]: entry };
    const catalog = () =>
        sourceCatalog(
            notebookId,
            'demo',
            [
                { id: 'source-a', title: 'orders.md', status: 2 },
                { id: 'manual', title: 'orders.md', status: 2 },
            ],
            state,
            (x) => x,
        );
    const manifest = {
        artifact_schema_version: 2,
        generation_id: generationId,
        snapshot_id: snapshotId,
        snapshot_type: 'local',
        repo_identity: repository,
        branch: 'develop',
        source: configured.sourceName,
        inventory: [{ path: 'service.ts', inclusion: 'included', raw_sha256: sha256(contents) }],
    };
    const save = () => fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(manifest));
    save();
    const selected = { notebook: notebookId, ids: ['source-a', 'manual'], publications: catalog().publications! };
    const req = {
        checkpoint: 'test',
        finding_ids: ['A03'],
        targets: [{ source_id: 'source-a', head, files: ['service.ts'], new_files: ['service.test.ts'] }],
    };
    const resolve = () =>
        resolveImplementation(selected, state, [configured], workspace, git, implementationRequest(req));
    return { ctx, clone, configured, git, state, entry, selected, req, manifest, save, resolve, catalog, run };
}

test('resolution pins the verified publication, task, selected ID and exact local bytes independently of a homonymous source', async (t) => {
    const f = await setupImplementation(t);
    const resolved = f.resolve();
    assert.equal(resolved.plan?.targets[0]?.revision_status, 'MATCHED_CONTENT');
    assert.equal(resolved.plan?.targets[0]?.directory, f.clone);
    const target = f.req.targets[0]!;
    target.source_id = 'manual';
    assert.equal(f.resolve().sources[0]?.revision_status, 'UNVERIFIED');
    target.source_id = 'source-a';
    f.selected.ids = ['manual'];
    assert(!f.resolve().plan);
    f.selected.ids.push('source-a');
    f.entry.status = 'PARCIAL';
    assert.equal(f.resolve().sources[0]?.revision_status, 'STALE');
    f.entry.status = 'OK';
    f.state.duplicate = f.entry;
    assert.equal(f.resolve().sources[0]?.revision_status, 'AMBIGUOUS');
    delete f.state.duplicate;
    f.entry.active.primary.digest = 'e'.repeat(64);
    assert.equal(f.resolve().sources[0]?.revision_status, 'STALE');
    f.entry.active.primary.digest = 'c'.repeat(64);
    f.manifest.inventory[0]!.raw_sha256 = sha256('diverged');
    f.save();
    assert.equal(f.resolve().sources[0]?.revision_status, 'STALE');
    f.manifest.inventory[0]!.raw_sha256 = sha256('first\n');
    f.save();
    target.files = ['../escape'];
    assert.throws(f.resolve);
    target.files = ['.env'];
    assert.throws(f.resolve);
    target.files = ['service.ts'];
    target.new_files = ['service.ts'];
    assert.throws(f.resolve);
    target.new_files = [];
    f.run('remote', 'set-url', 'origin', 'https://git.example.invalid/other');
    assert(!f.resolve().plan);
});

test('a published Git snapshot requires the same commit and tree, then a changed HEAD invalidates the approved plan', async (t) => {
    const f = await setupImplementation(t);
    const snapshot = hashIdentity(['git-tree', f.run('rev-parse', 'HEAD^{tree}')]);
    f.manifest.snapshot_type = 'git';
    Object.assign(f.manifest, { commit: f.run('rev-parse', 'HEAD'), snapshot_id: snapshot });
    f.entry.snapshotId = snapshot;
    f.entry.active.primary.snapshotId = snapshot;
    f.selected.publications = f.catalog().publications!;
    f.save();
    assert.equal(f.resolve().plan?.targets[0]?.revision_status, 'MATCHED_COMMIT');
    f.run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'changed');
    assert.equal(f.resolve().sources[0]?.revision_status, 'STALE');
});

test('a separate clone enforces scope through review, refuses replay, drift and reverted foreign commits', async (t) => {
    const f = await setupImplementation(t);
    const { plan, plan_sha256: key } = f.resolve();
    assert(plan && key);
    assert.throws(() => implementationCheckout({ ...f.ctx, root: f.clone }, plan, key, 'isolate'), /UNSAFE/);
    assert.throws(
        () => implementationCheckout(f.ctx, { ...plan, finding_ids: ['A02'] }, key, 'isolate'),
        /PLAN_CHANGED/,
    );
    const checkout = implementationCheckout(f.ctx, plan, key, 'isolate');
    const dest = checkout.repositories[0]!.directory;
    const extra = path.join(f.ctx.root, 'shared.ts');
    fs.linkSync(path.join(dest, 'service.ts'), extra);
    assert.throws(() => implementationCheckout(f.ctx, plan, key, 'resume'), /UNSAFE_FILE/);
    fs.unlinkSync(extra);
    const run = (...args: string[]) => gitCommand(dest, args);
    assert.notEqual(fs.realpathSync.native(dest), f.clone);
    assert.equal(run('remote', 'get-url', 'origin'), repository);
    assert.throws(() => implementationCheckout(f.ctx, plan, key, 'isolate'), /ALREADY_RESERVED/);
    assert.equal(implementationCheckout(f.ctx, plan, key, 'resume').revision_sha256, checkout.revision_sha256);
    assert.throws(() => implementationCheckout(f.ctx, plan, key, 'inspect'), /EMPTY_DIFF/);
    const commit = () => {
        run('add', '--all');
        run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fix');
    };
    fs.writeFileSync(path.join(dest, 'service.ts'), 'second\n');
    fs.writeFileSync(path.join(dest, 'service.test.ts'), 'test\n');
    assert.throws(() => implementationCheckout(f.ctx, plan, key, 'inspect'), /UNCOMMITTED/);
    commit();
    const inspected = implementationCheckout(f.ctx, plan, key, 'inspect');
    assert.notEqual(inspected.revision_sha256, checkout.revision_sha256);
    assert.deepEqual(inspected.repositories[0]?.paths, ['service.test.ts', 'service.ts']);
    const request = implementationRequest(f.req);
    assert.equal(inspectReserved(f.ctx, request, notebookId, key, 'resume', key).baseline_status, 'CURRENT');
    assert.throws(
        () => inspectReserved(f.ctx, { ...request, finding_ids: ['A08'] }, notebookId, key, 'inspect', null),
        /PLAN_CHANGED/,
    );
    assert.throws(() => inspectReserved(f.ctx, request, 'another', key, 'inspect', null), /INVALID_RESERVATION/);
    f.entry.status = 'STALE';
    const stale = f.resolve();
    assert.equal(stale.plan_sha256, null);
    const retained = inspectReserved(f.ctx, request, notebookId, key, 'inspect', stale.plan_sha256);
    assert.equal(retained.baseline_status, 'REVALIDATION_REQUIRED');
    assert.equal(retained.revision_sha256, inspected.revision_sha256);
    assert.equal(f.run('status', '--porcelain'), '');
    assert.equal(f.run('branch', '--show-current'), 'develop');
    assert.equal(fs.readFileSync(path.join(f.clone, 'service.ts'), 'utf8'), 'first\n');
    fs.writeFileSync(path.join(dest, 'outside.ts'), 'forbidden');
    commit();
    fs.unlinkSync(path.join(dest, 'outside.ts'));
    commit();
    assert.throws(() => implementationCheckout(f.ctx, plan, key, 'inspect'), /OUT_OF_SCOPE/);
});

test('an implementation involving two repositories cannot pass inspection with only one committed change', async (t) => {
    const f = await setupImplementation(t);
    const plan = f.resolve().plan!;
    const other = path.join(f.ctx.workspace, 'repos', 'repo-web__fixture');
    gitCommand(f.ctx.workspace, ['clone', '--no-local', '--', f.clone, other]);
    const otherURL = 'https://git.example.invalid/team/web.git';
    gitCommand(other, ['remote', 'set-url', 'origin', otherURL]);
    plan.targets.push({
        ...plan.targets[0]!,
        source_id: 'source-b',
        repository: otherURL,
        source_name: 'web',
        directory: other,
    });
    const key = sha256(JSON.stringify(plan));
    const checkout = implementationCheckout(f.ctx, plan, key, 'isolate');
    assert.equal(new Set(checkout.repositories.map((r) => r.directory)).size, 2);
    for (const [index, r] of checkout.repositories.entries()) {
        const dir = r.directory;
        fs.writeFileSync(path.join(dir, 'service.ts'), 'fixed ' + index + '\\n');
        gitCommand(dir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-am', 'fix']);
        if (!index) assert.throws(() => implementationCheckout(f.ctx, plan, key, 'inspect'), /EMPTY_DIFF/);
    }
    const inspected = implementationCheckout(f.ctx, plan, key, 'inspect');
    assert.deepEqual(
        inspected.repositories.map((r) => r.repository),
        [repository, otherURL],
    );
    gitCommand(inspected.repositories[1]!.directory, [
        'remote',
        'set-url',
        '--push',
        'origin',
        'https://git.example.invalid/wrong.git',
    ]);
    assert.throws(() => implementationCheckout(f.ctx, plan, key, 'inspect'), /CHECKOUT_MISMATCH/);
});

test('coordinate verification percent includes mismatches and unavailable checks, not semantic accuracy', () => {
    assert.deepEqual(
        summarizeEvidenceChecks([{ status: 'MATCHED' }, { status: 'MISMATCH' }, { status: 'UNAVAILABLE' }]),
        { total: 3, matched: 1, conflicting: 1, unavailable: 1, verification_percent: 100 / 3 },
    );
    assert.equal(summarizeEvidenceChecks([]).verification_percent, null);
});

test('G12 resolves selected immutable local projects and isolates changes only at the verified Git revision', async (t) => {
    const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'local-review-')));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const workspace = path.join(base, 'workspace'),
        root = path.join(base, 'isolated');
    fs.mkdirSync(root);
    fs.mkdirSync(workspace);
    initializeWorkflowDb(workspace);
    const { task, scope, commit, origin, directory } = await generateLocalFixture(workspace, 'hybrid');
    const catalog = withWorkflowDb(workspace, (db) => localCatalog(db, listLocalCatalogs(db)[0]!.id))!;
    const review = { provider: 'local' as const, scope, catalog_id: catalog.id, projects: catalog.projects };
    const project = review.projects[0]!;
    assert.equal(project.commit, commit);
    const executable = resolveExecutable('git', base)!;
    const git = createGitReader(executable);
    const ctx = { workspace, baseDir: workspace, executable, root };
    const { tasks } = await loadEvidenceConfig(workspace, false);
    assert.equal(tasks[0]?.enableUpload, false);
    assert.deepEqual(
        localTasks(review, tasks, workspace).map((t) => t.stateKey),
        [task.stateKey],
    );
    assert.deepEqual(localTasks({ ...review, scope: 'another' }, tasks, workspace), []);
    const req = implementationRequest({
        checkpoint: 'local-checkpoint',
        finding_ids: ['A01'],
        targets: [{ source_id: project.id, head: commit, files: ['orders.ts'], new_files: ['orders.test.ts'] }],
    });
    const resolve = () => resolveImplementation(review, undefined, tasks, workspace, git, req);
    const check = parseEvidenceCheck({
        repository: origin,
        id: 'V01',
        branch: 'develop',
        path: 'orders.ts',
        commit,
        first: 3,
        last: 3,
        excerpt: "        if (total < 10) throw new Error('MINIMUM_ORDER');",
    });
    const verify = (evidence = check) => {
        const repo = inspectRepository(workspace, task, git);
        const pins = reviewManifests(review, [repo], workspace);
        return verifyEvidence([repo], evidence, git, (s) => s, pins);
    };
    assert.equal(verify().status, 'MATCHED');
    assert.equal(verify({ ...check, snapshotId: 'a'.repeat(64) }).reason, 'REVIEW_REVISION_CHANGED');
    assert.equal(verify({ ...check, path: 'missing.ts' }).reason, 'FILE_NOT_VERIFIED_IN_MANIFEST');
    const { plan, plan_sha256: key } = resolve();
    assert(plan && key && 'provider' in plan && plan.provider === 'local');
    assert.equal(plan.catalog_id, catalog.id);
    assert.equal(plan.scope, scope);
    assert(!('notebook' in plan));
    assert.equal(plan.targets[0]?.revision_status, 'MATCHED_COMMIT');
    assert.equal(key, hashIdentity(plan));
    req.targets[0]!.source_id = 'invented';
    assert(!resolve().plan);
    req.targets[0]!.source_id = project.id;
    const isolated = implementationCheckout(ctx, plan, key, 'isolate');
    const independent = isolated.repositories[0]!.directory;
    assert(independent.startsWith(root + path.sep));
    assert.notEqual(independent, plan.targets[0]?.directory);
    assert.equal(inspectReserved(ctx, req, review, key, 'resume', key).baseline_status, 'CURRENT');
    assert.throws(
        () => inspectReserved(ctx, req, { ...review, scope: 'changed' }, key, 'resume', key),
        /INVALID_RESERVATION/,
    );
    assert.throws(() => inspectReserved(ctx, req, notebookId, key, 'resume', key), /INVALID_RESERVATION/);
    assert.throws(() => implementationCheckout(ctx, plan, key, 'inspect'), /EMPTY_DIFF/);
    const filename = path.join(directory, 'manifest.json');
    const original = fs.readFileSync(filename);
    const manifest = JSON.parse(original.toString()) as Record<string, unknown>;
    fs.writeFileSync(filename, JSON.stringify({ ...manifest, profile: 'altered' }));
    assert(!resolve().plan);
    assert.equal(verify().reason, 'REVIEW_MANIFEST_UNVERIFIED');
    fs.writeFileSync(filename, original);
    const clone = plan.targets[0]!.directory;
    gitCommand(clone, [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'drift',
    ]);
    assert.equal(resolve().sources[0]?.revision_status, 'STALE');
    assert(!resolve().plan);
    assert.equal(verify().reason, 'REVIEW_REVISION_CHANGED');
    assert.equal(inspectReserved(ctx, req, review, key, 'resume', null).baseline_status, 'REVALIDATION_REQUIRED');
});

test('local snapshots without verified commits do not grant G12 even if current file bytes match', async (t) => {
    const f = await setupImplementation(t);
    const { head } = f.req.targets[0]!;
    const profileFingerprint = 'e'.repeat(64);
    Object.assign(f.manifest, { profile_fingerprint: profileFingerprint });
    f.save();
    const id = hashIdentity(f.configured.stateKey);
    const scope = localScope(f.configured);
    const review = {
        provider: 'local' as const,
        scope,
        catalog_id: 'd'.repeat(64),
        projects: [
            {
                id,
                task: id,
                name: f.configured.sourceName,
                repo: repository,
                branch: 'develop',
                snapshot: snapshotId,
                generation: generationId,
                manifest: hashIdentity(f.manifest),
                profile: f.configured.profile,
                profileFingerprint,
                packaging: 'hybrid',
                coverage: {
                    code: { enabled: true, included: 1, not_exported: 0 },
                    graph: { enabled: false as const },
                    transformations: '',
                },
                limitations: [],
            },
        ],
    };
    const request = implementationRequest({ ...f.req, targets: [{ source_id: id, head, files: ['service.ts'] }] });
    const local = resolveImplementation(review, undefined, [f.configured], f.ctx.baseDir, f.git, request);
    assert.equal(local.sources[0]?.revision_status, 'UNVERIFIED');
    assert(!local.plan);
    const remote = f.resolve();
    assert(remote.plan && 'notebook' in remote.plan);
    assert.deepEqual(Object.keys(remote.plan), ['checkpoint', 'finding_ids', 'targets', 'notebook']);
    assert.equal(remote.plan_sha256, hashIdentity(remote.plan));
    assert.equal(remote.plan.targets[0]?.revision_status, 'MATCHED_CONTENT');
});
