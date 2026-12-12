import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { projectRoot } from '../src/shared/project-root.ts';
import type { ConsultationResult } from '../tools/consultation-client.ts';
import { asciiJson } from '../tools/consultation-output.ts';
import {
    assertProjectionWorkspace,
    boundedProjectionPage,
    projectConsultationResult,
    PROJECTION_MAX_BYTES,
} from '../tools/consultation-projection.ts';
import { analyzeNativeEvidence, analyzeResponse } from '../tools/consultation-validation.ts';
import type { MermaidValidator } from '../tools/consultation-validation.ts';

const ref = {
    request_id: 'prep-11111111-2222-4333-8444-555555555555',
    sha256: 'a'.repeat(64),
    source_receipt_id: 'T01-02-01',
};
const diagram = 'sequenceDiagram\n    A->>B: integração [E01]\n    B-->>A: fim [E02]\n';
const answer =
    '## Conclusão\nSustentado por E01 e E02.\n## Fluxo\n~~~mermaid\n' +
    diagram +
    '~~~\n## Evidências\n- **E01:** Arquivo de exemplo.\n- E02: Outro arquivo.\n' +
    '~~~java\nString ignored = "E99";\n~~~\n## Lacunas\nNenhuma declarada.\n';

function result(text: string, status: 'OK' | 'PARCIAL' = 'OK'): Extract<ConsultationResult, { answer: string }> {
    return {
        status,
        provider: 'browser',
        notebookId: '11111111-2222-4333-4444-555555555555',
        conversationId: null,
        answer: text,
        truncated: false,
        evidence: JSON.stringify({
            references: [{ text: '1', label: 'Fonte' }],
            browser_capture: {
                capture_version: 1,
                capture_integrity: 'NO_DETECTED_LOSS',
                response_complete: true,
            },
        }),
    };
}

const parseValid: MermaidValidator = async (codes) => codes.map(() => ({ status: 'VALID' }));

test('projection separates capture, structural references, syntax and semantic assessment', async () => {
    const stored = result(answer);
    const report = await projectConsultationResult(
        stored,
        { format: 'mermaid', diagram_type: 'sequenceDiagram' },
        ref,
        'index',
        0,
        async (codes) => {
            assert.deepEqual(codes, [diagram]);
            return [{ status: 'VALID' }];
        },
    );
    assert('validation' in report);
    assert.equal(report.status, 'OK');
    assert.equal(report.validation.integrity.capture, 'NO_DETECTED_LOSS');
    assert.equal(report.validation.mermaid.valid, 1);
    assert.equal(report.validation.evidence_labels.reference_coverage_percent, 100);
    assert.equal(report.validation.evidence_labels.coordinate_verification_percent, null);
    assert.equal(report.validation.native_citations.citation_mapping, 'NOT_CHECKED');
    assert.equal(report.validation.semantic_quality.accuracy_percent, null);
    assert.equal(report.validation.structural_status, 'NO_DETECTED_ISSUES');
    assert.equal(report.inline_mermaid?.text, '~~~mermaid\n' + diagram + '~~~\n');
    assert.equal(stored.answer, answer);
    assert(Buffer.byteLength(asciiJson(report) + '\n') <= PROJECTION_MAX_BYTES);
});

test('empty, placeholder and duplicate E labels never resolve a reference, even in Markdown', async () => {
    for (const label of ['E01:', 'E01 —   ', '- **E01:**', 'E01: `desconhecido`', 'E01: ...', 'E01: n/a']) {
        const text = 'V01\nresposta: teste\nevidencias: E01\n' + label + '\n';
        const index = await projectConsultationResult(
            result(text),
            { format: 'markdown', mode: 'GENERAL_SUPPORT' },
            ref,
        );
        assert('validation' in index);
        assert.equal(index.status, 'OK');
        assert.equal(index.validation.evidence_labels.reference_coverage_percent, 0, label);
        assert.deepEqual(index.validation.evidence_labels.empty_examples, ['E01']);
        assert.equal(index.validation.evidence_labels.dangling, 0);
        assert.equal(index.validation.mode_validation?.resolved_evidence_slots, 0);
        assert(index.validation.issues.includes('EVIDENCE_LABELS_INCONSISTENT'));
        assert.equal(index.validation.structural_status, 'PARTIAL');
    }
    const labels = analyzeResponse('Ver E01, E02 e E03.\nE01:\nE01: fonte\nE02: fonte\n').evidenceLabels;
    assert.equal(labels.resolved, 1);
    assert.equal(labels.duplicate_declarations, 1);
    assert.equal(labels.ambiguous_references, 1);
    assert.equal(labels.dangling, 1);
});

