import { hashIdentity } from '../shared/identity.ts';
import type { SelectedFile } from './artifact.ts';
import type { Snapshot, SnapshotMetadata } from './snapshot.ts';

/** A notebook and a local-only group with the same name are distinct knowledge boundaries. */
export function integrationScope(notebookId: string, environment: string, groupId?: string) {
    if (!notebookId && !groupId) throw new Error('Integração sem notebook exige um grupo local.');
    return hashIdentity([notebookId ? 'notebook' : 'group', notebookId || groupId, environment]);
}

export function localScope(task: { notebookId: string; groupId: string; integrations: { environment: string } }) {
    return integrationScope(task.notebookId, task.integrations.environment, task.groupId);
}

/** Explicit non-secret inputs. No application code or host environment is evaluated. */
export interface IntegrationSettings {
    enabled: boolean;
    environment: string;
    serviceId: string;
    /** Public base URLs: the matching prefix is removed before matching an endpoint path. */
    httpBaseUrls: string[];
    properties: Record<string, string>;
    rabbitmq: { broker: string | null; virtualHost: string | null };
}

export interface IntegrationEvidence {
    repoIdentity: string;
    snapshotId: string;
    commit?: string;
    path: string;
    first: number;
    last: number;
    excerpt: string;
    rawSha256: string;
    kind: 'code' | 'configuration' | 'contract';
}

export interface IntegrationDiagnostic {
    code: string;
    message: string;
    path?: string;
    evidence?: IntegrationEvidence[];
}

export interface IntegrationInput {
    projectKey: string;
    sourceName: string;
    notebookId: string;
    settings: IntegrationSettings;
    snapshot: Snapshot;
    selected: Map<string, SelectedFile>;
}

export interface ConfigurationValue {
    value: string;
    evidence: IntegrationEvidence[];
}

export interface IntegrationDocument {
    path: string;
    data: unknown;
    evidence: IntegrationEvidence;
    /** JSON pointer -> exact selected source coordinates. */
    pointers: Map<string, IntegrationEvidence>;
}

export interface IntegrationConfiguration {
    properties: Map<string, ConfigurationValue>;
    documents: IntegrationDocument[];
    diagnostics: IntegrationDiagnostic[];
}

export interface ResolvedIntegrationValue {
    value: string | null;
    evidence: IntegrationEvidence[];
    unresolved: string[];
}

export interface HttpConstraints {
    params: string[];
    headers: string[];
    consumes: string[];
    produces: string[];
}

interface IntegrationFactBase {
    id: string;
    symbol?: string;
    evidence: IntegrationEvidence[];
    limitations: string[];
    /** Contract declarations never assert the implementation or deployed topology. */
    basis: 'code' | 'contract';
}

export interface HttpEndpointFact extends IntegrationFactBase {
    kind: 'http_endpoint';
    method: string | null;
    path: string | null;
    constraints?: HttpConstraints;
}

export interface HttpCallFact extends IntegrationFactBase {
    kind: 'http_call';
    method: string | null;
    url: string | null;
    /** A literal path without a proven base. Search context only, never a service identity. */
    pathHint?: string;
    /** Explicitly identified logical target (e.g. a Feign name). */
    targetService: string | null;
    constraints?: HttpConstraints;
}

export function isHttpPathHint(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        /^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]+\/?$/.test(value) &&
        !value.split('/').some((segment) => segment === '.' || segment === '..')
    );
}

/** Expanded XML names are compared by namespace URI and local name, never by prefix. */
export interface SoapQName {
    namespace: string;
    localName: string;
}

export type SoapVersion = '1.1' | '1.2';

/** WSDL operation names and request payload elements have distinct identities. */
export interface SoapSignature {
    url: string | null;
    soapAction: string | null;
    operation: string | null;
    portType: SoapQName | null;
    payload: SoapQName | null;
    service: SoapQName | null;
    port: string | null;
    soapVersion: SoapVersion | null;
}

export interface SoapCallFact extends IntegrationFactBase, SoapSignature {
    kind: 'soap_call';
    targetService: string | null;
}

