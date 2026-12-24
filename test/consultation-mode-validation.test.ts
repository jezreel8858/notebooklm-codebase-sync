import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { projectRoot } from '../src/shared/project-root.ts';
import { isInvestigationMode, modeContracts } from '../tools/consultation-mode-validation.ts';
import type { InvestigationMode } from '../tools/consultation-mode-validation.ts';
import { analyzeResponse } from '../tools/consultation-validation.ts';

const fixtures: Record<InvestigationMode, string> = {
    INCIDENT_DIAGNOSIS:
        'sintoma: timeout\nesperado: resposta 200\nhipotese: pool esgotado\nteste: medir conexoes\nevidencias: E01',
    FLOW_TRACING: 'trilha: principal\npasso: 1\norigem: UI\nacao: autenticar\ndestino: API\nevidencias: E01',
    IMPACT_ANALYSIS:
        'alteracao: DTO\nalvo: API\ndependencia: cliente HTTP\ndirecao: direto\nefeito: contrato\nevidencias: E01',
    BUSINESS_RULES:
        'condicao: saldo positivo\nresultado: aprovar\nexcecoes: nenhuma identificada\norigem_regra: implementada\nevidencias: E01',
    DATA_LINEAGE:
        'trilha: principal\npasso: 1\ncampo: id\norigem: DTO\ntransformacao: identidade\ndestino: entidade\nevidencias: E01',
    INTEGRATION_ANALYSIS:
        'origem: UI\ndestino: API\nprotocolo: HTTP\ncontrato: JSON\nresolucao: resolved\nexecucao: not_demonstrated\n' +
        'evidencias_origem: E01\nevidencias_destino: E02\nmetodo: POST\nrota: /login',
    ARCHITECTURE_ANALYSIS:
        'componente: API\nresponsabilidade: autenticar\nfronteira: HTTP\ndependencias: DB\nnatureza: implementada\nevidencias: E01',
    CODE_LOCATION:
        'repositorio: svc\nrevisao: abc\narquivo: src/Login.java\nsimbolo: login\nlinhas: L000010-L000020\npapel: definicao\nevidencias: E01',
    SOLUTION_ADVISORY:
        'requisito: R01\nestado_atual: erro\nproposta: validar\nrisco: regressao\nvalidacao: teste focal\naceite: AC01\nevidencias: E01',
    GENERAL_SUPPORT: 'resposta: O contrato exige autenticacao.\nevidencias: E01',
};

const catalog = '\n## Evidências\nE01: fonte A\nE02: fonte B\n';

function record(body: string, id = 'V01') {
    return id + '\n' + body + '\n';
}

function report(mode: InvestigationMode, answer: string) {
    const checked = analyzeResponse(answer, mode).modeValidation;
    assert(checked);
    return checked;
}

test('all ten modes recognize complete, mode-specific records and reject missing required evidence', () => {
    assert.equal(Object.keys(fixtures).length, 10);
    for (const [name, body] of Object.entries(fixtures)) {
        assert(isInvestigationMode(name));
        const complete = report(name, record(body) + catalog);
        assert.equal(complete.status, 'NO_DETECTED_ISSUES', name);
        assert.equal(complete.records, 1, name);
        assert.equal(complete.record_structure_percent, 100, name);
        assert.equal(complete.evidence_slot_percent, 100, name);
        const withoutEvidence = body.replace(/^evidencias(?:_origem|_destino)?:.*\n?/gm, '');
        const partial = report(name, record(withoutEvidence) + catalog);
        assert.equal(partial.status, 'PARTIAL', name);
        assert(partial.missing_fields > 0, name);
        assert.equal(partial.evidence_slot_percent, 0, name);
        assert.equal(partial.evidence_reference_percent, null, name);
    }
    assert.equal(isInvestigationMode('UNSUPPORTED_MODE'), false);
    assert.equal(isInvestigationMode('toString'), false);
});

