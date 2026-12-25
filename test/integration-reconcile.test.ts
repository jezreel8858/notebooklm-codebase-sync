import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesTopic, reconcileIntegrations } from '../src/application/integration/reconcile.ts';
import { decodeIntegrationProjectFacts, validateIntegrationEvidence } from '../src/application/integration/validate.ts';
import { hashIdentity, sha256 } from '../src/shared/identity.ts';
import type {
    AmqpBindingFact,
    AmqpConsumerFact,
    AmqpExchangeFact,
    AmqpPublisherFact,
    HttpCallFact,
    HttpConstraints,
    HttpEndpointFact,
    IntegrationEvidence,
    IntegrationFact,
    IntegrationInput,
    IntegrationProjectFacts,
} from '../src/domain/integration.ts';

const lines = ['// original line 1', '// original line 2', '// original line 3'];

function evidence(key: string, kind: IntegrationEvidence['kind'] = 'code'): IntegrationEvidence {
    return {
        repoIdentity: `https://github.com/example/${key}`,
        snapshotId: hashIdentity(['snapshot', key]),
        commit: hashIdentity(['commit', key]).slice(0, 40),
        path: 'service.ts',
        first: 1,
        last: 3,
        excerpt: lines.join('\n'),
        rawSha256: sha256(lines.join('\n')),
        kind,
    };
}

function base(key: string, id: string): Pick<HttpCallFact, 'id' | 'basis' | 'evidence' | 'limitations'> {
    return { id, basis: 'code', evidence: [evidence(key)], limitations: [] };
}

function call(key: string, url: string, overrides: Partial<HttpCallFact> = {}): HttpCallFact {
    return { ...base(key, 'call'), kind: 'http_call', method: 'POST', url, targetService: null, ...overrides };
}

function endpoint(key: string, path: string, overrides: Partial<HttpEndpointFact> = {}): HttpEndpointFact {
    return { ...base(key, 'endpoint'), kind: 'http_endpoint', method: 'POST', path, ...overrides };
}

const location = { broker: 'broker-orders', virtualHost: '/orders' };

function publisher(key: string, overrides: Partial<AmqpPublisherFact> = {}): AmqpPublisherFact {
    return {
        ...base(key, 'publisher'),
        kind: 'amqp_publisher',
        ...location,
        exchange: 'orders',
        routingKey: 'order.created',
        ...overrides,
    };
}

function exchange(key: string, overrides: Partial<AmqpExchangeFact> = {}): AmqpExchangeFact {
    return {
        ...base(key, 'exchange'),
        kind: 'amqp_exchange',
        ...location,
        exchange: 'orders',
        exchangeType: 'topic',
        ...overrides,
    };
}

function binding(key: string, overrides: Partial<AmqpBindingFact> = {}): AmqpBindingFact {
    return {
        ...base(key, 'binding'),
        kind: 'amqp_binding',
        ...location,
        exchange: 'orders',
        exchangeType: 'topic',
        queue: 'invoices',
        routingKey: 'order.*',
        ...overrides,
    };
}

function consumer(key: string, overrides: Partial<AmqpConsumerFact> = {}): AmqpConsumerFact {
    return { ...base(key, 'consumer'), kind: 'amqp_consumer', ...location, queue: 'invoices', ...overrides };
}

function project(
    key: string,
    facts: IntegrationFact[],
    options: Partial<IntegrationProjectFacts> = {},
): IntegrationProjectFacts {
    const span = evidence(key);
    return {
        projectKey: key,
        sourceName: `project-${key}`,
        notebookId: 'notebook',
        snapshot: {
            repo_identity: span.repoIdentity,
            snapshot_id: span.snapshotId,
            commit: span.commit!,
            snapshot_type: 'git',
            branch: 'develop',
        },
        settings: {
            enabled: true,
            environment: 'hml',
            serviceId: key,
            httpBaseUrls: [`https://${key}.example/api`],
            properties: {},
            rabbitmq: location,
        },
        facts,
        diagnostics: [],
        filesAnalyzed: ['service.ts'],
        filesUnsupported: [],
        ...options,
    };
}

