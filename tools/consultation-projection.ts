import fs from 'node:fs';
import path from 'node:path';
import { projectRoot } from '../src/shared/project-root.ts';
import type { ConsultationResult } from './consultation-client.ts';
import { asciiJson } from './consultation-output.ts';
import { PreparationError, readPreparedResult, type PreparedReference } from './consultation-preparation.ts';
import { analyzeNativeEvidence, analyzeResponse, matchesDiagramType } from './consultation-validation.ts';
import type { MermaidSyntax, MermaidValidator, TextUnit } from './consultation-validation.ts';
import { MERMAID_VERSION, validateMermaid } from './consultation-mermaid.ts';
import type { ExpectedIntake, InvestigationMode } from './consultation-mode-validation.ts';
import { isRecord } from '../src/shared/validation.ts';

export const PROJECTION_MAX_BYTES = 8192;
type AnswerResult = Extract<ConsultationResult, { answer: string }>;

interface Requirements {
    format: string;
    mode?: InvestigationMode;
    intake?: ExpectedIntake;
    diagram_type?: string | null;
}

function fits(value: object): boolean {
    return Buffer.byteLength(asciiJson(value) + '\n', 'utf8') <= PROJECTION_MAX_BYTES;
}

function invalidRange(): never {
    throw new PreparationError('INVALID_RESULT_RANGE', 'Unidade ou offset de projeção inválido.');
}

function splitPair(text: string, offset: number): boolean {
    return (
        offset > 0 &&
        offset < text.length &&
        /[\ud800-\udbff]/.test(text.charAt(offset - 1)) &&
        /[\udc00-\udfff]/.test(text.charAt(offset))
    );
}

/** Exact ranges under the serialized byte cap, including ASCII escapes and metadata. */
export function boundedProjectionPage<T extends object>(text: string, offset: number, metadata: T) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length || splitPair(text, offset)) {
        return invalidRange();
    }
    const page = (end: number) => ({
        ...metadata,
        start_offset: offset,
        end_offset: end,
        next_offset: end < text.length ? end : null,
        total_chars: text.length,
        text: text.slice(offset, end),
    });
    let low = offset;
    let high = Math.min(text.length, offset + PROJECTION_MAX_BYTES);
    while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (fits(page(mid))) low = mid;
        else high = mid - 1;
    }
    let end = low;
    if (end < text.length) {
        const newline = text.lastIndexOf('\n', end - 1);
        if (newline >= offset + (end - offset) / 2) end = newline + 1;
        if (splitPair(text, end)) end--;
    }
    const result = page(end);
    if (!fits(result) || (end === offset && offset < text.length)) return invalidRange();
    return result;
}

function descriptor(unit: TextUnit) {
    return {
        id: unit.id,
        kind: unit.kind,
        title: unit.title.slice(0, 100),
        start: unit.start,
        end: unit.end,
        chars: unit.end - unit.start,
        ...(unit.kind === 'mermaid'
            ? { complete: unit.complete === true, diagram_type: unit.diagramType ?? null }
            : {}),
    };
}

