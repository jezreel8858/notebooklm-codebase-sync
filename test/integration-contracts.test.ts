import assert from 'node:assert/strict';
import test from 'node:test';
import { extractConfiguration } from '../src/infrastructure/integration/configuration.ts';
import { extractContracts } from '../src/infrastructure/integration/contracts.ts';
import { resolvePlaceholders } from '../src/infrastructure/integration/source.ts';
import { integrationFixture } from './helpers/integration-fixture.ts';

test('configuration selects an explicit Spring profile, preserves coordinates and never reads host environment', () => {
    const input = integrationFixture(
        {
            'application.yml':
                'spring:\n  rabbitmq:\n    host: common\n---\nspring:\n  config:\n    activate:\n      on-profile: prod\n  rabbitmq:\n    host: production\n',
            'application-dev.properties':
                'spring.rabbitmq.host=development\nkey.with\\:colon=hello\\\n  world\npassword=do-not-index\n',
            'application-prod.properties': 'spring.rabbitmq.host=production-file',
        },
        { environment: 'dev' },
    );
    const config = extractConfiguration(input);
    assert.equal(config.properties.get('spring.rabbitmq.host')?.value, 'development');
    assert.equal(config.properties.get('key.with:colon')?.value, 'helloworld');
    assert.equal(config.properties.has('password'), false);
    assert.deepEqual(
        config.properties.get('key.with:colon')?.evidence.map(({ first, last }) => [first, last]),
        [[2, 3]],
    );
    assert.equal(resolvePlaceholders('${UNSET_IN_SELECTED_FILES}', config).value, null);
    assert.equal(resolvePlaceholders('${UNSET_IN_SELECTED_FILES:default}', config).value, 'default');
    assert.equal(resolvePlaceholders('#{arbitrary.execute()}', config).value, null);
});

test('conflicting values, cycles and unsupported aliases are explicit instead of silently picked', () => {
    const input = integrationFixture({
        'a.properties': 'base=https://a.example\nfirst=${second}\nsecond=${first}',
        'b.properties': 'base=https://b.example',
        'config.yaml': 'common: &common\n  host: example\nother: *common',
    });
    const config = extractConfiguration(input);
    assert.equal(config.properties.has('base'), false);
    assert(config.diagnostics.some((entry) => entry.code === 'CONFIGURATION_AMBIGUOUS'));
    assert(config.diagnostics.some((entry) => entry.code === 'CONFIGURATION_PARSE_ERROR'));
    assert.equal(resolvePlaceholders('${first}', config).value, null);
});

test('default environment does not pretend Spring active profiles have been resolved', () => {
    const input = integrationFixture({
        'application.properties': 'spring.profiles.active=prod\nspring.rabbitmq.host=default-host',
        'application-prod.properties': 'spring.rabbitmq.host=prod-host',
    });
    const config = extractConfiguration(input);
    assert.equal(config.properties.has('spring.rabbitmq.host'), false);
    assert(config.diagnostics.some((entry) => entry.code === 'CONFIGURATION_PROFILE_UNRESOLVED'));
});

test('invalid selected profiles invalidate base properties and placeholder defaults while explicit settings remain known', () => {
    const files = {
        'application.yml': 'remoteBase: https://old.example\n',
        'application-prod.yml': 'shared: &url https://new.example\nremoteBase: *url\n',
    };
    const config = extractConfiguration(integrationFixture(files, { environment: 'prod' }));
    assert.equal(config.properties.has('remoteBase'), false);
    assert.equal(resolvePlaceholders('${remoteBase}', config).value, null);
    assert.equal(resolvePlaceholders('${remoteBase:https://old.example}', config).value, null);
    assert(config.diagnostics.some((entry) => entry.code === 'CONFIGURATION_APPLICATION_UNRESOLVED'));
    const explicit = extractConfiguration(
        integrationFixture(files, { environment: 'prod', properties: { remoteBase: 'https://explicit.example' } }),
    );
    assert.equal(resolvePlaceholders('${remoteBase}', explicit).value, 'https://explicit.example');
    const inactive = extractConfiguration(integrationFixture(files, { environment: 'dev' }));
    assert.equal(resolvePlaceholders('${remoteBase}', inactive).value, 'https://old.example');
});

test('OpenAPI endpoints retain declaration evidence and local parameter references', () => {
    const input = integrationFixture({
        'openapi.yaml': [
            'openapi: 3.1.0',
            'info: {title: Orders, version: "1"}',
            'paths:',
            '  /orders/{id}:',
            '    get:',
            '      operationId: findOrder',
            '      parameters:',
            "        - $ref: '#/components/parameters/mode'",
            '      responses: {"200": {description: OK}}',
            'components:',
            '  parameters:',
            '    mode:',
            '      in: header',
            '      name: X-Mode',
            '      required: true',
            '      schema: {type: string}',
        ].join('\n'),
    });
    const config = extractConfiguration(input);
    const result = extractContracts(input, config);
    assert.equal(result.facts.length, 1);
    const fact = result.facts[0]!;
    assert.equal(fact.basis, 'contract');
    assert.equal(fact.kind, 'http_endpoint');
    if (fact.kind !== 'http_endpoint') throw new Error('Expected endpoint');
    assert.equal(fact.path, '/orders/{id}');
    assert.equal(fact.method, 'GET');
    assert.deepEqual(fact.constraints?.headers, ['x-mode']);
    assert(fact.evidence.some((entry) => entry.first === 5 && entry.kind === 'contract'));
    assert(fact.evidence.some((entry) => entry.first === 12));
});

