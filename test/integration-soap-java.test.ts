import assert from 'node:assert/strict';
import test from 'node:test';
import { extractConfiguration } from '../src/infrastructure/integration/configuration.ts';
import { extractJava } from '../src/infrastructure/integration/java.ts';
import { integrationFixture } from './helpers/integration-fixture.ts';

function extract(files: Record<string, string>) {
    const input = integrationFixture(files);
    return { input, ...extractJava(input, extractConfiguration(input)) };
}

test('Spring-WS payload mappings preserve QNames, alternatives and exact source evidence', () => {
    const result = extract({
        'Endpoint.java': `package app;
import org.springframework.ws.server.endpoint.annotation.*;
import org.springframework.ws.soap.server.endpoint.annotation.SoapAction;
@Endpoint
class EndpointImpl {
    private static final String NS = "urn:orders";
    @PayloadRoot(namespace = NS, localPart = "SubmitRequest")
    @SoapAction("urn:submit")
    public void submit(Object input) {}
    @PayloadRoots({@PayloadRoot(namespace = "urn:one", localPart = "Read"), @PayloadRoot(namespace = "", localPart = "List")})
    public void read(Object input) {}
}
`,
    });
    const endpoints = result.facts.filter((fact) => fact.kind === 'soap_endpoint');
    assert.equal(endpoints.length, 4);
    const payload = endpoints.find((fact) => fact.payload?.localName === 'SubmitRequest')!;
    assert.deepEqual(payload.payload, { namespace: 'urn:orders', localName: 'SubmitRequest' });
    assert.equal(payload.soapAction, null);
    assert.equal(payload.operation, null);
    const action = endpoints.find((fact) => fact.soapAction === 'urn:submit')!;
    assert.equal(action.payload, null);
    assert.ok(payload.implementationId);
    assert.equal(action.implementationId, payload.implementationId);
    assert.notEqual(
        endpoints.find((fact) => fact.payload?.localName === 'List')?.implementationId,
        payload.implementationId,
    );
    assert.deepEqual(endpoints.find((fact) => fact.payload?.localName === 'List')?.payload, {
        namespace: '',
        localName: 'List',
    });
    assert.ok(payload.evidence.some((item) => item.first === 6));
    assert.ok(payload.evidence.some((item) => item.first === 7));
    for (const endpoint of endpoints) {
        assert.equal(endpoint.basis, 'code');
        assert.deepEqual(endpoint.limitations, []);
        for (const item of endpoint.evidence) {
            const file = result.input.selected.get(item.path)!;
            assert.equal(item.rawSha256, file.raw_sha256);
            assert.equal(item.excerpt, file.lines.slice(item.first - 1, item.last).join('\n'));
        }
    }
});

test('Spring-WS explicit URI and SoapActionCallback retain configuration provenance', () => {
    const result = extract({
        'Client.java': `import org.springframework.ws.client.core.WebServiceTemplate;
import org.springframework.ws.soap.client.core.SoapActionCallback;
import org.springframework.beans.factory.annotation.Value;
class Client {
    private final WebServiceTemplate template;
    @Value("\${orders.soap.url}") private String endpoint;
    private static final String ACTION = "urn:submit";
    public Object send(Object request) {
        return template.marshalSendAndReceive(endpoint, request, new SoapActionCallback(ACTION));
    }
}
`,
        'application.properties': 'orders.soap.url=https://orders.example.test/soap\n',
    });
    const calls = result.facts.filter((fact) => fact.kind === 'soap_call');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, 'https://orders.example.test/soap');
    assert.equal(calls[0]!.soapAction, 'urn:submit');
    assert.deepEqual(calls[0]!.limitations, []);
    assert.ok(calls[0]!.evidence.some((item) => item.path === 'application.properties'));
    assert.ok(calls[0]!.evidence.some((item) => item.path === 'Client.java' && item.first === 9));
});

