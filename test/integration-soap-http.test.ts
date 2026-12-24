import assert from 'node:assert/strict';
import test from 'node:test';
import type { HttpCallFact, SoapCallFact } from '../src/domain/integration.ts';
import { extractConfiguration } from '../src/infrastructure/integration/configuration.ts';
import { extractSoapHttp } from '../src/infrastructure/integration/soap-http.ts';
import { extractTypeScript } from '../src/infrastructure/integration/typescript.ts';
import { integrationFixture } from './helpers/integration-fixture.ts';
import { required } from './helpers/required.ts';

function httpCall(headers: Record<string, string>, method = 'post'): HttpCallFact {
    const options = JSON.stringify({ headers });
    const input = integrationFixture({
        'client.ts': [
            "import { HttpClient } from '@angular/common/http';",
            'class Orders {',
            '  constructor(private http: HttpClient) {}',
            '  send() {',
            `    return this.http.${method}('https://orders.example.test/service', ${method === 'post' ? "'<Envelope/>', " : ''}${options});`,
            '  }',
            '}',
        ].join('\r\n'),
    });
    const result = extractTypeScript(input, extractConfiguration(input));
    assert.equal(result.facts.length, 1);
    const fact = required(result.facts[0]);
    assert.equal(fact.kind, 'http_call');
    if (fact.kind !== 'http_call') throw new Error('Expected HTTP call fixture');
    return fact;
}

function soapCall(fact: HttpCallFact): SoapCallFact {
    const transformed = extractSoapHttp([fact]);
    assert.equal(transformed.length, 1);
    const soap = required(transformed[0]);
    assert.equal(soap.kind, 'soap_call');
    if (soap.kind !== 'soap_call') throw new Error('Expected SOAP call');
    return soap;
}

test('SOAP 1.1 HTTP headers preserve literal actions, source coordinates and deterministic identity', () => {
    const original = httpCall({
        'Content-Type': 'text/xml; charset="utf-8"',
        SOAPAction: '"../orders/read?format=xml"',
    });
    const transformed = soapCall(original);
    assert.equal(transformed.soapVersion, '1.1');
    assert.equal(transformed.soapAction, '../orders/read?format=xml');
    assert.equal(transformed.url, original.url);
    assert.equal(transformed.symbol, 'Orders.send');
    assert.equal(transformed.basis, original.basis);
    assert.deepEqual(transformed.evidence, original.evidence);
    assert(transformed.evidence.some(({ first, last }) => first === 5 && last === 5));
    assert.deepEqual(transformed.limitations, []);
    assert.notEqual(transformed.id, original.id);
    assert.deepEqual(extractSoapHttp([original]), [transformed]);
    assert.equal(original.kind, 'http_call');
    for (const field of ['operation', 'portType', 'payload', 'service', 'port'] as const)
        assert.equal(transformed[field], null);
});

test('SOAP 1.2 uses the Content-Type action parameter without treating WS-Addressing headers as SOAPAction', () => {
    const original = httpCall({
        'content-type': 'Application/SOAP+XML; charset=utf-8; action="urn:orders/read;revision=2"',
        Action: 'urn:unrelated-ws-addressing-action',
    });
    const transformed = soapCall(original);
    assert.equal(transformed.soapVersion, '1.2');
    assert.equal(transformed.soapAction, 'urn:orders/read;revision=2');
    assert.deepEqual(transformed.limitations, []);
    const feign = structuredClone(original);
    feign.targetService = 'orders-service';
    feign.constraints!.headers = [];
    assert.equal(soapCall(feign).targetService, 'orders-service');
    assert.equal(soapCall(feign).soapAction, transformed.soapAction);
});

test('SOAP 1.2 action requires an absolute URI while SOAP 1.1 preserves relative references', () => {
    for (const action of ['relative-action', '../orders/read', '']) {
        const soap12 = soapCall(httpCall({ 'Content-Type': `application/soap+xml; action="${action}"` }));
        assert.equal(soap12.soapAction, null);
        assert(soap12.limitations.some((limitation) => /SOAP_HTTP_UNRESOLVED:.*URI absoluta/.test(limitation)));
        const soap11 = soapCall(httpCall({ 'Content-Type': 'text/xml', SOAPAction: `"${action}"` }));
        assert.equal(soap11.soapAction, action);
        assert.deepEqual(soap11.limitations, []);
    }
});

