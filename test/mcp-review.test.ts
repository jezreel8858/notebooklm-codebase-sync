import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkCitations, type CitationFile } from '../tools/mcp-citations.ts';
import { reviewerProfile, reviewInput, restrictedSession } from '../tools/mcp-code-review.ts';
import { bindManualQuestion, reviewArchived, reviewMcp } from '../tools/mcp-review.ts';
import { pinnedScope } from '../tools/mcp-citation-scope.ts';
import { repositoryEvidence } from '../tools/mcp-repository-evidence.ts';

const file: CitationFile = {
    repository: 'alpha',
    commit: 'a'.repeat(40),
    path: 'lib/Engine.py',
    lines: new Map([
        [1, 'class Engine:'],
        [2, '    def run(self):'],
        [3, '        return 1'],
        [5, ' '],
    ]),
    lineCount: 5,
    symbols: new Set(['Engine.run', 'run']),
};
const id = 'abcdef12-abcd-4abc-9abc-abcdef123456';
const citation =
    '\u0060Engine.run\u0060 (\u0060alpha\u0060, commit \u0060aaaaaaa\u0060, \u0060lib/Engine.py\u0060, L000002–L000003)';
const other = { ...file, repository: 'beta', commit: 'b'.repeat(40) };
test('structural checks preserve source coordinates, incomplete ranges and duplicates without claiming semantic support', () => {
    const answer = [
        citation,
        'Engine.py:2-3',
        'lib/Engine.py L1, L2 e L3',
        'Engine.py L4',
        'linhas 7 a 9',
        'Engine.py L5',
        '[1, 2]',
        '~~~',
        'Engine.py L2',
        '~~~',
    ].join('\r\n');
    const review = checkCitations(answer, [file]);
    assert.deepEqual(review, checkCitations(answer, [file]));
    assert.equal(review.semanticSupport, 'NOT_EVALUATED');
    assert.equal(review.findings[0]!.status, 'LOCATED');
    assert.equal(review.findings[1]!.status, 'PARTIAL');
    assert.deepEqual(
        review.findings.map((f) => [f.row, f.first, f.last]),
        [
            [1, 2, 3],
            [2, 2, 3],
            [3, 1, 1],
            [3, 2, 2],
            [3, 3, 3],
            [4, 4, 4],
            [5, 7, 9],
            [6, 5, 5],
        ],
    );
    assert.deepEqual(review.findings[5]?.reasons, ['NOT_COVERED']);
    assert.deepEqual(review.findings[6]?.reasons, ['MISSING_FILE']);
    assert(review.findings[7]?.reasons.includes('BLANK_RANGE'));
    assert.equal(checkCitations('sem âncoras [1] [2, 4]', [file]).findings.length, 0);
});
test('ambiguous names, unsupported claims, unsafe paths and incompatible commits remain distinct', () => {
    const find = (s: string) => checkCitations(s, [file, other]).findings[0]!;
    assert.equal(find('Engine.py L1').status, 'AMBIGUOUS');
    assert.equal(find('Engine.py L1').target, undefined);
    assert.equal(find(citation.replace('aaaaaaa', 'bbbbbbb')).status, 'INVALID');
    assert.equal(find(citation.replace('aaaaaaa', 'aaaa')).status, 'UNRESOLVED');
    assert.equal(find(citation.replace('L000003', 'L000099')).reasons[0], 'OUT_OF_BOUNDS');
    const inferred = checkCitations('Uses `Engine.run` at L91–L93', [file]).findings[0]!;
    assert.equal(inferred.status, 'UNRESOLVED');
    assert.equal(inferred.target, undefined);
    assert.equal(find(citation.replace('L000003', 'L000001')).reasons[0], 'INVALID_RANGE');
    assert.equal(find(citation.replace('alpha', 'ghost')).reasons[0], 'UNKNOWN_REPOSITORY');
    assert(find(citation.replace('Engine.run', 'Engine.fake')).reasons.includes('SYMBOL_NOT_INDEXED'));
    assert(find(citation.replace('L000002', 'L000003')).reasons.includes('SYMBOL_NOT_IN_RANGE'));
    assert(!find('../lib/Engine.py L3').target);
    assert(!find('secrets.json L3').target);
    assert(!find('C:\\x\\Engine.py L3').target);
    assert(checkCitations('Engine.py L1\n'.repeat(513), [file]).truncated);
});
test('a reserved answer cannot be silently rebound or sent as a prepared request', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-mcp-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const input = { notebookId: id, question: 'what?', timeoutSeconds: 50 };
    bindManualQuestion(dir, 'test', input);
    bindManualQuestion(dir, 'test', input);
    assert.throws(() => bindManualQuestion(dir, 'test', { ...input, question: 'changed' }), /BINDING_MISMATCH/);
    assert.throws(() => pinnedScope({ root: dir, projects: [], notebookId: id }, id));
    await assert.rejects(reviewArchived(dir, '../other', { withMai: true }));
    await assert.rejects(reviewArchived(dir, 'prep-' + id, { withMai: true }));
    await assert.rejects(reviewArchived(dir, 'missing', { withMai: true }), /MISSING_ARCHIVE/);
    assert.equal(
        await reviewMcp(dir, 'ok', {
            status: 'OK',
            notebookId: id,
            provider: 'browser',
            answer: 'test',
            truncated: false,
            evidence: '',
            conversationId: null,
        }),
        undefined,
    );
});
test('repository-only reviewer has no tools, code discovery, raw artifacts or hidden fallback', () => {
    const agent = reviewerProfile();
    const s = restrictedSession('empty');
    assert.equal(s.model, 'mai-code-2');
    assert.equal(s.agents?.selected, agent.name);
    assert.equal(agent.modelPolicy, 'required');
    assert.deepEqual(agent.tools, []);
    assert.deepEqual(s.tools?.availableTools, []);
    assert.equal(s.enableConfigDiscovery, false);
    assert.equal(s.instructions?.skipCustomInstructions, true);
    const check = checkCitations(citation, [file]);
    const empty = repositoryEvidence('missing', [], check.findings, new Set(), () => assert.fail());
    assert.throws(() => reviewInput('q', 'a', check.findings, empty.excerpts, 0), /MISSING_EVIDENCE/);
    const excerpt = {
        repository: 'alpha',
        commit: file.commit,
        path: file.path,
        lines: [...file.lines],
        raw: 'never-leak',
    };
    const { prompt: input } = reviewInput('q', 'a', check.findings, [excerpt], 0);
    const [{ blocks }] = JSON.parse(input).repositories;
    assert.equal(blocks[0].id, 'E1');
    assert.deepEqual(
        blocks.flatMap((b: { lines: unknown[] }) => b.lines),
        excerpt.lines,
    );
    assert(!input.includes('never-leak'));
    assert(!input.includes('target'));
    assert(!input.includes('Engine.run'));
    assert(input.includes('def run'));
});
