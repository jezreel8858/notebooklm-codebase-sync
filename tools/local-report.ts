import type { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { citation, usage, type Attempt, type Context } from '../src/application/local/retrieval.ts';
import { sha256 } from '../src/shared/identity.ts';
import { isRecord } from '../src/shared/validation.ts';
import { runtimeDirectory } from './consultation-paths.ts';
import { publishLocalExclusive, readLocalBytes } from './consultation-journal.ts';
import { diagramType, matchesDiagramType } from './consultation-validation.ts';
import { activeRoot } from './agent-communication.ts';
import { localRequest, sanitized } from './local-contract.ts';
import { canonical, ensure, hash, keys, object, text } from './workflow-packet.ts';
import type { Fields } from './workflow-history.ts';
import type { LocalProject } from '../src/application/local/catalog.ts';

export type Preparation = {
    ref: { request_id: string; sha256: string; source_receipt_id: string };
    body: {
        lineage: string;
        parent_request_id: string | null;
        workflow_id: string;
        handoff_id: string;
        provider: string;
        catalog_id: string;
        projects: LocalProject[];
        environment: string;
        scope: string;
        mode: string;
        question: string;
        requirements: string[];
        selection_gaps?: string[];
        local_method?: boolean;
        diagram_required: boolean;
        output: Fields;
        external_facts: Fields[];
    };
};
export function readPreparation(db: DatabaseSync, workflow: string): Preparation {
    const row = db.prepare('SELECT * FROM local_preparations WHERE workflow_id=?').get(workflow);
    ensure(row && localRequest.test(String(row.request_id)), 'LOCAL_PREPARATION');
    const body = object(row.body) as Preparation['body'];
    ensure(
        hash(body) === row.digest &&
            body.workflow_id === workflow &&
            body.provider === 'local' &&
            body.handoff_id === row.handoff_id &&
            body.lineage === row.lineage,
        'LOCAL_PREPARATION_INTEGRITY',
    );
    return {
        body,
        ref: { request_id: String(row.request_id), sha256: String(row.digest), source_receipt_id: body.handoff_id },
    };
}

const sections = {
    findings: 'Achados',
    relationships: 'Relações',
    hypotheses: 'Hipóteses',
    impacts: 'Impactos',
    business_rules: 'Regras de negócio',
    data_lineage: 'Linhagem de dados',
    alternatives: 'Alternativas',
    validation: 'Validação',
    recommended_actions: 'Ações recomendadas',
};
type Claim = { text: string; support: string; refs: string[]; source?: string; target?: string };
function strings(value: unknown): value is string[] {
    return Array.isArray(value) && value.every(text);
}

const selectionMessages = {
    expansion_restricted: 'A expansão encontrou uma dependência fora do recorte autorizado.',
    expansion_limit: 'A expansão atingiu o limite de projetos.',
    relation_unavailable: 'Uma relação depende de material indisponível.',
    relation_unresolved: 'Uma relação não pôde ser resolvida.',
    relation_ambiguous: 'Uma relação tem mais de um destino possível.',
    relation_unsupported: 'O analisador não oferece suporte a uma relação.',
};
const gapMessages: Record<string, string> = {
    ...selectionMessages,
    partial_catalog: 'O catálogo não inclui todos os projetos.',
    LOCAL_SELECTION_LEGACY: 'O registro histórico não comprova a escolha original.',
    lexical_scan_limit: 'A busca lexical atingiu o limite de trechos examinados.',
    search_page_limit: 'A busca excedeu o limite de páginas disponíveis.',
    LOCAL_TIME_BUDGET: 'O limite de tempo ativo interrompeu a recuperação local.',
    LOCAL_SEARCH_BUDGET: 'O limite de buscas interrompeu a recuperação local.',
    LOCAL_EXPANSION_BUDGET: 'O limite de expansões interrompeu a recuperação local.',
    LOCAL_READ_BUDGET: 'O limite de leituras ou bytes interrompeu a recuperação local.',
};

// Only a NULL choice on an authorized selection is legacy. Never amend a sealed preparation.
export function effectiveSelectionGaps(choice: Fields | null | undefined, recorded?: string[]) {
    ensure(choice !== undefined, 'LOCAL_SELECTION');
    const original = choice === null ? ['LOCAL_SELECTION_LEGACY'] : choice.gaps;
    ensure(
        strings(original) && (choice === null || original.every((code) => Object.hasOwn(selectionMessages, code))),
        'LOCAL_SELECTION',
    );
    const gaps = [...new Set(original)].sort();
    if (recorded !== undefined)
        ensure(strings(recorded) && isDeepStrictEqual([...new Set(recorded)].sort(), gaps), 'LOCAL_SELECTION');
    return gaps;
}

type ReportContext = Context & { choice: Fields | null };

/** Freeze the attempt's observed gaps, never infer them from the later lineage balance. */
function mechanicalCoverage(db: DatabaseSync, ctx: ReportContext, prep: Preparation, value: Fields) {
    const { workflow_id, handoff_id, request_id, lineage } = ctx.attempt;
    const identity = [workflow_id, handoff_id, request_id, lineage];
    const interruptions = db
        .prepare(
            `SELECT operation,reason FROM local_interruptions
        WHERE workflow_id=? AND handoff_id=? AND request_id=? AND lineage=?
        ORDER BY operation,reason`,
        )
        .all(...identity);
    const selection = effectiveSelectionGaps(ctx.choice, prep.body.selection_gaps);
    const gaps = new Set(selection);
    if (ctx.catalog.partial) gaps.add('partial_catalog');
    for (const { reason, operation } of interruptions) {
        ensure(['search', 'expand', 'read'].includes(String(operation)), 'LOCAL_EVIDENCE_INTEGRITY');
        gaps.add(String(reason));
    }
    for (const row of db
        .prepare(
            `SELECT metadata FROM local_operations
        WHERE workflow_id=? AND handoff_id=? AND request_id=? AND lineage=? AND operation IN ('search','expand')`,
        )
        .all(...identity)) {
        const flags = object(row.metadata).gaps ?? [];
        ensure(strings(flags), 'LOCAL_EVIDENCE_INTEGRITY');
        for (const flag of flags) gaps.add(flag);
    }
    const codes = [...gaps].sort();
    ensure(
        codes.every((code) => Object.hasOwn(gapMessages, code)),
        'LOCAL_EVIDENCE_INTEGRITY',
    );
    const justification = value.scope_justification;
    if (justification !== undefined)
        ensure(
            text(justification) &&
                justification.length <= 1000 &&
                prep.body.local_method === true &&
                selection.includes('expansion_restricted') &&
                !value.abstention &&
                !value.diagram &&
                !['relationships', 'impacts', 'data_lineage'].some((key) => value[key] !== undefined),
            'LOCAL_SCOPE_JUSTIFICATION',
            {
                field: 'result.scope_justification',
                owner: 'artifact-consultant',
                expected:
                    'Até 1000 caracteres só para expansion_restricted periférica em método local elegível, sem abstenção, diagrama, relationships, impacts ou data_lineage.',
                next_step:
                    'Fora da exceção omita o campo e explique as lacunas em limitations. Preserve PARCIAL e a mesma tentativa.',
            },
        );
    return {
        catalog_partial: ctx.catalog.partial,
        unavailable: ctx.catalog.unavailable.length,
        selection_known: !selection.includes('LOCAL_SELECTION_LEGACY'),
        partial: codes.some((code) => code !== 'expansion_restricted' || !justification),
        gaps: codes,
        budget_exhausted: interruptions.length > 0,
        interruptions,
    };
}

function validate(
    db: DatabaseSync,
    ctx: ReportContext,
    prep: Preparation,
    value: unknown,
    sanitize: (s: string) => string,
) {
    ensure(isRecord(value), 'LOCAL_RESULT');
    keys(value, [
        'status',
        'conclusion',
        'evidence',
        'limitations',
        'flow',
        'diagram',
        'diagram_unavailable',
        'scope_justification',
        'abstention',
        ...Object.keys(sections),
    ]);
    const { status, evidence, limitations, flow, diagram, diagram_unavailable, abstention } = value;
    const encoded = canonical(value);
    ensure(Buffer.byteLength(encoded) < 36000 && sanitized(value, sanitize), 'LOCAL_SENSITIVE');
    ensure(
        (status === 'OK' || status === 'PARCIAL') &&
            strings(limitations) &&
            Array.isArray(value.findings) &&
            strings(evidence) &&
            new Set(evidence).size === evidence.length,
        'LOCAL_RESULT',
    );
    const coverage = mechanicalCoverage(db, ctx, prep, value);
    ensure(status !== 'OK' || !coverage.partial, 'LOCAL_INCOMPLETE_COVERAGE');
    ensure(status !== 'PARCIAL' || limitations.length, 'LOCAL_LIMITATIONS');
    if (abstention !== undefined) {
        ensure(
            abstention === true &&
                status === 'PARCIAL' &&
                value.conclusion === undefined &&
                flow === undefined &&
                diagram === undefined &&
                evidence.length === 0 &&
                value.findings.length === 0,
            'LOCAL_ABSTENTION',
        );
        // A prior question in the same lineage must not justify abstaining on this attempt.
        const { workflow_id, handoff_id, request_id } = ctx.attempt;
        ensure(
            db
                .prepare(
                    "SELECT 1 FROM local_operations WHERE workflow_id=? AND handoff_id=? AND request_id=? AND operation IN ('search','expand')",
                )
                .get(workflow_id, handoff_id, request_id),
            'LOCAL_SEARCH_REQUIRED',
        );
    } else ensure(value.findings.length && evidence.length, 'LOCAL_RESULT');
    const conclusion = abstention
        ? 'Abstenção por falta de evidências suficientes para concluir no escopo consultado.'
        : value.conclusion;
    ensure(text(conclusion), 'LOCAL_RESULT');
    const requested = prep.body.output.diagram_type;
    const missingDiagram = prep.body.diagram_required && diagram === undefined;
    ensure(
        missingDiagram ? status === 'PARCIAL' && text(diagram_unavailable) : diagram_unavailable === undefined,
        'LOCAL_DIAGRAM',
    );
    if (diagram !== undefined)
        ensure(
            text(diagram) &&
                diagramType(diagram) &&
                matchesDiagramType(diagramType(diagram), text(requested) ? requested : null) &&
                diagram.trim().includes('\n') &&
                !/\x60\x60\x60|%%\{|\b(?:href|click|javascript|https?):?\s|<\/?[a-z]/i.test(diagram),
            'LOCAL_DIAGRAM',
        );
    if (flow !== undefined) ensure(text(flow), 'LOCAL_FLOW');
    const verified = evidence.map((ref) => citation(db, ctx, ref));
    // Inline aliases may only repeat citations that the structured statement actually owns.
    const aliases = (value: string, refs: string[]) => {
        for (const match of value.matchAll(/\[E(\d+)\]/gi)) {
            const index = Number(match[1]) - 1;
            ensure(index >= 0 && index < evidence.length && refs.includes(evidence[index]!), 'LOCAL_CITATION');
        }
    };
    aliases(conclusion, evidence);
    if (text(value.scope_justification)) aliases(value.scope_justification, evidence);
    const gaps = missingDiagram
        ? [...limitations, 'Diagrama solicitado indisponível. ' + String(diagram_unavailable)]
        : limitations;
    for (const limitation of gaps) aliases(limitation, evidence);
    if (text(flow)) aliases(flow, evidence);
    if (text(diagram)) aliases(diagram, evidence);
    const used = new Set<string>();
    const claims: Record<string, Claim[]> = {};
    for (const field of Object.keys(sections)) {
        const entries = value[field];
        if (entries === undefined) continue;
        ensure(Array.isArray(entries), 'LOCAL_CLAIM');
        for (const entry of entries) {
            ensure(isRecord(entry), 'LOCAL_CLAIM');
            keys(entry, ['text', 'support', 'refs', ...(field === 'relationships' ? ['source', 'target'] : [])]);
            const { refs, source, target } = entry;
            ensure(
                text(entry.text) &&
                    typeof entry.support === 'string' &&
                    ['supported', 'inference', 'hypothesis'].includes(String(entry.support)) &&
                    strings(refs) &&
                    refs.length &&
                    new Set(refs).size === refs.length &&
                    refs.every((ref) => evidence.includes(ref)),
                'LOCAL_CLAIM',
            );
            aliases(entry.text, refs);
            for (const ref of refs) used.add(ref);
            if (field === 'relationships') {
                const proof = verified.filter((v) => refs.includes(v.evidence_ref));
                const relation = ctx.catalog.relations.find(
                    (r) =>
                        r.source === source &&
                        r.targets.some((t) => t === target) &&
                        r.resolution === 'resolved' &&
                        [source, target].every((project) =>
                            proof.some(
                                (v) =>
                                    v.project === project &&
                                    r.evidence.some(
                                        (e) =>
                                            e.project === v.project &&
                                            e.path === v.path &&
                                            e.first <= v.last &&
                                            e.last >= v.first,
                                    ),
                            ),
                        ),
                );
                ensure(relation, 'LOCAL_RELATION', {
                    field: 'result.relationships',
                    owner: 'artifact-consultant',
                    expected:
                        'Integração resolved do catálogo com IDs de projetos em source e target e refs desta tentativa cobrindo ambas as pontas.',
                    next_step:
                        'Confira os IDs e as referências. Para chamadas internas use flow e findings. Registre lacunas em limitations.',
                });
            }
        }
        claims[field] = entries as Claim[];
    }
    ensure(used.size === evidence.length, 'LOCAL_UNUSED_REFERENCE');
    ensure(status !== 'OK' || claims.findings!.some((c) => c.support !== 'hypothesis'), 'LOCAL_LIMITATIONS');
    const mechanical = coverage.gaps.map((code) => code + ' · ' + gapMessages[code]);
    return {
        status,
        conclusion,
        limitations: [...new Set([...gaps, ...mechanical])],
        claims,
        verified,
        flow,
        diagram,
        abstention,
        coverage,
        justification: value.scope_justification,
    };
}

function render(
    ctx: Context,
    prep: Preparation,
    analysis: ReturnType<typeof validate>,
    metrics: ReturnType<typeof usage>,
) {
    const { ref, body } = prep;
    const { status, conclusion, limitations, claims, verified, flow, diagram } = analysis;
    const lines = [
        '# Parecer técnico local',
        '',
        'Provedor local · MAI Code 2 solicitado · execução do modelo não observada',
        '',
        'Resultado ' + status,
        '',
        '## Pergunta',
        body.question,
        ...body.requirements.map((r) => '- ' + r),
        '',
        '## Escopo e cobertura',
        'Investigação ' + ctx.attempt.workflow_id + ' · tentativa ' + ctx.attempt.handoff_id,
        'Preparo ' + ref.request_id + ' · SHA-256 ' + ref.sha256,
        'Ambiente ' + ctx.catalog.environment + ' · escopo ' + body.scope,
        'Catálogo ' +
            ctx.catalog.id +
            ' · ' +
            (analysis.coverage.catalog_partial ? 'parcial' : 'completo') +
            ' · modo ' +
            body.mode,
        'Cobertura da investigação · ' +
            (analysis.coverage.partial
                ? 'incompleta'
                : analysis.coverage.selection_known
                  ? 'sem impedimento material registrado'
                  : 'seleção histórica não comprovada'),
        ...(analysis.coverage.gaps.length ? ['Lacunas registradas · ' + analysis.coverage.gaps.join(', ')] : []),
        ...(analysis.justification
            ? ['Justificativa do consultor para o recorte local · ' + String(analysis.justification)]
            : []),
        ...ctx.projects.map(
            (p) =>
                '- ' +
                p.name +
                ' · ' +
                p.repo +
                ' · ' +
                p.branch +
                ' · ' +
                (p.commit ?? 'commit não comprovado') +
                ' · snapshot ' +
                p.snapshot +
                ' · geração ' +
                p.generation +
                ' · manifesto ' +
                p.manifest +
                ' · ' +
                p.packaging +
                ' · arquivos incluídos ' +
                p.coverage.code.included +
                ' · excluídos ' +
                p.coverage.code.not_exported +
                ' · ' +
                p.limitations.join(', '),
        ),
        '',
        '## Conclusão',
        conclusion,
    ];
    if (body.external_facts.length)
        lines.push(
            '',
            '## Fatos externos informados',
            ...body.external_facts.map((f) => '- ' + String(f.origin) + ' — ' + String(f.text)),
        );
    for (const [field, label] of Object.entries(sections)) {
        if (!claims[field]?.length) continue;
        lines.push(
            '',
            '## ' + label,
            ...claims[field].map(
                (c) =>
                    '- ' +
                    c.support +
                    ' · ' +
                    c.text +
                    ' ' +
                    c.refs
                        .map((r) => '[E' + String(verified.findIndex((v) => v.evidence_ref === r) + 1) + ']')
                        .join(' '),
            ),
        );
    }
    if (text(flow)) lines.push('', '## Fluxo', flow);
    if (text(diagram)) lines.push('', '## Diagrama', '```mermaid', diagram, '```');
    lines.push(
        '',
        '## Evidências',
        ...(analysis.abstention ? ['Nenhuma evidência citada. A busca não comprova ausência no sistema.'] : []),
        ...verified.map(
            (v, i) =>
                '- [E' +
                String(i + 1) +
                '] ' +
                v.kind +
                ' · ' +
                v.repository +
                ' · ' +
                v.path +
                (v.first ? ' L' + v.first + '–' + v.last : '') +
                (v.start_offset !== undefined ? ' · UTF-16 ' + v.start_offset + '–' + v.end_offset : '') +
                ' · ' +
                v.artifact +
                ' · ' +
                v.evidence_ref +
                ' · SHA-256 ' +
                v.digest,
        ),
        '',
        '## Limitações',
        ...limitations.map((l) => '- ' + l),
        'Validação estrutural de referências entregues. A suficiência e a interpretação dependem da avaliação humana.',
        'Consumo acumulado de ' +
            metrics.searches +
            ' buscas, ' +
            metrics.reads +
            ' leituras, ' +
            metrics.expansions +
            ' expansões e ' +
            metrics.bytes +
            ' bytes.',
        '',
    );
    return lines.join('\n');
}
function reportReference(request: string, bytes: number, digest: string) {
    return {
        format: 'markdown',
        self_contained: true,
        path: '.pipeline-runtime/local-reports/' + request + '.md',
        bytes,
        sha256: digest,
    };
}
function reportFile(root: string, request: string, create: boolean) {
    ensure(localRequest.test(request), 'LOCAL_REQUEST');
    return path.join(runtimeDirectory(root, ['.pipeline-runtime', 'local-reports'], create), request + '.md');
}
function verifiedBytes(file: string, bytes: number, digest: string) {
    ensure(fs.lstatSync(file).nlink === 1 && bytes > 0 && bytes <= 98304, 'LOCAL_REPORT_INTEGRITY');
    const content = readLocalBytes(file, bytes);
    ensure(content.length === bytes && sha256(content) === digest, 'LOCAL_REPORT_INTEGRITY');
    return content.toString();
}
export function recoverReport(root: string, db: DatabaseSync, a: Attempt) {
    const row = db
        .prepare('SELECT * FROM local_reports WHERE workflow_id=? AND handoff_id=? AND request_id=?')
        .get(a.workflow_id, a.handoff_id, a.request_id);
    ensure(row, 'LOCAL_REPORT_REQUIRED');
    const result = object(row.result);
    const report = result.report_ref;
    const review = result.review;
    ensure(
        row.digest === hash(result) &&
            result.provider === 'local' &&
            result.request_id === a.request_id &&
            isRecord(report) &&
            typeof report.sha256 === 'string' &&
            isDeepStrictEqual(report, reportReference(a.request_id, Number(report.bytes), report.sha256)) &&
            isRecord(review) &&
            review.provider === 'local' &&
            review.status === 'AWAITING_USER_DECISION' &&
            review.workflow_id === a.workflow_id &&
            review.handoff_id === a.handoff_id &&
            review.request_id === a.request_id &&
            isDeepStrictEqual(review.report, report) &&
            row.checkpoint === review.checkpoint,
        'LOCAL_REPORT_INTEGRITY',
    );
    return {
        result,
        report: reportReference(a.request_id, Number(report.bytes), report.sha256),
        checkpoint: row.checkpoint,
        markdown: verifiedBytes(reportFile(root, a.request_id, false), Number(report.bytes), report.sha256),
    };
}

export function finalizeReport(
    root: string,
    db: DatabaseSync,
    ctx: ReportContext,
    prep: Preparation,
    input: unknown,
    sanitize: (s: string) => string,
) {
    const a = ctx.attempt;
    ensure(isRecord(input), 'LOCAL_RESULT');
    const prior = db.prepare('SELECT input_hash FROM local_reports WHERE workflow_id=?').get(a.workflow_id);
    if (prior) {
        ensure(hash(input) === prior.input_hash, 'LOCAL_REPORT_CONFLICT');
        return recoverReport(root, db, a).result;
    }
    const answer = validate(db, ctx, prep, input, sanitize);
    const metrics = usage(db, a.lineage);
    const markdown = render(ctx, prep, answer, metrics);
    ensure(
        sanitized(markdown, sanitize) && !/(?:!\[|<\/?(?:script|iframe|img|object|embed|svg)\b)/i.test(markdown),
        'LOCAL_SENSITIVE',
    );
    const bytes = Buffer.byteLength(markdown);
    ensure(bytes <= 98304, 'LOCAL_REPORT_LIMIT');
    const digest = sha256(markdown);
    const file = reportFile(root, a.request_id, true);
    const report = reportReference(a.request_id, bytes, digest);
    const checkpoint = [a.request_id, prep.ref.source_receipt_id, prep.ref.sha256, digest].join(':');
    const review = {
        status: 'AWAITING_USER_DECISION',
        request_id: a.request_id,
        return_to: activeRoot,
        released_stages: [],
        checkpoint,
        report,
        provider: 'local',
        workflow_id: a.workflow_id,
        handoff_id: a.handoff_id,
    };
    const result = {
        ...input,
        conclusion: answer.conclusion,
        limitations: answer.limitations,
        provider: 'local',
        configured_model: 'MAI Code 2',
        observed_model: null,
        request_id: a.request_id,
        prepared_ref: prep.ref,
        mode: prep.body.mode,
        scope: {
            catalog_id: ctx.catalog.id,
            scope: ctx.catalog.scope,
            environment: ctx.catalog.environment,
            projects: ctx.projects,
        },
        coverage: answer.coverage,
        evidence: answer.verified,
        verification: {
            references: answer.abstention ? 'NOT_APPLICABLE' : 'verified',
            semantics: 'NOT_CHECKED',
            metrics,
        },
        review,
        report_ref: report,
    };
    const encoded = canonical(result);
    ensure(Buffer.byteLength(encoded) < 72000, 'LOCAL_REPORT_LIMIT');
    if (!publishLocalExclusive(file, markdown))
        ensure(verifiedBytes(file, bytes, digest) === markdown, 'LOCAL_REPORT_CONFLICT');
    db.prepare('INSERT INTO local_reports VALUES (?,?,?,?,?,?,?)').run(
        a.workflow_id,
        a.handoff_id,
        a.request_id,
        encoded,
        hash(result),
        hash(input),
        checkpoint,
    );
    return result;
}
