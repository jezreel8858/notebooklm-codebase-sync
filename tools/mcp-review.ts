import fs from 'node:fs';
import path from 'node:path';
import { hashIdentity, sha256 } from '../src/shared/identity.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import { resolvePipelineExecutable } from '../src/infrastructure/runtime/runtime.ts';
import { isRecord } from '../src/shared/validation.ts';
import { checkCitations } from './mcp-citations.ts';
import { citationIndex, pinnedScope, publishedScope, type ReviewScope } from './mcp-citation-scope.ts';
import { repositoryEvidence } from './mcp-repository-evidence.ts';
import { deliveredGit, eligible, gitLookup, lookupLimits, lookupName } from './mcp-git-lookup.ts';
import { graphLimits, graphNames } from './mcp-graph-lookup.ts';
import { semanticReview, semanticVersion } from './mcp-semantic-review.ts';
import { createGitReader } from './lt-evidence-core.ts';
import { parseRequest, type ConsultationResult, type ConsultationRequest } from './consultation-client.ts';
import {
    publishLocalExclusive,
    readLocalBytes,
    readLocalJson,
    readReservedConsultation,
} from './consultation-journal.ts';
import { isPreparedId } from './consultation-paths.ts';

function validName(name: string) {
    if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(name) || isPreparedId(name)) throw Error('MANUAL_REQUEST_REQUIRED');
}
function publishOrMatch(file: string, data: object) {
    if (
        !publishLocalExclusive(file, JSON.stringify(data, null, 2)) &&
        hashIdentity(readLocalJson(file, 8 * 1024 * 1024)) !== hashIdentity(data)
    )
        throw Error('REVIEW_BINDING_MISMATCH');
}
function publishMarkdown(base: string, markdown: string) {
    const file = base + '.review.md';
    if (!publishLocalExclusive(file, markdown) && readLocalBytes(file, 4 * 1024 * 1024).toString('utf8') !== markdown)
        throw Error('REVIEW_BINDING_MISMATCH');
    return path.basename(file);
}
export function bindManualQuestion(directory: string, name: string, request: ConsultationRequest) {
    validName(name);
    publishOrMatch(path.join(directory, name + '.question.json'), {
        notebookId: request.notebookId,
        question: sha256(request.question),
    });
}

