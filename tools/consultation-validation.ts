import { isRecord } from '../src/shared/validation.ts';
import {
    validateInvestigationMode,
    unknownField,
    type ExpectedIntake,
    type InvestigationMode,
} from './consultation-mode-validation.ts';

export interface TextUnit {
    id: string;
    start: number;
    end: number;
    kind: 'section' | 'mermaid';
    title: string;
    complete?: boolean;
    codeStart?: number;
    codeEnd?: number;
    diagramType?: string | null;
}

export type SyntaxStatus = 'VALID' | 'REJECTED' | 'NOT_CHECKED';
export interface MermaidSyntax {
    status: SyntaxStatus;
    reason?: string;
}
export type MermaidValidator = (codes: readonly string[]) => Promise<MermaidSyntax[]>;

const supportedHeading =
    /^(?:conclus[aã]o|resumo executivo|escopo|achados|evid[eê]ncias|cat[aá]logo de evid[eê]ncias|lacunas|limita[cç][oõ]es|diagrama(?: de sequ[eê]ncia)?(?: do fluxo)?|contraprovas|recomenda[cç][oõ]es)(?:\s*[:–—-].*|\s*\(.*\))?$/i;

export function diagramType(code: string): string | null {
    const first = code.split(/\r?\n/).find((line) => line.trim() && !line.trimStart().startsWith('%%'));
    const type = first?.trim().match(/^[A-Za-z][A-Za-z0-9_-]*/)?.[0];
    if (!type) return null;
    if (type === 'graph') return 'flowchart';
    const known =
        /^(?:sequenceDiagram|flowchart|classDiagram|stateDiagram(?:-v2)?|erDiagram|journey|gantt|pie|mindmap|timeline|gitGraph|requirementDiagram|quadrantChart|C4Context|C4Container|C4Component|C4Dynamic|C4Deployment|sankey-beta|xychart-beta|block-beta|packet-beta|architecture-beta|kanban)$/i;
    return known.test(type) ? type : null;
}

function sectionTitle(line: string): string | null {
    const heading = /^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading?.[1]) return heading[1];
    const plain = line
        .trim()
        .replace(/^\d+[.)]\s+/, '')
        .replace(/^\*\*|\*\*$/g, '');
    return plain.length <= 120 && supportedHeading.test(plain) ? plain : null;
}

/** Only structurally recognized Markdown labels; no assertion about actual source coverage. */
function declaration(line: string): RegExpExecArray | null {
    return /^\s*(?:[-+*•]\s+|\d+[.)]\s+)?(?:#{1,6}\s+)?(?:\*\*|__)?(E\d{2,8})\b(?=\s*(?:[:.()–—-]|\*\*|__|$))/.exec(
        line,
    );
}

function addReferences(line: string, refs: Set<string>): void {
    for (const match of line.matchAll(/\bE\d{2,8}\b/g)) refs.add(match[0]);
}

function percent(numerator: number, denominator: number): number | null {
    return denominator ? (numerator * 100) / denominator : null;
}

