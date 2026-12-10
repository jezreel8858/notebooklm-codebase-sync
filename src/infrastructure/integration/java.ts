import type { CstNode, IToken } from 'java-parser';
import type {
    AmqpBindingFact,
    AmqpExchangeFact,
    AmqpQueueFact,
    ExchangeType,
    HttpConstraints,
    IntegrationConfiguration,
    IntegrationEvidence,
    IntegrationExtraction,
    IntegrationFact,
    IntegrationInput,
    ResolvedIntegrationValue,
} from '../../domain/integration.ts';
import { hashIdentity } from '../../shared/identity.ts';
import { compare } from '../../domain/paths.ts';
import { resolvePlaceholders, sourceEvidence, sourceText, uniqueEvidence } from './source.ts';
import {
    annotationFromNode,
    annotations,
    childNodes,
    descendants,
    firstNode,
    isImported,
    matchingClose,
    nodeTokens,
    parseJava,
    splitTokens,
    stripParentheses,
    textOf,
    type JavaAnnotation,
    type JavaUnit,
} from './java-syntax.ts';

const SPRING_WEB = 'org.springframework.web.bind.annotation.';
const AMQP_CORE = 'org.springframework.amqp.core.';
const AMQP_ANNOTATIONS = 'org.springframework.amqp.rabbit.annotation.';
const RABBIT_TEMPLATE = 'org.springframework.amqp.rabbit.core.RabbitTemplate';
const REST_TEMPLATE = 'org.springframework.web.client.RestTemplate';
const MAPPING_METHODS: Record<string, string> = {
    GetMapping: 'GET',
    PostMapping: 'POST',
    PutMapping: 'PUT',
    PatchMapping: 'PATCH',
    DeleteMapping: 'DELETE',
};
const EXCHANGE_TYPES: Record<string, ExchangeType> = {
    DirectExchange: 'direct',
    TopicExchange: 'topic',
    FanoutExchange: 'fanout',
    HeadersExchange: 'headers',
};
const TYPE_DECLARATIONS = new Set(['classDeclaration', 'interfaceDeclaration']);
const METHODS = new Set(['methodDeclaration', 'interfaceMethodDeclaration']);

interface JavaField {
    name: string;
    type: string;
    value: IToken[] | null;
    injected: IToken[] | null;
    immutable: boolean;
    customInjection: boolean;
    node: CstNode;
    writes: CstNode[];
}

interface JavaMethod {
    name: string;
    node: CstNode;
    annotations: JavaAnnotation[];
    parameters: Map<string, string>;
    shadowed: Set<string>;
    body: CstNode | null;
    writtenNames: Set<string>;
}

interface JavaContext {
    input: IntegrationInput;
    configuration: IntegrationConfiguration;
    path: string;
    unit: JavaUnit;
    declaration: CstNode;
    className: string;
    symbol: string;
    annotations: JavaAnnotation[];
    fields: Map<string, JavaField>;
    methods: JavaMethod[];
    result: IntegrationExtraction;
}

interface Mapping {
    paths: ResolvedIntegrationValue[];
    methods: string[];
    constraints: HttpConstraints;
    evidence: IntegrationEvidence[];
    limitations: string[];
}

type FactWithoutId = IntegrationFact extends infer T ? (T extends IntegrationFact ? Omit<T, 'id'> : never) : never;
type BeanFact = AmqpQueueFact | AmqpExchangeFact;

function evidence(context: JavaContext, node: CstNode): IntegrationEvidence {
    return sourceEvidence(context.input, context.path, node.location.startLine, node.location.endLine);
}

function tokenEvidence(context: JavaContext, tokens: readonly IToken[]): IntegrationEvidence[] {
    const first = tokens[0];
    const last = tokens.at(-1);
    return first && last ? [sourceEvidence(context.input, context.path, first.startLine, last.endLine)] : [];
}

function unresolved(reason: string, evidence: IntegrationEvidence[] = []): ResolvedIntegrationValue {
    return { value: null, evidence, unresolved: [reason] };
}

function literal(value: string, evidence: IntegrationEvidence[] = []): ResolvedIntegrationValue {
    return { value, evidence, unresolved: [] };
}

function methodAt(context: JavaContext, offset: number): JavaMethod | undefined {
    return context.methods.find(
        ({ body }) => body && body.location.startOffset <= offset && offset <= body.location.endOffset,
    );
}

/** Explicit writes are syntax facts; no control flow or runtime value is inferred. */
function assignmentTargets(unit: JavaUnit, scope: CstNode): Array<{ target: string; node: CstNode }> {
    const result: Array<{ target: string; node: CstNode }> = [];
    for (const node of descendants(scope, new Set(['binaryExpression', 'unaryExpression']), true)) {
        let target: CstNode | undefined;
        if (node.name === 'binaryExpression' && node.children.AssignmentOperator) {
            target = childNodes(node).find((child) => child.name === 'unaryExpression');
        } else if (
            node.name === 'unaryExpression' &&
            [...(node.children.UnaryPrefixOperator ?? []), ...(node.children.UnarySuffixOperator ?? [])].some(
                (token) => 'image' in token && ['++', '--'].includes(token.image),
            )
        ) {
            target = childNodes(node).find((child) => child.name === 'primary');
        }
        if (target) result.push({ target: textOf(stripParentheses(nodeTokens(unit, target))), node });
    }
    return result;
}

