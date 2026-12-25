import type {
    AmqpBindingFact,
    AmqpConsumerFact,
    AmqpExchangeFact,
    AmqpPublisherFact,
    HttpCallFact,
    HttpConstraints,
    HttpEndpointFact,
    IntegrationCatalog,
    IntegrationDependency,
    IntegrationEvidence,
    IntegrationFact,
    IntegrationProjectFacts,
    IntegrationProjection,
    IntegrationReference,
    IntegrationRelation,
    ReconciledIntegrations,
    SoapCallFact,
    SoapEndpointFact,
    SoapQName,
    SoapSignature,
    UnavailableIntegrationProject,
} from '../../domain/integration.ts';
import { integrationScope } from '../../domain/integration.ts';
import { hashIdentity } from '../../shared/identity.ts';
import { isRecord } from '../../shared/validation.ts';

type Owned<T extends IntegrationFact> = { project: IntegrationProjectFacts; fact: T };
type Match = 'yes' | 'no' | 'unknown';
interface ServiceRoute {
    project: IntegrationProjectFacts;
    path: string;
    prefixLength: number;
    configuredBy: string[];
}
interface EndpointMatch extends Owned<HttpEndpointFact> {
    certainty: Match;
    specificity: number;
    configuredBy: string[];
    corroboration: IntegrationEvidence[];
}

/** Object-key order must not change a generation; ordered sequences stay ordered. */
function canonical(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonical);
    if (isRecord(value))
        return Object.fromEntries(
            Object.keys(value)
                .sort()
                .map((key) => [key, canonical(value[key])]),
        );
    return value;
}

const identity = (value: unknown): string => hashIdentity(canonical(value));
export { identity as integrationIdentity };
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sortByIdentity = <T>(items: T[]): T[] => [...items].sort((a, b) => compare(identity(a), identity(b)));
const distinct = <T>(items: T[]): T[] =>
    sortByIdentity([...new Map(items.map((item) => [identity(item), item])).values()]);
function uniqueBy<T>(items: T[], key: (item: T) => string): T[] {
    return [...new Map(items.map((item) => [key(item), item])).entries()]
        .sort(([left], [right]) => compare(left, right))
        .map(([, item]) => item);
}

function reference(project: IntegrationProjectFacts, fact: IntegrationFact): IntegrationReference {
    return {
        projectKey: project.projectKey,
        sourceName: project.sourceName,
        repoIdentity: project.snapshot.repo_identity,
        snapshotId: project.snapshot.snapshot_id,
        ...(project.snapshot.commit ? { commit: project.snapshot.commit } : {}),
        factId: fact.id,
        ...(fact.symbol ? { symbol: fact.symbol } : {}),
    };
}

function dependency(project: IntegrationProjectFacts): IntegrationDependency {
    return {
        projectKey: project.projectKey,
        sourceName: project.sourceName,
        repoIdentity: project.snapshot.repo_identity,
        snapshotId: project.snapshot.snapshot_id,
        ...(project.snapshot.commit ? { commit: project.snapshot.commit } : {}),
    };
}

function relation(
    source: Owned<HttpCallFact | AmqpPublisherFact | SoapCallFact>,
    fields: Omit<IntegrationRelation, 'id' | 'source'>,
): IntegrationRelation {
    const body = {
        ...fields,
        source: reference(source.project, source.fact),
        targets: distinct(fields.targets),
        evidence: distinct([...source.fact.evidence, ...fields.evidence]),
        limitations: [...new Set(fields.limitations)].sort(),
        configuredBy: [...new Set(fields.configuredBy)].sort(),
    };
    return { id: identity(body), ...body };
}

function url(value: string): URL | null {
    try {
        const result = new URL(value);
        return ['http:', 'https:'].includes(result.protocol) && !result.username && !result.password ? result : null;
    } catch {
        return null;
    }
}