test('contradictory content can have complete structure without any semantic score', async () => {
    const text =
        'V01\nsintoma: erro\nesperado: sucesso\nhipotese: cache ativo\nteste: consultar log\nevidencias: E01\nE01: cache inativo';
    const index = await projectConsultationResult(
        result(text),
        { format: 'markdown', mode: 'INCIDENT_DIAGNOSIS' },
        ref,
    );
    assert('validation' in index);
    assert.equal(index.validation.mode_validation?.record_structure_percent, 100);
    assert.equal(index.validation.evidence_labels.reference_coverage_percent, 100);
    assert.deepEqual(index.validation.semantic_quality, { assessment: 'NOT_MEASURED', accuracy_percent: null });
});

test('ambiguous labels, unclosed fences, wrong type and rejected syntax do not imply success', async () => {
    const text =
        'Achados E01 E02 E03.\n## Evidências\nE01: one\nE01: duplicate\nE02: two\n~~~mermaid\nflowchart TD\nA-->B\n~~~\n~~~js\n';
    const report = await projectConsultationResult(
        result(text),
        { format: 'mermaid', diagram_type: 'sequenceDiagram' },
        ref,
        'index',
        0,
        async () => [{ status: 'REJECTED' }],
    );
    assert('validation' in report);
    assert.equal(report.validation.structural_status, 'PARTIAL');
    assert.equal(report.validation.evidence_labels.reference_coverage_percent, 100 / 3);
    assert.equal(report.validation.evidence_labels.ambiguous_references, 1);
    assert.equal(report.validation.evidence_labels.dangling, 1);
    assert(report.validation.issues.includes('REQUIRED_MERMAID_MISSING'));
    assert(report.validation.issues.includes('UNCLOSED_FENCE'));
    assert(report.validation.issues.includes('MERMAID_REJECTED'));
});

test('unavailable parser stays not checked and historical partial is never rewritten', async () => {
    const legacy = { ...result(answer, 'PARCIAL'), evidence: '{"browser_capture":{"format":"rendered_markdown"}}' };
    const report = await projectConsultationResult(legacy, { format: 'mermaid' }, ref, 'index', 0, async () => [
        { status: 'NOT_CHECKED', reason: 'PARSER_NOT_INSTALLED' },
    ]);
    assert('validation' in report);
    assert.equal(report.status, 'PARCIAL');
    assert.equal(report.validation.integrity.capture, 'NOT_CHECKED');
    assert.equal(report.validation.structural_status, 'NOT_CHECKED');
    assert.equal(report.validation.mermaid.not_checked, 1);
    assert.equal(report.validation.mermaid.rejected, 0);
    assert.equal(analyzeResponse('Sem referências.').evidenceLabels.reference_coverage_percent, null);
});

test('native mapping checks only real numbered entries and never treats browser markers as coordinates', () => {
    const data = { references: [{ citation_number: 1, source_id: 'id-1' }], citations: { '1': 'id-1' } };
    assert.equal(analyzeNativeEvidence(JSON.stringify(data)).citation_mapping, 'MATCHED');
    assert.equal(
        analyzeNativeEvidence(JSON.stringify({ ...data, citations: { '1': 'other' } })).citation_mapping,
        'CONFLICTING',
    );
    assert.equal(analyzeNativeEvidence(JSON.stringify({ ...data, citations: {} })).citation_mapping, 'NOT_CHECKED');
    assert.equal(analyzeNativeEvidence('not JSON').citation_mapping, 'NOT_CHECKED');
});