test('Spring-WS overloads, WS-Addressing and mutable URI do not invent SOAP routing', () => {
    const result = extract({
        'Client.java': `import org.springframework.ws.client.core.WebServiceOperations;
import org.springframework.ws.soap.client.core.SoapActionCallback;
import org.springframework.ws.soap.addressing.client.ActionCallback;
class Client {
    WebServiceOperations template;
    static final String URI = "https://ignored.example.test";
    void defaultUri() { template.marshalSendAndReceive("payload-is-not-a-url", new SoapActionCallback("urn:submit")); }
    void addressing(Object request) { template.marshalSendAndReceive("https://service.example.test", request, new ActionCallback("urn:addressing")); }
    void shadowed(String URI, Object request) { template.marshalSendAndReceive(URI, request, new SoapActionCallback("urn:submit")); }
}
`,
    });
    const calls = result.facts.filter((fact) => fact.kind === 'soap_call');
    assert.equal(calls.length, 3);
    const defaultUri = calls.find((fact) => fact.symbol === 'Client.defaultUri')!;
    assert.equal(defaultUri.url, null);
    assert.equal(defaultUri.soapAction, 'urn:submit');
    const addressing = calls.find((fact) => fact.symbol === 'Client.addressing')!;
    assert.equal(addressing.soapAction, null);
    assert.ok(addressing.limitations.some((value) => value.includes('WS-Addressing')));
    const shadowed = calls.find((fact) => fact.symbol === 'Client.shadowed')!;
    assert.equal(shadowed.url, null);
    assert.ok(shadowed.limitations.some((value) => value.includes('sombreia')));
});

test('SOAP extraction rejects custom framework names, shadowing, comments and generated client metadata', () => {
    const result = extract({
        'Fake.java': `import own.Endpoint;
import own.PayloadRoot;
import own.WebServiceTemplate;
@Endpoint class Fake {
    WebServiceTemplate template;
    @PayloadRoot(namespace="urn:fake",localPart="Fake") public void run() { template.marshalSendAndReceive("https://fake", "payload", "action"); }
    // @jakarta.jws.WebMethod(action="urn:comment") public void commented() {}
}
`,
        'Shadow.java': `import org.springframework.ws.client.core.*;
import org.springframework.ws.soap.client.core.SoapActionCallback;
class WebServiceTemplate { void marshalSendAndReceive(String uri, Object input, Object cb) {} }
class Shadow { WebServiceTemplate template; void run(Object request) { template.marshalSendAndReceive("https://fake", request, new SoapActionCallback("urn:fake")); } }
`,
        'Generated.java': `import jakarta.xml.ws.WebServiceClient;
@WebServiceClient(name="OrdersService", targetNamespace="urn:orders", wsdlLocation="https://service.example.test/wsdl")
class Generated { public Object getOrdersPort() { return null; } }
`,
    });
    assert.deepEqual(
        result.facts.filter((fact) => fact.kind.startsWith('soap_')),
        [],
    );
});

for (const namespace of ['javax', 'jakarta']) {
    test(`JAX-WS ${namespace} keeps service, portType and wrapper namespaces separate`, () => {
        const result = extract({
            'Orders.java': `import ${namespace}.jws.WebService;
import ${namespace}.jws.WebMethod;
import ${namespace}.xml.ws.RequestWrapper;
import ${namespace}.xml.ws.BindingType;
import ${namespace}.xml.ws.soap.SOAPBinding;
@WebService(name="OrdersPortType", targetNamespace="urn:service", serviceName="OrdersService", portName="OrdersPort")
@BindingType(SOAPBinding.SOAP12HTTP_BINDING)
public class Orders {
    @WebMethod(operationName="Submit", action="urn:submit")
    @RequestWrapper(targetNamespace="urn:payload", localName="SubmitRequest")
    public Object submit(Object input) { return null; }
    @WebMethod(exclude=true) public void hidden() {}
    private void internal() {}
    public static void helper() {}
}
`,
        });
        const endpoints = result.facts.filter((fact) => fact.kind === 'soap_endpoint');
        assert.equal(endpoints.length, 1);
        const endpoint = endpoints[0]!;
        assert.deepEqual(endpoint.portType, { namespace: 'urn:service', localName: 'OrdersPortType' });
        assert.deepEqual(endpoint.service, { namespace: 'urn:service', localName: 'OrdersService' });
        assert.deepEqual(endpoint.payload, { namespace: 'urn:payload', localName: 'SubmitRequest' });
        assert.equal(endpoint.port, 'OrdersPort');
        assert.equal(endpoint.operation, 'Submit');
        assert.equal(endpoint.soapAction, 'urn:submit');
        assert.equal(endpoint.soapVersion, '1.2');
        assert.equal(endpoint.basis, 'code');
        assert.deepEqual(endpoint.limitations, []);
    });
}

const SEI = `package api;
import jakarta.jws.WebService;
import jakarta.jws.WebMethod;
import jakarta.xml.ws.RequestWrapper;
@WebService(name="Orders", targetNamespace="urn:orders")
public interface Port {
    @WebMethod(operationName="Submit", action="urn:submit")
    @RequestWrapper(localName="SubmitRequest")
    Object submit(Object input);
}
`;