export async function projectConsultationResult(
    result: AnswerResult,
    requirements: Requirements,
    ref: PreparedReference,
    unit = 'index',
    offset = 0,
    parser: MermaidValidator = validateMermaid,
) {
    const metadata = {
        status: result.status,
        ...(result.provider ? { provider: result.provider } : {}),
        request_id: ref.request_id,
        sha256: ref.sha256,
        source_receipt_id: ref.source_receipt_id,
        notebookId: result.notebookId,
        truncated: result.truncated,
        ...(result.terminationUnconfirmed ? { terminationUnconfirmed: true } : {}),
        unit,
    };
    if (unit === 'answer' || unit === 'evidence') return boundedProjectionPage(result[unit], offset, metadata);
    const analysis = analyzeResponse(
        result.answer,
        unit === 'index' ? requirements.mode : undefined,
        requirements.intake,
    );
    const allUnits = [...analysis.diagrams, ...analysis.sections];
    if (unit !== 'index') {
        const selected = allUnits.find((item) => item.id === unit);
        if (!selected) return invalidRange();
        return boundedProjectionPage(result.answer.slice(selected.start, selected.end), offset, {
            ...metadata,
            source_start: selected.start,
            source_end: selected.end,
        });
    }
    if (offset !== 0) return invalidRange();
    const native = analyzeNativeEvidence(result.evidence);
    const capture = result.provider === 'browser' && native.capture?.capture_version === 1 ? native.capture : null;
    const history = capture?.history;
    const historyPolicy = history && typeof history === 'object' && 'policy' in history ? history.policy : null;
    const captureIntegrity =
        capture?.capture_integrity === 'NO_DETECTED_LOSS' || capture?.capture_integrity === 'LIMITED'
            ? capture.capture_integrity
            : 'NOT_CHECKED';
    const required = requirements.format.toLowerCase() === 'mermaid' || Boolean(requirements.diagram_type);
    const expectedType = required ? (requirements.diagram_type ?? null) : null;
    const complete = analysis.diagrams.filter((diagram) => diagram.complete);
    const codes = complete.map((diagram) => result.answer.slice(diagram.codeStart, diagram.codeEnd));
    const checked = codes.length ? await parser(codes).catch(() => []) : [];
    const syntax = new Map<string, MermaidSyntax>(
        complete.map((diagram, index) => [
            diagram.id,
            checked[index] ?? { status: 'NOT_CHECKED', reason: 'PARSER_ERROR' },
        ]),
    );
    const requested = complete.filter((diagram) => matchesDiagramType(diagram.diagramType, expectedType));
    const valid = complete.filter((diagram) => syntax.get(diagram.id)?.status === 'VALID').length;
    const rejected = complete.filter((diagram) => syntax.get(diagram.id)?.status === 'REJECTED').length;
    const matchingValid = requested.filter((diagram) => syntax.get(diagram.id)?.status === 'VALID').length;
    const matchingRejected = requested.filter((diagram) => syntax.get(diagram.id)?.status === 'REJECTED').length;
    const issues: string[] = [];
    if (result.truncated || result.terminationUnconfirmed || captureIntegrity === 'LIMITED') {
        issues.push('CAPTURE_LIMITED');
    }
    if (analysis.unclosedFences) issues.push('UNCLOSED_FENCE');
    if (required && !requested.length) issues.push('REQUIRED_MERMAID_MISSING');
    if (rejected) issues.push('MERMAID_REJECTED');
    if (analysis.evidenceLabels.dangling || analysis.evidenceLabels.duplicate_declarations) {
        issues.push('EVIDENCE_LABELS_INCONSISTENT');
    }
    if (native.conflicting) issues.push('NATIVE_CITATION_CONFLICT');
    if (analysis.modeValidation?.status === 'PARTIAL') issues.push('MODE_RECORDS_INCOMPLETE');
    const validation = {
        structural_status: issues.length
            ? 'PARTIAL'
            : complete.length > valid + rejected || analysis.modeValidation?.status === 'NOT_CHECKED'
              ? 'NOT_CHECKED'
              : 'NO_DETECTED_ISSUES',
        issues,
        integrity: {
            response_complete: capture?.response_complete === true ? true : null,
            capture: captureIntegrity,
            native_markdown: 'NOT_CHECKED',
            answer_sanitized: typeof capture?.answer_sanitized === 'boolean' ? capture.answer_sanitized : null,
            history_policy: historyPolicy === 'continue' || historyPolicy === 'fresh' ? historyPolicy : null,
            truncated: result.truncated,
        },
        mermaid: {
            required,
            expected_type: expectedType,
            total: analysis.diagrams.length,
            matching_complete: requested.length,
            matching_valid: matchingValid,
            matching_rejected: matchingRejected,
            matching_not_checked: requested.length - matchingValid - matchingRejected,
            valid,
            rejected,
            not_checked: complete.length - valid - rejected,
            unclosed: analysis.diagrams.length - complete.length,
            configured_parser_version: MERMAID_VERSION,
        },
        evidence_labels: analysis.evidenceLabels,
        native_citations: {
            references: native.references,
            native_map_entries: native.native_map_entries,
            citation_mapping: native.citation_mapping,
            matched: native.matched,
            conflicting: native.conflicting,
            unavailable: native.unavailable,
        },
        ...(analysis.modeValidation ? { mode_validation: analysis.modeValidation } : {}),
        semantic_quality: { assessment: 'NOT_MEASURED', accuracy_percent: null },
    };
    const projection = {
        ...metadata,
        answerChars: result.answer.length,
        evidenceChars: result.evidence.length,
        validation,
        units: [] as Array<ReturnType<typeof descriptor> & { syntax?: MermaidSyntax }>,
        omitted_units: allUnits.length,
        inline_mermaid: null as { id: string; text: string } | null,
    };
    for (const item of allUnits.slice(0, 32)) {
        const detail = {
            ...descriptor(item),
            ...(item.kind === 'mermaid'
                ? { syntax: syntax.get(item.id) ?? { status: 'NOT_CHECKED' as const, reason: 'UNCLOSED_FENCE' } }
                : {}),
        };
        projection.units.push(detail);
        projection.omitted_units--;
        if (!fits(projection)) {
            projection.units.pop();
            projection.omitted_units++;
            break;
        }
    }
    // Include a requested diagram whole or not at all, after the compact catalogue.
    const preferred =
        requested.find((diagram) => syntax.get(diagram.id)?.status === 'VALID') ?? requested[0] ?? complete[0];
    if (preferred) {
        projection.inline_mermaid = {
            id: preferred.id,
            text: result.answer.slice(preferred.start, preferred.end),
        };
        if (!fits(projection)) projection.inline_mermaid = null;
    }
    // An omitted catalogue is explicit; all exact answer/evidence pages remain available.
    if (!fits(projection)) return invalidRange();
    return projection;
}

