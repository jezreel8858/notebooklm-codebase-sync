import fs from 'node:fs';
import path from 'node:path';
import fixtureCases from '../../../eval/notebook-cases.json' with { type: 'json' };
import { relativePath } from '../../domain/paths.ts';
import { decodeFile } from '../../infrastructure/filesystem/source-file.ts';
import { projectRoot } from '../../shared/project-root.ts';
import { isRecord } from '../../shared/validation.ts';

type Revision = 'a' | 'b';
interface Coordinate {
    path: string;
    first: number;
    last: number;
}
interface EvaluationCase {
    id: string;
    revision: Revision;
    citations: Coordinate[];
}
interface EvidenceBlock extends Coordinate {
    id: string;
    original_line?: number;
    start_offset?: number;
    end_offset?: number;
}
interface Corpus {
    repoIdentity: string;
    snapshotId: string;
    commit: string | null;
    files: Map<string, string[]>;
    evidence: Map<string, EvidenceBlock>;
}
interface Answer {
    id: string;
    answer: string;
    citations: Array<Record<string, unknown>>;
    review: Record<string, unknown>;
}
const fixtures = path.join(projectRoot, 'eval', 'fixtures');
const reviewKeys = ['semantic_support', 'completeness', 'appropriate_abstention'] as const;
const checkKeys = ['repository', 'revision', 'file', 'valid_lines', 'excerpt', 'evidence_exists'] as const;

function coordinate(value: unknown): Coordinate {
    if (
        !isRecord(value) ||
        typeof value.path !== 'string' ||
        typeof value.first !== 'number' ||
        typeof value.last !== 'number' ||
        !Number.isInteger(value.first) ||
        !Number.isInteger(value.last) ||
        value.first < 1 ||
        value.last < value.first
    ) {
        throw new Error('Coordenadas inválidas no corpus de avaliação.');
    }
    return { path: relativePath(value.path), first: value.first, last: value.last };
}

const cases: EvaluationCase[] = fixtureCases.map((item) => {
    if (item.revision !== 'a' && item.revision !== 'b') throw new Error(`Revisão inválida no caso ${item.id}.`);
    return { id: item.id, revision: item.revision, citations: item.citations.map(coordinate) };
});

function loadAnswers(filename: string): unknown {
    const text = fs.readFileSync(filename, 'utf8').replace(/^\uFEFF/, '');
    if (/\.jsonl$/i.test(filename)) {
        return text
            .split(/\r?\n/)
            .filter((line) => line.trim())
            .map((line): unknown => JSON.parse(line));
    }
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : isRecord(parsed) ? parsed.answers : undefined;
}

function loadRevision(filename: string, revision: Revision): Corpus {
    const manifest: unknown = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (
        !isRecord(manifest) ||
        typeof manifest.repo_identity !== 'string' ||
        typeof manifest.snapshot_id !== 'string' ||
        !Array.isArray(manifest.inventory) ||
        !Array.isArray(manifest.evidence) ||
        (manifest.commit != null && typeof manifest.commit !== 'string')
    ) {
        throw new Error(`Manifesto inválido para a revisão ${revision}.`);
    }
    const baseline = path.join(fixtures, 'revision-a');
    const overlay = path.join(fixtures, 'revision-b');
    const files = new Map<string, string[]>();
    for (const entry of manifest.inventory) {
        if (!isRecord(entry)) throw new Error('Entrada inválida no inventário.');
        if (entry.inclusion !== 'included') continue;
        if (typeof entry.path !== 'string' || typeof entry.raw_sha256 !== 'string') {
            throw new Error('Arquivo incluído sem caminho ou digest no inventário.');
        }
        const file = relativePath(entry.path);
        const root = revision === 'b' && fs.existsSync(path.join(overlay, file)) ? overlay : baseline;
        files.set(
            file,
            decodeFile(
                { root },
                { path: file, raw_sha256: entry.raw_sha256, reason: null },
                typeof entry.encoding === 'string' ? entry.encoding : undefined,
            ).lines,
        );
    }
    for (const { citations } of cases.filter((item) => item.revision === revision)) {
        for (const { path: file, last } of citations) {
            if ((files.get(file)?.length ?? 0) < last)
                throw new Error(`Fixture ${revision} incompatível com o manifesto: ${file}.`);
        }
    }
    const evidence = new Map<string, EvidenceBlock>();
    for (const raw of manifest.evidence) {
        if (!isRecord(raw) || typeof raw.id !== 'string') throw new Error('Bloco de evidência inválido.');
        const block: EvidenceBlock = { ...coordinate(raw), id: raw.id };
        for (const key of ['original_line', 'start_offset', 'end_offset'] as const) {
            const value = raw[key];
            if (value === undefined) continue;
            if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
                throw new Error(`Coordenada ${key} inválida na evidência ${block.id}.`);
            }
            block[key] = value;
        }
        evidence.set(block.id, block);
    }
    return {
        repoIdentity: manifest.repo_identity,
        snapshotId: manifest.snapshot_id,
        commit: manifest.commit ?? null,
        files,
        evidence,
    };
}