function input(facts: IntegrationProjectFacts): IntegrationInput {
    const span = evidence(facts.projectKey);
    const entry = { path: 'service.ts', raw_sha256: span.rawSha256, reason: null };
    return {
        projectKey: facts.projectKey,
        sourceName: facts.sourceName,
        notebookId: facts.notebookId,
        settings: facts.settings,
        snapshot: { root: '/unused', meta: facts.snapshot, inventory: new Map([['service.ts', entry]]) },
        selected: new Map([
            [
                'service.ts',
                {
                    ...entry,
                    lines,
                    line_count: lines.length,
                    encoding: 'utf-8',
                    bom: false,
                    newline: 'LF',
                    terminal_newline: false,
                    inclusion: 'included',
                },
            ],
        ]),
    };
}

test('literal path hints aid lookup but never establish service identity or automatic dependencies', () => {
    const hint = call('sender', '', { url: null, pathHint: '/events/status', limitations: ['Unknown origin'] });
    const a = project('sender', [hint]);
    const b = project('observer', [endpoint('observer', '/events/status')]);
    const result = reconcileIntegrations([a, b]);
    const projection = result.projections.get('sender')!;
    const edge = projection.relations[0]!;
    assert.equal(edge.transport.pathHint, hint.pathHint);
    assert.equal(edge.resolution, 'unresolved');
    assert.deepEqual(edge.targets, []);
    assert.deepEqual(
        projection.dependencies.map((d) => d.projectKey),
        ['sender'],
    );
    assert(decodeIntegrationProjectFacts(a));
    for (const pathHint of [
        '//example.invalid/a',
        '/a?b=c',
        '/a/../b',
        '/a#fragment',
        '/x%20y',
        '/x/{id}',
        'a/b',
        null,
    ]) {
        assert.equal(decodeIntegrationProjectFacts({ ...a, facts: [{ ...hint, pathHint }] }), null);
    }
    assert.equal(decodeIntegrationProjectFacts({ ...a, facts: [{ ...hint, url: 'https://example.invalid' }] }), null);
});

test('HTTP resolves service identity and prefix before the route; same paths in other services are not candidates', () => {
    const a = project('a', [call('a', 'https://b.example/api/orders')]);
    const b = project('b', [endpoint('b', '/orders')]);
    const c = project('c', [endpoint('c', '/orders')]);
    const result = reconcileIntegrations([c, a, b]);
    const edge = result.catalogs[0]!.relations[0]!;
    assert.equal(edge.resolution, 'resolved');
    assert.deepEqual(
        edge.targets.map(({ projectKey }) => projectKey),
        ['b'],
    );
    assert.equal(edge.evidence.length, 2);
    assert.equal(result.projections.get('b')!.relations[0]!.id, edge.id);
    assert.equal(result.projections.get('c')!.relations.length, 0);
    assert.deepEqual(
        result.projections.get('a')!.dependencies.map(({ projectKey }) => projectKey),
        ['a', 'b'],
    );

    a.facts = [call('a', '/orders')];
    assert.equal(reconcileIntegrations([a, b, c]).catalogs[0]!.relations[0]!.resolution, 'unresolved');
    a.facts = [call('a', '/orders', { targetService: 'b' })];
    assert.equal(reconcileIntegrations([a, b, c]).catalogs[0]!.relations[0]!.resolution, 'resolved');
    a.facts = [call('a', 'https://b.example/apiary/orders')];
    assert.equal(reconcileIntegrations([a, b]).catalogs[0]!.relations[0]!.resolution, 'unresolved');
});

test('HTTP keeps duplicate service aliases ambiguous and partitions notebooks and environments', () => {
    const a = project('a', [call('a', 'https://b.example/api/orders')]);
    const b = project('b', [endpoint('b', '/orders')]);
    const c = project('c', [endpoint('c', '/orders')]);
    c.settings.httpBaseUrls = [...b.settings.httpBaseUrls];
    let edge = reconcileIntegrations([a, b, c]).projections.get('a')!.relations[0]!;
    assert.equal(edge.resolution, 'ambiguous');
    assert.equal(edge.targets.length, 2);
    c.settings.environment = 'prod';
    edge = reconcileIntegrations([a, b, c]).projections.get('a')!.relations[0]!;
    assert.equal(edge.resolution, 'resolved');
    b.notebookId = 'another-notebook';
    assert.equal(reconcileIntegrations([a, b, c]).projections.get('a')!.relations[0]!.resolution, 'unresolved');
});

