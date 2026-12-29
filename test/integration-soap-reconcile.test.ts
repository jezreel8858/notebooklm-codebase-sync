import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type {
    IntegrationInput,
    IntegrationProjectFacts,
    SoapCallFact,
    SoapEndpointFact,
    SoapSignature,
} from '../src/domain/integration.ts';
import { reconcileIntegrations } from '../src/application/integration/reconcile.ts';
import { decodeIntegrationProjectFacts, validateIntegrationEvidence } from '../src/application/integration/validate.ts';
import { generateArtifacts, generationMetadata } from '../src/application/generation/artifacts.ts';
import { sourceEvidence } from '../src/infrastructure/integration/source.ts';
import { hashIdentity } from '../src/shared/identity.ts';
import { integrationFixture } from './helpers/integration-fixture.ts';

const address = 'https://legacy.example.test/services/orders';
const payload = { namespace: 'urn:orders:messages', localName: 'CreateOrderRequest' };
const signature: SoapSignature = {
    url: null,
    soapAction: null,
    operation: null,
    portType: null,
    payload: null,
    service: null,
    port: null,
    soapVersion: null,
};

function input(key: string, bases: string[] = []): IntegrationInput {
    const value = integrationFixture(
        {
            'Client.java': `template.marshalSendAndReceive("${address}", request, new SoapActionCallback("urn:create"));`,
            'Endpoint.java':
                '@Endpoint\nclass Orders {\n  @PayloadRoot(namespace = "urn:orders:messages", localPart = "CreateOrderRequest")\n  public void create() {}\n}',
            'orders.wsdl': '<soap:operation soapAction="urn:create"/>\n<wsdl:part element="m:CreateOrderRequest"/>',
        },
        { serviceId: key, httpBaseUrls: bases },
    );
    value.projectKey = key;
    value.sourceName = key;
    value.snapshot.meta.repo_identity = `https://example.test/${key}`;
    value.snapshot.meta.snapshot_id = hashIdentity([key, 'snapshot']);
    value.snapshot.meta.commit = hashIdentity([key, 'commit']).slice(0, 40);
    return value;
}

function caller(value: IntegrationInput, overrides: Partial<SoapCallFact> = {}): SoapCallFact {
    return {
        ...signature,
        kind: 'soap_call',
        id: `${value.projectKey}-call`,
        url: address,
        soapAction: 'urn:create',
        targetService: null,
        basis: 'code',
        evidence: [sourceEvidence(value, 'Client.java', 1, 1)],
        limitations: [],
        ...overrides,
    };
}

function endpoint(value: IntegrationInput, overrides: Partial<SoapEndpointFact> = {}): SoapEndpointFact {
    return {
        ...signature,
        kind: 'soap_endpoint',
        id: `${value.projectKey}-endpoint`,
        payload,
        basis: 'code',
        evidence: [sourceEvidence(value, 'Endpoint.java', 3, 4)],
        limitations: [],
        ...overrides,
    };
}

function contract(value: IntegrationInput, overrides: Partial<SoapEndpointFact> = {}): SoapEndpointFact {
    return endpoint(value, {
        id: `${value.projectKey}-contract`,
        basis: 'contract',
        url: address,
        soapAction: 'urn:create',
        soapVersion: '1.1',
        evidence: [sourceEvidence(value, 'orders.wsdl', 1, 2, 'contract')],
        ...overrides,
    });
}

function project(value: IntegrationInput, facts: IntegrationProjectFacts['facts']): IntegrationProjectFacts {
    return {
        projectKey: value.projectKey,
        sourceName: value.sourceName,
        notebookId: value.notebookId,
        settings: value.settings,
        snapshot: value.snapshot.meta,
        facts,
        diagnostics: [],
        filesAnalyzed: [...value.selected.keys()],
        filesUnsupported: [],
    };
}

test('SOAP uses expanded payload names and explicit service ownership instead of an operation name alone', () => {
    const client = input('client');
    const server = input('server', ['https://legacy.example.test/services']);
    const source = project(client, [caller(client, { soapAction: null, payload })]);
    const target = project(server, [endpoint(server)]);
    const relation = reconcileIntegrations([source, target]).catalogs[0]!.relations[0]!;
    assert.equal(relation.protocol, 'soap');
    assert.equal(relation.resolution, 'resolved');
    assert.equal(relation.targets[0]?.projectKey, 'server');

    const sameName = { namespace: 'urn:unrelated:messages', localName: payload.localName };
    assert.equal(
        reconcileIntegrations([source, project(server, [endpoint(server, { payload: sameName })])]).catalogs[0]!
            .relations[0]!.resolution,
        'unresolved',
    );
    const named = caller(client, { soapAction: null, operation: 'create' });
    const operation = endpoint(server, {
        payload: null,
        operation: 'create',
        portType: { namespace: 'urn:orders', localName: 'OrdersPort' },
    });
    assert.equal(
        reconcileIntegrations([project(client, [named]), project(server, [operation])]).catalogs[0]!.relations[0]!
            .resolution,
        'unresolved',
    );
    named.portType = operation.portType;
    assert.equal(
        reconcileIntegrations([project(client, [named]), project(server, [operation])]).catalogs[0]!.relations[0]!
            .resolution,
        'resolved',
    );
});