test('missing, unknown, conflicting and duplicate declarations have separate observable counters', () => {
    const text =
        'V01\nresposta: valor\nevidencias: E01, E02\nV02\nresposta: desconhecido\n' +
        'evidencias: E03\nV02\nresposta: repetida\nresposta: outra\nevidencias: E04\n' +
        'V03\nresposta: sem evidencias\nE01: A\nE02: B\nE02: C\nE04: D\n';
    const checked = report('GENERAL_SUPPORT', text);
    assert.equal(checked.records, 4);
    assert.equal(checked.complete_records, 0);
    assert.equal(checked.required_fields, 8);
    assert.equal(checked.declared_fields, 7);
    assert.equal(checked.unknown_fields, 1);
    assert.equal(checked.duplicate_fields, 1);
    assert.equal(checked.missing_fields, 1);
    assert.equal(checked.evidence_slots, 4);
    assert.equal(checked.resolved_evidence_slots, 1);
    assert.equal(checked.evidence_references, 4);
    assert.equal(checked.resolved_evidence_references, 2);
    assert.equal(checked.evidence_reference_percent, 50);
    assert.equal(checked.evidence_slot_percent, 25);
    assert.equal(checked.status, 'PARTIAL');
});

test('Markdown formatting and DOM text yield the same records; fenced examples are ignored', () => {
    const formatted = '- **V01:**\r\n- **resposta:** comportamento\r\n- **evidencias**: [E01]\r\nE01: fonte\r\n';
    const plain = 'V01\nresposta: comportamento\nevidencias: [E01]\nE01: fonte\n';
    assert.deepEqual(report('GENERAL_SUPPORT', formatted), report('GENERAL_SUPPORT', plain));
    const fenced = report('GENERAL_SUPPORT', '~~~text\n' + plain + '~~~\nTexto livre.');
    assert.equal(fenced.records, 0);
    assert.equal(fenced.status, 'NOT_CHECKED');
    assert.equal(fenced.record_structure_percent, null);
    assert.equal(fenced.known_fields_percent, null);
});

test('flow and lineage verify observed order and literal boundaries per trail, not actual execution', () => {
    const first = fixtures.FLOW_TRACING;
    const second = 'trilha: principal\npasso: 2\norigem: API\nacao: persistir\ndestino: DB\nevidencias: E02';
    const alternate = 'trilha: falha\npasso: 1\norigem: UI\nacao: avisar\ndestino: Tela\nevidencias: E01';
    const valid = report('FLOW_TRACING', record(first) + record(alternate, 'V02') + record(second, 'V03') + catalog);
    assert.equal(valid.step_order_checks, 3);
    assert.equal(valid.step_order_matches, 3);
    assert.equal(valid.adjacent_links_checked, 1);
    assert.equal(valid.adjacent_links_equal, 1);
    const broken = second.replace('passo: 2', 'passo: 4').replace('origem: API', 'origem: API__other');
    const invalid = report('FLOW_TRACING', record(first) + record(broken, 'V02') + catalog);
    assert.equal(invalid.step_order_matches, 1);
    assert.equal(invalid.adjacent_links_equal, 0);
    assert(invalid.issues.some((item) => item.code === 'STEP_ORDER_MISMATCH'));
    assert(invalid.issues.some((item) => item.code === 'ADJACENT_LABEL_MISMATCH'));
    const lineage = fixtures.DATA_LINEAGE;
    const next = lineage
        .replace('passo: 1', 'passo: 2')
        .replace('origem: DTO', 'origem: entidade')
        .replace('destino: entidade', 'destino: tabela');
    const traced = report('DATA_LINEAGE', record(lineage) + record(next, 'V02') + catalog);
    assert.equal(traced.adjacent_links_equal, 1);
    assert.equal(traced.status, 'NO_DETECTED_ISSUES');
});