test('single quotes are never stripped into a matching SOAPAction or MIME action', () => {
    for (const headers of [
        { 'Content-Type': 'text/xml', SOAPAction: "'urn:orders/read'" },
        { 'Content-Type': "application/soap+xml; action='urn:orders/read'" },
    ]) {
        const transformed = soapCall(httpCall(headers));
        assert.equal(transformed.soapAction, null);
        assert(transformed.limitations.some((limitation) => limitation.startsWith('SOAP_HTTP_UNRESOLVED:')));
    }
    const literal = soapCall(httpCall({ 'Content-Type': 'text/xml', SOAPAction: "urn:orders:O'Reilly" }));
    assert.equal(literal.soapAction, "urn:orders:O'Reilly");
});

test('ordinary XML, JSON and dynamic HTTP headers do not invent a SOAP binding', () => {
    for (const headers of [
        { 'Content-Type': 'text/xml' },
        { 'Content-Type': 'application/json', SOAPAction: 'urn:orders/read' },
        { 'Content-Type': 'text/xml', Action: 'urn:orders/read' },
        { 'Content-Type': 'application/soap+xml' },
    ]) {
        const original = httpCall(headers);
        assert.deepEqual(extractSoapHttp([original]), [original]);
    }
    const input = integrationFixture({
        'dynamic.ts': [
            "import { HttpClient } from '@angular/common/http';",
            "class Client { constructor(private http: HttpClient) {} send(headers: unknown) { return this.http.post('/service', '<Envelope/>', { headers }); } }",
        ].join('\n'),
    });
    const original = extractTypeScript(input, extractConfiguration(input));
    assert.equal(original.facts.length, 1);
    assert.deepEqual(extractSoapHttp(original.facts), original.facts);
    assert(required(original.facts[0]).limitations.length > 0);
});

test('ambiguous SOAP headers and malformed MIME action parameters remain explicitly unresolved', () => {
    for (const headers of [
        { 'Content-Type': 'text/xml', 'content-type': 'application/json', SOAPAction: 'urn:orders/read' },
        { 'Content-Type': 'text/xml', SOAPAction: 'urn:orders/read', soapaction: 'urn:orders/create' },
        { 'Content-Type': 'text/xml', SOAPAction: '"unterminated' },
        { 'Content-Type': 'application/soap+xml; action="urn:orders/read"; action="urn:orders/create"' },
        { 'Content-Type': 'application/soap+xml; action="unterminated' },
        { 'Content-Type': 'application/soap+xml; action' },
        { 'Content-Type': 'application/soap+xml; action="urn:orders/read"', SOAPAction: 'urn:orders/create' },
    ]) {
        const transformed = soapCall(httpCall(headers));
        assert.equal(transformed.soapAction, null);
        assert(transformed.limitations.some((limitation) => limitation.startsWith('SOAP_HTTP_UNRESOLVED:')));
    }
});

test('non-POST SOAP calls and inherited dynamic constraints cannot silently become resolved SOAP calls', () => {
    const original = httpCall({ 'Content-Type': 'text/xml', SOAPAction: 'urn:orders/read' }, 'get');
    const transformed = soapCall(original);
    assert.equal(transformed.soapAction, 'urn:orders/read');
    assert(transformed.limitations.some((limitation) => /SOAP_HTTP_UNRESOLVED:.*POST/.test(limitation)));
    const dynamic = httpCall({ 'Content-Type': 'text/xml', SOAPAction: 'urn:orders/read' });
    dynamic.limitations.push('headers HTTP com valor dinâmico.');
    const limited = soapCall(dynamic);
    assert(limited.limitations.includes(dynamic.limitations[0]!));
    assert(limited.limitations.some((limitation) => limitation.startsWith('SOAP_HTTP_UNRESOLVED:')));
});