function markFieldWrites(context: JavaContext): void {
    for (const write of assignmentTargets(context.unit, context.declaration)) {
        const qualified = write.target.startsWith('this.') || write.target.startsWith(`${context.className}.`);
        const name = qualified ? write.target.slice(write.target.indexOf('.') + 1) : write.target;
        const field = context.fields.get(name);
        // Blank final fields can be initialized by constructor injection; they cannot be reassigned in Java.
        if (!field || (field.immutable && !field.injected)) continue;
        const method = methodAt(context, write.node.location.startOffset);
        if (!qualified && method?.parameters.has(name)) continue;
        field.writes.push(write.node);
    }
}

function decodeString(image: string): string | null {
    if (!image.startsWith('"') || !image.endsWith('"') || image.startsWith('"""')) return null;
    let result = '';
    for (let index = 1; index < image.length - 1; index++) {
        const char = image[index]!;
        if (char !== '\\') {
            result += char;
            continue;
        }
        const escaped = image[++index];
        const known: Record<string, string> = {
            b: '\b',
            t: '\t',
            n: '\n',
            f: '\f',
            r: '\r',
            '"': '"',
            "'": "'",
            '\\': '\\',
            s: ' ',
        };
        if (escaped !== undefined && Object.hasOwn(known, escaped)) result += known[escaped];
        else if (escaped === 'u') {
            while (image[index + 1] === 'u') index++;
            const hex = image.slice(index + 1, index + 5);
            if (!/^[a-f\d]{4}$/i.test(hex)) return null;
            result += String.fromCharCode(Number.parseInt(hex, 16));
            index += 4;
        } else return null;
    }
    return result;
}

function evaluate(
    context: JavaContext,
    raw: readonly IToken[] | undefined,
    seen = new Set<string>(),
): ResolvedIntegrationValue {
    if (!raw?.length) return unresolved('Expressão ausente.');
    const tokens = stripParentheses(raw);
    const ownEvidence = tokenEvidence(context, tokens);
    const terms = splitTokens(tokens, '+');
    if (terms.length > 1) {
        const values = terms.map((term) => evaluate(context, term, new Set(seen)));
        return {
            value: values.every((item) => item.value !== null) ? values.map((item) => item.value).join('') : null,
            evidence: uniqueEvidence(values.flatMap((item) => item.evidence)),
            unresolved: [...new Set(values.flatMap((item) => item.unresolved))],
        };
    }
    if (tokens.length === 1) {
        const decoded = decodeString(tokens[0]!.image);
        if (decoded !== null) {
            const resolved = resolvePlaceholders(decoded, context.configuration);
            return { ...resolved, evidence: uniqueEvidence([...ownEvidence, ...resolved.evidence]) };
        }
    }
    let name = textOf(tokens);
    const qualified = name.startsWith('this.') || name.startsWith(`${context.className}.`);
    if (name.startsWith('this.')) name = name.slice(5);
    if (name.startsWith(`${context.className}.`)) name = name.slice(context.className.length + 1);
    const method = methodAt(context, tokens[0]!.startOffset);
    if (!qualified && (method?.parameters.has(name) || method?.shadowed.has(name))) {
        return unresolved('Parâmetro ou variável local Java sombreia o campo; valor não resolvido.', ownEvidence);
    }
    const field = context.fields.get(name);
    if (!field || (!field.immutable && !field.injected) || seen.has(name))
        return unresolved('Expressão Java dinâmica ou constante fora do escopo.', ownEvidence);
    if (field.writes.length) {
        return unresolved('Campo Java possui reatribuição explícita; valor inicial não comprovado.', [
            ...ownEvidence,
            evidence(context, field.node),
            ...field.writes.map((node) => evidence(context, node)),
        ]);
    }
    seen.add(name);
    const resolved = evaluate(context, field.injected ?? field.value ?? undefined, seen);
    return {
        ...resolved,
        evidence: uniqueEvidence([...ownEvidence, evidence(context, field.node), ...resolved.evidence]),
    };
}

function values(
    context: JavaContext,
    tokens: readonly IToken[] | undefined,
    fallback?: string,
): ResolvedIntegrationValue[] {
    if (!tokens?.length) return fallback === undefined ? [unresolved('Valor ausente.')] : [literal(fallback)];
    const inner = tokens[0]?.image === '{' && tokens.at(-1)?.image === '}' ? tokens.slice(1, -1) : tokens;
    const items = splitTokens(inner);
    return items.length
        ? items.map((item) => evaluate(context, item))
        : fallback === undefined
          ? []
          : [literal(fallback)];
}

function addFact(context: JavaContext, fact: FactWithoutId): IntegrationFact {
    const applicableAnnotations = [
        ...context.annotations,
        ...context.methods
            .filter((method) => `${context.symbol}.${method.name}` === fact.symbol)
            .flatMap((method) => method.annotations),
    ];
    const conditional = applicableAnnotations.filter((annotation) => {
        const imported = context.unit.imports.get(annotation.name) ?? annotation.name;
        return (
            isImported(context.unit, annotation.name, 'org.springframework.context.annotation.Profile') ||
            (imported.startsWith('org.springframework.') && imported.split('.').at(-1)?.startsWith('Conditional'))
        );
    });
    const normalized = {
        ...fact,
        evidence: uniqueEvidence([
            ...fact.evidence,
            ...conditional.map((annotation) => evidence(context, annotation.node)),
        ]),
        limitations: [
            ...new Set([
                ...fact.limitations,
                ...(conditional.length ? ['Ativação condicional de bean/perfil não avaliada.'] : []),
            ]),
        ].sort(),
    };
    const result = { id: hashIdentity([context.input.projectKey, normalized]), ...normalized } as IntegrationFact;
    context.result.facts.push(result);
    return result;
}