/** Never import another checkout or read a journal from an unconfirmed MCP worktree. */
export function assertProjectionWorkspace(workspaceRoot: string): void {
    try {
        const same = (left: string, right: string) =>
            path.relative(fs.realpathSync.native(left), fs.realpathSync.native(right)) === '';
        if (path.isAbsolute(workspaceRoot) && same(projectRoot, workspaceRoot) && same(process.cwd(), workspaceRoot)) {
            return;
        }
    } catch {
        // An unresolvable path is not a confirmed workspace.
    }
    throw new PreparationError('WORKSPACE_MISMATCH', 'Workspace do leitor diverge do projeto confirmado.');
}

export async function projectPreparedResult(
    workspaceRoot: string,
    ref: PreparedReference,
    rootAgent: string,
    unit = 'index',
    offset = 0,
) {
    assertProjectionWorkspace(workspaceRoot);
    const { result, preparation } = readPreparedResult(workspaceRoot, ref, rootAgent);
    if (!('answer' in result)) return result;
    const { format, diagram_type: diagramType } = preparation.output_requirements;
    if (typeof format !== 'string') throw new PreparationError('INVALID_PREPARATION', 'Formato não validado.');
    const normalization = 'normalization' in preparation ? preparation.normalization : null;
    const intake =
        preparation.mode === 'SOLUTION_ADVISORY' &&
        isRecord(normalization) &&
        Array.isArray(normalization.requirement_ids) &&
        Array.isArray(normalization.acceptance_ids)
            ? {
                  requirementIds: normalization.requirement_ids.filter((id): id is string => typeof id === 'string'),
                  acceptanceIds: normalization.acceptance_ids.filter((id): id is string => typeof id === 'string'),
              }
            : undefined;
    return projectConsultationResult(
        result,
        {
            format,
            mode: preparation.mode,
            ...(intake ? { intake } : {}),
            ...(typeof diagramType === 'string' || diagramType === null ? { diagram_type: diagramType } : {}),
        },
        ref,
        unit,
        offset,
    );
}