type ReviewOptions = { withMai?: boolean | 'git' | 'graph'; scope?: string };
export async function reviewMcp(
    directory: string,
    name: string,
    result: ConsultationResult,
    options: ReviewOptions = {},
) {
    if (!('answer' in result) || (result.provider !== 'nlm' && result.provider !== 'mcp') || !result.answer.trim())
        return;
    validName(name);
    const base = path.join(directory, name);
    const questionFile = base + '.question.json';
    const current = fs.existsSync(questionFile);
    const { notebookId, answer } = result;
    const request = parseRequest(readLocalJson(base + '.json', 32768), notebookId);
    if (result.provider === 'nlm') request.notebookId = request.notebookId.toLowerCase();
    if (request.notebookId !== notebookId || request.sourcePlan) throw Error('QUESTION_MISMATCH');
    if (current) bindManualQuestion(directory, name, request);
    let scope: ReviewScope | undefined;
    if (options.scope) {
        validName(options.scope);
        scope = pinnedScope(
            readLocalJson(path.join(directory, options.scope + '.scope.json'), 1024 * 1024),
            notebookId,
        );
    } else scope = await publishedScope(notebookId);
    if (!scope) return { status: 'NO_BOUND_SNAPSHOT' };
    const { files, repositories, parts, withheld } = citationIndex(scope);
    const audit = checkCitations(answer, files);
    const binding = {
        schema: 1,
        id: name,
        notebookId,
        questionSha256: sha256(request.question),
        answerSha256: sha256(answer),
        resultSha256: hashIdentity([
            result.provider,
            notebookId,
            result.status,
            result.answer,
            result.evidence,
            result.conversationId,
            result.truncated,
            !!result.terminationUnconfirmed,
        ]),
        scopeSha256: hashIdentity(scope),
        questionBinding: current ? 'BEFORE_QUERY' : 'ARCHIVED_PAIR',
        transport: result.status,
        truncated: result.truncated,
    };
    const report = {
        ...binding,
        parts,
        withheld: withheld.size,
        ...audit,
        ...(result.truncated ? { answerTruncated: true } : {}),
    };
    const auditSha256 = hashIdentity(report);
    let citations = name + '.citations.json';
    const original = path.join(directory, citations);
    // A parser correction may change the findings for exactly the same inputs.
    // Preserve the audit seen by the paid reviewer and identify any new one separately.
    if (fs.existsSync(original)) {
        const previous = readLocalJson(original, 8 * 1024 * 1024);
        if (
            !isRecord(previous) ||
            previous.questionSha256 !== binding.questionSha256 ||
            previous.resultSha256 !== binding.resultSha256 ||
            previous.scopeSha256 !== binding.scopeSha256 ||
            previous.id !== name ||
            previous.notebookId !== notebookId
        )
            throw Error('REVIEW_BINDING_MISMATCH');
        if (hashIdentity(previous) !== auditSha256) citations = name + '.citations.' + auditSha256 + '.json';
    }
    publishOrMatch(path.join(directory, citations), report);
    const summary = { citations, counts: audit.counts, truncated: audit.truncated };
    if (!options.withMai) return { ...summary, status: 'CITATIONS_READY' };
    if (!current && !options.scope) return { ...summary, status: 'ARCHIVE_REQUIRES_PIN' };
    if (result.truncated || result.status !== 'OK' || result.terminationUnconfirmed || audit.truncated)
        return { ...summary, status: 'INCOMPLETE_INPUT' };
    const withGraph = options.withMai === 'graph';
    const onDemand = options.withMai === 'git' || withGraph;
    const expected = withGraph ? [lookupName, ...graphNames] : onDemand ? [lookupName] : [];
    const reviewBase = base + (withGraph ? '.graph' : onDemand ? '.git' : '');
    const final = reviewBase + '.review.json';
    const marker = reviewBase + '.review.started';
    if (fs.existsSync(final)) {
        const old = readLocalJson(final, 4 * 1024 * 1024);
        const reservation = readLocalJson(marker, 4 * 1024 * 1024);
        if (
            !isRecord(old) ||
            !isRecord(reservation) ||
            old.auditSha256 !== reservation.auditSha256 ||
            old.inputSha256 !== reservation.inputSha256 ||
            (reservation.semanticVersion !== undefined &&
                (!isRecord(old.semantic) || old.semantic.version !== reservation.semanticVersion)) ||
            !Array.isArray(old.tools) ||
            old.tools.length !== expected.length ||
            expected.some((name) => !(old.tools as unknown[]).includes(name)) ||
            (onDemand && (!isRecord(old.lookups) || !reservation.limits)) ||
            (withGraph && (!isRecord(old.graph) || old.graph.server !== 'codegraph' || !reservation.graphLimits)) ||
            (old.semantic !== undefined &&
                (!isRecord(old.semantic) ||
                    typeof old.semantic.raw !== 'string' ||
                    old.semantic.rawSha256 !== sha256(old.semantic.raw) ||
                    old.semanticSha256 !== hashIdentity(old.semantic))) ||
            typeof old.markdown !== 'string' ||
            sha256(old.markdown) !== old.markdownSha256
        )
            throw Error('REVIEW_BINDING_MISMATCH');
        return {
            ...summary,
            status: old.auditSha256 === auditSha256 ? 'REVIEW_REUSED' : 'PRIOR_AUDIT_ONLY',
            review: path.basename(final),
            markdown: publishMarkdown(reviewBase, old.markdown),
        };
    }
    if (fs.existsSync(marker)) return { ...summary, status: 'REVIEW_RESERVED' };
    const git = resolvePipelineExecutable('git', 'git', projectRoot);
    if (!git) return { ...summary, status: 'GIT_UNAVAILABLE' };
    const reader = createGitReader(git);
    const evidence = repositoryEvidence(
        scope.root,
        repositories,
        audit.findings,
        withheld,
        reader,
        files.filter((f) => eligible(f.path)).map(({ repository, commit, path }) => ({ repository, commit, path })),
    );
    if (!evidence.excerpts.length) return { ...summary, status: 'NO_GIT_EVIDENCE' };
    const { reviewInput, runReviewer } = await import('./mcp-code-review.ts');
    const input = reviewInput(request.question, answer, audit.findings, evidence.excerpts, evidence.omitted);
    const lookup = onDemand
        ? gitLookup(scope.root, repositories, files, withheld, reader, evidence.verification)
        : undefined;
    const receipt = {
        selectionVersion: 1,
        semanticVersion,
        auditSha256,
        inputSha256: sha256(input.prompt),
        omitted: evidence.omitted,
        git: evidence.verification,
        ...(lookup ? { limits: lookupLimits } : {}),
        ...(withGraph ? { graphLimits } : {}),
    };
    // Exclusive per request and authorized mode even across processes. A timeout or interruption
    // after this point never authorizes a second paid request.
    const native = withGraph
        ? await (await import('./mcp-codegraph.ts')).openCodeGraph(scope.root, repositories, files, withheld, git)
        : undefined;
    const response = await runReviewer(
        input.prompt,
        (profileSha256) => {
            if (!publishLocalExclusive(marker, JSON.stringify({ ...receipt, profileSha256 })))
                throw Error('REVIEW_RESERVED');
        },
        false,
        lookup,
        native?.graph,
    ).finally(() => native?.close());
    if (!response) throw Error('REVIEW_UNCONFIRMED');
    const proofs = [...receipt.git, ...deliveredGit(response.lookups?.decisions ?? [])];
    const { raw, ...usage } = response;
    const { markdown, semantic } = semanticReview(raw, input.answer, proofs, semanticVersion, input.question, {
        excerpts: [...evidence.excerpts, ...(lookup?.delivered() ?? [])],
        findings: audit.findings,
    });
    const saved = {
        ...receipt,
        ...usage,
        semantic,
        semanticSha256: hashIdentity(semantic),
        markdown,
        markdownSha256: sha256(markdown),
    };
    publishOrMatch(final, saved);
    return {
        ...summary,
        status: 'REVIEWED',
        review: path.basename(final),
        markdown: publishMarkdown(reviewBase, markdown),
        semantic: { complete: semantic.complete, counts: semantic.counts, pending: semantic.pending.length },
        model: response.model,
        modelUsageVerified: response.modelUsageVerified,
        ...(lookup ? { queries: lookup.receipt().decisions.length, gitBytes: lookup.receipt().bytes } : {}),
        ...(native
            ? { graphQueries: native.graph.receipt().decisions.length, graphBytes: native.graph.receipt().bytes }
            : {}),
    };
}