test('a WSDL copied into a client never establishes ownership of the destination repository', () => {
    const client = input('client');
    const copied = project(client, [caller(client), contract(client)]);
    const unresolved = reconcileIntegrations([copied]).catalogs[0]!.relations[0]!;
    assert.equal(unresolved.resolution, 'unresolved');
    assert.equal(unresolved.rule, 'soap.unknown-service');
    assert.deepEqual(unresolved.targets, []);

    const server = input('server', ['https://legacy.example.test/services']);
    const declared = reconcileIntegrations([copied, project(server, [contract(server)])]).catalogs[0]!.relations[0]!;
    assert.equal(declared.resolution, 'resolved');
    assert.equal(declared.targets[0]?.projectKey, 'server');
    assert.equal(declared.transport.destinationBasis, 'contract');
    assert.match(declared.rule, /declared-contract$/);
    assert(declared.limitations.some((item) => item.includes('implementação e implantação não comprovadas')));
});

test('WSDL SOAPAction corroborates a payload handler and preserves both contract and code evidence', () => {
    const client = input('client');
    const server = input('server', ['https://legacy.example.test/services']);
    const source = project(client, [caller(client)]);
    const target = project(server, [contract(server), endpoint(server)]);
    validateIntegrationEvidence([client, server], [source, target]);
    const reconciled = reconcileIntegrations([source, target]);
    const relation = reconciled.catalogs[0]!.relations[0]!;
    assert.equal(relation.resolution, 'resolved');
    assert.equal(relation.rule, 'soap.service-address-signature.contract-corroborated');
    assert.deepEqual(
        relation.targets.map(({ factId }) => factId),
        ['server-endpoint'],
    );
    assert.equal(relation.transport.destinationBasis, 'code');
    assert(relation.evidence.some((item) => item.path === 'Endpoint.java' && item.first === 3));
    assert(relation.evidence.some((item) => item.path === 'orders.wsdl' && item.kind === 'contract'));
    for (const key of ['client', 'server']) {
        const projection = reconciled.projections.get(key)!;
        assert.equal(projection.relations[0]?.id, relation.id);
        assert.deepEqual(
            projection.dependencies.map(({ projectKey }) => projectKey),
            ['client', 'server'],
        );
    }
    assert.deepEqual(reconcileIntegrations([target, source]), reconciled);
});

test('an uncertain code address cannot establish ownership for a copied WSDL contract', () => {
    const client = input('client');
    const unknown = input('unknown');
    const source = project(client, [caller(client)]);
    const uncertain = endpoint(unknown, {
        url: address,
        soapAction: 'urn:unrelated',
        limitations: ['Configuração de publicação dinâmica.'],
    });
    const candidate = project(unknown, [uncertain, contract(unknown)]);
    const relation = reconcileIntegrations([source, candidate]).catalogs[0]!.relations[0]!;
    assert.equal(relation.resolution, 'unresolved');
    assert.equal(relation.rule, 'soap.unknown-service');
    assert.deepEqual(relation.targets, []);
});

test('alternative payload and action mappings of one handler are one target, while overloads remain distinct', () => {
    const client = input('client');
    const server = input('server', ['https://legacy.example.test/services']);
    const source = project(client, [caller(client)]);
    const byPayload = endpoint(server, { implementationId: 'handler-one', symbol: 'Orders.create' });
    const byAction = endpoint(server, {
        id: 'server-action',
        implementationId: 'handler-one',
        symbol: 'Orders.create',
        payload: null,
        soapAction: 'urn:create',
    });
    const target = project(server, [contract(server), byPayload, byAction]);
    const reconciled = reconcileIntegrations([source, target]);
    const relation = reconciled.catalogs[0]!.relations[0]!;
    assert.equal(relation.resolution, 'resolved');
    assert.equal(relation.targets.length, 1);
    assert.equal(relation.transport.destinationBasis, 'code');
    assert(relation.evidence.some((item) => item.path === 'Endpoint.java'));
    assert(relation.evidence.some((item) => item.path === 'orders.wsdl'));
    assert.deepEqual(reconcileIntegrations([source, { ...target, facts: [...target.facts].reverse() }]), reconciled);

    const direct = reconcileIntegrations([
        project(client, [caller(client, { payload })]),
        project(server, [byPayload, byAction]),
    ]).catalogs[0]!.relations[0]!;
    assert.equal(direct.resolution, 'resolved');
    assert.equal(direct.rule, 'soap.service-address-signature');
    assert(direct.evidence.every((item) => item.kind === 'code'));

    const overload = { ...byAction, id: 'server-overload', implementationId: 'handler-two' };
    const ambiguous = reconcileIntegrations([source, project(server, [...target.facts, overload])]).catalogs[0]!
        .relations[0]!;
    assert.equal(ambiguous.resolution, 'ambiguous');
    assert.equal(ambiguous.targets.length, 2);
});