test('exact projection pages stay within actual ASCII budget, including Unicode and line breaks', () => {
    const text = 'x'.repeat(1000) + '🔐ç\n'.repeat(5000) + 'END';
    let offset = 0;
    let restored = '';
    for (;;) {
        const page = boundedProjectionPage(text, offset, { unit: 'answer' });
        assert(Buffer.byteLength(asciiJson(page) + '\n') <= PROJECTION_MAX_BYTES);
        assert.equal(page.start_offset, offset);
        assert.equal(page.text, text.slice(offset, page.end_offset));
        restored += page.text;
        if (page.next_offset === null) break;
        assert(page.next_offset > offset);
        offset = page.next_offset;
    }
    assert.equal(restored, text);
    assert.throws(() => boundedProjectionPage(text, 1001, {}));
    assert(boundedProjectionPage('x'.repeat(24000), 0, {}).text.length > 1024);
});

test('large Mermaid is never clipped in the index and exact unit reads do not invoke a parser again', async () => {
    const code = 'sequenceDiagram\n' + '    A->>B: chamada 🔐\n'.repeat(1000);
    const text = '~~~mermaid\n' + code + '~~~\n';
    const stored = result(text);
    const index = await projectConsultationResult(stored, { format: 'mermaid' }, ref, 'index', 0, parseValid);
    assert('inline_mermaid' in index);
    assert.equal(index.inline_mermaid, null);
    assert.equal(index.units[0]?.id, 'mermaid-1');
    let offset = 0;
    let restored = '';
    for (;;) {
        const noParser: MermaidValidator = async () => assert.fail('unit reads do not launch parser');
        const page = await projectConsultationResult(stored, { format: 'mermaid' }, ref, 'mermaid-1', offset, noParser);
        assert('text' in page);
        restored += page.text;
        if (page.next_offset === null) break;
        offset = page.next_offset;
    }
    assert.equal(restored, text);
    await assert.rejects(projectConsultationResult(stored, { format: 'mermaid' }, ref, 'mermaid-2'), /inválido/);
});

test('workspace check rejects a parent or relative directory instead of importing another project', () => {
    assert.doesNotThrow(() => assertProjectionWorkspace(projectRoot));
    assert.throws(() => assertProjectionWorkspace(path.dirname(projectRoot)), /Workspace/);
    assert.throws(() => assertProjectionWorkspace('.'), /Workspace/);
});

test('mode validation applies without Mermaid, preserves transport and exact pages, and stays within output budget', async () => {
    const text = 'V01\nresposta: contrato consultado\nevidencias: E01\nE01: fonte\n';
    const stored = result(text);
    const requirements = { format: 'markdown', mode: 'GENERAL_SUPPORT' as const };
    const index = await projectConsultationResult(stored, requirements, ref, 'index', 0, async () => {
        assert.fail('no diagram: no parser');
    });
    assert('validation' in index);
    assert.equal(index.validation.mode_validation?.mode, 'GENERAL_SUPPORT');
    assert.equal(index.validation.mode_validation?.record_structure_percent, 100);
    assert.equal(index.validation.semantic_quality.accuracy_percent, null);
    assert.equal(index.status, 'OK');
    assert(Buffer.byteLength(asciiJson(index) + '\n') <= PROJECTION_MAX_BYTES);
    const legacy = await projectConsultationResult(result('Texto livre.', 'PARCIAL'), requirements, ref);
    assert('validation' in legacy);
    assert.equal(legacy.status, 'PARCIAL');
    assert.equal(legacy.validation.mode_validation?.status, 'NOT_CHECKED');
    const missing = await projectConsultationResult(result('V01\nresposta: teste'), requirements, ref);
    assert('validation' in missing);
    assert.equal(missing.status, 'OK');
    assert.equal(missing.validation.structural_status, 'PARTIAL');
    assert(missing.validation.issues.includes('MODE_RECORDS_INCOMPLETE'));
    const page = await projectConsultationResult(stored, requirements, ref, 'answer');
    assert('text' in page);
    assert.equal(page.text, text);
    assert(!('validation' in page));
});