export async function reviewArchived(directory: string, name: string, options: ReviewOptions) {
    validName(name);
    const result = readReservedConsultation(directory, name);
    if (!result) throw Error('MISSING_ARCHIVE');
    const review = await reviewMcp(directory, name, result, options);
    if (!review) throw Error('MCP_ANSWER_REQUIRED');
    return review;
}

// Keep diagnostics independent from delivery. Never erase or reclassify a
// successful NotebookLM response because a local snapshot or Copilot is unavailable.
export function reviewFailure(error: unknown) {
    const allowed = [
        'QUESTION_MISMATCH',
        'REVIEW_BINDING_MISMATCH',
        'MISSING_ARCHIVE',
        'MCP_ANSWER_REQUIRED',
        'SESSION_NOT_RESTRICTED',
        'MODEL_UNAVAILABLE',
        'LOCAL_ARTIFACT_INTEGRITY',
        'REVIEW_RESERVED',
        'REVIEW_UNCONFIRMED',
        'CODEGRAPH_UNAVAILABLE',
        'CODEGRAPH_EMPTY',
        'CODEGRAPH_MCP_INCOMPATIBLE',
        'REVIEW_INPUT_LIMIT',
    ];
    return { status: error instanceof Error && allowed.includes(error.message) ? error.message : 'REVIEW_UNAVAILABLE' };
}
