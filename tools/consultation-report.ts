import path from 'node:path';
import { createHash } from 'node:crypto';
import type { ConsultationResult } from './consultation-client.ts';
import { publishLocalExclusive, readLocalBytes } from './consultation-journal.ts';
import type { PreparedReference } from './consultation-preparation.ts';
import { analyzeNativeEvidence, browserCaptureIntegrity } from './consultation-validation.ts';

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

/** Only called with the validated preparation and its bound, sanitized result. */
export function consultationReport(
    directory: string,
    ref: PreparedReference,
    rootAgent: string,
    sanitizedQuestion: string,
    result: Answer,
    attachments?: string,
    expectedHash?: string,
    investigation?: { id: string; round: number; parent_request_id: string | null },
) {
    const { capture } = analyzeNativeEvidence(result.evidence);
    const integrity = browserCaptureIntegrity(
        result.provider === 'browser' && capture?.capture_version === 1 ? capture : null,
    );
    const limited =
        result.status === 'PARCIAL' || result.truncated || result.terminationUnconfirmed || integrity === 'LIMITED';
    const markdown = [
        '# Consulta ao NotebookLM',
        '',
        limited
            ? '**Retorno com limitações.** Consulte os indicadores abaixo.'
            : '**Resposta recebida para avaliação.**',
        'A validação no código está pendente.',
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
        '- Transporte `' + result.status + '` · captura `' + integrity + '`',
        ...(result.provider === 'browser'
            ? [
                  '- A captura web preserva o conteúdo renderizado. O Markdown nativo e o vínculo das citações às fontes dependem do que o provedor disponibilizou.',
              ]
            : []),
        '- Truncamento informado pelo provedor — ' + (result.truncated ? 'sim' : 'não'),
        ...(result.terminationUnconfirmed ? ['- Término do processo sem confirmação'] : []),
        '',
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
