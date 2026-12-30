import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateArtifacts, generationMetadata } from '../src/application/generation/artifacts.ts';
import { hashIdentity, sha256 } from '../src/shared/identity.ts';
import { integrationFixture } from './helpers/integration-fixture.ts';
import { citationIndex, pinnedScope } from '../tools/mcp-citation-scope.ts';
import { reviewArchived, bindManualQuestion } from '../tools/mcp-review.ts';
import { semanticReview } from '../tools/mcp-semantic-review.ts';
import { checkCitations } from '../tools/mcp-citations.ts';
import { repositoryEvidence, lineFilter } from '../tools/mcp-repository-evidence.ts';
import { gitLookup } from '../tools/mcp-git-lookup.ts';
import { createGitReader, type GitRead } from '../tools/lt-evidence-core.ts';
import { execFileSync } from 'node:child_process';
import iconv from 'iconv-lite';
import { resolvePipelineExecutable } from '../src/infrastructure/runtime/runtime.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import { decodeFile } from '../src/infrastructure/filesystem/source-file.ts';
import { reviewInput } from '../tools/mcp-code-review.ts';
import { buildIndex } from '../tools/mcp-codegraph.ts';

test('hybrid + compact can audit a frozen manual response without calling either provider or unmasking a line', async (t) => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-batch-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const tree = 'b'.repeat(40),
        commit = 'a'.repeat(40),
        notebookId = 'b3140819-a6e9-46ab-abf7-93cc7c54e85f';
    const file = 'lib/Engine.ts',
        code = 'export class Engine {\n  run() {\n    return 42;\n  }\n}';
    const { snapshot, selected } = integrationFixture({ [file]: code });
    const identity = 'https://example.invalid/alpha.git';
    Object.assign(snapshot.meta, {
        commit,
        tree,
        snapshot_id: hashIdentity(['git-tree', tree]),
        repo_identity: identity,
    });
    const task = {
        sourceName: 'alpha',
        profile: 'test',
        moduleRoots: [],
        enableCodegraph: true,
        enableRepomix: true,
        limits: { rmMaxBytes: 5000, rmMaxWords: 2000, dbMaxBytes: 5000, dbMaxWords: 2000 },
    };
    const meta = generationMetadata(snapshot, task, {}, {}, 'test');
    const generation = meta.generation_id,
        territory = 'd'.repeat(16);
    const directory = path.join(root, 'repos', '.artifacts', territory, generation);
    fs.mkdirSync(directory, { recursive: true });
    const symbol = { name: 'run', qualified_name: 'Engine.run', file, line: 2, end_line: 4 };
    const graph = { symbols: [symbol], relations: [], coverage: { enabled: true, symbols: 1, relations: 0 } };
    const m = generateArtifacts({ task, directory, meta, snapshot, selected, graph });
    assert.equal(m.generation_id, generation);
    const upload = { directory: path.join(root, 'upload'), digests: {} as Record<string, string> };
    fs.mkdirSync(upload.directory);
    for (const a of m.artifacts) {
        const body = fs.readFileSync(path.join(directory, a.localPath), 'utf8').replace('return 42', 'return XX');
        fs.writeFileSync(path.join(upload.directory, a.localPath), body);
        upload.digests[a.localPath] = sha256(body);
    }
    const clone = 'repo-example';
    const scope = pinnedScope(
        {
            root,
            notebookId,
            projects: [{ source: 'alpha', identity, generation, territory, manifest: hashIdentity(m), clone }],
            upload,
        },
        notebookId,
    );
    const idx = citationIndex(scope);
    assert.equal(idx.withheld.size, 1);
    const answer = '\u0060Engine.run\u0060 (alpha, commit aaaaaaa, lib/Engine.ts, L000002)';
    const result = {
        status: 'OK',
        answer,
        provider: 'mcp',
        notebookId,
        evidence: '{}',
        conversationId: null,
        truncated: false,
    };
    const write = (name: string, obj: object) => fs.writeFileSync(path.join(root, name + '.json'), JSON.stringify(obj));
    const request = { notebookId, question: 'How?', timeoutSeconds: 300 };
    write('batch.scope', scope);
    write('sample', request);
    write('sample.result', result);
    bindManualQuestion(root, 'sample', request);
    const options = { scope: 'batch', withMai: false };
    const first = await reviewArchived(root, 'sample', options);
    assert.equal(first.status, 'CITATIONS_READY');
    assert.deepEqual(await reviewArchived(root, 'sample', options), first);
    assert.equal(fs.existsSync(path.join(root, 'sample.review.started')), false);
    assert.equal((await reviewArchived(root, 'sample', { ...options, withMai: true })).status, 'NO_GIT_EVIDENCE');
    fs.writeFileSync(path.join(root, 'sample.review.started'), 'interrupted');
    assert.equal((await reviewArchived(root, 'sample', { ...options, withMai: true })).status, 'REVIEW_RESERVED');
    const withGit = { ...options, withMai: 'git' as const };
    assert.equal((await reviewArchived(root, 'sample', withGit)).status, 'NO_GIT_EVIDENCE');
    fs.writeFileSync(path.join(root, 'sample.git.review.started'), 'interrupted');
    assert.equal((await reviewArchived(root, 'sample', withGit)).status, 'REVIEW_RESERVED');
    const withGraph = { ...options, withMai: 'graph' as const };
    assert.equal((await reviewArchived(root, 'sample', withGraph)).status, 'NO_GIT_EVIDENCE');
    fs.writeFileSync(path.join(root, 'sample.graph.review.started'), 'interrupted');
    assert.equal((await reviewArchived(root, 'sample', withGraph)).status, 'REVIEW_RESERVED');
    const reservation = {
        auditSha256: hashIdentity(JSON.parse(fs.readFileSync(path.join(root, 'sample.citations.json'), 'utf8'))),
        inputSha256: sha256('input'),
    };
    const { markdown, semantic } = semanticReview('invalid response', answer, [], 2);
    const legacy = { ...reservation, tools: [], markdown, markdownSha256: sha256(markdown) };
    const saved = { ...legacy, semantic, semanticSha256: hashIdentity(semantic) };
    const reuse = () => reviewArchived(root, 'sample', { ...options, withMai: true });
    fs.writeFileSync(path.join(root, 'sample.review.started'), JSON.stringify(reservation));
    write('sample.review', legacy);
    assert.equal((await reuse()).status, 'REVIEW_REUSED');
    write('sample.review', saved);
    assert.equal((await reuse()).status, 'REVIEW_REUSED');
    write('sample.review', { ...saved, semantic: { ...semantic, raw: 'changed' } });
    await assert.rejects(reuse(), /REVIEW_BINDING_MISMATCH/);
    write('sample.review', { ...saved, semantic: { ...semantic, complete: true } });
    await assert.rejects(reuse(), /REVIEW_BINDING_MISMATCH/);
    fs.writeFileSync(path.join(root, 'sample.review.started'), JSON.stringify({ ...reservation, semanticVersion: 2 }));
    write('sample.review', legacy);
    await assert.rejects(reuse(), /REVIEW_BINDING_MISMATCH/);
    write('sample.review', { ...saved, semantic: { ...semantic, evidence: [{ id: 'E1' }] } });
    await assert.rejects(reuse(), /REVIEW_BINDING_MISMATCH/);
    write('sample.review', { ...saved, semanticVersion: 2 });
    assert.equal((await reuse()).status, 'REVIEW_REUSED');
    const current = semanticReview('invalid response', answer, [], 3);
    fs.writeFileSync(path.join(root, 'sample.review.started'), JSON.stringify({ ...reservation, semanticVersion: 3 }));
    await assert.rejects(reuse(), /REVIEW_BINDING_MISMATCH/);
    const v3 = {
        ...saved,
        semanticVersion: 3,
        semantic: current.semantic,
        semanticSha256: hashIdentity(current.semantic),
    };
    write('sample.review', v3);
    assert.equal((await reuse()).status, 'REVIEW_REUSED');
    write('sample.review', { ...v3, semantic: { ...v3.semantic, claims: [] } });
    await assert.rejects(reuse(), /REVIEW_BINDING_MISMATCH/);
    const v4 = semanticReview('invalid response', answer, [], 4);
    fs.writeFileSync(path.join(root, 'sample.review.started'), JSON.stringify({ ...reservation, semanticVersion: 4 }));
    write('sample.review', v3);
    await assert.rejects(reuse(), /REVIEW_BINDING_MISMATCH/);
    write('sample.review', {
        ...saved,
        semanticVersion: 4,
        semantic: v4.semantic,
        semanticSha256: hashIdentity(v4.semantic),
    });
    assert.equal((await reuse()).status, 'REVIEW_REUSED');
    const v5 = semanticReview('invalid response', answer, [], 5, request.question);
    fs.writeFileSync(path.join(root, 'sample.review.started'), JSON.stringify({ ...reservation, semanticVersion: 5 }));
    await assert.rejects(reuse(), /REVIEW_BINDING_MISMATCH/);
    const receipt = { ...saved, semanticVersion: 5, semantic: v5.semantic, semanticSha256: hashIdentity(v5.semantic) };
    write('sample.review', receipt);
    assert.equal((await reuse()).status, 'REVIEW_REUSED');
    write('sample.review', { ...receipt, semantic: { ...v5.semantic, coverage: [] } });
    await assert.rejects(reuse(), /REVIEW_BINDING_MISMATCH/);
    write('sample.result', { ...result, answer: 'modified' });
    await assert.rejects(reviewArchived(root, 'sample', options), /BINDING_MISMATCH/);
    write('partial', request);
    write('partial.result', { ...result, truncated: true, status: 'PARCIAL' });
    assert.equal((await reviewArchived(root, 'partial', { ...options, withMai: true })).status, 'INCOMPLETE_INPUT');
    const checkout = path.join(root, 'repos', clone);
    fs.mkdirSync(path.join(checkout, '.git'), { recursive: true });
    const git: GitRead = (cwd, args) => {
        assert.equal(cwd, checkout);
        if (args.includes('--show-toplevel')) return Buffer.from(checkout);
        if (args.includes('remote.origin.url')) return Buffer.from(identity);
        if (args.includes(commit + '^{tree}')) return Buffer.from(tree);
        if (args[0] === 'ls-tree' && args.at(-1) === file)
            return Buffer.from('100644 blob ' + commit + '\t' + file + '\0');
        if (args[0] === 'cat-file' && args[1] === 'blob') return Buffer.from(code);
        throw Error('unexpected command');
    };
    const checks = checkCitations(answer, idx.files);
    assert.equal(checks.counts.LOCATED, 1);
    const changed: GitRead = (cwd, args) =>
        args[0] === 'cat-file' ? Buffer.from(code.replace('run()', 'fromGit()')) : git(cwd, args);
    assert.deepEqual(repositoryEvidence(root, idx.repositories, checks.findings, idx.withheld, changed).excerpts, []);
    const proof = repositoryEvidence(root, idx.repositories, checks.findings, idx.withheld, git);
    assert.equal(proof.excerpts.length, 1);
    assert.match(JSON.stringify(proof.excerpts), /run\(\)/);
    assert(!JSON.stringify(proof.excerpts).includes('return'));
    const lookup = gitLookup(root, idx.repositories, idx.files, idx.withheld, git);
    const actual = lookup.lookup({ file: 'Engine.ts', text: 'run()' });
    assert.match(actual, /run\(\)/);
    assert.doesNotMatch(actual, /return|fromGit|manifest|artifact|symbol/);
    assert.equal(JSON.parse(lookup.lookup({ file, text: 'return' })).status, 'NO_MATCH');
    assert.deepEqual(lookup.receipt().decisions[0]?.git, proof.verification[0]);
    const wrongOrigin = repositoryEvidence(root, idx.repositories, checks.findings, idx.withheld, () => null);
    assert.equal(wrongOrigin.excerpts.length, 0);
    fs.appendFileSync(path.join(upload.directory, m.artifacts[0]!.localPath), '!');
    assert.throws(() => citationIndex(scope));
});