test('external OpenAPI references are never fetched and do not become complete endpoint matches', () => {
    const input = integrationFixture({
        'openapi.json': JSON.stringify({
            openapi: '3.1.0',
            paths: { '/orders': { get: { parameters: [{ $ref: 'https://not-fetched.example/parameter.yaml' }] } } },
        }),
    });
    const result = extractContracts(input, extractConfiguration(input));
    assert.equal(result.facts[0]?.kind === 'http_endpoint' && result.facts[0].path, null);
    assert(result.diagnostics.some((entry) => entry.code === 'CONTRACT_REFERENCE_UNRESOLVED'));
});

test('AsyncAPI 2 and 3 preserve producer/consumer roles without inventing bindings', () => {
    const input = integrationFixture(
        {
            'asyncapi.yaml':
                'asyncapi: 2.6.0\nchannels:\n  order.created:\n    bindings:\n      amqp:\n        is: routingKey\n        exchange: {name: orders, type: topic, vhost: /orders}\n    subscribe: {operationId: emitOrder}\n',
            'asyncapi-consumer.json': JSON.stringify({
                asyncapi: '3.0.0',
                channels: {
                    orders: {
                        address: 'orders.queue',
                        bindings: { amqp: { is: 'queue', queue: { name: 'orders.queue', vhost: '/orders' } } },
                    },
                },
                operations: { consumeOrder: { action: 'receive', channel: { $ref: '#/channels/orders' } } },
            }),
        },
        { rabbitmq: { broker: 'broker-hml', virtualHost: null } },
    );
    const result = extractContracts(input, extractConfiguration(input));
    const publisher = result.facts.find((fact) => fact.kind === 'amqp_publisher');
    assert(publisher?.kind === 'amqp_publisher');
    assert.equal(publisher.exchange, 'orders');
    assert.equal(publisher.routingKey, 'order.created');
    assert.equal(publisher.virtualHost, '/orders');
    const consumer = result.facts.find((fact) => fact.kind === 'amqp_consumer');
    assert(consumer?.kind === 'amqp_consumer');
    assert.equal(consumer.queue, 'orders.queue');
    assert.equal(result.facts.filter((fact) => fact.kind === 'amqp_binding').length, 0);
    assert(result.facts.every((fact) => fact.basis === 'contract'));
});

test('AsyncAPI 2 publish/subscribe map to the same application roles as AsyncAPI 3 receive/send', () => {
    const bindings = {
        amqp: {
            is: 'routingKey',
            exchange: { name: 'orders', type: 'topic', vhost: '/orders' },
            queue: { name: 'orders.queue', vhost: '/orders' },
        },
    };
    const documents = [
        {
            asyncapi: '2.6.0',
            channels: {
                'order.created': {
                    bindings,
                    publish: { operationId: 'receiveOrder' },
                    subscribe: { operationId: 'sendOrder' },
                },
            },
        },
        {
            asyncapi: '3.0.0',
            channels: { orders: { address: 'order.created', bindings } },
            operations: {
                receiveOrder: { action: 'receive', channel: { $ref: '#/channels/orders' } },
                sendOrder: { action: 'send', channel: { $ref: '#/channels/orders' } },
            },
        },
    ];
    const roles = documents.map((document) => {
        const input = integrationFixture(
            { 'asyncapi.json': JSON.stringify(document) },
            { rabbitmq: { broker: 'broker-hml', virtualHost: null } },
        );
        return extractContracts(input, extractConfiguration(input))
            .facts.filter((fact) => fact.kind === 'amqp_publisher' || fact.kind === 'amqp_consumer')
            .map((fact) => [fact.symbol, fact.kind])
            .sort();
    });
    assert.deepEqual(roles[0], roles[1]);
    assert.deepEqual(roles[0], [
        ['receiveOrder', 'amqp_consumer'],
        ['sendOrder', 'amqp_publisher'],
    ]);
});

test('AsyncAPI server values cite their exact scalar lines beyond long metadata descriptions', () => {
    const source = [
        'asyncapi: 2.6.0',
        'servers:',
        '  production:',
        '    description: |',
        ...Array.from({ length: 12 }, (_, index) => `      Description line ${index + 1}`),
        '    url: broker.example:5672',
        '    protocol: amqp',
        'channels:',
        '  order.created:',
        '    servers: [production]',
        '    bindings:',
        '      amqp:',
        '        is: routingKey',
        '        exchange: {name: orders, type: topic, vhost: /orders}',
        '    subscribe: {operationId: sendOrder}',
    ].join('\n');
    const input = integrationFixture({ 'asyncapi.yaml': source });
    const result = extractContracts(input, extractConfiguration(input));
    const publisher = result.facts.find((fact) => fact.kind === 'amqp_publisher');
    assert(publisher?.kind === 'amqp_publisher');
    assert.equal(publisher.broker, 'broker.example:5672');
    assert(publisher.evidence.some((entry) => entry.first === 17 && entry.excerpt.includes('broker.example:5672')));
    assert(publisher.evidence.some((entry) => entry.first === 18 && entry.excerpt.includes('protocol: amqp')));
    assert(publisher.evidence.some((entry) => entry.first === 21 && entry.excerpt.includes('production')));
});