function diagnostic(context: JavaContext, code: string, message: string, node?: CstNode): void {
    context.result.diagnostics.push({
        code,
        message,
        path: context.path,
        ...(node ? { evidence: [evidence(context, node)] } : {}),
    });
}

function importedAnnotation(
    context: JavaContext,
    annotations: JavaAnnotation[],
    expected: string,
): JavaAnnotation | undefined {
    return annotations.find((annotation) => isImported(context.unit, annotation.name, expected));
}

function readFields(unit: JavaUnit, declaration: CstNode): Map<string, JavaField> {
    const result = new Map<string, JavaField>();
    for (const node of descendants(declaration, new Set(['fieldDeclaration', 'constantDeclaration']), true)) {
        const type = firstNode(node, 'unannType');
        const modifiers = annotations(
            unit,
            node,
            node.name === 'constantDeclaration' ? 'constantModifier' : 'fieldModifier',
        );
        const injected =
            modifiers
                .find((annotation) =>
                    isImported(unit, annotation.name, 'org.springframework.beans.factory.annotation.Value'),
                )
                ?.arguments.get('value') ?? null;
        const immutable =
            node.name === 'constantDeclaration' || nodeTokens(unit, node).some((token) => token.image === 'final');
        for (const variable of descendants(node, new Set(['variableDeclarator']))) {
            const identifier = firstNode(variable, 'variableDeclaratorId');
            const initializer = firstNode(variable, 'variableInitializer');
            if (!identifier) continue;
            const name = nodeTokens(unit, identifier)[0]?.image;
            if (!name) continue;
            result.set(name, {
                name,
                type: type ? textOf(nodeTokens(unit, type)) : '',
                value: initializer ? nodeTokens(unit, initializer) : null,
                injected,
                immutable,
                customInjection: modifiers.some((annotation) =>
                    isImported(unit, annotation.name, 'org.springframework.beans.factory.annotation.Qualifier'),
                ),
                node,
                writes: [],
            });
        }
    }
    return result;
}

function readMethods(unit: JavaUnit, declaration: CstNode): JavaMethod[] {
    const result: JavaMethod[] = [];
    for (const node of descendants(declaration, METHODS, true)) {
        const declarator = firstNode(node, 'methodDeclarator');
        const name = declarator?.children.Identifier?.[0];
        if (!name || !('image' in name)) continue;
        const parameters = new Map<string, string>();
        const shadowed = new Set<string>();
        const body = firstNode(node, 'methodBody') ?? null;
        for (const parameter of descendants(
            declarator!,
            new Set(['variableParaRegularParameter', 'variableArityParameter']),
        )) {
            const identifier = firstNode(parameter, 'variableDeclaratorId');
            const nameToken = parameter.children.Identifier?.[0];
            const type = firstNode(parameter, 'unannType');
            const name = identifier
                ? textOf(nodeTokens(unit, identifier))
                : nameToken && 'image' in nameToken
                  ? nameToken.image
                  : null;
            if (name && type) parameters.set(name, textOf(nodeTokens(unit, type)));
        }
        if (body) {
            for (const identifier of descendants(body, new Set(['variableDeclaratorId']), true))
                shadowed.add(nodeTokens(unit, identifier)[0]!.image);
            for (const lambda of descendants(
                body,
                new Set(['lambdaParameters', 'inferredLambdaParameterList']),
                true,
            )) {
                for (const token of lambda.children.Identifier ?? []) if ('image' in token) shadowed.add(token.image);
            }
        }
        result.push({
            name: name.image,
            node,
            annotations: annotations(
                unit,
                node,
                node.name === 'interfaceMethodDeclaration' ? 'interfaceMethodModifier' : 'methodModifier',
            ),
            parameters,
            shadowed,
            body,
            writtenNames: new Set(body ? assignmentTargets(unit, body).map(({ target }) => target) : []),
        });
    }
    return result;
}

