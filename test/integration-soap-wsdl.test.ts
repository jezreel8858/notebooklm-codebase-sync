import assert from 'node:assert/strict';
import test from 'node:test';
import type { IntegrationProjectFacts, SoapEndpointFact } from '../src/domain/integration.ts';
import { validateIntegrationEvidence } from '../src/application/integration/validate.ts';
import { extractConfiguration } from '../src/infrastructure/integration/configuration.ts';
import { extractWsdl } from '../src/infrastructure/integration/soap-wsdl.ts';
import { integrationFixture } from './helpers/integration-fixture.ts';

function wsdl(version: '1.1' | '1.2' = '1.1'): string {
    return `<?xml version="1.0"?>
<wsdl:definitions xmlns:wsdl="http://schemas.xmlsoap.org/wsdl/"
  xmlns:s="http://schemas.xmlsoap.org/wsdl/${version === '1.2' ? 'soap12' : 'soap'}/"
  xmlns:tns="urn:orders" xmlns:request="urn:orders:payload"
  targetNamespace="urn:orders">
  <wsdl:message name="CreateInput">
    <wsdl:part name="parameters" element="request:CreateRequest"/>
  </wsdl:message>
  <wsdl:portType name="OrdersPortType">
    <wsdl:operation name="Create">
      <wsdl:input message="tns:CreateInput"/>
    </wsdl:operation>
  </wsdl:portType>
  <wsdl:binding name="OrdersBinding" type="tns:OrdersPortType">
    <s:binding style="document" transport="http://schemas.xmlsoap.org/soap/http"/>
    <wsdl:operation name="Create">
      <s:operation
        soapAction="urn:orders:create"/>
      <wsdl:input><s:body use="literal"/></wsdl:input>
    </wsdl:operation>
  </wsdl:binding>
  <wsdl:service name="OrdersService">
    <wsdl:port name="OrdersPort" binding="tns:OrdersBinding">
      <s:address
        location="https://orders.example.test/soap"/>
    </wsdl:port>
  </wsdl:service>
</wsdl:definitions>
`;
}

function extract(text: string, filename = 'contracts/orders.wsdl') {
    const input = integrationFixture({ [filename]: text });
    const result = extractWsdl(input, extractConfiguration(input));
    const project: IntegrationProjectFacts = {
        ...result,
        projectKey: input.projectKey,
        sourceName: input.sourceName,
        notebookId: input.notebookId,
        settings: input.settings,
        snapshot: input.snapshot.meta,
    };
    validateIntegrationEvidence([input], [project]);
    const facts = result.facts.filter((fact): fact is SoapEndpointFact => fact.kind === 'soap_endpoint');
    return { input, result, facts };
}

test('WSDL 1.1 preserves service, portType, operation and payload as distinct contract identities with original lines', () => {
    const source = wsdl().replace(/\n/g, '\r\n');
    const { facts, result } = extract(source);
    assert.equal(facts.length, 1);
    const fact = facts[0]!;
    assert.equal(fact.basis, 'contract');
    assert.equal(fact.soapVersion, '1.1');
    assert.equal(fact.url, 'https://orders.example.test/soap');
    assert.equal(fact.soapAction, 'urn:orders:create');
    assert.equal(fact.operation, 'Create');
    assert.deepEqual(fact.portType, { namespace: 'urn:orders', localName: 'OrdersPortType' });
    assert.deepEqual(fact.payload, { namespace: 'urn:orders:payload', localName: 'CreateRequest' });
    assert.deepEqual(fact.service, { namespace: 'urn:orders', localName: 'OrdersService' });
    assert.equal(fact.port, 'OrdersPort');
    const action = fact.evidence.find((item) => item.excerpt.includes('soapAction='));
    const address = fact.evidence.find((item) => item.excerpt.includes('location='));
    assert.deepEqual([action?.first, action?.last], [17, 18]);
    assert.deepEqual([address?.first, address?.last], [24, 25]);
    assert(fact.evidence.every((item) => item.kind === 'contract'));
    assert.deepEqual(fact.limitations, []);
    assert.deepEqual(result.diagnostics, []);
});