test('HTTP uses literal route precedence but preserves uncertainty for dynamic segments and headers', () => {
    const a = project('a', [call('a', 'https://b.example/api/orders/mine')]);
    const b = project('b', [endpoint('b', '/orders/{id}'), endpoint('b', '/orders/mine', { id: 'literal' })]);
    let edge = reconcileIntegrations([a, b]).catalogs[0]!.relations[0]!;
    assert.equal(edge.resolution, 'resolved');
    assert.equal(edge.targets[0]!.factId, 'literal');
    a.facts = [call('a', 'https://b.example/api/orders/{id}')];
    edge = reconcileIntegrations([a, b]).catalogs[0]!.relations[0]!;
    assert.equal(edge.resolution, 'ambiguous');
    b.facts = [
        endpoint('b', '/orders/{id}', {
            constraints: { params: ['mode=full'], headers: ['x-tenant'], consumes: [], produces: [] },
        }),
    ];
    a.facts = [call('a', 'https://b.example/api/orders/123?mode=full')];
    assert.equal(reconcileIntegrations([a, b]).catalogs[0]!.relations[0]!.resolution, 'unresolved');
    a.facts = [
        call('a', 'https://b.example/api/orders/123?mode=full', {
            constraints: { params: [], headers: ['X-Tenant=tenant-a'], consumes: [], produces: [] },
        }),
    ];
    assert.equal(reconcileIntegrations([a, b]).catalogs[0]!.relations[0]!.resolution, 'resolved');
    a.facts = [
        call('a', 'https://b.example/api/orders/123?mode=short', {
            constraints: { params: [], headers: ['X-Tenant=tenant-a'], consumes: [], produces: [] },
        }),
    ];
    assert.equal(reconcileIntegrations([a, b]).catalogs[0]!.relations[0]!.targets.length, 0);
});

test('HTTP media parameters stay unresolved instead of matching only their base media type', () => {
    const constraints = (field: 'consumes' | 'produces', value: string): HttpConstraints => ({
        params: [],
        headers: [],
        consumes: field === 'consumes' ? [value] : [],
        produces: field === 'produces' ? [value] : [],
    });
    for (const field of ['consumes', 'produces'] as const) {
        for (const [required, supplied] of [
            ['application/json;profile=a', 'application/json;profile=b'],
            ['application/json;profile=a', 'application/json;profile=a'],
            ['application/json;profile=a', 'application/json'],
            ['application/json', 'application/json;profile=b'],
        ]) {
            const a = project('a', [
                call('a', 'https://b.example/api/orders', { constraints: constraints(field, supplied!) }),
            ]);
            const b = project('b', [endpoint('b', '/orders', { constraints: constraints(field, required!) })]);
            const edge = reconcileIntegrations([a, b]).catalogs[0]!.relations[0]!;
            assert.equal(edge.resolution, 'unresolved', `${field}: ${required} / ${supplied}`);
            assert.equal(edge.targets.length, 1);
        }
        const a = project('a', [
            call('a', 'https://b.example/api/orders', { constraints: constraints(field, 'application/json') }),
        ]);
        const b = project('b', [endpoint('b', '/orders', { constraints: constraints(field, 'application/json') })]);
        assert.equal(reconcileIntegrations([a, b]).catalogs[0]!.relations[0]!.resolution, 'resolved');
    }
});

test('an agreeing contract corroborates code while contract-only targets remain explicitly declared', () => {
    const a = project('a', [call('a', 'https://b.example/api/orders')]);
    const contract = endpoint('b', '/orders', {
        id: 'contract',
        basis: 'contract',
        evidence: [evidence('b', 'contract')],
    });
    const b = project('b', [endpoint('b', '/orders'), contract]);
    let edge = reconcileIntegrations([a, b]).catalogs[0]!.relations[0]!;
    assert.equal(edge.resolution, 'resolved');
    assert.equal(edge.targets.length, 1);
    assert.equal(edge.transport.destinationBasis, 'code');
    assert(edge.evidence.some(({ kind }) => kind === 'contract'));
    b.facts = [contract];
    edge = reconcileIntegrations([a, b]).catalogs[0]!.relations[0]!;
    assert.equal(edge.transport.destinationBasis, 'contract');
    assert.match(edge.rule, /declared-contract/);
    assert(edge.limitations.some((value) => value.includes('implementação')));
});