test('integration requires evidence for both sides and conditional protocol fields', () => {
    const http = fixtures.INTEGRATION_ANALYSIS;
    const broken = report(
        'INTEGRATION_ANALYSIS',
        record(http.replace('POST', 'invalid method').replace('rota: /login', 'rota: https://service/login')) + catalog,
    );
    assert.equal(broken.invalid_fields, 2);
    const base = http.replace('\nmetodo: POST\nrota: /login', '');
    const soap = base.replace('HTTP', 'SOAP') + '\noperacao: Login\nnamespace: urn:auth\nwsdl: auth.wsdl';
    assert.equal(report('INTEGRATION_ANALYSIS', record(soap) + catalog).status, 'NO_DETECTED_ISSUES');
    assert.equal(
        report('INTEGRATION_ANALYSIS', record(soap.replace('\nwsdl: auth.wsdl', '')) + catalog).missing_fields,
        1,
    );
    const amqp =
        base.replace('HTTP', 'RabbitMQ') +
        '\nbroker: local\nvhost: /\nexchange: orders\nrouting_key: order.created\nbinding: order.*\nfila: orders';
    assert.equal(report('INTEGRATION_ANALYSIS', record(amqp) + catalog).status, 'NO_DETECTED_ISSUES');
    const noDestination = report(
        'INTEGRATION_ANALYSIS',
        record(amqp.replace('evidencias_destino: E02', 'evidencias_destino: desconhecido')) + catalog,
    );
    assert.equal(noDestination.evidence_slot_percent, 50);
    assert.equal(noDestination.status, 'PARTIAL');
    const missingBinding = report('INTEGRATION_ANALYSIS', record(amqp.replace('\nbinding: order.*', '')) + catalog);
    assert.equal(missingBinding.missing_fields, 1);
});

test('code coordinate syntax and classifications are checked without claiming filesystem verification', () => {
    const code = fixtures.CODE_LOCATION;
    const bad = code.replace('src/Login.java', '../Login.java').replace('L000010-L000020', 'L20-L10');
    const checked = report('CODE_LOCATION', record(bad) + catalog);
    assert.equal(checked.invalid_fields, 2);
    assert.equal(
        report('BUSINESS_RULES', record(fixtures.BUSINESS_RULES.replace('implementada', 'inventada')) + catalog)
            .invalid_fields,
        1,
    );
    assert.equal(
        report(
            'ARCHITECTURE_ANALYSIS',
            record(fixtures.ARCHITECTURE_ANALYSIS.replace('implementada', 'inventada')) + catalog,
        ).invalid_fields,
        1,
    );
});

test('LT measures exact mentions of the published intake, not satisfaction of requirements', () => {
    const intake = { requirementIds: ['R01', 'R02'], acceptanceIds: ['AC01'] };
    const checked = analyzeResponse(
        record(fixtures.SOLUTION_ADVISORY) + catalog,
        'SOLUTION_ADVISORY',
        intake,
    ).modeValidation;
    assert(checked);
    assert.equal(checked.status, 'PARTIAL');
    assert.deepEqual(checked.intake_coverage, {
        expected: 3,
        mentioned: 2,
        missing: 1,
        missing_examples: ['R02'],
        mention_percent: 200 / 3,
    });
    const added = fixtures.SOLUTION_ADVISORY.replace('requisito: R01', 'requisito: R01, R02');
    assert.equal(
        analyzeResponse(record(added) + catalog, 'SOLUTION_ADVISORY', intake).modeValidation?.status,
        'NO_DETECTED_ISSUES',
    );
    const unexpected = analyzeResponse(
        record(added.replace('AC01', 'AC01, AC99')) + catalog,
        'SOLUTION_ADVISORY',
        intake,
    ).modeValidation;
    assert(unexpected?.issues.some((item) => item.code === 'UNEXPECTED_INTAKE_ID'));
});

test('large issue sets retain counts and a bounded diagnostic sample', () => {
    const text = Array.from({ length: 100 }, (_, index) => record('', 'V' + (index + 10))).join('');
    const checked = report('GENERAL_SUPPORT', text);
    assert.equal(checked.missing_fields, 200);
    assert.equal(checked.issues.length, 8);
    assert.equal(checked.omitted_issues, 192);
});

test('documented field names match the runtime contracts for every supported mode', () => {
    const source = fs.readFileSync(
        path.join(projectRoot, '.github/skills/notebook-grounding/references/investigation-modes.md'),
        'utf8',
    );
    const headings = [...source.matchAll(/^## ([A-Z_]+) —/gm)].map((match) => match[1]);
    assert.deepEqual(headings.sort(), Object.keys(modeContracts).sort());
    for (const [name, spec] of Object.entries(modeContracts)) {
        const section = source.split('## ' + name + ' —')[1]?.split('\n## ')[0];
        assert(
            section?.includes(
                'Registro V1 (campos base: ' +
                    spec.required.join(', ') +
                    '; opcionais: ' +
                    spec.optional.join(', ') +
                    ')',
            ),
            name,
        );
    }
});
