'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { decodeFile } = require('../src/_lib_artifacts');
const { relativePath } = require('../src/_lib_snapshot');

const fixtures = path.join(__dirname, '..', 'eval', 'fixtures');
const cases = require('../eval/notebook-cases.json');
const reviewKeys = ['semantic_support', 'completeness', 'appropriate_abstention'];

function loadAnswers(filename) {
    const text = fs.readFileSync(filename, 'utf8').replace(/^\uFEFF/, '');
    if (/\.jsonl$/i.test(filename)) return text.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : parsed.answers;
}

function loadRevision(filename, revision) {
    const manifest = JSON.parse(fs.readFileSync(filename, 'utf8'));
    const baseline = path.join(fixtures, 'revision-a');
    const overlay = path.join(fixtures, 'revision-b');
    const files = new Map();
    for (const entry of manifest.inventory.filter(({ inclusion }) => inclusion === 'included')) {
        const file = relativePath(entry.path);
        const root = revision === 'b' && fs.existsSync(path.join(overlay, file)) ? overlay : baseline;
        files.set(file, decodeFile({ root }, entry).lines);
    }
    for (const { citations } of cases.filter((item) => item.revision === revision)) {
        for (const { path: file, last } of citations) {
            if (!(files.get(file)?.length >= last)) throw new Error(`Fixture ${revision} incompatível com o manifesto: ${file}.`);
        }
    }
    return { manifest, files, evidence: new Map(manifest.evidence.map((block) => [block.id, block])) };
}

function scoreCitation(citation, expected, revision, corpus) {
    const { manifest, files, evidence } = corpus;
    const lines = files.get(citation.path);
    const first = citation.first;
    const last = citation.last;
    const validLines = !!lines && Number.isInteger(first) && Number.isInteger(last) &&
        first >= 1 && last >= first && last <= lines.length;
    const block = evidence.get(citation.evidence_id);
    const evidenceExists = validLines && !!block && block.path === citation.path && block.first <= first && block.last >= last;
    let literal = validLines ? lines.slice(first - 1, last).join('\n') : null;
    if (evidenceExists && block.original_line) literal = literal.slice(block.start_offset, block.end_offset);
    return {
        repository: citation.repo_identity === manifest.repo_identity,
        revision: citation.revision === revision && citation.snapshot_id === manifest.snapshot_id &&
            (manifest.commit ? citation.commit === manifest.commit : citation.commit == null),
        file: expected.some((item) => item.path === citation.path),
        valid_lines: validLines,
        excerpt: validLines && citation.excerpt === literal,
        evidence_exists: evidenceExists,
    };
}

function score(answers, corpora) {
    if (!Array.isArray(answers)) throw new Error('Esperada uma lista JSON de respostas ou um arquivo JSONL.');
    const allowed = new Set(cases.map(({ id }) => id));
    const byId = new Map();
    for (const answer of answers) {
        if (!allowed.has(answer?.id) || byId.has(answer.id) || typeof answer.answer !== 'string' || !Array.isArray(answer.citations)) {
            throw new Error('Resposta com ID inválido/duplicado, texto ausente ou citações inválidas.');
        }
        byId.set(answer.id, answer);
    }
    const results = cases.map(({ id, revision, citations: expected }) => {
        const answer = byId.get(id);
        const citations = answer?.citations ?? [];
        const checks = citations.map((citation) => scoreCitation(citation, expected, revision, corpora[revision]));
        const review = Object.fromEntries(reviewKeys.map((key) => {
            const value = answer?.review?.[key] ?? null;
            if (![null, 'pass', 'fail'].includes(value)) throw new Error(`Revisão inválida para ${id}/${key}.`);
            return [key, value];
        }));
        return {
            id, submitted: !!answer, checks,
            expected_coordinates: expected.map(({ path: file, first, last }) => ({
                file, first, last,
                present: citations.some((citation, index) => citation.path === file && citation.first <= first &&
                    citation.last >= last && Object.values(checks[index]).every(Boolean)),
            })),
            review,
        };
    });
    const citationChecks = results.flatMap(({ checks }) => checks);
    const coordinates = results.flatMap(({ expected_coordinates }) => expected_coordinates);
    return {
        cases_submitted: byId.size,
        total_cases: cases.length,
        citations: citationChecks.length,
        passed_checks: Object.fromEntries(['repository', 'revision', 'file', 'valid_lines', 'excerpt', 'evidence_exists']
            .map((key) => [key, citationChecks.filter((check) => check[key]).length])),
        expected_coordinates: { found: coordinates.filter(({ present }) => present).length, total: coordinates.length },
        results,
    };
}

try {
    const [answers, manifestA, manifestB, ...extra] = process.argv.slice(2);
    if (!answers || !manifestA || !manifestB || extra.length) {
        throw new Error('Uso: node tools/score-notebook-answers.js respostas.jsonl manifesto-a.json manifesto-b.json');
    }
    const report = score(loadAnswers(answers), { a: loadRevision(manifestA, 'a'), b: loadRevision(manifestB, 'b') });
    console.log(JSON.stringify(report, null, 2));
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