test('SOAP rejects conflicting actions, versions, payload namespaces and endpoint addresses', () => {
    const client = input('client');
    const server = input('server', ['https://legacy.example.test/services']);
    const call = caller(client, { soapVersion: '1.1', payload });
    const conflicts: Partial<SoapEndpointFact>[] = [
        { soapAction: 'urn:other' },
        { soapVersion: '1.2' },
        { payload: { ...payload, namespace: 'urn:other' } },
        { url: 'https://legacy.example.test/services/unrelated' },
    ];
    for (const conflict of conflicts) {
        const target = contract(server, conflict);
        const relation = reconcileIntegrations([project(client, [call]), project(server, [target])]).catalogs[0]!
            .relations[0]!;
        assert.equal(relation.resolution, 'unresolved', JSON.stringify(conflict));
        assert.deepEqual(relation.targets, [], JSON.stringify(conflict));
    }
});

test('SOAP keeps competing providers ambiguous and does not promote incomplete extraction to resolved', () => {
    const client = input('client');
    const one = input('one', ['https://legacy.example.test/services']);
    const two = input('two', ['https://legacy.example.test/services']);
    const source = project(client, [caller(client)]);
    const targets = [project(one, [contract(one)]), project(two, [contract(two)])];
    const ambiguous = reconcileIntegrations([source, ...targets]).catalogs[0]!.relations[0]!;
    assert.equal(ambiguous.resolution, 'ambiguous');
    assert.equal(ambiguous.targets.length, 2);
    const incomplete = caller(client, { limitations: ['SOAP_HTTP_UNRESOLVED: conflicting headers'] });
    assert.equal(
        reconcileIntegrations([project(client, [incomplete]), targets[0]!]).catalogs[0]!.relations[0]!.resolution,
        'unresolved',
    );
    const unknown = contract(one, { limitations: ['Imported binding was not selected.'] });
    assert.equal(
        reconcileIntegrations([source, project(one, [unknown])]).catalogs[0]!.relations[0]!.resolution,
        'unresolved',
    );
});

test('serialized SOAP facts validate version and QName fields before reconciliation', () => {
    const client = input('client');
    const valid = project(client, [caller(client, { payload: { namespace: '', localName: 'Request' } })]);
    assert(decodeIntegrationProjectFacts(valid));
    for (const invalid of [
        { soapVersion: '2.0' },
        { payload: { namespace: 'urn:x', localName: '' } },
        { portType: { namespace: 1, localName: 'Port' } },
        { service: 'Service' },
        { operation: undefined },
    ]) {
        const malformed = { ...valid, facts: [{ ...valid.facts[0], ...invalid }] };
        assert.equal(decodeIntegrationProjectFacts(malformed), null);
    }
});

test('SOAP relationships retain code and WSDL evidence in each project context', (t) => {
    const client = input('client');
    const server = input('server', ['https://legacy.example.test/services']);
    const projects = [project(client, [caller(client)]), project(server, [contract(server), endpoint(server)])];
    const reconciled = reconcileIntegrations(projects);
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'soap-artifact-'));
    t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
    for (const selected of [client, server]) {
        const projection = reconciled.projections.get(selected.projectKey)!;
        const task = {
            sourceName: selected.sourceName,
            profile: 'springboot',
            enableRepomix: true,
            enableCodegraph: false,
            moduleRoots: [],
            limits: { rmMaxWords: 50_000, rmMaxBytes: 500_000 },
        };
        const directory = path.join(temporary, selected.projectKey);
        fs.mkdirSync(directory);
        const meta = generationMetadata(selected.snapshot, task, {}, {}, 'generator', projection);
        const manifest = generateArtifacts({
            task,
            meta,
            directory,
            snapshot: selected.snapshot,
            selected: selected.selected,
            integrations: projection,
        });
        assert.deepEqual(
            manifest.artifacts.map((part) => part.displayTitle),
            [`${selected.sourceName}-code.md`, `${selected.sourceName}-context.md`],
        );
        const text = fs.readFileSync(path.join(directory, manifest.artifacts[1]!.localPath), 'utf8');
        assert.match(text, /Protocolo: "soap"/);
        assert.match(text, /SOAPAction: "urn:create"/);
        assert.match(text, /L000003 \| {3}@PayloadRoot/);
        assert.match(text, /L000001 \| <soap:operation soapAction="urn:create"\/>/);
        assert(text.includes(server.snapshot.meta.commit!));
        assert(text.includes(client.snapshot.meta.commit!));
    }
});
