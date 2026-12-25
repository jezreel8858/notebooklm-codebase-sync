import type { IntegrationEvidence, IntegrationInput, IntegrationProjectFacts } from '../../domain/integration.ts';
import { relativePath } from '../../domain/paths.ts';
import { isHttpPathHint } from '../../domain/integration.ts';
import { isRecord } from '../../shared/validation.ts';
import { isDeepStrictEqual } from 'node:util';

const evidenceKinds = new Set(['code', 'configuration', 'contract']);
const exchangeTypes = new Set(['direct', 'topic', 'fanout', 'default', 'headers', 'unsupported']);
const hex = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const text = (value: unknown): value is string => typeof value === 'string';
const name = (value: unknown): value is string => text(value) && value.length > 0;
const nullableText = (value: unknown): boolean => value === null || text(value);
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(text);
const optionalText = (value: unknown): boolean => value === undefined || text(value);
const optionalGitId = (value: unknown): boolean =>
    value === undefined || (typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value));

function evidence(value: unknown): boolean {
    return (
        isRecord(value) &&
        name(value.repoIdentity) &&
        hex(value.snapshotId) &&
        optionalGitId(value.commit) &&
        name(value.path) &&
        Number.isSafeInteger(value.first) &&
        typeof value.first === 'number' &&
        value.first >= 1 &&
        Number.isSafeInteger(value.last) &&
        typeof value.last === 'number' &&
        value.last >= value.first &&
        text(value.excerpt) &&
        hex(value.rawSha256) &&
        text(value.kind) &&
        evidenceKinds.has(value.kind)
    );
}

function evidences(value: unknown): boolean {
    return Array.isArray(value) && value.every(evidence);
}

function diagnostic(value: unknown): boolean {
    return (
        isRecord(value) &&
        name(value.code) &&
        text(value.message) &&
        optionalText(value.path) &&
        (value.evidence === undefined || evidences(value.evidence))
    );
}

function constraints(value: unknown): boolean {
    return (
        value === undefined ||
        (isRecord(value) &&
            strings(value.params) &&
            strings(value.headers) &&
            strings(value.consumes) &&
            strings(value.produces))
    );
}

function qname(value: unknown): boolean {
    return value === null || (isRecord(value) && text(value.namespace) && name(value.localName));
}

function soapSignature(value: Record<string, unknown>): boolean {
    return (
        nullableText(value.url) &&
        nullableText(value.soapAction) &&
        nullableText(value.operation) &&
        qname(value.portType) &&
        qname(value.payload) &&
        qname(value.service) &&
        nullableText(value.port) &&
        (value.soapVersion === null || value.soapVersion === '1.1' || value.soapVersion === '1.2')
    );
}

function fact(value: unknown): boolean {
    if (
        !isRecord(value) ||
        !name(value.id) ||
        !optionalText(value.symbol) ||
        !Array.isArray(value.evidence) ||
        value.evidence.length === 0 ||
        !evidences(value.evidence) ||
        !strings(value.limitations) ||
        (value.basis !== 'code' && value.basis !== 'contract')
    )
        return false;
    if (!value.evidence.some((span: unknown) => isRecord(span) && span.kind === value.basis)) return false;
    if (value.kind === 'http_endpoint')
        return nullableText(value.method) && nullableText(value.path) && constraints(value.constraints);
    if (value.kind === 'http_call')
        return (
            nullableText(value.method) &&
            nullableText(value.url) &&
            (value.pathHint === undefined || (value.url === null && isHttpPathHint(value.pathHint))) &&
            nullableText(value.targetService) &&
            constraints(value.constraints)
        );
    if (value.kind === 'soap_endpoint')
        return soapSignature(value) && (value.implementationId === undefined || name(value.implementationId));
    if (value.kind === 'soap_call') return soapSignature(value) && nullableText(value.targetService);
    if (!nullableText(value.broker) || !nullableText(value.virtualHost)) return false;
    const exchangeType =
        value.exchangeType === null || (text(value.exchangeType) && exchangeTypes.has(value.exchangeType));
    if (value.kind === 'amqp_publisher') return nullableText(value.exchange) && nullableText(value.routingKey);
    if (value.kind === 'amqp_consumer' || value.kind === 'amqp_queue') return nullableText(value.queue);
    if (value.kind === 'amqp_exchange') return nullableText(value.exchange) && exchangeType;
    if (value.kind === 'amqp_binding')
        return (
            nullableText(value.exchange) && nullableText(value.queue) && nullableText(value.routingKey) && exchangeType
        );
    return false;
}