test('unsupported route expressions cannot be discarded in favor of a less specific apparent match', () => {
    const a = project('a', [call('a', 'https://b.example/api/orders/123')]);
    const b = project('b', [endpoint('b', '/orders/{id}'), endpoint('b', '/orders/{id:\\d+}', { id: 'regex-route' })]);
    const relation = reconcileIntegrations([a, b]).catalogs[0]!.relations[0]!;
    assert.equal(relation.resolution, 'ambiguous');
    assert.equal(relation.targets.length, 2);
});

test('RabbitMQ resolves topic/direct/fanout/default routes and distinguishes broker and virtual host', () => {
    const a = project('a', [publisher('a'), exchange('a')]);
    const b = project('b', [binding('b'), consumer('b')]);
    const c = project('c', [consumer('c', { virtualHost: '/other' }), binding('c', { virtualHost: '/other' })]);
    let edge = reconcileIntegrations([a, b, c]).catalogs[0]!.relations[0]!;
    assert.equal(edge.resolution, 'resolved');
    assert.deepEqual(
        edge.targets.map(({ projectKey }) => projectKey),
        ['b'],
    );
    assert.equal(edge.transport.delivery, 'potential-route');

    a.facts = [publisher('a', { routingKey: 'different' }), exchange('a', { exchangeType: 'fanout' })];
    b.facts = [binding('b', { exchangeType: 'fanout', routingKey: null }), consumer('b')];
    edge = reconcileIntegrations([a, b]).catalogs[0]!.relations[0]!;
    assert.equal(edge.resolution, 'resolved');

    a.facts = [publisher('a'), exchange('a', { exchangeType: 'direct' })];
    b.facts = [binding('b', { exchangeType: 'direct' }), consumer('b')];
    assert.equal(reconcileIntegrations([a, b]).catalogs[0]!.relations[0]!.resolution, 'unresolved');
    b.facts = [binding('b', { exchangeType: 'direct', routingKey: 'order.created' }), consumer('b')];
    assert.equal(reconcileIntegrations([a, b]).catalogs[0]!.relations[0]!.resolution, 'resolved');

    a.facts = [publisher('a', { exchange: '', routingKey: 'invoices' })];
    b.facts = [consumer('b')];
    assert.equal(reconcileIntegrations([a, b]).catalogs[0]!.relations[0]!.resolution, 'resolved');
    b.facts = [consumer('b', { broker: 'another-broker' })];
    assert.equal(reconcileIntegrations([a, b]).catalogs[0]!.relations[0]!.resolution, 'unresolved');
});

test('RabbitMQ does not invent bindings, resolve unknown locations or silently accept incompatible exchange declarations', () => {
    const a = project('a', [publisher('a'), exchange('a')]);
    const b = project('b', [consumer('b')]);
    assert.equal(reconcileIntegrations([a, b]).catalogs[0]!.relations[0]!.resolution, 'unresolved');
    b.facts = [consumer('b'), binding('b', { exchangeType: 'direct' })];
    assert.equal(reconcileIntegrations([a, b]).catalogs[0]!.relations[0]!.resolution, 'ambiguous');
    a.facts = [publisher('a', { broker: null }), exchange('a')];
    assert.equal(reconcileIntegrations([a, b]).catalogs[0]!.relations[0]!.resolution, 'unresolved');
    a.facts = [publisher('a'), exchange('a', { exchangeType: 'headers' })];
    b.facts = [consumer('b')];
    assert.equal(reconcileIntegrations([a, b]).catalogs[0]!.relations[0]!.resolution, 'unsupported');
});

test('topic wildcards follow AMQP word semantics including zero words and multiple hash wildcards', () => {
    assert(matchesTopic('order.*', 'order.created'));
    assert(!matchesTopic('order.*', 'order.created.confirmed'));
    assert(matchesTopic('order.#', 'order'));
    assert(matchesTopic('#.created.#', 'audit.order.created.confirmed'));
    assert(!matchesTopic('order.#.paid', 'order.created'));
    assert(matchesTopic('order.#.paid', 'order.paid'));
    assert(matchesTopic('#.#', 'a.b.c'));
});