test('JAX-WS selected SEI is contract evidence and only an actual invocation creates a call', () => {
    const result = extract({
        'Port.java': SEI,
        'Client.java': `import api.Port;
import jakarta.xml.ws.BindingProvider;
class Client {
    public void run(Port port, Object request) {
        ((BindingProvider) port).getRequestContext().put(BindingProvider.ENDPOINT_ADDRESS_PROPERTY, "https://orders.example.test/soap");
        port.submit(request);
    }
    public void unused(Port port) {}
}
`,
    });
    const endpoints = result.facts.filter((fact) => fact.kind === 'soap_endpoint');
    assert.equal(endpoints.length, 1);
    assert.equal(endpoints[0]!.basis, 'contract');
    assert.ok(endpoints[0]!.evidence.every((item) => item.kind === 'contract'));
    const calls = result.facts.filter((fact) => fact.kind === 'soap_call');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, 'https://orders.example.test/soap');
    assert.equal(calls[0]!.soapAction, 'urn:submit');
    assert.deepEqual(calls[0]!.payload, { namespace: 'urn:orders', localName: 'SubmitRequest' });
    assert.deepEqual(calls[0]!.limitations, []);
    assert.ok(calls[0]!.evidence.some((item) => item.path === 'Client.java' && item.first === 5));
    assert.ok(calls[0]!.evidence.some((item) => item.path === 'Client.java' && item.first === 6));
    assert.ok(calls[0]!.evidence.some((item) => item.path === 'Port.java' && item.kind === 'contract'));
});

test('JAX-WS direct local port is supported without resolving nested control flow or external SEIs', () => {
    const result = extract({
        'Port.java': SEI,
        'Client.java': `import api.Port;
import jakarta.xml.ws.BindingProvider;
class Client {
    public void local(Object request) {
        Port port = service.getPort();
        ((BindingProvider) port).getRequestContext().put(BindingProvider.ENDPOINT_ADDRESS_PROPERTY, "https://orders.example.test/soap");
        port.submit(request);
    }
    public void conditional(Port port, Object request, boolean selected) {
        if (selected) ((BindingProvider) port).getRequestContext().put(BindingProvider.ENDPOINT_ADDRESS_PROPERTY, "https://wrong.example.test");
        port.submit(request);
    }
    public void missing(Port port, Object request) { port.submit(request); }
    public void unknown(other.Port port, Object request) { port.submit(request); }
}
`,
    });
    const calls = result.facts.filter((fact) => fact.kind === 'soap_call');
    assert.equal(calls.length, 3);
    assert.equal(calls.find((fact) => fact.symbol === 'Client.local')?.url, 'https://orders.example.test/soap');
    for (const symbol of ['Client.conditional', 'Client.missing']) {
        const call = calls.find((fact) => fact.symbol === symbol)!;
        assert.equal(call.url, null);
        assert.ok(call.limitations.length);
    }
});

test('JAX-WS endpointInterface never conflates implementation namespace with the abstract portType', () => {
    const result = extract({
        'Implementation.java': `import jakarta.jws.WebService;
import jakarta.jws.WebMethod;
@WebService(endpointInterface="api.ExternalPort", targetNamespace="urn:implementation", serviceName="Service")
class Implementation {
    @WebMethod(action="urn:submit") public void submit(Object input) {}
}
`,
    });
    const endpoint = result.facts.find((fact) => fact.kind === 'soap_endpoint')!;
    assert.equal(endpoint.portType, null);
    assert.deepEqual(endpoint.service, { namespace: 'urn:implementation', localName: 'Service' });
    assert.ok(endpoint.limitations.some((value) => value.includes('endpointInterface')));
});

test('Legacy SAAJ is discovered without guessing payload, while dynamic Axis/CXF has explicit gaps', () => {
    const result = extract({
        'Legacy.java': `import javax.xml.soap.SOAPConnection;
import org.apache.axis.client.Call;
import org.apache.cxf.endpoint.Client;
class Legacy {
    public void send(SOAPConnection connection, Object message) { connection.call(message, "https://legacy.example.test/soap"); }
    public void axis(Call call) { call.invoke(new Object[0]); }
    public void cxf(Client client) { client.invoke("submit", new Object[0]); }
}
`,
    });
    const calls = result.facts.filter((fact) => fact.kind === 'soap_call');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, 'https://legacy.example.test/soap');
    assert.equal(calls[0]!.payload, null);
    assert.ok(calls[0]!.limitations.some((value) => value.includes('SAAJ')));
    assert.equal(result.diagnostics.filter((item) => item.code === 'java_soap_dynamic_client_unsupported').length, 2);
});