function publicRoutes(
    call: Pick<HttpCallFact, 'url' | 'targetService'>,
    projects: IntegrationProjectFacts[],
): ServiceRoute[] {
    if (call.url === null) return [];
    const absolute = url(call.url);
    const targets = call.targetService
        ? projects.filter((project) => project.settings.serviceId === call.targetService)
        : projects;
    if (!absolute) {
        if (!call.targetService || !call.url.startsWith('/')) return [];
        return targets.map((project) => ({
            project,
            path: call.url!.split(/[?#]/, 1)[0]!,
            prefixLength: 0,
            configuredBy: [`${project.projectKey}:serviceId`],
        }));
    }
    const routes: ServiceRoute[] = [];
    for (const project of targets) {
        for (const [index, base] of project.settings.httpBaseUrls.entries()) {
            const prefix = url(base);
            if (!prefix || prefix.search || prefix.hash || prefix.origin !== absolute.origin) continue;
            const basePath = prefix.pathname.replace(/\/$/, '');
            if (absolute.pathname !== basePath && !absolute.pathname.startsWith(`${basePath}/`)) continue;
            routes.push({
                project,
                path: absolute.pathname.slice(basePath.length) || '/',
                prefixLength: basePath.length,
                configuredBy: [`${project.projectKey}:httpBaseUrls[${index}]`, `${project.projectKey}:serviceId`],
            });
        }
    }
    // A narrower explicit public prefix wins. Missing endpoints must not fall back to another service.
    const longest = Math.max(-1, ...routes.map((route) => route.prefixLength));
    return uniqueBy(
        routes.filter((route) => route.prefixLength === longest),
        (route) => identity([route.project.projectKey, route.path]),
    );
}

function segments(path: string): string[] | null {
    if (!path.startsWith('/') || path.includes('?') || path.includes('#')) return null;
    try {
        return path.split('/').map((part) => decodeURIComponent(part));
    } catch {
        return null;
    }
}

function parameter(segment: string): boolean {
    return /^\{[A-Za-z_$][\w$.-]*\}$/.test(segment);
}

function routeMatch(caller: string, endpoint: string): { certainty: Match; specificity: number } {
    const actual = segments(caller);
    const expected = segments(endpoint);
    if (!actual || !expected) return { certainty: 'unknown', specificity: 0 };
    if (expected.some((part) => /[*{}]/.test(part) && !parameter(part)))
        return { certainty: 'unknown', specificity: 0 };
    if (actual.some((part) => /[*{}]/.test(part) && !parameter(part))) return { certainty: 'unknown', specificity: 0 };
    if (actual.length !== expected.length) return { certainty: 'no', specificity: 0 };
    let certainty: Match = 'yes';
    let specificity = 0;
    for (let index = 0; index < actual.length; index++) {
        const value = actual[index]!;
        const template = expected[index]!;
        if (!parameter(template)) {
            specificity++;
            if (parameter(value)) certainty = 'unknown';
            else if (value !== template) return { certainty: 'no', specificity: 0 };
        } else if (!value) return { certainty: 'no', specificity: 0 };
    }
    return { certainty, specificity };
}

interface Condition {
    key: string;
    op: 'present' | 'absent' | 'equal' | 'not-equal';
    value: string;
}

function condition(value: string, insensitive: boolean): Condition | null {
    const match = value.match(/^(!?)([^!=\s]+)(?:(!=|=)(.*))?$/);
    if (!match) return null;
    return {
        key: insensitive ? match[2]!.toLowerCase() : match[2]!,
        op: match[1] ? 'absent' : match[3] === '=' ? 'equal' : match[3] === '!=' ? 'not-equal' : 'present',
        value: match[4] ?? '',
    };
}

function conditionMatch(required: string[], supplied: string[], insensitive = false): Match {
    const known = supplied.map((value) => condition(value, insensitive)).filter((value) => value !== null);
    let result: Match = 'yes';
    for (const item of required) {
        const need = condition(item, insensitive);
        if (!need) {
            result = 'unknown';
            continue;
        }
        const values = known.filter((value) => value.key === need.key);
        if (!values.length) {
            result = 'unknown';
            continue;
        }
        let matched = false;
        for (const value of values) {
            if (need.op === 'absent') {
                if (value.op !== 'absent') return 'no';
                matched = true;
            } else if (value.op === 'absent') return 'no';
            else if (need.op === 'present') matched = true;
            else if (value.op === 'equal' && !/[{}]/.test(value.value)) {
                if ((need.op === 'equal') !== (need.value === value.value)) return 'no';
                matched = true;
            } else if (value.op === need.op && value.value === need.value) matched = true;
        }
        if (!matched) result = 'unknown';
    }
    return result;
}

function mediaMatch(required: string[], supplied: string[]): Match {
    if (!required.length) return 'yes';
    if (!supplied.length) return 'unknown';
    // Media parameters can constrain Spring mappings. Until their semantics are
    // evaluated, matching only the base media type would assert an unproved link.
    if ([...required, ...supplied].some((value) => value.includes(';'))) return 'unknown';
    let uncertain = false;
    for (const candidate of required) {
        const normalized = candidate.trim().toLowerCase();
        const parts = normalized.split('/');
        if (parts.length !== 2 || normalized.startsWith('!')) {
            uncertain = true;
            continue;
        }
        for (const actual of supplied) {
            const values = actual.trim().toLowerCase().split('/');
            if (values.length !== 2 || actual.includes('*')) {
                uncertain = true;
                continue;
            }
            if ((parts[0] === '*' || parts[0] === values[0]) && (parts[1] === '*' || parts[1] === values[1]))
                return 'yes';
        }
    }
    return uncertain ? 'unknown' : 'no';
}

function constraintMatch(call: HttpCallFact, endpoint: HttpEndpointFact): Match {
    const required = endpoint.constraints;
    if (!required) return 'yes';
    const empty: HttpConstraints = { params: [], headers: [], consumes: [], produces: [] };
    const supplied = call.constraints ?? empty;
    const query = url(call.url ?? '')?.searchParams ?? new URLSearchParams(call.url?.split('?')[1] ?? '');
    const params = [...supplied.params, ...[...query.entries()].map(([key, value]) => `${key}=${value}`)];
    const statuses = [
        conditionMatch(required.params, params),
        conditionMatch(required.headers, supplied.headers, true),
        mediaMatch(required.consumes, supplied.consumes),
        mediaMatch(required.produces, supplied.produces),
    ];
    return statuses.includes('no') ? 'no' : statuses.includes('unknown') ? 'unknown' : 'yes';
}

function http(source: Owned<HttpCallFact>, projects: IntegrationProjectFacts[]): IntegrationRelation {
    const { fact: call } = source;
    const transport = {
        method: call.method,
        url: call.url,
        ...(call.pathHint && { pathHint: call.pathHint }),
        targetService: call.targetService,
        sourceBasis: call.basis,
    };
    const base = { protocol: 'http' as const, transport, configuredBy: [], evidence: [] };
    if (!call.method || !call.url || call.limitations.length)
        return relation(source, {
            ...base,
            resolution: 'unresolved',
            targets: [],
            rule: 'http.incomplete-call',
            limitations: [...call.limitations, 'Método, URL e expressões da chamada precisam estar resolvidos.'],
        });
    const routes = publicRoutes(call, projects);
    if (!routes.length)
        return relation(source, {
            ...base,
            resolution: 'unresolved',
            targets: [],
            rule: 'http.unknown-service',
            limitations: ['Destino sem identidade de serviço e base pública compatíveis no escopo analisado.'],
        });

    let candidates: EndpointMatch[] = [];
    let unsupported = false;
    for (const route of routes) {
        for (const fact of route.project.facts) {
            if (fact.kind !== 'http_endpoint') continue;
            if (fact.method === null || fact.path === null) {
                unsupported = true;
                continue;
            }
            if (fact.method !== '*' && fact.method.toUpperCase() !== call.method.toUpperCase()) continue;
            const pathMatch = routeMatch(route.path, fact.path);
            if (pathMatch.certainty === 'no') continue;
            const constraints = constraintMatch(call, fact);
            if (constraints === 'no') continue;
            candidates.push({
                project: route.project,
                fact,
                certainty:
                    pathMatch.certainty === 'unknown' || constraints === 'unknown' || fact.limitations.length
                        ? 'unknown'
                        : 'yes',
                specificity: pathMatch.specificity,
                configuredBy: route.configuredBy,
                corroboration: [],
            });
        }
    }
    candidates = uniqueBy(candidates, (candidate) => identity([candidate.project.projectKey, candidate.fact.id]));
    // An agreeing contract corroborates code instead of masquerading as a second implementation.
    candidates = candidates.filter((candidate) => {
        if (candidate.fact.basis !== 'contract' || candidate.fact.limitations.length) return true;
        const implementations = candidates.filter(
            (other) =>
                other.fact.basis === 'code' &&
                other.project.projectKey === candidate.project.projectKey &&
                other.fact.method === candidate.fact.method &&
                other.fact.path === candidate.fact.path &&
                identity(other.fact.constraints ?? null) === identity(candidate.fact.constraints ?? null),
        );
        for (const other of implementations) other.corroboration.push(...candidate.fact.evidence);
        return !implementations.length;
    });
    const dynamic = routes.some((route) => segments(route.path)?.some(parameter));
    if (!dynamic && candidates.length && candidates.every((candidate) => candidate.certainty === 'yes')) {
        const specificity = Math.max(...candidates.map((candidate) => candidate.specificity));
        candidates = candidates.filter((candidate) => candidate.specificity === specificity);
    }
    const one = candidates.length === 1 ? candidates[0] : undefined;
    const resolution =
        candidates.length > 1
            ? 'ambiguous'
            : one?.certainty === 'yes'
              ? 'resolved'
              : !candidates.length && unsupported
                ? 'unsupported'
                : 'unresolved';
    const basis = one?.fact.basis ?? (candidates.length ? 'multiple' : null);
    return relation(source, {
        protocol: 'http',
        resolution,
        targets: candidates.map(({ project, fact }) => reference(project, fact)),
        rule: `http.service-method-path${basis === 'contract' ? '.declared-contract' : ''}`,
        transport: { ...transport, destinationBasis: basis },
        evidence: candidates.flatMap(({ fact, corroboration }) => [...fact.evidence, ...corroboration]),
        configuredBy: routes.flatMap(({ configuredBy }) => configuredBy),
        limitations: [
            ...candidates.flatMap(({ fact }) => fact.limitations),
            ...(resolution === 'ambiguous' ? ['Há mais de um endpoint compatível; o destino não é único.'] : []),
            ...(one?.certainty === 'unknown'
                ? ['Parâmetros, headers, mídia ou segmentos da rota não permitem comprovar a correspondência.']
                : []),
            ...(!candidates.length ? ['Nenhum endpoint compatível comprovado na cobertura analisada.'] : []),
            ...(basis === 'contract'
                ? ['Destino declarado em contrato; implementação e implantação não comprovadas.']
                : []),
        ],
    });
}

function sameQName(left: SoapQName | null, right: SoapQName | null): boolean {
    return !!left && !!right && left.namespace === right.namespace && left.localName === right.localName;
}

/** A method name alone is not a SOAP identity. Known contradictory selectors always reject a match. */
function soapSignatureMatch(left: SoapSignature, right: SoapSignature): Match {
    for (const key of ['soapAction', 'operation', 'port', 'soapVersion'] as const)
        if (left[key] !== null && right[key] !== null && left[key] !== right[key]) return 'no';
    for (const key of ['portType', 'payload', 'service'] as const)
        if (left[key] !== null && right[key] !== null && !sameQName(left[key], right[key])) return 'no';
    if (
        (left.soapAction && left.soapAction === right.soapAction) ||
        sameQName(left.payload, right.payload) ||
        (left.operation && left.operation === right.operation && sameQName(left.portType, right.portType))
    )
        return 'yes';
    return 'unknown';
}

function soapAddress(value: string | null): string | null {
    const address = value === null ? null : url(value);
    return address && !address.hash ? address.href : null;
}

interface SoapCandidate extends Owned<SoapEndpointFact> {
    configuredBy: string[];
    corroboration: IntegrationEvidence[];
    limitations: string[];
}

function soap(source: Owned<SoapCallFact>, projects: IntegrationProjectFacts[]): IntegrationRelation {
    const call = source.fact;
    const transport = {
        url: call.url,
        soapAction: call.soapAction,
        operation: call.operation,
        portType: call.portType ? JSON.stringify(call.portType) : null,
        payload: call.payload ? JSON.stringify(call.payload) : null,
        service: call.service ? JSON.stringify(call.service) : null,
        port: call.port,
        soapVersion: call.soapVersion,
        targetService: call.targetService,
        sourceBasis: call.basis,
    };
    const base = { protocol: 'soap' as const, transport, configuredBy: [], evidence: [] };
    if (!call.url || call.limitations.length || !(call.soapAction || call.payload || (call.operation && call.portType)))
        return relation(source, {
            ...base,
            resolution: 'unresolved',
            targets: [],
            rule: 'soap.incomplete-call',
            limitations: [
                ...call.limitations,
                'SOAP exige endereço e SOAPAction, QName do payload ou operação com QName de portType resolvidos.',
            ],
        });

    const routes = publicRoutes(call, projects);
    const owners = new Map(
        routes.map((route) => [route.project.projectKey, { project: route.project, configuredBy: route.configuredBy }]),
    );
    const address = soapAddress(call.url);
    // A WSDL can be a client's copied contract. Its address alone never establishes repository ownership.
    if (address)
        for (const project of projects) {
            if (call.targetService && project.settings.serviceId !== call.targetService) continue;
            if (
                project.facts.some(
                    (fact) =>
                        fact.kind === 'soap_endpoint' &&
                        fact.basis === 'code' &&
                        !fact.limitations.length &&
                        soapAddress(fact.url) === address,
                ) &&
                !owners.has(project.projectKey)
            )
                owners.set(project.projectKey, { project, configuredBy: [] });
        }
    if (!owners.size)
        return relation(source, {
            ...base,
            resolution: 'unresolved',
            targets: [],
            rule: 'soap.unknown-service',
            limitations: [
                'Destino sem base pública configurada ou endereço de implementação comprovado; um WSDL isolado não identifica o provedor.',
            ],
        });

    const candidates: SoapCandidate[] = [];
    for (const { project, configuredBy } of owners.values()) {
        for (const fact of project.facts) {
            if (fact.kind !== 'soap_endpoint') continue;
            if (fact.url !== null && (!address || soapAddress(fact.url) !== address)) continue;
            if (soapSignatureMatch(call, fact) !== 'yes') continue;
            candidates.push({
                project,
                fact,
                configuredBy: [...configuredBy],
                corroboration: [],
                limitations: [...fact.limitations],
            });
        }
    }

    // Connect SOAPAction in a binding to a code handler's payload QName, preserving the contract evidence.
    const expanded = candidates.flatMap((candidate): SoapCandidate[] => {
        if (candidate.fact.basis !== 'contract') return [candidate];
        const implementations = candidate.project.facts.filter(
            (fact): fact is SoapEndpointFact =>
                fact.kind === 'soap_endpoint' &&
                fact.basis === 'code' &&
                (fact.url === null || (address !== null && soapAddress(fact.url) === address)) &&
                soapSignatureMatch(candidate.fact, fact) === 'yes' &&
                soapSignatureMatch(call, fact) !== 'no',
        );
        return implementations.length
            ? implementations.map((fact) => ({
                  ...candidate,
                  fact,
                  corroboration: candidate.fact.evidence,
                  limitations: [...candidate.limitations, ...fact.limitations],
              }))
            : [candidate];
    });
    const merged = new Map<string, SoapCandidate>();
    for (const candidate of sortByIdentity(expanded)) {
        const key = identity([
            candidate.project.projectKey,
            candidate.fact.basis,
            candidate.fact.basis === 'code'
                ? (candidate.fact.implementationId ?? candidate.fact.id)
                : candidate.fact.id,
        ]);
        const previous = merged.get(key);
        if (previous) {
            previous.corroboration.push(...candidate.fact.evidence, ...candidate.corroboration);
            previous.limitations.push(...candidate.limitations);
            previous.configuredBy.push(...candidate.configuredBy);
        } else
            merged.set(key, {
                ...candidate,
                configuredBy: [...candidate.configuredBy],
                corroboration: [...candidate.corroboration],
                limitations: [...candidate.limitations],
            });
    }
    const targets = [...merged.values()];
    const one = targets.length === 1 ? targets[0] : undefined;
    const resolution = targets.length > 1 ? 'ambiguous' : one && !one.limitations.length ? 'resolved' : 'unresolved';
    const declared = one?.fact.basis === 'contract';
    return relation(source, {
        protocol: 'soap',
        resolution,
        targets: targets.map(({ project, fact }) => reference(project, fact)),
        rule: `soap.service-address-signature${declared ? '.declared-contract' : one?.corroboration.some((item) => item.kind === 'contract') ? '.contract-corroborated' : ''}`,
        transport: { ...transport, destinationBasis: one?.fact.basis ?? (targets.length ? 'multiple' : null) },
        evidence: targets.flatMap(({ fact, corroboration }) => [...fact.evidence, ...corroboration]),
        configuredBy: [...owners.values()].flatMap(({ configuredBy }) => configuredBy),
        limitations: [
            ...targets.flatMap(({ limitations }) => limitations),
            ...(targets.length > 1 ? ['Há mais de uma operação SOAP compatível; o destino não é único.'] : []),
            ...(!targets.length ? ['Nenhuma operação SOAP compatível comprovada na cobertura analisada.'] : []),
            ...(declared ? ['Destino declarado em contrato; implementação e implantação não comprovadas.'] : []),
        ],
    });
}

/** RabbitMQ topic matching: '*' consumes one word; '#' consumes zero or more words. */
export function matchesTopic(binding: string, routingKey: string): boolean {
    const pattern = binding.split('.');
    const words = routingKey.split('.');
    const memo = new Map<string, boolean>();
    function visit(left: number, right: number): boolean {
        const key = `${left}:${right}`;
        const previous = memo.get(key);
        if (previous !== undefined) return previous;
        let result: boolean;
        if (left === pattern.length) result = right === words.length;
        else if (pattern[left] === '#')
            result = visit(left + 1, right) || (right < words.length && visit(left, right + 1));
        else
            result =
                right < words.length &&
                (pattern[left] === '*' || pattern[left] === words[right]) &&
                visit(left + 1, right + 1);
        memo.set(key, result);
        return result;
    }
    return visit(0, 0);
}

function sameLocation(
    a: { broker: string | null; virtualHost: string | null },
    b: { broker: string | null; virtualHost: string | null },
): boolean {
    return !!a.broker && a.virtualHost !== null && a.broker === b.broker && a.virtualHost === b.virtualHost;
}

function amqp(source: Owned<AmqpPublisherFact>, projects: IntegrationProjectFacts[]): IntegrationRelation {
    const publisher = source.fact;
    const transport = {
        broker: publisher.broker,
        virtualHost: publisher.virtualHost,
        exchange: publisher.exchange,
        routingKey: publisher.routingKey,
        sourceBasis: publisher.basis,
    };
    const base = { protocol: 'amqp' as const, transport, configuredBy: [], evidence: [] };
    if (
        !publisher.broker ||
        publisher.virtualHost === null ||
        publisher.exchange === null ||
        publisher.limitations.length
    )
        return relation(source, {
            ...base,
            resolution: 'unresolved',
            targets: [],
            rule: 'amqp.incomplete-publisher',
            limitations: [...publisher.limitations, 'Broker, virtual host e exchange devem estar resolvidos.'],
        });
    const consumers: Owned<AmqpConsumerFact>[] = [];
    const exchanges: Owned<AmqpExchangeFact>[] = [];
    const bindings: Owned<AmqpBindingFact>[] = [];
    for (const project of projects) {
        for (const fact of project.facts) {
            if (!('broker' in fact) || !sameLocation(publisher, fact)) continue;
            if (fact.kind === 'amqp_consumer') consumers.push({ project, fact });
            if (fact.kind === 'amqp_exchange' && fact.exchange === publisher.exchange)
                exchanges.push({ project, fact });
            if (fact.kind === 'amqp_binding' && fact.exchange === publisher.exchange) bindings.push({ project, fact });
        }
    }
    const types = new Set(
        [...exchanges, ...bindings].map(({ fact }) => fact.exchangeType).filter((type) => type !== null),
    );
    if (publisher.exchange === '') types.add('default');
    if (types.size !== 1)
        return relation(source, {
            ...base,
            resolution: types.size > 1 ? 'ambiguous' : 'unresolved',
            targets: [],
            rule: 'amqp.exchange-type',
            evidence: [...exchanges, ...bindings].flatMap(({ fact }) => fact.evidence),
            limitations: [
                types.size > 1
                    ? 'Declarações incompatíveis para o tipo de exchange no mesmo broker e virtual host.'
                    : 'Tipo do exchange não declarado na cobertura analisada.',
            ],
        });
    const type = [...types][0]!;
    if (type === 'headers' || type === 'unsupported')
        return relation(source, {
            ...base,
            resolution: 'unsupported',
            targets: [],
            rule: `amqp.${type}`,
            evidence: exchanges.flatMap(({ fact }) => fact.evidence),
            limitations: [`Semântica do exchange ${type} não suportada pelo reconciliador.`],
        });
    if (type !== 'fanout' && publisher.routingKey === null)
        return relation(source, {
            ...base,
            resolution: 'unresolved',
            targets: [],
            rule: `amqp.${type}`,
            evidence: exchanges.flatMap(({ fact }) => fact.evidence),
            limitations: ['Routing key dinâmica ou ausente.'],
        });

    const usedBindings: Owned<AmqpBindingFact>[] = [];
    const targets: Owned<AmqpConsumerFact>[] = [];
    const limitations = exchanges.flatMap(({ fact }) => fact.limitations);
    for (const consumer of consumers) {
        if (!consumer.fact.queue) continue;
        if (type === 'default') {
            if (consumer.fact.queue === publisher.routingKey) targets.push(consumer);
            continue;
        }
        for (const binding of bindings) {
            if (binding.fact.queue !== consumer.fact.queue) continue;
            if (binding.fact.limitations.length || (type !== 'fanout' && binding.fact.routingKey === null)) {
                limitations.push(...binding.fact.limitations, 'Binding com configuração incompleta.');
                continue;
            }
            const routes =
                type === 'fanout' ||
                (type === 'direct' && publisher.routingKey === binding.fact.routingKey) ||
                (type === 'topic' && matchesTopic(binding.fact.routingKey!, publisher.routingKey!));
            if (!routes) continue;
            usedBindings.push(binding);
            targets.push(consumer);
        }
    }
    const uniqueTargets = uniqueBy(targets, (target) => identity([target.project.projectKey, target.fact.id]));
    limitations.push(...uniqueTargets.flatMap(({ fact }) => fact.limitations));
    if (!uniqueTargets.length)
        limitations.push('Nenhum caminho completo entre publicador, binding e consumidor foi comprovado.');
    const contractOnly = uniqueTargets.length > 0 && uniqueTargets.every(({ fact }) => fact.basis === 'contract');
    const mixedBasis = uniqueTargets.some(({ fact }) => fact.basis === 'contract') && !contractOnly;
    const resolution = uniqueTargets.length && !limitations.length ? 'resolved' : 'unresolved';
    if (contractOnly) limitations.push('Consumidores declarados em contrato; execução e implantação não comprovadas.');
    if (mixedBasis)
        limitations.push('Parte dos consumidores consta apenas em contratos, sem implementação comprovada.');
    return relation(source, {
        protocol: 'amqp',
        resolution,
        targets: uniqueTargets.map(({ project, fact }) => reference(project, fact)),
        rule: `amqp.broker-vhost-${type}${contractOnly ? '.declared-contract' : ''}`,
        transport: {
            ...transport,
            exchangeType: type,
            delivery: 'potential-route',
            destinationBasis: contractOnly ? 'contract' : mixedBasis ? 'mixed' : 'code',
        },
        evidence: [...exchanges, ...usedBindings, ...uniqueTargets].flatMap(({ fact }) => fact.evidence),
        limitations,
        configuredBy: uniqueBy(
            [source.project, ...uniqueTargets.map(({ project }) => project)],
            (project) => project.projectKey,
        ).flatMap((project) => [
            ...(project.settings.rabbitmq.broker === publisher.broker ? [`${project.projectKey}:rabbitmq.broker`] : []),
            ...(project.settings.rabbitmq.virtualHost === publisher.virtualHost
                ? [`${project.projectKey}:rabbitmq.virtualHost`]
                : []),
        ]),
    });
}

/** Resolve only facts in a closed notebook/environment scope. No network or application code is executed. */
export function reconcileIntegrations(
    projects: IntegrationProjectFacts[],
    unavailable: UnavailableIntegrationProject[] = [],
): ReconciledIntegrations {
    if (new Set(projects.map(({ projectKey }) => projectKey)).size !== projects.length)
        throw new Error('Projetos duplicados no conjunto de integração.');
    const scopes = new Map<
        string,
        { projects: IntegrationProjectFacts[]; unavailable: UnavailableIntegrationProject[] }
    >();
    function scope(notebookId: string, environment: string, groupId?: string) {
        const key = integrationScope(notebookId, environment, groupId);
        if (!scopes.has(key)) scopes.set(key, { projects: [], unavailable: [] });
        return scopes.get(key)!;
    }
    for (const project of projects) {
        if (!project.settings.enabled) continue;
        if (new Set(project.facts.map(({ id }) => id)).size !== project.facts.length)
            throw new Error(`IDs de fatos duplicados: ${project.sourceName}.`);
        for (const fact of project.facts)
            if (!fact.evidence.length || !fact.evidence.some((span) => span.kind === fact.basis))
                throw new Error(`Fato de integração sem evidência ${fact.basis}: ${project.sourceName}/${fact.id}.`);
        scope(project.notebookId, project.settings.environment, project.localGroupId).projects.push(project);
    }
    for (const project of unavailable)
        scope(project.notebookId, project.environment, project.localGroupId).unavailable.push(project);
    const catalogs: IntegrationCatalog[] = [];
    const projections = new Map<string, IntegrationProjection>();
    for (const group of scopes.values()) {
        const scopedProjects = [...group.projects].sort((a, b) => compare(a.projectKey, b.projectKey));
        const first = scopedProjects[0];
        const missing = distinct(group.unavailable);
        const missingFirst = missing[0];
        if (!first && !missingFirst) continue;
        const relations: IntegrationRelation[] = [];
        for (const project of scopedProjects) {
            for (const fact of project.facts) {
                if (fact.kind === 'http_call') relations.push(http({ project, fact }, scopedProjects));
                if (fact.kind === 'amqp_publisher') relations.push(amqp({ project, fact }, scopedProjects));
                if (fact.kind === 'soap_call') relations.push(soap({ project, fact }, scopedProjects));
            }
        }
        const ordered = distinct(relations);
        const localGroupId = first?.localGroupId ?? missingFirst?.localGroupId;
        const body = {
            schemaVersion: 1 as const,
            ...(localGroupId ? { localGroupId } : {}),
            notebookId: first?.notebookId ?? missingFirst!.notebookId,
            environment: first?.settings.environment ?? missingFirst!.environment,
            projects: scopedProjects.map(dependency),
            relations: ordered,
            unavailableProjects: missing,
        };
        catalogs.push({ ...body, fingerprint: identity(body) });
        for (const project of scopedProjects) {
            const relevant = ordered.filter(
                (item) =>
                    item.source.projectKey === project.projectKey ||
                    item.targets.some((target) => target.projectKey === project.projectKey) ||
                    item.configuredBy.some((setting) => setting.startsWith(`${project.projectKey}:`)) ||
                    item.evidence.some(
                        (span) =>
                            span.repoIdentity === project.snapshot.repo_identity &&
                            span.snapshotId === project.snapshot.snapshot_id,
                    ),
            );
            const dependencies = scopedProjects.filter(
                (other) =>
                    other.projectKey === project.projectKey ||
                    relevant.some(
                        (item) =>
                            item.source.projectKey === other.projectKey ||
                            item.targets.some((target) => target.projectKey === other.projectKey) ||
                            item.configuredBy.some((setting) => setting.startsWith(`${other.projectKey}:`)) ||
                            item.evidence.some(
                                (span) =>
                                    span.repoIdentity === other.snapshot.repo_identity &&
                                    span.snapshotId === other.snapshot.snapshot_id,
                            ),
                    ),
            );
            const content = {
                schemaVersion: 1 as const,
                projectKey: project.projectKey,
                environment: project.settings.environment,
                settingsFingerprint: identity(
                    dependencies.map((item) => [
                        item.projectKey,
                        { ...item.settings, httpBaseUrls: [...item.settings.httpBaseUrls].sort() },
                    ]),
                ),
                facts: sortByIdentity(project.facts),
                relations: relevant,
                diagnostics: distinct(project.diagnostics),
                filesAnalyzed: [...new Set(project.filesAnalyzed)].sort(),
                filesUnsupported: [...new Set(project.filesUnsupported)].sort(),
                dependencies: dependencies.map(dependency),
                unavailableProjects: missing,
            };
            projections.set(project.projectKey, { ...content, fingerprint: identity(content) });
        }
    }
    return { catalogs: sortByIdentity(catalogs), projections };
}