function mapping(context: JavaContext, candidates: JavaAnnotation[]): Mapping | null {
    const found = candidates.filter((annotation) =>
        ['RequestMapping', ...Object.keys(MAPPING_METHODS)].some((name) =>
            isImported(context.unit, annotation.name, `${SPRING_WEB}${name}`),
        ),
    );
    if (!found.length) return null;
    const annotation = found[0]!;
    const evidenceList = [evidence(context, annotation.node)];
    const limitations: string[] = [];
    if (found.length > 1) limitations.push('Múltiplas anotações de mapeamento no mesmo elemento.');
    const name = annotation.name.split('.').at(-1)!;
    const methodTokens = annotation.arguments.get('method');
    const methods =
        name === 'RequestMapping'
            ? methodTokens?.length
                ? splitTokens(methodTokens[0]?.image === '{' ? methodTokens.slice(1, -1) : methodTokens).map(
                      (part) => textOf(part).split('.').at(-1)!,
                  )
                : ['*']
            : [MAPPING_METHODS[name]!];
    if (
        methods.some(
            (method) =>
                !['*', 'GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'CONNECT', 'OPTIONS', 'TRACE', 'PATCH'].includes(method),
        )
    )
        limitations.push('Método HTTP não resolvido.');
    const paths = values(context, annotation.arguments.get('path') ?? annotation.arguments.get('value'), '');
    const constraints: HttpConstraints = { params: [], headers: [], consumes: [], produces: [] };
    for (const key of ['params', 'headers', 'consumes', 'produces'] as const) {
        const tokens = annotation.arguments.get(key);
        if (!tokens) continue;
        for (const value of values(context, tokens)) {
            if (value.value !== null) constraints[key].push(value.value);
            evidenceList.push(...value.evidence);
            limitations.push(...value.unresolved);
        }
    }
    return { paths, methods, constraints, evidence: uniqueEvidence(evidenceList), limitations };
}

function joinPath(...parts: string[]): string {
    return `/${parts
        .map((part) => part.replace(/^\/+|\/+$/g, ''))
        .filter(Boolean)
        .join('/')}`;
}

function httpMappings(context: JavaContext): void {
    const feign = importedAnnotation(context, context.annotations, 'org.springframework.cloud.openfeign.FeignClient');
    const controller =
        importedAnnotation(context, context.annotations, `${SPRING_WEB}RestController`) ??
        importedAnnotation(context, context.annotations, 'org.springframework.stereotype.Controller');
    if (!feign && !controller) return;
    const parent = mapping(context, context.annotations);
    const contextPath = context.configuration.properties.get('server.servlet.context-path');
    const uncertainConfiguration = context.configuration.diagnostics.some((item) =>
        ['CONFIGURATION_APPLICATION_UNRESOLVED', 'CONFIGURATION_PROFILE_UNRESOLVED'].includes(item.code),
    );
    const basePath = contextPath
        ? resolvePlaceholders(contextPath.value, context.configuration)
        : uncertainConfiguration
          ? unresolved('Contexto HTTP não resolvido: configuração ou perfil da aplicação indisponível.')
          : literal('');
    const feignName = feign ? evaluate(context, feign.arguments.get('name') ?? feign.arguments.get('value')) : null;
    const feignUrl = feign?.arguments.has('url') ? evaluate(context, feign.arguments.get('url')) : null;
    const feignPath = feign?.arguments.has('path') ? evaluate(context, feign.arguments.get('path')) : literal('');
    const inherited =
        descendants(context.declaration, new Set(['classExtends', 'classImplements', 'interfaceExtends']), true)
            .length > 0;
    for (const method of context.methods) {
        const own = mapping(context, method.annotations);
        if (!own) continue;
        const methods =
            parent && !parent.methods.includes('*')
                ? own.methods.includes('*')
                    ? parent.methods
                    : own.methods.filter((item) => parent.methods.includes(item))
                : own.methods;
        if (!methods.length) {
            diagnostic(
                context,
                'java_http_conflicting_methods',
                'Mapeamentos de classe e método não têm método HTTP comum.',
                method.node,
            );
            continue;
        }
        for (const prefix of parent?.paths ?? [literal('')])
            for (const endpoint of own.paths)
                for (const verb of methods) {
                    const constraints = {
                        params: [...(parent?.constraints.params ?? []), ...own.constraints.params],
                        headers: [...(parent?.constraints.headers ?? []), ...own.constraints.headers],
                        consumes: own.constraints.consumes.length
                            ? own.constraints.consumes
                            : (parent?.constraints.consumes ?? []),
                        produces: own.constraints.produces.length
                            ? own.constraints.produces
                            : (parent?.constraints.produces ?? []),
                    };
                    const common = {
                        basis: 'code' as const,
                        symbol: `${context.symbol}.${method.name}`,
                        method: verb,
                        constraints,
                        evidence: [
                            ...(parent?.evidence ?? []),
                            ...own.evidence,
                            ...prefix.evidence,
                            ...endpoint.evidence,
                            ...(feign ? [evidence(context, feign.node)] : [evidence(context, controller!.node)]),
                        ],
                        limitations: [
                            ...(parent?.limitations ?? []),
                            ...own.limitations,
                            ...prefix.unresolved,
                            ...endpoint.unresolved,
                            ...(inherited ? ['Mapeamentos herdados de classes/interfaces não resolvidos.'] : []),
                        ],
                    };
                    if (feign) {
                        const pathKnown = prefix.value !== null && endpoint.value !== null && feignPath.value !== null;
                        const route = pathKnown ? joinPath(feignPath.value!, prefix.value!, endpoint.value!) : null;
                        const url =
                            route === null
                                ? null
                                : feignUrl?.value
                                  ? `${feignUrl.value.replace(/\/$/, '')}${route}`
                                  : route;
                        addFact(context, {
                            ...common,
                            kind: 'http_call',
                            url,
                            targetService: feignName?.value ?? null,
                            evidence: [
                                ...common.evidence,
                                ...(feignName?.evidence ?? []),
                                ...(feignUrl?.evidence ?? []),
                                ...feignPath.evidence,
                            ],
                            limitations: [
                                ...common.limitations,
                                ...(feignUrl?.unresolved ?? []),
                                ...feignPath.unresolved,
                                ...(!feignUrl?.value ? (feignName?.unresolved ?? []) : []),
                            ],
                        });
                    } else {
                        addFact(context, {
                            ...common,
                            kind: 'http_endpoint',
                            path:
                                prefix.value !== null && endpoint.value !== null && basePath.value !== null
                                    ? joinPath(basePath.value, prefix.value, endpoint.value)
                                    : null,
                            evidence: [...common.evidence, ...basePath.evidence, ...(contextPath?.evidence ?? [])],
                            limitations: [...common.limitations, ...basePath.unresolved],
                        });
                    }
                }
    }
}

function location(context: JavaContext): {
    broker: string | null;
    virtualHost: string | null;
    evidence: IntegrationEvidence[];
    limitations: string[];
} {
    const brokerProperty =
        context.configuration.properties.get('spring.rabbitmq.addresses') ??
        context.configuration.properties.get('spring.rabbitmq.host');
    const portProperty = context.configuration.properties.get('spring.rabbitmq.port');
    const vhostProperty = context.configuration.properties.get('spring.rabbitmq.virtual-host');
    const broker =
        context.input.settings.rabbitmq.broker !== null
            ? literal(context.input.settings.rabbitmq.broker)
            : brokerProperty
              ? resolvePlaceholders(brokerProperty.value, context.configuration)
              : unresolved('Broker RabbitMQ não configurado.');
    const virtualHost =
        context.input.settings.rabbitmq.virtualHost !== null
            ? literal(context.input.settings.rabbitmq.virtualHost)
            : vhostProperty
              ? resolvePlaceholders(vhostProperty.value, context.configuration)
              : unresolved('Virtual host RabbitMQ não configurado.');
    const port = portProperty ? resolvePlaceholders(portProperty.value, context.configuration) : null;
    const hostOnly =
        !context.configuration.properties.has('spring.rabbitmq.addresses') &&
        context.input.settings.rabbitmq.broker === null;
    return {
        broker: hostOnly && broker.value && port?.value ? `${broker.value}:${port.value}` : broker.value,
        virtualHost: virtualHost.value,
        evidence: uniqueEvidence([
            ...broker.evidence,
            ...virtualHost.evidence,
            ...(brokerProperty?.evidence ?? []),
            ...(vhostProperty?.evidence ?? []),
            ...(hostOnly ? [...(portProperty?.evidence ?? []), ...(port?.evidence ?? [])] : []),
        ]),
        limitations: [...broker.unresolved, ...virtualHost.unresolved, ...(hostOnly ? (port?.unresolved ?? []) : [])],
    };
}

function callTokens(context: JavaContext, method: JavaMethod): IToken[][] {
    const body = firstNode(method.node, 'methodBody');
    return body ? descendants(body, new Set(['primary']), true).map((node) => nodeTokens(context.unit, node)) : [];
}

function receiverType(context: JavaContext, method: JavaMethod, receiver: string): string | null {
    if (receiver.startsWith('this.')) return context.fields.get(receiver.slice(5))?.type ?? null;
    if (method.shadowed.has(receiver)) return null;
    return method.parameters.get(receiver) ?? context.fields.get(receiver)?.type ?? null;
}

function clientCalls(context: JavaContext): void {
    for (const method of context.methods) {
        for (const tokens of callTokens(context, method)) {
            const open = tokens.findIndex((token) => token.image === '(');
            if (open < 3) continue;
            const close = matchingClose(tokens, open);
            const functionName = tokens[open - 1]!.image;
            if (tokens[open - 2]?.image !== '.') continue;
            const receiver = textOf(tokens.slice(0, open - 2));
            const type = receiverType(context, method, receiver);
            if (!type) continue;
            const args = splitTokens(tokens.slice(open + 1, close));
            const callEvidence = tokenEvidence(context, tokens.slice(0, close + 1));
            const symbol = `${context.symbol}.${method.name}`;
            const field = receiver.startsWith('this.')
                ? context.fields.get(receiver.slice(5))
                : method.parameters.has(receiver) || method.shadowed.has(receiver)
                  ? undefined
                  : context.fields.get(receiver);
            const receiverWrites = field?.writes ?? [];
            const receiverLimitations =
                receiverWrites.length || method.writtenNames.has(receiver)
                    ? ['Receptor Java reatribuído; configuração efetiva do cliente não resolvida.']
                    : [];
            const receiverEvidence = receiverWrites.map((node) => evidence(context, node));
            if (isImported(context.unit, type, RABBIT_TEMPLATE) && ['convertAndSend', 'send'].includes(functionName)) {
                const address = location(context);
                // Three-argument convertAndSend is also an overload with MessagePostProcessor.
                // Only an unambiguously String second argument identifies exchange+routingKey.
                const exchange =
                    args.length >= 3
                        ? evaluate(context, args[0])
                        : unresolved('Exchange configurado no RabbitTemplate não analisado.');
                const routing =
                    args.length >= 3
                        ? evaluate(context, args[1])
                        : args.length === 2
                          ? evaluate(context, args[0])
                          : unresolved('Routing key configurada no RabbitTemplate não analisada.');
                const third = args[2] ?? [];
                const thirdType = receiverType(context, method, textOf(third));
                const overload =
                    args.length > 3 ||
                    third.some((token) => ['->', '::'].includes(token.image)) ||
                    (thirdType !== null && isImported(context.unit, thirdType, `${AMQP_CORE}MessagePostProcessor`));
                const custom = field?.customInjection || (field?.value !== null && field?.value !== undefined);
                addFact(context, {
                    kind: 'amqp_publisher',
                    basis: 'code',
                    symbol,
                    exchange: exchange.value,
                    routingKey: routing.value,
                    broker: address.broker,
                    virtualHost: address.virtualHost,
                    evidence: [
                        ...callEvidence,
                        ...exchange.evidence,
                        ...routing.evidence,
                        ...address.evidence,
                        ...receiverEvidence,
                    ],
                    limitations: [
                        ...exchange.unresolved,
                        ...routing.unresolved,
                        ...address.limitations,
                        ...receiverLimitations,
                        ...(overload ? ['Overload RabbitTemplate com pós-processador/correlação não resolvido.'] : []),
                        ...(custom
                            ? ['RabbitTemplate com inicialização ou qualificador próprio: conexão não resolvida.']
                            : []),
                    ],
                });
            } else if (isImported(context.unit, type, REST_TEMPLATE)) {
                const verbs: Record<string, string> = {
                    getForObject: 'GET',
                    getForEntity: 'GET',
                    postForObject: 'POST',
                    postForEntity: 'POST',
                    postForLocation: 'POST',
                    put: 'PUT',
                    delete: 'DELETE',
                    patchForObject: 'PATCH',
                    headForHeaders: 'HEAD',
                    optionsForAllow: 'OPTIONS',
                };
                let verb = verbs[functionName] ?? null;
                const limitations: string[] = [];
                if (functionName === 'exchange') {
                    const expression = textOf(args[1] ?? []);
                    const match =
                        /^(?:org\.springframework\.http\.)?HttpMethod\.(GET|HEAD|POST|PUT|DELETE|OPTIONS|TRACE|PATCH)$/.exec(
                            expression,
                        );
                    const enumType = expression.slice(0, expression.lastIndexOf('.'));
                    verb =
                        match && isImported(context.unit, enumType, 'org.springframework.http.HttpMethod')
                            ? match[1]!
                            : null;
                    if (!verb) limitations.push('Método HTTP do RestTemplate.exchange não resolvido.');
                } else if (!verb) continue;
                const url = evaluate(context, args[0]);
                addFact(context, {
                    kind: 'http_call',
                    basis: 'code',
                    symbol,
                    method: verb,
                    url: url.value,
                    targetService: null,
                    evidence: [...callEvidence, ...url.evidence, ...receiverEvidence],
                    limitations: [...limitations, ...url.unresolved, ...receiverLimitations],
                });
            } else if (isImported(context.unit, type, 'org.springframework.web.reactive.function.client.WebClient')) {
                diagnostic(
                    context,
                    'java_webclient_chain_unsupported',
                    'A cadeia WebClient exige resolução de URI/baseUrl e não foi ligada a um destino.',
                    method.node,
                );
            }
        }
    }
}

function constructor(tokens: readonly IToken[]): { type: string; args: IToken[][] } | null {
    if (tokens[0]?.image !== 'new') return null;
    const open = tokens.findIndex((token) => token.image === '(');
    if (open < 2 || matchingClose(tokens, open) !== tokens.length - 1) return null;
    return { type: textOf(tokens.slice(1, open)), args: splitTokens(tokens.slice(open + 1, -1)) };
}

function returnedTokens(context: JavaContext, method: JavaMethod): IToken[] | null {
    const returns = descendants(method.node, new Set(['returnStatement']), true);
    if (returns.length !== 1) return null;
    const tokens = nodeTokens(context.unit, returns[0]!);
    return tokens.slice(1, -1);
}

function exchangeType(context: JavaContext, tokens: readonly IToken[] | undefined): ResolvedIntegrationValue {
    if (!tokens) return literal('direct');
    const expression = textOf(tokens);
    const known = /^(?:org\.springframework\.amqp\.core\.)?ExchangeTypes\.(DIRECT|TOPIC|FANOUT|HEADERS)$/.exec(
        expression,
    );
    return known &&
        isImported(context.unit, expression.slice(0, expression.lastIndexOf('.')), `${AMQP_CORE}ExchangeTypes`)
        ? { ...literal(known[1]!.toLowerCase()), evidence: tokenEvidence(context, tokens) }
        : evaluate(context, tokens);
}

function kindOfExchange(value: string | null): ExchangeType | null {
    return value === null
        ? null
        : ['direct', 'topic', 'fanout', 'default', 'headers'].includes(value)
          ? (value as ExchangeType)
          : 'unsupported';
}

function beans(context: JavaContext): void {
    const address = location(context);
    const declared = new Map<string, BeanFact>();
    const candidates = context.methods.filter((method) =>
        importedAnnotation(context, method.annotations, 'org.springframework.context.annotation.Bean'),
    );
    const singleBean = (method: JavaMethod) =>
        method.parameters.size === 0 && candidates.filter((candidate) => candidate.name === method.name).length === 1;
    for (const method of candidates) {
        const returned = returnedTokens(context, method);
        if (!returned) continue;
        const creation = constructor(returned);
        if (!creation) continue;
        const common = {
            basis: 'code' as const,
            symbol: `${context.symbol}.${method.name}`,
            broker: address.broker,
            virtualHost: address.virtualHost,
            evidence: [evidence(context, method.node), ...address.evidence],
            limitations: [...address.limitations],
        };
        if (isImported(context.unit, creation.type, `${AMQP_CORE}Queue`)) {
            const queue = evaluate(context, creation.args[0]);
            const fact = addFact(context, {
                ...common,
                kind: 'amqp_queue',
                queue: queue.value,
                evidence: [...common.evidence, ...queue.evidence],
                limitations: [...common.limitations, ...queue.unresolved],
            });
            if (fact.kind === 'amqp_queue' && singleBean(method)) declared.set(method.name, fact);
        } else {
            const type = Object.entries(EXCHANGE_TYPES).find(([name]) =>
                isImported(context.unit, creation.type, `${AMQP_CORE}${name}`),
            );
            if (!type) continue;
            const exchange = evaluate(context, creation.args[0]);
            const fact = addFact(context, {
                ...common,
                kind: 'amqp_exchange',
                exchange: exchange.value,
                exchangeType: type[1],
                evidence: [...common.evidence, ...exchange.evidence],
                limitations: [...common.limitations, ...exchange.unresolved],
            });
            if (fact.kind === 'amqp_exchange' && singleBean(method)) declared.set(method.name, fact);
        }
    }
    for (const method of candidates) {
        const returned = returnedTokens(context, method);
        if (!returned) continue;
        const creation = constructor(returned);
        if (creation && isImported(context.unit, creation.type, `${AMQP_CORE}Binding`)) {
            const destination = textOf(creation.args[1] ?? []);
            if (!/(?:^|\.)DestinationType\.QUEUE$/.test(destination)) {
                diagnostic(
                    context,
                    'java_exchange_binding_unsupported',
                    'Binding para outro exchange ou destino dinâmico não suportado.',
                    method.node,
                );
                continue;
            }
            const queue = evaluate(context, creation.args[0]);
            const exchange = evaluate(context, creation.args[2]);
            const routing = evaluate(context, creation.args[3]);
            const declaration = [...declared.values()].find(
                (fact) => fact.kind === 'amqp_exchange' && fact.exchange === exchange.value,
            );
            addFact(context, {
                kind: 'amqp_binding',
                basis: 'code',
                symbol: `${context.symbol}.${method.name}`,
                broker: address.broker,
                virtualHost: address.virtualHost,
                queue: queue.value,
                exchange: exchange.value,
                exchangeType: declaration?.kind === 'amqp_exchange' ? declaration.exchangeType : null,
                routingKey: routing.value,
                evidence: [
                    evidence(context, method.node),
                    ...address.evidence,
                    ...queue.evidence,
                    ...exchange.evidence,
                    ...routing.evidence,
                ],
                limitations: [
                    ...address.limitations,
                    ...queue.unresolved,
                    ...exchange.unresolved,
                    ...routing.unresolved,
                ],
            });
            continue;
        }
        const open = returned.findIndex((token) => token.image === '(');
        if (
            open < 3 ||
            returned[open - 1]?.image !== 'bind' ||
            !isImported(context.unit, textOf(returned.slice(0, open - 2)), `${AMQP_CORE}BindingBuilder`)
        )
            continue;
        const queueClose = matchingClose(returned, open);
        const queueTokens = returned.slice(open + 1, queueClose);
        const toOpen = queueClose + 3;
        if (
            returned[queueClose + 1]?.image !== '.' ||
            returned[queueClose + 2]?.image !== 'to' ||
            returned[toOpen]?.image !== '('
        )
            continue;
        const exchangeClose = matchingClose(returned, toOpen);
        const exchangeTokens = returned.slice(toOpen + 1, exchangeClose);
        const bean = (tokens: IToken[]): BeanFact | undefined => {
            const value = textOf(tokens).replace(/^this\./, '');
            const name = /^([\w$]+)\(\)$/.exec(value)?.[1];
            return name ? declared.get(name) : undefined;
        };
        const queue = bean(queueTokens);
        const exchange = bean(exchangeTokens);
        const withName = returned[exchangeClose + 2]?.image;
        const withOpen = exchangeClose + 3;
        const routing =
            exchange?.kind === 'amqp_exchange' &&
            exchange.exchangeType === 'fanout' &&
            exchangeClose === returned.length - 1
                ? literal('')
                : withName === 'with' && returned[withOpen]?.image === '('
                  ? evaluate(context, returned.slice(withOpen + 1, matchingClose(returned, withOpen)))
                  : unresolved('Routing key do BindingBuilder não resolvida.');
        const fact: Omit<AmqpBindingFact, 'id'> = {
            kind: 'amqp_binding',
            basis: 'code',
            symbol: `${context.symbol}.${method.name}`,
            broker: address.broker,
            virtualHost: address.virtualHost,
            queue: queue?.kind === 'amqp_queue' ? queue.queue : null,
            exchange: exchange?.kind === 'amqp_exchange' ? exchange.exchange : null,
            exchangeType: exchange?.kind === 'amqp_exchange' ? exchange.exchangeType : null,
            routingKey: routing.value,
            evidence: [
                evidence(context, method.node),
                ...address.evidence,
                ...(queue?.evidence ?? []),
                ...(exchange?.evidence ?? []),
                ...routing.evidence,
            ],
            limitations: [
                ...address.limitations,
                ...(queue?.limitations ?? ['Bean de fila não resolvido.']),
                ...(exchange?.limitations ?? ['Bean de exchange não resolvido.']),
                ...routing.unresolved,
            ],
        };
        addFact(context, fact);
    }
}

function nestedAnnotation(context: JavaContext, parent: JavaAnnotation, name: string): JavaAnnotation[] {
    return descendants(parent.node, new Set(['annotation']))
        .filter((node) => node !== parent.node)
        .map((node) => annotationFromNode(context.unit, node))
        .filter(
            (annotation): annotation is JavaAnnotation =>
                annotation !== undefined && isImported(context.unit, annotation.name, `${AMQP_ANNOTATIONS}${name}`),
        );
}

function listeners(context: JavaContext): void {
    for (const target of [
        { name: context.symbol, node: context.declaration, annotations: context.annotations },
        ...context.methods.map((method) => ({
            name: `${context.symbol}.${method.name}`,
            node: method.node,
            annotations: method.annotations,
        })),
    ]) {
        const listener = importedAnnotation(context, target.annotations, `${AMQP_ANNOTATIONS}RabbitListener`);
        if (!listener) continue;
        const address = location(context);
        const customFactory = listener.arguments.has('containerFactory');
        const common = {
            basis: 'code' as const,
            symbol: target.name,
            broker: address.broker,
            virtualHost: address.virtualHost,
            evidence: [evidence(context, listener.node), ...address.evidence],
            limitations: [
                ...address.limitations,
                ...(customFactory ? ['ContainerFactory específico: conexão do listener não resolvida.'] : []),
            ],
        };
        if (listener.arguments.has('queues')) {
            for (const queue of values(context, listener.arguments.get('queues')))
                addFact(context, {
                    ...common,
                    kind: 'amqp_consumer',
                    queue: queue.value,
                    evidence: [...common.evidence, ...queue.evidence],
                    limitations: [...common.limitations, ...queue.unresolved],
                });
        }
        const bindings = nestedAnnotation(context, listener, 'QueueBinding');
        for (const binding of bindings) {
            const queueDeclaration = nestedAnnotation(context, binding, 'Queue')[0];
            const exchangeDeclaration = nestedAnnotation(context, binding, 'Exchange')[0];
            const queue = evaluate(
                context,
                queueDeclaration?.arguments.get('name') ?? queueDeclaration?.arguments.get('value'),
            );
            const exchange = evaluate(
                context,
                exchangeDeclaration?.arguments.get('name') ?? exchangeDeclaration?.arguments.get('value'),
            );
            const type = exchangeType(context, exchangeDeclaration?.arguments.get('type'));
            const resolvedType = kindOfExchange(type.value);
            const topologyEvidence = [
                ...common.evidence,
                evidence(context, binding.node),
                ...queue.evidence,
                ...exchange.evidence,
                ...type.evidence,
            ];
            const topologyLimitations = [
                ...common.limitations,
                ...queue.unresolved,
                ...exchange.unresolved,
                ...type.unresolved,
            ];
            addFact(context, {
                ...common,
                kind: 'amqp_queue',
                queue: queue.value,
                evidence: topologyEvidence,
                limitations: topologyLimitations,
            });
            addFact(context, {
                ...common,
                kind: 'amqp_exchange',
                exchange: exchange.value,
                exchangeType: resolvedType,
                evidence: topologyEvidence,
                limitations: topologyLimitations,
            });
            addFact(context, {
                ...common,
                kind: 'amqp_consumer',
                queue: queue.value,
                evidence: topologyEvidence,
                limitations: topologyLimitations,
            });
            for (const key of values(context, binding.arguments.get('key'), ''))
                addFact(context, {
                    ...common,
                    kind: 'amqp_binding',
                    queue: queue.value,
                    exchange: exchange.value,
                    exchangeType: resolvedType,
                    routingKey: key.value,
                    evidence: [...topologyEvidence, ...key.evidence],
                    limitations: [...topologyLimitations, ...key.unresolved],
                });
        }
        for (const declaration of listener.arguments.has('queuesToDeclare')
            ? nestedAnnotation(context, listener, 'Queue')
            : []) {
            const queue = evaluate(context, declaration.arguments.get('name') ?? declaration.arguments.get('value'));
            const content = {
                ...common,
                queue: queue.value,
                evidence: [...common.evidence, ...queue.evidence],
                limitations: [...common.limitations, ...queue.unresolved],
            };
            addFact(context, { ...content, kind: 'amqp_queue' });
            addFact(context, { ...content, kind: 'amqp_consumer' });
        }
        if (!listener.arguments.has('queues') && !listener.arguments.has('queuesToDeclare') && !bindings.length) {
            addFact(context, {
                ...common,
                kind: 'amqp_consumer',
                queue: null,
                limitations: [...common.limitations, 'Fila do RabbitListener não resolvida.'],
            });
        }
    }
}

/** Extract only selected Java syntax. Does not load classes, run SpEL, or evaluate application code. */
export function extractJava(input: IntegrationInput, configuration: IntegrationConfiguration): IntegrationExtraction {
    const result: IntegrationExtraction = { facts: [], diagnostics: [], filesAnalyzed: [], filesUnsupported: [] };
    for (const [path, file] of [...input.selected].sort(([left], [right]) => compare(left, right))) {
        if (/\.kt$/i.test(path)) {
            result.filesUnsupported.push(path);
            result.diagnostics.push({
                code: 'java_kotlin_unsupported',
                path,
                message: 'Extração de integrações Kotlin não suportada pelo parser Java.',
            });
            continue;
        }
        if (!/\.java$/i.test(path)) continue;
        let unit: JavaUnit;
        try {
            unit = parseJava(sourceText(file));
        } catch {
            result.filesUnsupported.push(path);
            result.diagnostics.push({
                code: 'java_parse_failed',
                path,
                message: 'Sintaxe Java não analisada; nenhuma integração inferida deste arquivo.',
            });
            continue;
        }
        result.filesAnalyzed.push(path);
        for (const declaration of descendants(unit.tree, TYPE_DECLARATIONS)) {
            const normal = childNodes(declaration).find((node) =>
                ['normalClassDeclaration', 'normalInterfaceDeclaration', 'recordDeclaration'].includes(node.name),
            );
            if (!normal) continue;
            const identifier = childNodes(normal).find((node) => node.name === 'typeIdentifier');
            if (!identifier) continue;
            const className = textOf(nodeTokens(unit, identifier));
            const context: JavaContext = {
                input,
                configuration,
                path,
                unit,
                declaration,
                className,
                symbol: [unit.packageName, className].filter(Boolean).join('.'),
                annotations: annotations(
                    unit,
                    declaration,
                    declaration.name === 'interfaceDeclaration' ? 'interfaceModifier' : 'classModifier',
                ),
                fields: readFields(unit, declaration),
                methods: readMethods(unit, declaration),
                result,
            };
            markFieldWrites(context);
            httpMappings(context);
            clientCalls(context);
            beans(context);
            listeners(context);
        }
    }
    result.facts = [...new Map(result.facts.map((fact) => [fact.id, fact])).values()].sort((left, right) =>
        compare(left.id, right.id),
    );
    return result;
}
