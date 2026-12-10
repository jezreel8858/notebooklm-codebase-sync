import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { integrationSettings } from '../src/infrastructure/config/integrations.ts';
import { loadPipelineConfig } from '../src/infrastructure/config/config.ts';

test('integration configuration inherits explicit settings and rejects unsafe or ambiguous input', () => {
    const settings = integrationSettings('orders', [
        {
            environment: 'hml',
            httpBaseUrls: ['https://api.example.test/orders/'],
            properties: { root: '/api' },
            rabbitmq: { broker: 'cluster-hml', virtualHost: '/hml' },
        },
        { properties: { root: '/v2', region: 'east' } },
        { serviceId: 'orders-api', rabbitmq: { virtualHost: '/orders' } },
    ]);
    assert.equal(settings.enabled, true);
    assert.equal(settings.environment, 'hml');
    assert.equal(settings.serviceId, 'orders-api');
    assert.deepEqual(settings.httpBaseUrls, ['https://api.example.test/orders']);
    assert.deepEqual(settings.properties, { region: 'east', root: '/v2' });
    assert.deepEqual(settings.rabbitmq, { broker: 'cluster-hml', virtualHost: '/orders' });
    assert.deepEqual(integrationSettings('unknown', []).rabbitmq, { broker: null, virtualHost: null });
    for (const invalid of [
        { enabled: 'sometimes' },
        { environment: 'prod,hml' },
        { unknown: true },
        { httpBaseUrls: ['https://user:secret@example.test'] },
        { httpBaseUrls: ['https://example.test?token=x'] },
        { properties: { 'spring.rabbitmq.password': 'secret' } },
        { properties: { url: 'amqp://user:secret@example.test' } },
        { properties: JSON.parse('{"__proto__":"x"}') as unknown },
        { rabbitmq: { url: 'unsupported' } },
    ])
        assert.throws(() => integrationSettings('orders', [invalid]));
});

test('pipeline configuration scopes integration settings per repository without changing source titles', async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'integration configuration '));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'pipeline.json');
    fs.writeFileSync(
        file,
        JSON.stringify({
            defaults: { notebookId: 'shared', integrations: { environment: 'hml', properties: { root: '/api' } } },
            profiles: { springboot: { repomix: 'profile.json' } },
            groups: [
                {
                    id: 'backend',
                    integrations: { rabbitmq: { broker: 'cluster', virtualHost: '/hml' } },
                    repos: [
                        {
                            url: 'https://example.test/orders.git',
                            integrations: {
                                serviceId: 'orders-api',
                                httpBaseUrls: ['https://api.example.test/orders'],
                            },
                        },
                        { url: 'https://example.test/legacy.git', integrations: { enabled: false } },
                    ],
                },
            ],
        }),
    );
    const { tasks } = await loadPipelineConfig(file);
    assert.equal(tasks[0]?.sourceName, 'orders');
    assert.equal(tasks[0]?.integrations.serviceId, 'orders-api');
    assert.equal(tasks[0]?.integrations.environment, 'hml');
    assert.equal(tasks[0]?.integrations.rabbitmq.virtualHost, '/hml');
    assert.equal(tasks[1]?.integrations.enabled, false);
});