function settings(value: unknown): boolean {
    return (
        isRecord(value) &&
        typeof value.enabled === 'boolean' &&
        name(value.environment) &&
        name(value.serviceId) &&
        strings(value.httpBaseUrls) &&
        isRecord(value.properties) &&
        Object.values(value.properties).every(text) &&
        isRecord(value.rabbitmq) &&
        nullableText(value.rabbitmq.broker) &&
        nullableText(value.rabbitmq.virtualHost)
    );
}

/** Serialized facts are untrusted JSON; validate every field consumed by reconciliation. */
export function decodeIntegrationProjectFacts(value: unknown): IntegrationProjectFacts | null {
    if (
        !isRecord(value) ||
        !name(value.projectKey) ||
        !name(value.sourceName) ||
        !text(value.notebookId) ||
        !optionalText(value.localGroupId) ||
        !settings(value.settings) ||
        !isRecord(value.snapshot) ||
        !name(value.snapshot.repo_identity) ||
        !text(value.snapshot.branch) ||
        !hex(value.snapshot.snapshot_id) ||
        !optionalGitId(value.snapshot.commit) ||
        !optionalGitId(value.snapshot.tree) ||
        (value.snapshot.snapshot_type !== 'git' && value.snapshot.snapshot_type !== 'local') ||
        (value.snapshot.snapshot_type === 'git' && !name(value.snapshot.commit)) ||
        !Array.isArray(value.facts) ||
        !value.facts.every(fact) ||
        !Array.isArray(value.diagnostics) ||
        !value.diagnostics.every(diagnostic) ||
        !strings(value.filesAnalyzed) ||
        !strings(value.filesUnsupported)
    )
        return null;
    const ids = value.facts.map((item) => (isRecord(item) ? item.id : undefined));
    if (new Set(ids).size !== ids.length) return null;
    // All union variants and nested fields consumed by reconciliation were checked above.
    return value as unknown as IntegrationProjectFacts;
}

function validateEvidence(input: IntegrationInput, item: IntegrationEvidence): void {
    const label = `${input.sourceName}:${item.path}:${item.first}-${item.last}`;
    const meta = input.snapshot.meta;
    if (item.repoIdentity !== meta.repo_identity || item.snapshotId !== meta.snapshot_id || item.commit !== meta.commit)
        throw new Error(`Evidência de integração fora do snapshot: ${label}.`);
    const file = input.selected.get(relativePath(item.path));
    if (
        !file ||
        file.reason ||
        !Number.isSafeInteger(item.first) ||
        !Number.isSafeInteger(item.last) ||
        item.first < 1 ||
        item.last < item.first ||
        item.last > file.line_count ||
        item.rawSha256 !== file.raw_sha256 ||
        !hex(item.rawSha256) ||
        item.excerpt !== file.lines.slice(item.first - 1, item.last).join('\n')
    )
        throw new Error(`Evidência de integração inválida ou fora da seleção publicável: ${label}.`);
}

/** Extraction may only cite original selected bytes of its own repository snapshot. */
export function validateIntegrationEvidence(inputs: IntegrationInput[], projects: IntegrationProjectFacts[]): void {
    const byKey = new Map(inputs.map((input) => [input.projectKey, input]));
    if (byKey.size !== inputs.length || new Set(projects.map((project) => project.projectKey)).size !== projects.length)
        throw new Error('Identidade de projeto duplicada na validação de integrações.');
    for (const project of projects) {
        const input = byKey.get(project.projectKey);
        if (
            !input ||
            project.sourceName !== input.sourceName ||
            project.notebookId !== input.notebookId ||
            !isDeepStrictEqual(project.snapshot, input.snapshot.meta) ||
            !isDeepStrictEqual(project.settings, input.settings)
        )
            throw new Error(`Snapshot de integração incompatível: ${project.sourceName}.`);
        if (new Set(project.facts.map((item) => item.id)).size !== project.facts.length)
            throw new Error(`IDs de integração duplicados em ${project.sourceName}.`);
        for (const item of project.facts) {
            if (!item.evidence.length || !item.evidence.some((span) => span.kind === item.basis))
                throw new Error(`Fato de integração sem evidência ${item.basis}: ${project.sourceName}/${item.id}.`);
            for (const span of item.evidence) validateEvidence(input, span);
        }
        for (const item of project.diagnostics) {
            if (item.path && !input.selected.has(relativePath(item.path)))
                throw new Error(`Diagnóstico de integração fora da seleção: ${item.path}.`);
            for (const span of item.evidence ?? []) validateEvidence(input, span);
        }
        for (const file of [...project.filesAnalyzed, ...project.filesUnsupported])
            if (!input.selected.has(relativePath(file)))
                throw new Error(`Cobertura de integração fora da seleção: ${file}.`);
    }
}