function scoreCitation(citation: Record<string, unknown>, expected: Coordinate[], revision: Revision, corpus: Corpus) {
    const { files, evidence } = corpus;
    const lines = typeof citation.path === 'string' ? files.get(citation.path) : undefined;
    const first = citation.first;
    const last = citation.last;
    const validLines =
        lines !== undefined &&
        typeof first === 'number' &&
        typeof last === 'number' &&
        Number.isInteger(first) &&
        Number.isInteger(last) &&
        first >= 1 &&
        last >= first &&
        last <= lines.length;
    const block = typeof citation.evidence_id === 'string' ? evidence.get(citation.evidence_id) : undefined;
    const evidenceExists =
        validLines && block !== undefined && block.path === citation.path && block.first <= first && block.last >= last;
    let literal = validLines ? lines.slice(first - 1, last).join('\n') : null;
    if (evidenceExists && block.original_line && literal !== null)
        literal = literal.slice(block.start_offset, block.end_offset);
    return {
        repository: citation.repo_identity === corpus.repoIdentity,
        revision:
            citation.revision === revision &&
            citation.snapshot_id === corpus.snapshotId &&
            (corpus.commit ? citation.commit === corpus.commit : citation.commit == null),
        file: expected.some((item) => item.path === citation.path),
        valid_lines: validLines,
        excerpt: validLines && citation.excerpt === literal,
        evidence_exists: evidenceExists,
    };
}

function score(answers: unknown, corpora: Record<Revision, Corpus>) {
    if (!Array.isArray(answers)) throw new Error('Esperada uma lista JSON de respostas ou um arquivo JSONL.');
    const allowed = new Set(cases.map(({ id }) => id));
    const byId = new Map<string, Answer>();
    for (const raw of answers) {
        if (
            !isRecord(raw) ||
            typeof raw.id !== 'string' ||
            !allowed.has(raw.id) ||
            byId.has(raw.id) ||
            typeof raw.answer !== 'string' ||
            !Array.isArray(raw.citations)
        ) {
            throw new Error('Resposta com ID inválido/duplicado, texto ausente ou citações inválidas.');
        }
        const citations = raw.citations.map((citation: unknown) => {
            if (!isRecord(citation)) throw new Error(`Citação inválida para ${raw.id}.`);
            return citation;
        });
        if (raw.review != null && !isRecord(raw.review)) throw new Error(`Revisão inválida para ${raw.id}.`);
        byId.set(raw.id, { id: raw.id, answer: raw.answer, citations, review: raw.review ?? {} });
    }
    const results = cases.map(({ id, revision, citations: expected }) => {
        const answer = byId.get(id);
        const citations = answer?.citations ?? [];
        const checks = citations.map((citation) => scoreCitation(citation, expected, revision, corpora[revision]));
        const review = Object.fromEntries(
            reviewKeys.map((key) => {
                const value = answer?.review[key] ?? null;
                if (value !== null && value !== 'pass' && value !== 'fail')
                    throw new Error(`Revisão inválida para ${id}/${key}.`);
                return [key, value];
            }),
        );
        return {
            id,
            submitted: !!answer,
            checks,
            expected_coordinates: expected.map(({ path: file, first, last }) => ({
                file,
                first,
                last,
                present: citations.some(
                    (citation, index) =>
                        citation.path === file &&
                        typeof citation.first === 'number' &&
                        typeof citation.last === 'number' &&
                        citation.first <= first &&
                        citation.last >= last &&
                        checks[index] !== undefined &&
                        Object.values(checks[index]).every(Boolean),
                ),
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
        passed_checks: Object.fromEntries(
            checkKeys.map((key) => [key, citationChecks.filter((check) => check[key]).length]),
        ),
        expected_coordinates: { found: coordinates.filter(({ present }) => present).length, total: coordinates.length },
        results,
    };
}

export function evaluateAnswers(argv: string[]) {
    const [answers, manifestA, manifestB, ...extra] = argv;
    if (!answers || !manifestA || !manifestB || extra.length) {
        throw new Error('Uso: node tools/score-notebook-answers.ts respostas.jsonl manifesto-a.json manifesto-b.json');
    }
    return score(loadAnswers(answers), { a: loadRevision(manifestA, 'a'), b: loadRevision(manifestB, 'b') });
}