test('SOAP 1.2 and default WSDL namespaces are recognized independently from lexical prefixes', () => {
    const source = wsdl('1.2')
        .replace('<wsdl:definitions ', '<wsdl:definitions xmlns="http://schemas.xmlsoap.org/wsdl/" ')
        .replace(/<(\/?)wsdl:/g, '<$1')
        .replaceAll('xmlns:tns=', 'xmlns:alias=')
        .replaceAll('tns:', 'alias:');
    const { facts, result } = extract(source, 'contract.xml');
    assert.equal(facts[0]?.soapVersion, '1.2');
    assert.deepEqual(facts[0]?.payload, { namespace: 'urn:orders:payload', localName: 'CreateRequest' });
    assert.deepEqual(result.diagnostics, []);
});

test('QName values use their own namespace scope and never match only a local name', () => {
    const scoped = wsdl().replace(
        'element="request:CreateRequest"',
        'xmlns:request="urn:other-payload" element="request:CreateRequest"',
    );
    assert.deepEqual(extract(scoped).facts[0]?.payload, { namespace: 'urn:other-payload', localName: 'CreateRequest' });
    const wrongBinding = wsdl().replace(
        'binding="tns:OrdersBinding"',
        'xmlns:tns="urn:foreign" binding="tns:OrdersBinding"',
    );
    const unresolved = extract(wrongBinding);
    assert.equal(unresolved.facts.length, 0);
    assert(unresolved.result.diagnostics.some((item) => item.code === 'WSDL_REFERENCE_UNRESOLVED'));
    const unknownPrefix = extract(wsdl().replace('binding="tns:OrdersBinding"', 'binding="absent:OrdersBinding"'));
    assert.equal(unknownPrefix.facts.length, 0);
    assert(unknownPrefix.result.diagnostics.some((item) => item.code === 'WSDL_QNAME_UNRESOLVED'));
});

test('empty SOAP 1.1 action is distinct from a missing action and relative SOAP 1.1 actions are not expanded', () => {
    assert.equal(extract(wsdl().replace('soapAction="urn:orders:create"', 'soapAction=""')).facts[0]?.soapAction, '');
    const missingAction = extract(wsdl().replace('soapAction="urn:orders:create"', ''));
    assert.equal(missingAction.facts[0]?.soapAction, null);
    assert(missingAction.facts[0]?.limitations.some((item) => item.includes('Action obrigatória')));
    assert(missingAction.result.diagnostics.some((item) => item.code === 'WSDL_SOAP_ACTION_UNRESOLVED'));
    assert.equal(
        extract(wsdl().replace('soapAction="urn:orders:create"', 'soapAction="orders/create"')).facts[0]?.soapAction,
        'orders/create',
    );
    const version12 = extract(wsdl('1.2').replace('soapAction="urn:orders:create"', 'soapAction="relative-action"'));
    assert.equal(version12.facts[0]?.soapAction, null);
    assert(version12.result.diagnostics.some((item) => item.code === 'WSDL_SOAP_ACTION_UNRESOLVED'));
    const optionalAction = extract(wsdl('1.2').replace('soapAction="urn:orders:create"', 'soapActionRequired="false"'));
    assert.equal(optionalAction.facts[0]?.soapAction, null);
    assert.deepEqual(optionalAction.facts[0]?.limitations, []);
});

test('imports are diagnosed without loading documents or using an imported binding by its local name', () => {
    const source = wsdl().replace(
        '  <wsdl:message',
        '  <wsdl:import namespace="urn:external" location="https://never-fetch.invalid/remote.wsdl"/>\n  <wsdl:message',
    );
    const extracted = extract(source);
    assert.equal(extracted.facts.length, 1);
    assert(extracted.result.diagnostics.some((item) => item.code === 'WSDL_IMPORT_UNRESOLVED'));
    const imported = extract(
        source.replace('binding="tns:OrdersBinding"', 'xmlns:external="urn:external" binding="external:OrdersBinding"'),
    );
    assert.equal(imported.facts.length, 0);
});

test('DTD, malformed XML, unquoted attributes and undeclared element prefixes cannot produce partial facts', () => {
    for (const source of [
        wsdl().replace(
            '<?xml version="1.0"?>',
            '<?xml version="1.0"?><!DOCTYPE wsdl:definitions SYSTEM "file:///never-read.dtd">',
        ),
        wsdl().replace(
            '<?xml version="1.0"?>',
            '<?xml version="1.0"?><!DOCTYPE wsdl:definitions [<!ENTITY custom "expanded">]>',
        ),
        wsdl().replace('</wsdl:binding>', '</wsdl:wrong>'),
        wsdl().replace('location="https://orders.example.test/soap"', 'location=https://orders.example.test/soap'),
        wsdl().replace('xmlns:s="http://schemas.xmlsoap.org/wsdl/soap/"', ''),
    ]) {
        const extracted = extract(source);
        assert.equal(extracted.facts.length, 0);
        assert(extracted.result.filesUnsupported.includes('contracts/orders.wsdl'));
        assert(
            extracted.result.diagnostics.some((item) =>
                ['WSDL_XML_INVALID', 'WSDL_DTD_UNSUPPORTED'].includes(item.code),
            ),
        );
    }
});