export function analyzeResponse(answer: string, mode?: InvestigationMode, intake?: ExpectedIntake) {
    const prose: Array<string | null> = [];
    const sections: TextUnit[] = [];
    const diagrams: TextUnit[] = [];
    const declarations = new Map<string, number>();
    const empty = new Set<string>();
    const references = new Set<string>();
    let fence: { marker: string; length: number; language: string; start: number; codeStart: number } | null = null;
    let unclosedFences = 0;
    const closeFence = (end: number, codeEnd: number, complete: boolean): void => {
        if (!fence) return;
        const code = answer.slice(fence.codeStart, codeEnd);
        const type = diagramType(code);
        if (fence.language.toLowerCase() === 'mermaid' || (fence.language === '' && type !== null)) {
            diagrams.push({
                id: 'mermaid-' + (diagrams.length + 1),
                kind: 'mermaid',
                title: type ?? 'mermaid',
                start: fence.start,
                end,
                codeStart: fence.codeStart,
                codeEnd,
                complete,
                diagramType: type,
            });
            addReferences(code, references);
        }
        if (!complete) unclosedFences++;
        fence = null;
    };
    let sectionStart = 0;
    let title = 'Introdução';
    const finishSection = (end: number): void => {
        if (end > sectionStart) {
            sections.push({
                id: 'section-' + (sections.length + 1),
                kind: 'section',
                title,
                start: sectionStart,
                end,
            });
        }
    };
    for (const match of answer.matchAll(/[^\n]*(?:\n|$)/g)) {
        const raw = match[0];
        if (!raw.length) continue;
        const start = match.index;
        const end = start + raw.length;
        const line = raw.replace(/\r?\n$/, '');
        if (fence) {
            const closing = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line)?.[1];
            if (closing && closing[0] === fence.marker && closing.length >= fence.length) {
                closeFence(end, start, true);
            }
            continue;
        }
        const opening = /^ {0,3}(`{3,}|~{3,})(?:[ \t]*([^ \t]+))?.*$/.exec(line);
        if (opening?.[1]) {
            if (mode) prose.push(null);
            fence = {
                marker: opening[1][0]!,
                length: opening[1].length,
                language: opening[2] ?? '',
                start,
                codeStart: end,
            };
            continue;
        }
        if (mode) prose.push(line);
        const heading = sectionTitle(line);
        if (heading !== null) {
            finishSection(start);
            sectionStart = start;
            title = heading;
        }
        const declared = declaration(line);
        if (declared?.[1]) {
            const id = declared[1];
            declarations.set(id, (declarations.get(id) ?? 0) + 1);
            const content = line.slice(declared[0].length);
            // V1 catalog entries carry their description on the label line.
            const description = content.replace(/[*_`]/g, '').replace(/^[\s:.()–—-]+/u, '');
            if (!/[\p{L}\p{N}]/u.test(description) || unknownField(description)) empty.add(id);
            addReferences(content, references);
        } else {
            addReferences(line, references);
        }
    }
    if (fence) closeFence(answer.length, answer.length, false);
    finishSection(answer.length);
    // Zero distinguishes an empty declaration from a missing ID. Duplicates stay ambiguous.
    for (const id of empty) if (declarations.get(id) === 1) declarations.set(id, 0);
    const resolved = [...references].filter((id) => declarations.get(id) === 1).length;
    const ambiguous = [...declarations.values()].filter((count) => count > 1).length;
    const dangling = [...references].filter((id) => !declarations.has(id));
    const ambiguousReferences = [...references].filter((id) => (declarations.get(id) ?? 0) > 1).length;
    return {
        sections,
        diagrams,
        unclosedFences,
        ...(mode ? { modeValidation: validateInvestigationMode(mode, prose, declarations, intake) } : {}),
        evidenceLabels: {
            basis: 'RECOGNIZED_E_LABELS_ONLY' as const,
            declared: declarations.size,
            duplicate_declarations: ambiguous,
            empty_declarations: empty.size,
            empty_examples: [...empty].slice(0, 8),
            referenced: references.size,
            resolved,
            dangling: dangling.length,
            ambiguous_references: ambiguousReferences,
            reference_coverage_percent: percent(resolved, references.size),
            dangling_examples: dangling.slice(0, 8),
            coordinate_verification_percent: null,
        },
    };
}

export function browserCaptureIntegrity(capture: Record<string, unknown> | null) {
    const integrity = capture?.capture_integrity;
    return integrity === 'NO_DETECTED_LOSS' || integrity === 'LIMITED' ? integrity : 'NOT_CHECKED';
}

/** A supported native map can be checked only for explicitly numbered source references. */
export function analyzeNativeEvidence(evidence: string) {
    let raw: unknown;
    try {
        raw = JSON.parse(evidence);
    } catch {
        raw = null;
    }
    const value = isRecord(raw) ? raw : {};
    const refs = Array.isArray(value.references) ? (value.references as unknown[]) : [];
    const map = isRecord(value.citations) ? value.citations : {};
    let matched = 0;
    let conflicting = 0;
    let unavailable = 0;
    for (const ref of refs) {
        if (
            !isRecord(ref) ||
            typeof ref.citation_number !== 'number' ||
            !Number.isSafeInteger(ref.citation_number) ||
            ref.citation_number < 1 ||
            typeof ref.source_id !== 'string' ||
            !ref.source_id
        ) {
            unavailable++;
            continue;
        }
        const key = String(ref.citation_number);
        if (!Object.hasOwn(map, key) || typeof map[key] !== 'string') unavailable++;
        else if (map[key] === ref.source_id) matched++;
        else conflicting++;
    }
    const capture = isRecord(value.browser_capture) ? value.browser_capture : null;
    return {
        references: refs.length,
        native_map_entries: Object.keys(map).length,
        citation_mapping: conflicting
            ? 'CONFLICTING'
            : refs.length > 0 && matched === refs.length
              ? 'MATCHED'
              : 'NOT_CHECKED',
        matched,
        conflicting,
        unavailable,
        capture,
        nlmSelection: isRecord(value.nlm_selection) ? value.nlm_selection : null,
    } as const;
}

export function diagramRequirement(requirements: { format: string; diagram_type?: string | null }) {
    const required = requirements.format.toLowerCase() === 'mermaid' || Boolean(requirements.diagram_type);
    return { required, expectedType: required ? (requirements.diagram_type ?? null) : null };
}

export function matchesDiagramType(actual: string | null | undefined, requested: string | null): boolean {
    if (requested === null) return true;
    if (!actual) return false;
    const normalize = (value: string) =>
        value
            .toLowerCase()
            .replace(/^graph$/, 'flowchart')
            .replace(/-v2$/, '');
    return normalize(actual) === normalize(requested);
}