test('projection identity tracks referenced revisions, newly matching endpoints and missing projects deterministically', () => {
    const a = project('a', [call('a', 'https://b.example/api/orders')]);
    const b = project('b', [endpoint('b', '/orders')]);
    const missing = [
        { projectKey: 'c', sourceName: 'project-c', notebookId: 'notebook', environment: 'hml', reason: 'git failed' },
    ];
    const before = reconcileIntegrations([a, b], missing);
    assert.equal(
        before.projections.get('a')!.fingerprint,
        reconcileIntegrations([b, a], missing).projections.get('a')!.fingerprint,
    );
    const old = before.projections.get('a')!.fingerprint;
    b.snapshot = { ...b.snapshot, snapshot_id: hashIdentity('new-b'), commit: 'd'.repeat(40) };
    b.facts = b.facts.map((fact) => ({
        ...fact,
        evidence: fact.evidence.map((span) => ({
            ...span,
            snapshotId: b.snapshot.snapshot_id,
            commit: b.snapshot.commit!,
        })),
    }));
    assert.notEqual(old, reconcileIntegrations([a, b], missing).projections.get('a')!.fingerprint);
    assert.notEqual(old, reconcileIntegrations([a, project('b', [])], missing).projections.get('a')!.fingerprint);
    assert.notEqual(
        before.projections.get('a')!.fingerprint,
        reconcileIntegrations([a, project('b', [endpoint('b', '/orders')])]).projections.get('a')!.fingerprint,
    );
});

test('source validation rejects incorrect excerpts, excluded files, wrong revisions and evidence-free facts', () => {
    const a = project('a', [call('a', '/orders', { targetService: 'b' })]);
    const origin = input(a);
    validateIntegrationEvidence([origin], [a]);
    const changed = structuredClone(a);
    changed.facts[0]!.evidence[0]!.excerpt = 'invented text';
    assert.throws(() => validateIntegrationEvidence([origin], [changed]), /Evidência de integração inválida/);
    changed.facts[0]!.evidence[0] = { ...evidence('a'), snapshotId: hashIdentity('wrong') };
    assert.throws(() => validateIntegrationEvidence([origin], [changed]), /fora do snapshot/);
    changed.facts[0]!.evidence[0] = { ...evidence('a'), path: 'excluded.ts' };
    assert.throws(() => validateIntegrationEvidence([origin], [changed]), /fora da seleção/);
    changed.facts[0]!.evidence = [];
    assert.throws(() => validateIntegrationEvidence([origin], [changed]), /sem evidência/);
    assert.throws(() => reconcileIntegrations([changed]), /sem evidência/);
});

test('cached fact decoder validates nested union fields and returns null for corruption', () => {
    const a = project('a', [call('a', '/orders', { targetService: 'b' })]);
    assert.deepEqual(decodeIntegrationProjectFacts(JSON.parse(JSON.stringify(a))), a);
    assert.equal(decodeIntegrationProjectFacts(null), null);
    assert.equal(decodeIntegrationProjectFacts({ ...a, facts: [{ ...a.facts[0], method: 123 }] }), null);
    assert.equal(decodeIntegrationProjectFacts({ ...a, facts: [{ ...a.facts[0], evidence: [] }] }), null);
    assert.equal(
        decodeIntegrationProjectFacts({
            ...a,
            facts: [{ ...a.facts[0], evidence: [{ ...evidence('a'), first: -1 }] }],
        }),
        null,
    );
    assert.equal(
        decodeIntegrationProjectFacts({ ...a, facts: [{ ...a.facts[0], constraints: { params: 'wrong' } }] }),
        null,
    );
    assert.equal(decodeIntegrationProjectFacts({ ...a, settings: { ...a.settings, rabbitmq: {} } }), null);
    assert.equal(decodeIntegrationProjectFacts({ ...a, facts: [a.facts[0], a.facts[0]] }), null);
});

test('local integration boundaries distinguish empty notebook groups, notebook aliases and environments', () => {
    const a = project('a', [call('a', 'https://b.example/api/orders')], { notebookId: '', localGroupId: 'front' });
    const b = project('b', [endpoint('b', '/orders')], { notebookId: '', localGroupId: 'back' });
    const remote = project('c', [endpoint('c', '/orders')], { notebookId: 'front' });
    remote.settings.httpBaseUrls = [...b.settings.httpBaseUrls];
    assert.equal(reconcileIntegrations([a, b, remote]).catalogs.length, 3);
    const edge = () => reconcileIntegrations([a, b, remote]).projections.get('a')!.relations[0]!;
    assert.equal(edge().resolution, 'unresolved');
    b.localGroupId = a.localGroupId!;
    assert.equal(edge().resolution, 'resolved');
    b.settings.environment = 'prod';
    assert.equal(edge().resolution, 'unresolved');
    delete b.localGroupId;
    assert.throws(() => edge(), /grupo local/);
});