test('payload extraction does not confuse XSD types, multiple parts, RPC or encoded data with a request element', () => {
    for (const source of [
        wsdl().replace('element="request:CreateRequest"', 'type="request:CreateRequest"'),
        wsdl().replace('</wsdl:message>', '<wsdl:part name="other" element="request:Other"/></wsdl:message>'),
        wsdl().replace('style="document"', 'style="rpc"'),
        wsdl().replace('use="literal"', 'use="encoded"'),
        wsdl().replace('message="tns:CreateInput"', 'message="tns:MissingInput"'),
    ]) {
        const extracted = extract(source);
        assert.equal(extracted.facts.length, 1);
        assert.equal(extracted.facts[0]?.payload, null);
        assert(extracted.result.diagnostics.some((item) => item.code === 'WSDL_PAYLOAD_UNRESOLVED'));
    }
    const parts = wsdl()
        .replace('</wsdl:message>', '<wsdl:part name="header" element="request:Header"/></wsdl:message>')
        .replace('use="literal"', 'use="literal" parts="parameters"');
    assert.deepEqual(extract(parts).facts[0]?.payload, { namespace: 'urn:orders:payload', localName: 'CreateRequest' });
});

test('ambiguous bindings, duplicate operations and server-initiated messages are not chosen as request endpoints', () => {
    for (const source of [
        wsdl().replace(
            '</wsdl:definitions>',
            '<wsdl:binding name="OrdersBinding" type="tns:OrdersPortType"/></wsdl:definitions>',
        ),
        wsdl().replace(
            '</wsdl:portType>',
            '<wsdl:operation name="Create"><wsdl:input message="tns:CreateInput"/></wsdl:operation></wsdl:portType>',
        ),
        wsdl().replace('<wsdl:input message="tns:CreateInput"/>', '<wsdl:output message="tns:CreateInput"/>'),
        wsdl().replace('transport="http://schemas.xmlsoap.org/soap/http"', 'transport="urn:soap:jms"'),
    ]) {
        const extracted = extract(source);
        assert.equal(extracted.facts.length, 0);
        assert(extracted.result.diagnostics.length > 0);
    }
});

test('comments do not create WSDL operations, and unsupported WSDL 2.0 is explicitly reported', () => {
    const source = wsdl().replace(
        '</wsdl:definitions>',
        '<!-- <wsdl:binding name="OrdersBinding"/> -->\n</wsdl:definitions>',
    );
    assert.equal(extract(source).facts.length, 1);
    const version2 = extract('<description xmlns="http://www.w3.org/ns/wsdl" targetNamespace="urn:orders"/>');
    assert.equal(version2.facts.length, 0);
    assert(version2.result.diagnostics.some((item) => item.code === 'WSDL_VERSION_UNSUPPORTED'));
    assert.deepEqual(
        extract('<beans xmlns="http://www.springframework.org/schema/beans"/>', 'spring.xml').result.facts,
        [],
    );
});

test('SOAP locations can use explicit selected configuration without reading the host environment', () => {
    const source = wsdl().replace('https://orders.example.test/soap', '${orders.endpoint}');
    const input = integrationFixture(
        { 'orders.wsdl': source },
        { properties: { 'orders.endpoint': 'https://configured.example.test/soap' } },
    );
    const result = extractWsdl(input, extractConfiguration(input));
    assert.equal((result.facts[0] as SoapEndpointFact).url, 'https://configured.example.test/soap');
    const unresolved = extract(source);
    assert.equal(unresolved.facts[0]?.url, null);
    assert(unresolved.facts[0]?.limitations.some((item) => item.includes('Endereço SOAP')));
    assert(unresolved.result.diagnostics.some((item) => item.code === 'WSDL_ADDRESS_UNRESOLVED'));
    for (const location of ['/relative/soap', 'https://user:password@example.test/soap', 'file:///tmp/wsdl']) {
        const invalid = extract(wsdl().replace('https://orders.example.test/soap', location));
        assert.equal(invalid.facts[0]?.url, null);
        assert(invalid.facts[0]?.limitations.some((item) => item.includes('Endereço SOAP')));
    }
});