test('a frozen mixed Git batch supplies the same physical lines to MAI, literal lookup and CodeGraph', async (t) => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'review-encoding-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const clone = 'repo-ejb';
    const cwd = path.join(root, 'repos', clone);
    fs.mkdirSync(cwd, { recursive: true });
    const exe = resolvePipelineExecutable('git', 'git', projectRoot)!;
    const git = (...args: string[]) =>
        execFileSync(
            exe,
            [
                '-c',
                'user.name=Fixture',
                '-c',
                'user.email=test@example.invalid',
                '-c',
                'core.autocrlf=false',
                '-c',
                'commit.gpgsign=false',
                ...args,
            ],
            { cwd, encoding: 'utf8', windowsHide: true },
        ).trim();
    const identity = 'https://example.invalid/ejb.git';
    git('init', '--quiet');
    git('remote', 'add', 'origin', identity);
    const message = 'Ação não permitida';
    const code = (text: string) => 'class ClienteEJB {\r\n  // ocultado\r\n  String erro = "' + text + '";\r\n}\r\n';
    const sources = [
        ['ClienteEJB.java', 'iso-8859-1', message],
        ['Utf8.java', 'utf-8', message],
        ['Precos.java', 'windows-1252', '“Preço” 3 €'],
        ['Unicode.java', 'utf-16le', message],
    ] as const;
    const { snapshot, selected } = integrationFixture(
        Object.fromEntries(sources.map(([file, , text]) => [file, code(text)])),
    );
    for (const [file, encoding, text] of sources) {
        const bytes = iconv.encode(code(text), encoding, { addBOM: encoding === 'utf-16le' });
        fs.writeFileSync(path.join(cwd, file), bytes);
        const entry = selected.get(file)!;
        entry.raw_sha256 = sha256(bytes);
        const decoded = decodeFile({ root: cwd }, entry, encoding);
        entry.encoding = decoded.encoding;
        entry.bom = decoded.bom;
        assert.deepEqual(decoded.lines, entry.lines);
    }
    git('add', '--', ...selected.keys());
    git('commit', '--quiet', '-m', 'fixture');
    const commit = git('rev-parse', 'HEAD');
    const tree = git('rev-parse', 'HEAD^{tree}');
    Object.assign(snapshot.meta, {
        commit,
        tree,
        snapshot_id: hashIdentity(['git-tree', tree]),
        repo_identity: identity,
    });
    const task = {
        sourceName: 'ejb',
        profile: 'test',
        moduleRoots: [],
        enableCodegraph: false,
        enableRepomix: true,
        sourceEncoding: 'iso-8859-1',
        limits: { rmMaxBytes: 5000, rmMaxWords: 2000, dbMaxBytes: 5000, dbMaxWords: 2000 },
    };
    const meta = generationMetadata(snapshot, task, {}, {}, 'test');
    const territory = 'e'.repeat(16);
    const generation = meta.generation_id;
    const directory = path.join(root, 'repos', '.artifacts', territory, generation);
    fs.mkdirSync(directory, { recursive: true });
    const m = generateArtifacts({ task, directory, meta, snapshot, selected });
    const upload = { directory: path.join(root, 'upload'), digests: {} as Record<string, string> };
    fs.mkdirSync(upload.directory);
    for (const a of m.artifacts) {
        const body = fs
            .readFileSync(path.join(directory, a.localPath), 'utf8')
            .replaceAll('// ocultado', '// XXXXXXXX');
        fs.writeFileSync(path.join(upload.directory, a.localPath), body);
        upload.digests[a.localPath] = sha256(body);
    }
    const notebookId = 'b3140819-a6e9-46ab-abf7-93cc7c54e85f';
    const project = { source: 'ejb', identity, generation, territory, manifest: hashIdentity(m), clone };
    const scope = pinnedScope({ root, notebookId, projects: [project], upload }, notebookId);
    task.sourceEncoding = 'utf-8';
    fs.writeFileSync(path.join(cwd, 'ClienteEJB.java'), 'uncommitted');
    const { files, repositories, withheld } = citationIndex(scope);
    assert.equal(withheld.size, 4);
    const reader = createGitReader(exe);
    const lookup = gitLookup(root, repositories, files, withheld, reader);
    const citation = (file: string) => 'Erro (ejb, commit ' + commit.slice(0, 10) + ', ' + file + ', L000003)';
    for (const [file, , text] of sources) {
        const audit = checkCitations(citation(file), files);
        assert.equal(audit.findings[0]?.target?.path, file, JSON.stringify(audit));
        const evidence = repositoryEvidence(root, repositories, audit.findings, withheld, reader);
        assert.deepEqual(
            evidence.excerpts.map((e) => e.lines),
            [
                [
                    [1, 'class ClienteEJB {'],
                    [3, '  String erro = "' + text + '";'],
                    [4, '}'],
                ],
            ],
            file,
        );
        const hit = lookup.lookup({ file, text });
        assert(hit.includes(text));
        assert.doesNotMatch(hit, /ocultado|sha256|encoding|manifest/);
        assert.equal(JSON.parse(lookup.lookup({ file, text: 'ocultado' })).status, 'NO_MATCH');
    }
    const answer = citation('ClienteEJB.java');
    const audit = checkCitations(answer, files);
    const proof = repositoryEvidence(root, repositories, audit.findings, withheld, reader);
    const { prompt } = reviewInput('Qual a mensagem?', answer, audit.findings, proof.excerpts, proof.omitted);
    assert(prompt.includes(message));
    assert.doesNotMatch(prompt, /ocultado|iso-8859|raw_sha256|review-encoding-/);

    // Stop the archived flow at sandbox creation, before any SDK client or paid reservation.
    fs.writeFileSync(path.join(root, 'batch.scope.json'), JSON.stringify(scope));
    fs.writeFileSync(path.join(root, 'ejb.json'), JSON.stringify({ notebookId, question: 'Qual a mensagem?' }));
    fs.writeFileSync(
        path.join(root, 'ejb.result.json'),
        JSON.stringify({
            status: 'OK',
            provider: 'nlm',
            notebookId,
            answer,
            evidence: '{}',
            conversationId: null,
            truncated: false,
        }),
    );
    const stop = t.mock.method(fs, 'mkdtempSync', (prefix: string) => {
        assert(prefix.endsWith('mcp-code-review-'));
        throw Error('REACHED_LOCAL_REVIEW');
    });
    await assert.rejects(reviewArchived(root, 'ejb', { scope: 'batch', withMai: true }), /REACHED_LOCAL_REVIEW/);
    stop.mock.restore();
    assert(!fs.existsSync(path.join(root, 'ejb.review.started')));

    // A local stand-in captures the exact files passed to the indexer.
    const cli = path.join(root, 'capture.cjs');
    const dbPath = path.join(root, 'index.json');
    fs.writeFileSync(
        cli,
        "const fs=require('node:fs'),args=process.argv,dir=args[args.indexOf('build')+1];" +
            "fs.writeFileSync(args[args.indexOf('--db')+1],JSON.stringify(Object.fromEntries(fs.readdirSync(dir).map(p=>[p,fs.readFileSync(dir+'/'+p,'utf8')]))));",
    );
    await buildIndex(
        { pin: repositories[0]!, alias: 'project', files: new Set(selected.keys()), dbPath },
        root,
        exe,
        root,
        cli,
        {},
        lineFilter(withheld),
    );
    const indexed = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    for (const [file, , text] of sources)
        assert.equal(indexed[file], code(text).replace('  // ocultado', '').trimEnd().replaceAll('\r\n', '\n'));

    const manifest = path.join(directory, 'manifest.json');
    const verify = (file: string, encoding: unknown) => {
        const saved = JSON.parse(JSON.stringify(m));
        saved.inventory.find((e: { path: string }) => e.path === file).encoding = encoding;
        fs.writeFileSync(manifest, JSON.stringify(saved));
        const idx = citationIndex({ ...scope, projects: [{ ...project, manifest: hashIdentity(saved) }] });
        return repositoryEvidence(
            root,
            idx.repositories,
            checkCitations(citation(file), idx.files).findings,
            idx.withheld,
            reader,
        ).excerpts;
    };
    assert.equal(verify('Utf8.java', undefined).length, 1);
    for (const encoding of [undefined, null, 'auto', 'auto:iso-8859-1', 'invalid-codec', 'utf-8'])
        assert.deepEqual(verify('ClienteEJB.java', encoding), []);
    assert.deepEqual(verify('Unicode.java', 'iso-8859-1'), []);
});
