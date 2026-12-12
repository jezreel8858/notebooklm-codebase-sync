/** Explicit record conventions, not a parser of domain meaning or a proof of source coverage. */
interface ModeContract {
    required: readonly string[];
    optional: readonly string[];
}

export const modeContracts = {
    INCIDENT_DIAGNOSIS: {
        required: ['sintoma', 'esperado', 'hipotese', 'teste', 'evidencias'],
        optional: ['reproducao', 'contraprovas', 'impacto', 'mitigacao'],
    },
    FLOW_TRACING: {
        required: ['trilha', 'passo', 'origem', 'acao', 'destino', 'evidencias'],
        optional: ['condicao', 'mecanismo', 'retorno', 'falhas', 'simbolo'],
    },
    IMPACT_ANALYSIS: {
        required: ['alteracao', 'alvo', 'dependencia', 'direcao', 'efeito', 'evidencias'],
        optional: ['compatibilidade', 'risco', 'validacao'],
    },
    BUSINESS_RULES: {
        required: ['condicao', 'resultado', 'excecoes', 'origem_regra', 'evidencias'],
        optional: ['precedencia', 'configuracao', 'implementacao'],
    },
    DATA_LINEAGE: {
        required: ['trilha', 'passo', 'campo', 'origem', 'transformacao', 'destino', 'evidencias'],
        optional: ['armazenamento', 'consumidores', 'filtros', 'transacao'],
    },
    INTEGRATION_ANALYSIS: {
        required: [
            'origem',
            'destino',
            'protocolo',
            'contrato',
            'resolucao',
            'execucao',
            'evidencias_origem',
            'evidencias_destino',
        ],
        optional: [
            'configuracao',
            'ambiente',
            'metodo',
            'rota',
            'operacao',
            'namespace',
            'wsdl',
            'broker',
            'vhost',
            'exchange',
            'routing_key',
            'binding',
            'fila',
        ],
    },
    ARCHITECTURE_ANALYSIS: {
        required: ['componente', 'responsabilidade', 'fronteira', 'dependencias', 'natureza', 'evidencias'],
        optional: ['riscos', 'oportunidades'],
    },
    CODE_LOCATION: {
        required: ['repositorio', 'revisao', 'arquivo', 'simbolo', 'linhas', 'papel', 'evidencias'],
        optional: ['motivo', 'snapshot'],
    },
    SOLUTION_ADVISORY: {
        required: ['requisito', 'estado_atual', 'proposta', 'risco', 'validacao', 'aceite', 'evidencias'],
        optional: ['alternativas', 'compatibilidade', 'reversao', 'arquivos'],
    },
    GENERAL_SUPPORT: {
        required: ['resposta', 'evidencias'],
        optional: ['limites'],
    },
} satisfies Record<string, ModeContract>;

export type InvestigationMode = keyof typeof modeContracts;

export function isInvestigationMode(value: unknown): value is InvestigationMode {
    return typeof value === 'string' && Object.hasOwn(modeContracts, value);
}

const enumFields: Readonly<Record<string, readonly string[]>> = {
    direcao: ['direto', 'indireto', 'candidato'],
    origem_regra: ['implementada', 'documentada', 'observada', 'inferida'],
    natureza: ['implementada', 'documentada', 'proposta'],
    papel: ['definicao', 'uso', 'configuracao', 'candidato'],
    resolucao: ['resolved', 'ambiguous', 'unresolved', 'unsupported', 'unknown'],
    execucao: ['observed', 'not_demonstrated'],
};

const protocolFields: Readonly<Record<string, readonly string[]>> = {
    http: ['metodo', 'rota'],
    https: ['metodo', 'rota'],
    soap: ['operacao', 'namespace', 'wsdl'],
    amqp: ['broker', 'vhost', 'exchange', 'routing_key', 'binding', 'fila'],
    rabbitmq: ['broker', 'vhost', 'exchange', 'routing_key', 'binding', 'fila'],
};

interface ModeRecord {
    id: string;
    fields: Map<string, string[]>;
}

interface Issue {
    record_id: string;
    code: string;
    field?: string;
}

type EvidenceDeclarations = ReadonlyMap<string, number>;

export interface ExpectedIntake {
    requirementIds: readonly string[];
    acceptanceIds: readonly string[];
}

const missingValue = /^(?:desconhecido|desconhecida|unknown|n\/a|nao se aplica|nao informado|nao informada|indeterminado|indeterminada|not checked|null|-)$/;

function normalized(value: string): string {
    return value
        .normalize('NFD')
        .replace(/\p{M}/gu, '')
        .trim()
        .toLowerCase();
}

function unknown(value: string): boolean {
    return missingValue.test(normalized(value));
}

/** Accept plain text from DOM innerText as well as Markdown headings/bullets/bold labels. */
function recordLine(line: string): string {
    return line
        .trim()
        .replace(/^(?:[-+*•]|\d+[.)])\s+/, '')
        .replace(/^#{1,6}\s+/, '')
        .trim();
}