test('Selected same-package types and local annotation declarations shadow SOAP wildcard imports', () => {
    const result = extract({
        'demo/WebServiceTemplate.java': 'package demo; class WebServiceTemplate {}',
        'demo/Endpoint.java': 'package demo; @interface Endpoint {}',
        'demo/Port.java': 'package demo; interface Port { Object submit(Object input); }',
        'api/Port.java': SEI,
        'demo/Client.java': `package demo;
import api.*;
import org.springframework.ws.client.core.*;
import org.springframework.ws.server.endpoint.annotation.*;
import org.springframework.ws.soap.client.core.SoapActionCallback;
import jakarta.xml.ws.BindingProvider;
@Endpoint class Client {
    WebServiceTemplate template;
    @PayloadRoot(namespace="urn:fake", localPart="Fake")
    public void fake(Object request) { template.marshalSendAndReceive("https://fake", request, new SoapActionCallback("urn:fake")); }
    public void port(Port port, Object request) {
        ((BindingProvider) port).getRequestContext().put(BindingProvider.ENDPOINT_ADDRESS_PROPERTY, "https://fake");
        port.submit(request);
    }
}
`,
        'Local.java': `import org.springframework.ws.server.endpoint.annotation.*;
@interface Endpoint {}
@Endpoint class Handler { @PayloadRoot(namespace="urn:fake",localPart="Request") public void call() {} }
`,
    });
    assert.deepEqual(
        result.facts.filter((fact) => fact.kind === 'soap_call'),
        [],
    );
    assert.equal(result.facts.filter((fact) => fact.kind === 'soap_endpoint').length, 1);
    assert.equal(result.facts.find((fact) => fact.kind === 'soap_endpoint')?.symbol, 'api.Port.submit');
});

test('JAX-WS XML/HTTP binding is excluded and SOAPAction runtime overrides stay unresolved', () => {
    const result = extract({
        'Port.java': SEI,
        'XmlHttp.java': `import jakarta.jws.WebService;
import jakarta.xml.ws.BindingType;
import jakarta.xml.ws.http.HTTPBinding;
@WebService(targetNamespace="urn:http") @BindingType(HTTPBinding.HTTP_BINDING)
class XmlHttp { public Object send(Object request) { return null; } }
`,
        'Client.java': `import api.Port;
import jakarta.xml.ws.BindingProvider;
class Client {
    public void run(Port port, Object request) {
        ((BindingProvider) port).getRequestContext().put(BindingProvider.SOAPACTION_USE_PROPERTY, true);
        ((BindingProvider) port).getRequestContext().put(BindingProvider.SOAPACTION_URI_PROPERTY, "urn:other");
        ((BindingProvider) port).getRequestContext().put(BindingProvider.ENDPOINT_ADDRESS_PROPERTY, "https://orders.example.test/soap");
        port.submit(request);
    }
}
`,
    });
    assert.equal(result.facts.filter((fact) => fact.kind === 'soap_endpoint').length, 1);
    assert.ok(result.diagnostics.some((item) => item.code === 'java_xml_http_binding'));
    const call = result.facts.find((fact) => fact.kind === 'soap_call')!;
    assert.equal(call.url, 'https://orders.example.test/soap');
    assert.ok(call.limitations.some((value) => value.includes('SOAPAction sobrescrita')));
});

test('JAX-WS unresolved explicit service and port metadata stay limited and overload identities differ', () => {
    const result = extract({
        'Service.java': `import jakarta.jws.WebService;
import jakarta.jws.WebMethod;
@WebService(targetNamespace="urn:service", serviceName=Missing.SERVICE, portName=Missing.PORT)
class Service {
    @WebMethod(action="urn:first") public void run(Object input) {} @WebMethod(action="urn:second") public void run(String input) {}
}
`,
    });
    const endpoints = result.facts.filter((fact) => fact.kind === 'soap_endpoint');
    assert.equal(endpoints.length, 2);
    assert.notEqual(endpoints[0]!.implementationId, endpoints[1]!.implementationId);
    assert.ok(endpoints.every((fact) => fact.limitations.length > 0 && fact.service === null && fact.port === null));
});
