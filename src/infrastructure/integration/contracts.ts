import type {
    ExchangeType,
    HttpConstraints,
    IntegrationConfiguration,
    IntegrationEvidence,
    IntegrationExtraction,
    IntegrationFact,
    IntegrationInput,
} from '../../domain/integration.ts';
import { isRecord } from '../../shared/validation.ts';
import { factId, resolvePlaceholders, sourceEvidence, uniqueEvidence } from './source.ts';

const encode = (value: string) => value.replace(/~/g, '~0').replace(/\//g, '~1');
const verbs = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace']);
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
type ObjectValue = Record<string, unknown>;
type NewFact = {
    [Kind in IntegrationFact['kind']]: Omit<
        Extract<IntegrationFact, { kind: Kind }>,
        'id' | 'basis' | 'evidence' | 'limitations'
    >;
}[IntegrationFact['kind']];

/** Existing declarations are retained as contract evidence; they never prove an implementation or deployment. */
export function extractContracts(
    input: IntegrationInput,
    configuration: IntegrationConfiguration,
): IntegrationExtraction {
    const result: IntegrationExtraction = { facts: [], diagnostics: [], filesAnalyzed: [], filesUnsupported: [] };
    for (const document of configuration.documents) {
        if (!isRecord(document.data)) continue;
        const data = document.data;
        if (typeof data.openapi !== 'string' && typeof data.asyncapi !== 'string' && typeof data.swagger !== 'string')
            continue;
        const contractEvidence = (pointer: string): IntegrationEvidence => {
            const located = document.pointers.get(pointer) ?? document.evidence;
            return sourceEvidence(
                input,
                document.path,
                located.first,
                Math.min(located.last, located.first + 7),
                'contract',
            );
        };
        const diagnostic = (code: string, message: string, pointer = '') =>
            result.diagnostics.push({ code, message, path: document.path, evidence: [contractEvidence(pointer)] });
        const resolveRef = (
            value: unknown,
            pointer: string,
            visited = new Set<string>(),
        ): { value: ObjectValue | null; pointer: string; evidence: IntegrationEvidence[] } => {
            if (!isRecord(value)) return { value: null, pointer, evidence: [contractEvidence(pointer)] };
            if (value.$ref === undefined) return { value, pointer, evidence: [contractEvidence(pointer)] };
            const reference = text(value.$ref);
            if (!reference?.startsWith('#/') || visited.has(reference) || visited.size > 12) {
                diagnostic(
                    'CONTRACT_REFERENCE_UNRESOLVED',
                    'Referência externa, circular ou não suportada; nenhum documento externo foi acessado.',
                    `${pointer}/$ref`,
                );
                return { value: null, pointer, evidence: [contractEvidence(`${pointer}/$ref`)] };
            }
            let target: unknown = data;
            for (const segment of reference
                .slice(2)
                .split('/')
                .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))) {
                if (isRecord(target) && Object.hasOwn(target, segment)) target = target[segment];
                else {
                    target = null;
                    break;
                }
            }
            const resolved = resolveRef(target, reference.slice(1), new Set([...visited, reference]));
            return {
                ...resolved,
                evidence: uniqueEvidence([contractEvidence(`${pointer}/$ref`), ...resolved.evidence]),
            };
        };
        const add = (fact: NewFact, pointer: string, evidence: IntegrationEvidence[], limitations: string[]) => {
            const proof = contractEvidence(pointer);
            // Call sites below construct a discriminated member; the union boundary only adds shared fields.
            result.facts.push({
                ...fact,
                id: factId(input, fact.kind, document.path, proof.first, proof.last, [pointer, fact]),
                basis: 'contract',
                evidence: uniqueEvidence([proof, ...evidence]),
                limitations,
            } as IntegrationFact);
        };
        const stringValue = (value: unknown): string | null => {
            if (typeof value !== 'string') return null;
            return resolvePlaceholders(value, configuration).value;
        };
        const brokerLocation = (
            channel: ObjectValue,
            pointer: string,
        ): { broker: string | null; virtualHost: string | null; evidence: IntegrationEvidence[] } => {
            const candidates: Array<{ broker: string; evidence: IntegrationEvidence[] }> = [];
            const servers: Array<{ value: unknown; pointer: string; evidence: IntegrationEvidence[] }> = [];
            if (Array.isArray(channel.servers)) {
                for (const [index, server] of channel.servers.entries()) {
                    const referencePointer = `${pointer}/servers/${index}`;
                    servers.push({
                        value: typeof server === 'string' && isRecord(data.servers) ? data.servers[server] : server,
                        pointer: typeof server === 'string' ? `/servers/${encode(server)}` : referencePointer,
                        evidence: [contractEvidence(referencePointer)],
                    });
                }
            } else if (isRecord(data.servers)) {
                for (const [name, value] of Object.entries(data.servers))
                    servers.push({ value, pointer: `/servers/${encode(name)}`, evidence: [] });
            }
            for (const server of servers) {
                const selected = resolveRef(server.value, server.pointer);
                if (!selected.value || !/^amqps?$/.test(text(selected.value.protocol) ?? '')) continue;
                const hostField = selected.value.host === undefined ? 'url' : 'host';
                const rawHost = text(selected.value[hostField]);
                const resolvedHost = rawHost === null ? null : resolvePlaceholders(rawHost, configuration);
                const host = resolvedHost?.value;
                if (!host || /[{}]/.test(host) || /^[a-z][a-z\d+.-]*:\/\/[^/\s]*@/i.test(host)) continue;
                candidates.push({
                    broker: host,
                    evidence: [
                        ...server.evidence,
                        ...selected.evidence,
                        contractEvidence(`${selected.pointer}/protocol`),
                        contractEvidence(`${selected.pointer}/${hostField}`),
                        ...(resolvedHost?.evidence ?? []),
                    ],
                });
            }
            const unique = [...new Set(candidates.map((candidate) => candidate.broker))];
            const configuredHost =
                configuration.properties.get('spring.rabbitmq.addresses') ??
                configuration.properties.get('spring.rabbitmq.host');
            const host = configuredHost ? resolvePlaceholders(configuredHost.value, configuration).value : null;
            const configuredVhost = configuration.properties.get('spring.rabbitmq.virtual-host');
            return {
                broker: input.settings.rabbitmq.broker ?? (unique.length === 1 ? unique[0]! : host),
                virtualHost:
                    input.settings.rabbitmq.virtualHost ??
                    (configuredVhost ? resolvePlaceholders(configuredVhost.value, configuration).value : null),
                evidence: uniqueEvidence([
                    ...candidates.flatMap((candidate) => candidate.evidence),
                    ...(configuredHost?.evidence ?? []),
                    ...(configuredVhost?.evidence ?? []),
                ]),
            };
        };

        if (typeof data.openapi === 'string') {
            if (!/^3\./.test(data.openapi) || !isRecord(data.paths)) {
                result.filesUnsupported.push(document.path);
                diagnostic('OPENAPI_VERSION_UNSUPPORTED', 'A extração HTTP suporta documentos OpenAPI 3 com paths.');
                continue;
            }
            result.filesAnalyzed.push(document.path);
            for (const [route, rawPath] of Object.entries(data.paths)) {
                const pathPointer = `/paths/${encode(route)}`;
                const pathItem = resolveRef(rawPath, pathPointer);
                if (!pathItem.value) continue;
                for (const [verb, rawOperation] of Object.entries(pathItem.value)) {
                    if (!verbs.has(verb) || !isRecord(rawOperation)) continue;
                    const pointer = `${pathItem.pointer}/${verb}`;
                    const constraints: HttpConstraints = { params: [], headers: [], consumes: [], produces: [] };
                    const evidence = [...pathItem.evidence];
                    let complete = true;
                    const collectParameters = (parameters: unknown, basePointer: string) => {
                        if (parameters === undefined) return;
                        if (!Array.isArray(parameters)) {
                            complete = false;
                            return;
                        }
                        for (const [index, parameter] of parameters.entries()) {
                            const resolved = resolveRef(parameter, `${basePointer}/${index}`);
                            if (!resolved.value) {
                                complete = false;
                                continue;
                            }
                            const name = text(resolved.value.name);
                            if (
                                resolved.value.required === true &&
                                name &&
                                (resolved.value.in === 'query' || resolved.value.in === 'header')
                            ) {
                                constraints[resolved.value.in === 'query' ? 'params' : 'headers'].push(
                                    resolved.value.in === 'header' ? name.toLowerCase() : name,
                                );
                                evidence.push(...resolved.evidence);
                            }
                        }
                    };
                    collectParameters(pathItem.value.parameters, `${pathItem.pointer}/parameters`);
                    collectParameters(rawOperation.parameters, `${pointer}/parameters`);
                    if (rawOperation.requestBody !== undefined) {
                        const request = resolveRef(rawOperation.requestBody, `${pointer}/requestBody`);
                        if (!request.value) complete = false;
                        else if (isRecord(request.value.content) && request.value.required === true) {
                            constraints.consumes = Object.keys(request.value.content).sort();
                            evidence.push(...request.evidence);
                        }
                    }
                    const limitations = [
                        'Interface declarada por contrato; implementação e implantação não comprovadas.',
                    ];
                    if (!complete) limitations.push('Condições do contrato não foram completamente resolvidas.');
                    add(
                        {
                            kind: 'http_endpoint',
                            method: verb.toUpperCase(),
                            path: complete && route.startsWith('/') ? route : null,
                            constraints,
                            ...(typeof rawOperation.operationId === 'string'
                                ? { symbol: rawOperation.operationId }
                                : {}),
                        },
                        pointer,
                        evidence,
                        limitations,
                    );
                }
            }
            continue;
        }
        if (typeof data.swagger === 'string') {
            result.filesUnsupported.push(document.path);
            diagnostic('OPENAPI_VERSION_UNSUPPORTED', 'Swagger 2 não foi convertido implicitamente em OpenAPI 3.');
            continue;
        }
        if (typeof data.asyncapi !== 'string' || !/^[23]\./.test(data.asyncapi) || !isRecord(data.channels)) {
            result.filesUnsupported.push(document.path);
            diagnostic(
                'ASYNCAPI_VERSION_UNSUPPORTED',
                'A extração de mensageria suporta canais AMQP de AsyncAPI 2 ou 3.',
            );
            continue;
        }
        result.filesAnalyzed.push(document.path);
        const isV3 = data.asyncapi.startsWith('3.');
        for (const [channelName, rawChannel] of Object.entries(data.channels)) {
            const pointer = `/channels/${encode(channelName)}`;
            const resolvedChannel = resolveRef(rawChannel, pointer);
            const channel = resolvedChannel.value;
            if (!channel || !isRecord(channel.bindings) || !isRecord(channel.bindings.amqp)) continue;
            const amqp = channel.bindings.amqp;
            const location = brokerLocation(channel, resolvedChannel.pointer);
            const exchangeDeclaration = isRecord(amqp.exchange) ? amqp.exchange : null;
            const queueDeclaration = isRecord(amqp.queue) ? amqp.queue : null;
            const exchange = stringValue(exchangeDeclaration?.name);
            const queue = stringValue(queueDeclaration?.name);
            const exchangeType = text(exchangeDeclaration?.type);
            const type: ExchangeType | null =
                exchangeType === null
                    ? null
                    : ['direct', 'topic', 'fanout', 'default', 'headers'].includes(exchangeType)
                      ? (exchangeType as ExchangeType)
                      : 'unsupported';
            const vhost =
                input.settings.rabbitmq.virtualHost ??
                stringValue(exchangeDeclaration?.vhost ?? queueDeclaration?.vhost) ??
                location.virtualHost;
            const channelType = amqp.is === undefined ? 'routingKey' : amqp.is;
            const address = stringValue(isV3 ? channel.address : channelName);
            const routingKey =
                channelType === 'routingKey' && address !== null && !/[{}]/.test(address) ? address : null;
            const base = { broker: location.broker, virtualHost: vhost };
            const evidence = [
                ...resolvedChannel.evidence,
                ...location.evidence,
                contractEvidence(`${resolvedChannel.pointer}/bindings/amqp`),
                ...['is', 'exchange/name', 'exchange/type', 'exchange/vhost', 'queue/name', 'queue/vhost']
                    .map((field) => `${resolvedChannel.pointer}/bindings/amqp/${field}`)
                    .filter((field) => document.pointers.has(field))
                    .map(contractEvidence),
                ...(isV3 && document.pointers.has(`${resolvedChannel.pointer}/address`)
                    ? [contractEvidence(`${resolvedChannel.pointer}/address`)]
                    : []),
            ];
            const limitations = ['Topologia/operação declarada por contrato; execução não observada.'];
            if (!base.broker || !base.virtualHost)
                limitations.push('Identidade do broker ou virtual host não informada.');
            if (exchangeDeclaration)
                add(
                    { kind: 'amqp_exchange', ...base, exchange, exchangeType: type },
                    `${pointer}/bindings/amqp/exchange`,
                    evidence,
                    limitations,
                );
            if (queueDeclaration)
                add({ kind: 'amqp_queue', ...base, queue }, `${pointer}/bindings/amqp/queue`, evidence, limitations);
            // A channel declaring an exchange is not proof of a queue binding. Bindings need implementation/topology evidence.
            const operations: Array<{ action: 'send' | 'receive'; pointer: string; name: string }> = [];
            if (!isV3) {
                // In v2, operations describe what other applications can do to
                // this application; v3 action describes this application's role.
                if (isRecord(channel.publish))
                    operations.push({
                        action: 'receive',
                        pointer: `${resolvedChannel.pointer}/publish`,
                        name: text(channel.publish.operationId) ?? channelName,
                    });
                if (isRecord(channel.subscribe))
                    operations.push({
                        action: 'send',
                        pointer: `${resolvedChannel.pointer}/subscribe`,
                        name: text(channel.subscribe.operationId) ?? channelName,
                    });
            } else if (isRecord(data.operations)) {
                for (const [name, operation] of Object.entries(data.operations)) {
                    if (
                        !isRecord(operation) ||
                        !['send', 'receive'].includes(String(operation.action)) ||
                        !isRecord(operation.channel) ||
                        operation.channel.$ref !== `#${pointer}`
                    )
                        continue;
                    operations.push({
                        action: operation.action as 'send' | 'receive',
                        pointer: `/operations/${encode(name)}`,
                        name,
                    });
                }
            }
            for (const operation of operations) {
                if (operation.action === 'send')
                    add(
                        { kind: 'amqp_publisher', ...base, exchange, routingKey, symbol: operation.name },
                        operation.pointer,
                        evidence,
                        limitations,
                    );
                else
                    add(
                        { kind: 'amqp_consumer', ...base, queue, symbol: operation.name },
                        operation.pointer,
                        evidence,
                        limitations,
                    );
            }
        }
    }
    result.filesAnalyzed = [...new Set(result.filesAnalyzed)].sort();
    result.filesUnsupported = [...new Set(result.filesUnsupported)].sort();
    return result;
}
