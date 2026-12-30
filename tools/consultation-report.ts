import path from 'node:path';
import { createHash } from 'node:crypto';
import type { ConsultationResult } from './consultation-client.ts';
import type { SourceSelection } from './consultation-selection.ts';
import { isRecord } from '../src/shared/validation.ts';
import { publishLocalExclusive, readLocalBytes } from './consultation-journal.ts';
import type { PreparedReference, preparedRequirements } from './consultation-preparation.ts';
import {
    analyzeNativeEvidence,
    analyzeResponse,
    browserCaptureIntegrity,
    diagramRequirement,
    matchesDiagramType,
} from './consultation-validation.ts';

type Answer = Extract<ConsultationResult, { answer: string }>;

function literalBlock(text: string, language = 'text') {
    let length = 3;
    for (const match of text.matchAll(/^ {0,3}`+/gm)) length = Math.max(length, match[0].length + 1);
    const fence = '`'.repeat(length);
    return [fence + language, text, fence].join('\n');
}

function evidenceBlock(evidence: string) {
    try {
        const data: unknown = JSON.parse(evidence);
        // Only reindent losslessly round-trippable native evidence. Preserve legacy text verbatim.
        if (JSON.stringify(data) === evidence) return literalBlock(JSON.stringify(data, null, 2), 'json');
    } catch {
        // Older journals may contain plain text.
    }
    return literalBlock(evidence);
}

type Requirements = ReturnType<typeof preparedRequirements>;

/** Only mechanical observations. No external parser, model or repository access during replay. */
function reviewIndicators(
    answer: string,
    requirements: Requirements,
    followUp: boolean,
    integrity: ReturnType<typeof browserCaptureIntegrity>,
    limited: boolean,
    conflicts: number,
) {
    const {
        evidenceLabels: labels,
        modeValidation: mode,
        diagrams,
        unclosedFences,
    } = analyzeResponse(answer, requirements.mode, requirements.intake);
    const capture = limited ? 'Limitada' : integrity === 'NO_DETECTED_LOSS' ? 'Sem perda detectada' : 'Não verificada';
    const structure = mode?.records
        ? `${mode.known_fields}/${mode.required_fields} campos obrigatórios preenchidos · ${mode.complete_records}/${mode.records} registros completos`
        : followUp
          ? 'Complemento em texto livre · estrutura não verificada'
          : 'Não verificada · sem registros V1 reconhecidos';
    // Never round a partial ratio up to 100%.
    const trace =
        labels.reference_coverage_percent === null
            ? 'Sem referências E reconhecidas para medir'
            : `${String(Math.floor((labels.resolved * 1000) / labels.referenced) / 10).replace('.', ',')}% · ${labels.resolved}/${labels.referenced} referências E resolvidas`;
    const gaps: string[] = [];
    if (labels.dangling)
        gaps.push(`Referências sem declaração (${labels.dangling}) — ${labels.dangling_examples.join(', ')}.`);
    if (labels.empty_declarations)
        gaps.push(
            `Declarações sem descrição reconhecida (${labels.empty_declarations}) — ${labels.empty_examples.join(', ')}.`,
        );
    if (labels.duplicate_declarations)
        gaps.push(`Identificadores E com declaração duplicada — ${labels.duplicate_declarations}.`);
    if (conflicts) gaps.push(`Conflitos no mapeamento de citações nativas — ${conflicts}.`);
    if (mode?.records && mode.intake_coverage?.missing)
        gaps.push(`Requisitos ou aceites sem menção nos registros — ${mode.intake_coverage.missing}.`);
    if (mode?.issues.length) {
        const first = mode.issues[0]!;
        gaps.push(
            `Inconsistências nos registros — ${mode.issues.length + mode.omitted_issues}. Primeira ocorrência em ${first.record_id}${first.field ? ' · ' + first.field : ''} (\`${first.code}\`).`,
        );
    }
    if (unclosedFences) gaps.push('Há um bloco de código sem fechamento.');
    const { required, expectedType } = diagramRequirement(requirements);
    if (required && !diagrams.some((d) => d.complete && matchesDiagramType(d.diagramType, expectedType)))
        gaps.push('Diagrama Mermaid obrigatório ausente, incompleto ou de outro tipo.');
    return [
        '## Avaliação automática da resposta',
        '',
        '| Indicador | Resultado |',
        '| --- | --- |',
        `| Integridade da captura | ${capture} |`,
        `| Estrutura | ${structure} |`,
        `| Rastreabilidade | ${trace} |`,
        '| Validação no código | Pendente |',
        '',
        ...gaps.map((gap) => '- ' + gap),
        ...(gaps.length ? [''] : []),
        '> Os indicadores medem o formato e as referências desta rodada. A exatidão das conclusões permanece sem avaliação.',
        '',
        'Você pode pedir esclarecimentos ao NotebookLM, solicitar validação no código ou encerrar a investigação.',
        '',
    ];
}

/** Only called with the validated preparation and its bound, sanitized result. */
function selectionReport(
    selection: SourceSelection,
    capture: Record<string, unknown> | null,
    expectedTemporary: number,
    nlm?: Record<string, unknown> | null,
) {
    const { summary, picked } = selection;
    function groupLabel(group: SourceSelection['picked'][number]) {
        const count = group.ids.length;
        const title = '#' + (selection.catalog.groups.indexOf(group) + 1) + ' ' + group.title + ' (' + count + ')';
        if (!selection.previous) return title;
        const kept = group.ids.filter((id) => selection.previous?.has(id)).length;
        return title + ' — ' + (kept === count ? 'mantida' : kept === 0 ? 'adicionada' : 'parcialmente alterada');
    }
    const proof = nlm === undefined ? (isRecord(capture?.source_selection) ? capture.source_selection : null) : nlm;
    const verified =
        proof?.verified === true &&
        proof.selected_sha256 === summary.selected_sha256 &&
        proof.temporary_count === expectedTemporary &&
        (nlm === undefined ? capture : nlm)?.selected_source_count === summary.selected + expectedTemporary;
    const restoration =
        proof?.restoration === 'RESTORED'
            ? 'restaurada'
            : proof?.restoration === 'UNCHANGED'
              ? 'inalterada'
              : 'conferência manual necessária';
    const ms = (value: unknown) =>
        typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value + ' ms' : 'sem medição';
    const lines = [
        '## Fontes da investigação',
        '',
        '- Fontes permanentes selecionadas — ' +
            summary.selected +
            ' de ' +
            summary.available +
            ' · ' +
            picked.length +
            ' grupo(s)',
        '- Fontes temporárias obrigatórias — ' + expectedTemporary,
        ...(summary.changes
            ? [
                  '- Desde a rodada anterior — ' +
                      summary.changes.retained +
                      ' mantidas, ' +
                      summary.changes.added +
                      ' adicionadas, ' +
                      summary.changes.removed +
                      ' removidas',
              ]
            : []),
        '- Decisão — `' +
            summary.method +
            '` · seleção por ID antes do envio — **' +
            (verified ? 'verificada' : 'sem comprovação') +
            '**',
        ...(nlm !== undefined
            ? ['- A conferência cobre os IDs passados ao nlm. O serviço não confirma o uso de cada fonte.']
            : [
                  '- Seleção anterior no navegador — ' + restoration,
                  '- Preparação no navegador — ' +
                      ms(capture?.preparation_ms) +
                      ' · envio até captura — ' +
                      ms(capture?.response_ms) +
                      ' · total até captura — ' +
                      ms(capture?.total_ms),
              ]),
        '',
        literalBlock(['Notebook — ' + summary.notebook_title, ...picked.map(groupLabel)].join('\n')),
        '',
        'A seleção delimita o contexto disponível. As citações indicam quais evidências a resposta apontou.',
        ...(summary.selected < summary.available ? ['Dependências fora desse recorte podem exigir nova rodada.'] : []),
        '',
    ];
    return {
        lines,
        receipt: {
            ...summary,
            verified,
            temporary_count: expectedTemporary,
            restoration:
                nlm !== undefined
                    ? 'NOT_APPLICABLE'
                    : proof?.restoration === 'RESTORED' || proof?.restoration === 'UNCHANGED'
                      ? proof.restoration
                      : 'CHECK_REQUIRED',
        },
    };
}

export function consultationReport(
    directory: string,
    ref: PreparedReference,
    rootAgent: string,
    sanitizedQuestion: string,
    result: Answer,
    attachments?: string,
    expectedHash?: string,
    investigation?: { id: string; round: number; parent_request_id: string | null },
    requirements?: Requirements,
    selection?: SourceSelection,
    temporaryCount = 0,
) {
    const { capture, conflicting, nlmSelection } = analyzeNativeEvidence(result.evidence);
    const sources = selection
        ? selectionReport(
              selection,
              result.provider === 'browser' ? capture : null,
              temporaryCount,
              result.provider === 'nlm' ? nlmSelection : undefined,
          )
        : undefined;
    const integrity = browserCaptureIntegrity(
        result.provider === 'browser' && capture?.capture_version === 1 ? capture : null,
    );
    const limited =
        result.status === 'PARCIAL' ||
        result.truncated ||
        result.terminationUnconfirmed ||
        integrity === 'LIMITED' ||
        sources?.receipt.verified === false;
    const markdown = [
        '# Consulta ao NotebookLM',
        '',
        limited
            ? '**Retorno com limitações.** Consulte os indicadores abaixo.'
            : '**Resposta recebida para avaliação.**',
        ...(requirements ? [] : ['A validação no código está pendente.']),
        '',
        '- Consulta `' + ref.request_id + '`',
        // Preserve the bytes of reports produced before linked rounds existed.
        ...(investigation?.parent_request_id
            ? [
                  '- Investigação `' + investigation.id + '` · rodada ' + investigation.round,
                  '- Consulta anterior `' + investigation.parent_request_id + '`',
              ]
            : []),
        '- Origem `' + rootAgent + '` · recibo `' + ref.source_receipt_id + '`',
        '- Notebook `' + result.notebookId + '`',
        result.provider === 'nlm'
            ? '- Transporte `nlm` · ' + result.status
            : '- Transporte `' + result.status + '` · captura `' + integrity + '`',
        ...(capture?.request_attribution === 'OPERATOR_CONFIRMED'
            ? [
                  '- Histórico recuperado sem reenvio. O operador reconheceu o par. O provedor não confirmou o vínculo com a tentativa nem a seleção original de fontes.',
              ]
            : []),
        ...(result.provider === 'browser'
            ? [
                  '- A captura web preserva o conteúdo renderizado. O Markdown nativo e o vínculo das citações às fontes dependem do que o provedor disponibilizou.',
              ]
            : []),
        result.provider === 'nlm' && !result.truncated
            ? '- A CLI não informa se o serviço truncou a resposta.'
            : '- Truncamento informado pelo provedor — ' + (result.truncated ? 'sim' : 'não'),
        ...(result.terminationUnconfirmed ? ['- Término do processo sem confirmação'] : []),
        '',
        ...(requirements
            ? reviewIndicators(
                  result.answer,
                  requirements,
                  Boolean(investigation?.parent_request_id),
                  integrity,
                  limited,
                  conflicting,
              )
            : []),
        ...(sources?.lines ?? []),
        ...(attachments ? [attachments, ''] : []),
        '## Pergunta submetida (sanitizada)',
        '',
        literalBlock(sanitizedQuestion),
        '',
        '## Resposta do NotebookLM',
        '',
        result.answer,
        '',
        '## Evidências nativas (sanitizadas)',
        '',
        evidenceBlock(result.evidence),
        '',
    ].join('\n');
    const bytes = Buffer.from(markdown, 'utf8');
    const filename = ref.request_id + '.md';
    const file = path.join(directory, filename);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    // Checking a checkpoint is strictly read-only, including when the report is missing.
    if (expectedHash !== undefined && expectedHash !== sha256) throw new Error('Hash do relatório divergente.');
    if (
        (expectedHash !== undefined || !publishLocalExclusive(file, bytes)) &&
        !readLocalBytes(file, bytes.length).equals(bytes)
    ) {
        throw new Error('Relatório existente divergente.');
    }
    return {
        status: 'AWAITING_USER_DECISION',
        ...(sources ? { source_selection: sources.receipt } : {}),
        released_stages: [],
        investigation: {
            id: investigation?.id ?? ref.request_id,
            round: investigation?.round ?? 1,
            parent_request_id: investigation?.parent_request_id ?? null,
        },
        checkpoint: [ref.request_id, ref.source_receipt_id, ref.sha256, sha256].join(':'),
        return_to: rootAgent,
        request_id: ref.request_id,
        report: {
            format: 'markdown',
            path: '.pipeline-runtime/consultations/reports/' + filename,
            sha256,
            bytes: bytes.length,
            self_contained: true,
            capture_integrity: integrity,
            truncated: result.truncated,
        },
    } as const;
}