function parseRecords(lines: readonly (string | null)[], contract: ModeContract): ModeRecord[] {
    const allowed = new Set([...contract.required, ...contract.optional]);
    const records: ModeRecord[] = [];
    let active: ModeRecord | null = null;
    for (const raw of lines) {
        if (raw === null) {
            active = null;
            continue;
        }
        const line = recordLine(raw);
        if (!line) continue;
        const id = /^(?:\*\*|__)?(V\d{2,8})(?:\*\*|__)?[:]?(?:\*\*|__)?$/.exec(line)?.[1];
        if (id) {
            active = { id, fields: new Map() };
            records.push(active);
            continue;
        }
        if (!active) continue;
        const match = /^(?:\*\*|__)?([a-z][a-z_]*)\s*(?:\*\*|__)?\s*:(?:\*\*|__)?\s*(.*)$/.exec(line);
        if (!match?.[1] || !allowed.has(match[1])) {
            active = null;
            continue;
        }
        const values = active.fields.get(match[1]) ?? [];
        const value = match[2]!.trim();
        values.push(value.replace(/^`([^`]+)`$/, '$1'));
        active.fields.set(match[1], values);
    }
    return records;
}

function single(record: ModeRecord, field: string): string | null {
    const values = record.fields.get(field);
    return values?.length === 1 && values[0]?.trim() && !unknown(values[0]) ? values[0] : null;
}

function evidenceIds(value: string): string[] | null {
    // The record's evidence field is an explicit list, not arbitrary prose containing labels.
    const trimmed = value.trim();
    const text = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1).trim() : trimmed;
    if (!/^E\d{2,8}(?:[\s,;]+E\d{2,8})*$/.test(text)) return null;
    return [...new Set(text.match(/\bE\d{2,8}\b/g) ?? [])];
}

function lineRange(value: string): boolean {
    const match = /^L?(\d+)(?:\s*[-–—]\s*L?(\d+))?$/i.exec(value);
    if (!match) return false;
    const first = Number(match[1]);
    const last = Number(match[2] ?? match[1]);
    return Number.isSafeInteger(first) && Number.isSafeInteger(last) && first >= 1 && last >= first;
}

function positiveStep(value: string): boolean {
    return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
}

function invalidField(field: string, value: string): boolean {
    if (Object.hasOwn(enumFields, field)) return !enumFields[field]!.includes(normalized(value));
    if (field === 'passo') return !positiveStep(value);
    if (field === 'linhas') return !lineRange(value);
    if (field === 'metodo') return !/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|TRACE|CONNECT)$/i.test(value);
    if (field === 'rota') return !value.startsWith('/');
    if (field === 'arquivo') {
        // A syntactically relative coordinate only: no filesystem access or existence claim.
        return (
            /^(?:[\\/]|[A-Za-z]:|[a-z]+:\/\/)/i.test(value) ||
            value.split(/[\\/]/).some((part) => part === '..' || part === '.' || !part)
        );
    }
    return false;
}

function percent(numerator: number, denominator: number): number | null {
    return denominator ? (numerator * 100) / denominator : null;
}

/** Evaluate only explicit V records outside fences. Every percentage has an observed denominator. */
export function validateInvestigationMode(
    mode: InvestigationMode,
    lines: readonly (string | null)[],
    declarations: EvidenceDeclarations,
    intake?: ExpectedIntake,
) {
    const contract: ModeContract = modeContracts[mode];
    const records = parseRecords(lines, contract);
    const counts = {
        records: records.length,
        complete_records: 0,
        required_fields: 0,
        declared_fields: 0,
        known_fields: 0,
        missing_fields: 0,
        unknown_fields: 0,
        invalid_fields: 0,
        duplicate_fields: 0,
        evidence_slots: 0,
        resolved_evidence_slots: 0,
        evidence_references: 0,
        resolved_evidence_references: 0,
        adjacent_links_checked: 0,
        adjacent_links_equal: 0,
        step_order_checks: 0,
        step_order_matches: 0,
    };
    const issues: Issue[] = [];
    const incomplete = new Set<ModeRecord>();
    const idCounts = new Map<string, number>();
    const expectedRequirements = new Set(intake?.requirementIds ?? []);
    const expectedAcceptances = new Set(intake?.acceptanceIds ?? []);
    const seenRequirements = new Set<string>();
    const seenAcceptances = new Set<string>();
    let issueCount = 0;
    const issue = (record: ModeRecord, code: string, field?: string): void => {
        incomplete.add(record);
        issueCount++;
        if (issues.length < 8) issues.push({ record_id: record.id, code, ...(field ? { field } : {}) });
    };
    for (const record of records) idCounts.set(record.id, (idCounts.get(record.id) ?? 0) + 1);
    const trails = new Map<string, { step: number; destination: string | null }>();
    for (const record of records) {
        if ((idCounts.get(record.id) ?? 0) > 1) issue(record, 'DUPLICATE_RECORD_ID');
        const protocol = single(record, 'protocolo');
        const protocolRequired =
            mode === 'INTEGRATION_ANALYSIS' && protocol && Object.hasOwn(protocolFields, normalized(protocol))
                ? protocolFields[normalized(protocol)]!
                : [];
        const required = new Set([...contract.required, ...protocolRequired]);
        for (const field of required) {
            counts.required_fields++;
            const isEvidence = /^evidencias(?:_origem|_destino)?$/.test(field);
            if (isEvidence) counts.evidence_slots++;
            const values = record.fields.get(field);
            if (!values) {
                counts.missing_fields++;
                issue(record, 'MISSING_FIELD', field);
                continue;
            }
            counts.declared_fields++;
            if (values.length !== 1) {
                counts.duplicate_fields++;
                issue(record, 'DUPLICATE_FIELD', field);
                continue;
            }
            const value = values[0]!;
            if (!value || unknown(value)) {
                counts.unknown_fields++;
                issue(record, 'UNKNOWN_FIELD', field);
                continue;
            }
            if (invalidField(field, value)) {
                counts.invalid_fields++;
                issue(record, 'INVALID_FIELD', field);
                continue;
            }
            if (isEvidence) {
                const ids = evidenceIds(value);
                if (!ids?.length) {
                    counts.invalid_fields++;
                    issue(record, 'INVALID_EVIDENCE_LIST', field);
                    continue;
                }
                counts.evidence_references += ids.length;
                const resolved = ids.filter((id) => declarations.get(id) === 1).length;
                counts.resolved_evidence_references += resolved;
                if (resolved === ids.length) counts.resolved_evidence_slots++;
                else issue(record, 'UNRESOLVED_EVIDENCE_REFERENCE', field);
            }
            counts.known_fields++;
        }
        for (const field of contract.optional) {
            if (required.has(field)) continue;
            const values = record.fields.get(field);
            if (!values) continue;
            if (values.length > 1) issue(record, 'DUPLICATE_OPTIONAL_FIELD', field);
            else if (values[0] && !unknown(values[0]) && invalidField(field, values[0])) {
                issue(record, 'INVALID_OPTIONAL_FIELD', field);
            }
        }
        if (mode === 'SOLUTION_ADVISORY' && intake) {
            const observeIds = (field: string, pattern: RegExp, expected: Set<string>, seen: Set<string>): void => {
                const value = single(record, field);
                if (!value) return;
                for (const id of new Set(value.match(pattern) ?? [])) {
                    if (expected.has(id)) seen.add(id);
                    else issue(record, 'UNEXPECTED_INTAKE_ID', field);
                }
            };
            if (expectedRequirements.size) observeIds('requisito', /\bR\d+\b/g, expectedRequirements, seenRequirements);
            if (expectedAcceptances.size) observeIds('aceite', /\bAC\d+\b/g, expectedAcceptances, seenAcceptances);
        }
        if (mode === 'FLOW_TRACING' || mode === 'DATA_LINEAGE') {
            const trail = single(record, 'trilha');
            const step = single(record, 'passo');
            if (trail && step && positiveStep(step)) {
                const prior = trails.get(trail);
                counts.step_order_checks++;
                if (Number(step) === (prior ? prior.step + 1 : 1)) counts.step_order_matches++;
                else issue(record, 'STEP_ORDER_MISMATCH', 'passo');
                const origin = single(record, 'origem');
                if (prior?.destination && origin) {
                    counts.adjacent_links_checked++;
                    if (origin === prior.destination) counts.adjacent_links_equal++;
                    else issue(record, 'ADJACENT_LABEL_MISMATCH', 'origem');
                }
                trails.set(trail, { step: Number(step), destination: single(record, 'destino') });
            }
        }
    }
    counts.complete_records = records.length - incomplete.size;
    const missingIntake = [
        ...[...expectedRequirements].filter((id) => !seenRequirements.has(id)),
        ...[...expectedAcceptances].filter((id) => !seenAcceptances.has(id)),
    ];
    const intakeCoverage =
        mode === 'SOLUTION_ADVISORY' && intake
            ? {
                  expected: expectedRequirements.size + expectedAcceptances.size,
                  mentioned: seenRequirements.size + seenAcceptances.size,
                  missing: missingIntake.length,
                  missing_examples: missingIntake.slice(0, 8),
                  mention_percent: percent(
                      seenRequirements.size + seenAcceptances.size,
                      expectedRequirements.size + expectedAcceptances.size,
                  ),
              }
            : null;
    return {
        mode,
        basis: 'EXPLICIT_V_RECORDS_V1' as const,
        status: !records.length ? 'NOT_CHECKED' : issueCount || missingIntake.length ? 'PARTIAL' : 'NO_DETECTED_ISSUES',
        intake_coverage: intakeCoverage,
        ...counts,
        declared_fields_percent: percent(counts.declared_fields, counts.required_fields),
        known_fields_percent: percent(counts.known_fields, counts.required_fields),
        record_structure_percent: percent(counts.complete_records, counts.records),
        evidence_reference_percent: percent(counts.resolved_evidence_references, counts.evidence_references),
        evidence_slot_percent: percent(counts.resolved_evidence_slots, counts.evidence_slots),
        issues,
        omitted_issues: issueCount - issues.length,
    } as const;
}