export interface SoapEndpointFact extends IntegrationFactBase, SoapSignature {
    kind: 'soap_endpoint';
    /** Alternative mappings of one concrete handler share its source identity, including overload position. */
    implementationId?: string;
}

interface AmqpLocation {
    broker: string | null;
    virtualHost: string | null;
}
export type ExchangeType = 'direct' | 'topic' | 'fanout' | 'default' | 'headers' | 'unsupported';

export interface AmqpPublisherFact extends IntegrationFactBase, AmqpLocation {
    kind: 'amqp_publisher';
    exchange: string | null;
    routingKey: string | null;
}

export interface AmqpConsumerFact extends IntegrationFactBase, AmqpLocation {
    kind: 'amqp_consumer';
    queue: string | null;
}

export interface AmqpExchangeFact extends IntegrationFactBase, AmqpLocation {
    kind: 'amqp_exchange';
    exchange: string | null;
    exchangeType: ExchangeType | null;
}

export interface AmqpQueueFact extends IntegrationFactBase, AmqpLocation {
    kind: 'amqp_queue';
    queue: string | null;
}

export interface AmqpBindingFact extends IntegrationFactBase, AmqpLocation {
    kind: 'amqp_binding';
    exchange: string | null;
    exchangeType: ExchangeType | null;
    queue: string | null;
    routingKey: string | null;
}

export type IntegrationFact =
    | HttpEndpointFact
    | HttpCallFact
    | SoapCallFact
    | SoapEndpointFact
    | AmqpPublisherFact
    | AmqpConsumerFact
    | AmqpExchangeFact
    | AmqpQueueFact
    | AmqpBindingFact;

export interface IntegrationExtraction {
    facts: IntegrationFact[];
    diagnostics: IntegrationDiagnostic[];
    filesAnalyzed: string[];
    filesUnsupported: string[];
}

export interface IntegrationProjectFacts extends IntegrationExtraction {
    localGroupId?: string;
    projectKey: string;
    sourceName: string;
    notebookId: string;
    settings: IntegrationSettings;
    snapshot: SnapshotMetadata;
}

export interface IntegrationReference {
    projectKey: string;
    sourceName: string;
    repoIdentity: string;
    snapshotId: string;
    commit?: string;
    factId: string;
    symbol?: string;
}

export type IntegrationResolution = 'resolved' | 'ambiguous' | 'unresolved' | 'unsupported';

export interface IntegrationRelation {
    id: string;
    protocol: 'http' | 'amqp' | 'soap';
    resolution: IntegrationResolution;
    source: IntegrationReference;
    targets: IntegrationReference[];
    rule: string;
    transport: Record<string, string | null>;
    evidence: IntegrationEvidence[];
    limitations: string[];
    /** Names of explicit settings used; their fingerprint is in the projection. */
    configuredBy: string[];
}

export interface UnavailableIntegrationProject {
    localGroupId?: string;
    projectKey: string;
    sourceName: string;
    notebookId: string;
    environment: string;
    reason: string;
}

export interface IntegrationDependency {
    projectKey: string;
    sourceName: string;
    repoIdentity: string;
    snapshotId: string;
    commit?: string;
}

export interface IntegrationProjection {
    schemaVersion: 1;
    projectKey: string;
    environment: string;
    settingsFingerprint: string;
    fingerprint: string;
    facts: IntegrationFact[];
    relations: IntegrationRelation[];
    diagnostics: IntegrationDiagnostic[];
    filesAnalyzed: string[];
    filesUnsupported: string[];
    dependencies: IntegrationDependency[];
    unavailableProjects: UnavailableIntegrationProject[];
}

export interface IntegrationCatalog {
    localGroupId?: string;
    schemaVersion: 1;
    notebookId: string;
    environment: string;
    fingerprint: string;
    projects: IntegrationDependency[];
    relations: IntegrationRelation[];
    unavailableProjects: UnavailableIntegrationProject[];
}

export interface ReconciledIntegrations {
    catalogs: IntegrationCatalog[];
    projections: Map<string, IntegrationProjection>;
}
