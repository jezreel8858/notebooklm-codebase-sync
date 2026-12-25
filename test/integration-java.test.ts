import assert from 'node:assert/strict';
import test from 'node:test';
import type { SelectedFile } from '../src/domain/artifact.ts';
import type { IntegrationInput, IntegrationSettings } from '../src/domain/integration.ts';
import { extractConfiguration } from '../src/infrastructure/integration/configuration.ts';
import { collectIntegrationFacts } from '../src/application/integration/collect.ts';
import { reconcileIntegrations } from '../src/application/integration/reconcile.ts';
import { renderIntegrationRecords } from '../src/application/integration/render.ts';
import { extractJava } from '../src/infrastructure/integration/java.ts';
import { sha256 } from '../src/shared/identity.ts';

function fixture(files: Record<string, string>, settings: Partial<IntegrationSettings> = {}): IntegrationInput {
    const selected = new Map<string, SelectedFile>();
    for (const [path, content] of Object.entries(files)) {
        const lines = content.replace(/\r\n/g, '\n').split('\n');
        if (content.endsWith('\n')) lines.pop();
        selected.set(path, {
            path,
            lines,
            line_count: lines.length,
            raw_sha256: sha256(content),
            reason: null,
            inclusion: 'included',
            encoding: 'utf-8',
            bom: false,
            newline: content.includes('\r\n') ? 'CRLF' : 'LF',
            terminal_newline: content.endsWith('\n'),
        });
    }
    return {
        projectKey: 'backend',
        sourceName: 'backend',
        notebookId: 'notebook',
        settings: {
            enabled: true,
            environment: 'default',
            serviceId: 'orders',
            httpBaseUrls: [],
            properties: {},
            rabbitmq: { broker: 'main', virtualHost: '/orders' },
            ...settings,
        },
        snapshot: {
            root: '/not-read',
            meta: { repo_identity: 'backend', snapshot_type: 'local', snapshot_id: 'a'.repeat(64), branch: 'develop' },
            inventory: new Map(selected),
        },
        selected,
    };
}

function extract(input: IntegrationInput) {
    return extractJava(input, extractConfiguration(input));
}

test('Java HTTP composes mappings, immutable constants, properties and constraints with exact original lines', () => {
    const input = fixture({
        'Orders.java': `package app;
import org.springframework.web.bind.annotation.*;
@RestController
@RequestMapping(path = "/api", headers = "X-Version=1", consumes = "application/xml")
class Orders {
    private static final String ROOT = "/orders";
    @PostMapping(path = ROOT + "/{id}", params = "active=true", consumes = "application/json")
    public void create() {}
}
`,
        'application.properties': 'server.servlet.context-path=/service\n',
    });
    const result = extract(input);
    const endpoints = result.facts.filter((fact) => fact.kind === 'http_endpoint');
    assert.equal(endpoints.length, 1);
    const endpoint = endpoints[0]!;
    assert.equal(endpoint.path, '/service/api/orders/{id}');
    assert.equal(endpoint.method, 'POST');
    assert.equal(endpoint.symbol, 'app.Orders.create');
    assert.deepEqual(endpoint.constraints, {
        params: ['active=true'],
        headers: ['X-Version=1'],
        consumes: ['application/json'],
        produces: [],
    });
    assert.deepEqual(endpoint.limitations, []);
    assert.ok(endpoint.evidence.some((item) => item.path === 'Orders.java' && item.first === 7 && item.last === 7));
    assert.ok(endpoint.evidence.some((item) => item.path === 'Orders.java' && item.first === 6));
    assert.ok(endpoint.evidence.some((item) => item.path === 'application.properties' && item.first === 1));
    for (const item of endpoint.evidence) {
        assert.equal(
            item.excerpt,
            input.selected
                .get(item.path)!
                .lines.slice(item.first - 1, item.last)
                .join('\n'),
        );
        assert.equal(item.rawSha256, input.selected.get(item.path)!.raw_sha256);
    }
});

test('Java extraction respects class scope, imports and comments instead of matching text decoys', () => {
    const input = fixture({
        'Scopes.java': `import org.springframework.web.bind.annotation.*;
@RestController class First {
  static final String ROOT = "/first";
  @GetMapping(ROOT) public String read() { return ${JSON.stringify('@GetMapping("/fake")')}; }
  // @PostMapping("/comment") public void fake() {}
}
@RestController class Second {
  static final String ROOT = "/second";
  @GetMapping(ROOT) public void read() {}
}
`,
        'Fake.java': `import own.RestController;
import own.GetMapping;
@RestController class Fake { @GetMapping("/not-spring") public void read() {} }
`,
    });
    const result = extract(input);
    assert.deepEqual(
        result.facts
            .filter((fact) => fact.kind === 'http_endpoint')
            .map((fact) => fact.path)
            .sort(),
        ['/first', '/second'],
    );
    assert.equal(result.filesAnalyzed.length, 2);
});

test('Feign declarations are HTTP calls and mutable or missing Java configuration remains unresolved', () => {
    const result = extract(
        fixture({
            'OrdersClient.java': `import org.springframework.cloud.openfeign.FeignClient;
import org.springframework.web.bind.annotation.*;
@FeignClient(name = "orders", url = "\u0024{orders.url}", path = "/v1")
interface OrdersClient {
  @GetMapping("/orders/{id}") String get();
}
`,
            'Mutable.java': `import org.springframework.web.bind.annotation.*;
@RestController class Mutable {
  String route = "/might-change";
  @GetMapping(route) public void get() {}
}
`,
        }),
    );
    const call = result.facts.find((fact) => fact.kind === 'http_call');
    assert.ok(call?.kind === 'http_call');
    assert.equal(call.targetService, 'orders');
    assert.ok(call.limitations.length > 0);
    const endpoint = result.facts.find((fact) => fact.kind === 'http_endpoint');
    assert.ok(endpoint?.kind === 'http_endpoint');
    assert.equal(endpoint.path, null);
    assert.ok(endpoint.limitations.length > 0);
});

test('RabbitMQ extracts typed publishers, bean topology and listener with configuration provenance', () => {
    const input = fixture({
        'Messaging.java': `import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.amqp.rabbit.annotation.RabbitListener;
import org.springframework.amqp.core.*;
import org.springframework.context.annotation.Bean;
import org.springframework.beans.factory.annotation.Value;
class Messaging {
  private final RabbitTemplate rabbit;
  @Value("\u0024{orders.exchange}") private String exchange;
  @Bean Queue ordersQueue() { return new Queue("orders.q"); }
  @Bean TopicExchange ordersExchange() { return new TopicExchange(exchange); }
  @Bean Binding binding() { return BindingBuilder.bind(ordersQueue()).to(ordersExchange()).with("order.*"); }
  public void send(Object body) {
    rabbit.convertAndSend(
      exchange,
      "order.created",
      body);
  }
  @RabbitListener(queues = "\u0024{orders.queue}")
  public void consume(Object body) {}
}
`,
        'application.properties': 'orders.exchange=orders\norders.queue=orders.q\n',
    });
    const result = extract(input);
    const publisher = result.facts.find((fact) => fact.kind === 'amqp_publisher');
    assert.ok(publisher?.kind === 'amqp_publisher');
    assert.equal(publisher.exchange, 'orders');
    assert.equal(publisher.routingKey, 'order.created');
    assert.deepEqual(publisher.limitations, []);
    assert.ok(publisher.evidence.some((item) => item.first === 13 && item.last === 16));
    assert.ok(publisher.evidence.some((item) => item.path === 'application.properties' && item.first === 1));
    const binding = result.facts.find((fact) => fact.kind === 'amqp_binding');
    assert.ok(binding?.kind === 'amqp_binding');
    assert.equal(binding.exchangeType, 'topic');
    assert.equal(binding.queue, 'orders.q');
    assert.equal(binding.exchange, 'orders');
    assert.equal(binding.routingKey, 'order.*');
    assert.deepEqual(binding.limitations, []);
    assert.ok(result.facts.some((fact) => fact.kind === 'amqp_consumer' && fact.queue === 'orders.q'));
    assert.ok(
        result.facts.every(
            (fact) =>
                !fact.kind.startsWith('amqp_') ||
                ('broker' in fact && fact.broker === 'main' && fact.virtualHost === '/orders'),
        ),
    );
});

test('Rabbit declarations preserve direct/fanout behavior and annotation bindings', () => {
    const result = extract(
        fixture({
            'Topology.java': `import org.springframework.amqp.core.*;
import org.springframework.context.annotation.Bean;
class Topology {
  @Bean Queue queue() { return new Queue("events.q"); }
  @Bean FanoutExchange fanout() { return new FanoutExchange("broadcast"); }
  @Bean DirectExchange direct() { return new DirectExchange("direct"); }
  @Bean Binding fanoutBinding() { return BindingBuilder.bind(queue()).to(fanout()); }
  @Bean Binding directBinding() { return BindingBuilder.bind(queue()).to(direct()).with("event.created"); }
}
`,
            'Listener.java': `import org.springframework.amqp.rabbit.annotation.*;
import org.springframework.amqp.core.ExchangeTypes;
class Listener {
  @RabbitListener(bindings = @QueueBinding(value = @Queue("declared.q"), exchange = @Exchange(value = "events", type = ExchangeTypes.TOPIC), key = "event.#"))
  public void receive(Object message) {}
}
`,
        }),
    );
    const bindings = result.facts.filter((fact) => fact.kind === 'amqp_binding');
    assert.equal(bindings.length, 3);
    assert.ok(
        bindings.some(
            (fact) => fact.exchangeType === 'fanout' && fact.routingKey === '' && fact.limitations.length === 0,
        ),
    );
    assert.ok(bindings.some((fact) => fact.exchangeType === 'direct' && fact.routingKey === 'event.created'));
    assert.ok(
        bindings.some(
            (fact) => fact.exchangeType === 'topic' && fact.routingKey === 'event.#' && fact.queue === 'declared.q',
        ),
    );
});

test('Java client receiver types, dynamic expressions and unsupported files do not manufacture links', () => {
    const result = extract(
        fixture(
            {
                'Calls.java': `import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.web.client.RestTemplate;
import org.springframework.amqp.rabbit.annotation.RabbitListener;
class Calls {
  private RabbitTemplate rabbit;
  private RestTemplate rest;
  void send(Object payload) { rabbit.convertAndSend(System.getenv("EXCHANGE"), "key", payload); }
  void shadow(Object rabbit) { rabbit.convertAndSend("fake", "key", "body"); }
  void http() { rest.getForObject("https://orders.example/orders", String.class); }
  @RabbitListener(queues = "#{queueFactory.create()}") void listener(Object body) {}
}
`,
                'Broken.java': 'class Broken { invalid',
                'Unsupported.kt': 'class Unsupported',
            },
            { rabbitmq: { broker: null, virtualHost: null } },
        ),
    );
    const publishers = result.facts.filter((fact) => fact.kind === 'amqp_publisher');
    assert.equal(publishers.length, 1);
    assert.equal(publishers[0]!.exchange, null);
    assert.equal(publishers[0]!.broker, null);
    assert.ok(publishers[0]!.limitations.length > 0);
    assert.ok(
        result.facts.some(
            (fact) =>
                fact.kind === 'http_call' && fact.method === 'GET' && fact.url === 'https://orders.example/orders',
        ),
    );
    const consumer = result.facts.find((fact) => fact.kind === 'amqp_consumer');
    assert.ok(consumer?.kind === 'amqp_consumer');
    assert.equal(consumer.queue, null);
    assert.deepEqual(result.filesUnsupported.sort(), ['Broken.java', 'Unsupported.kt']);
});

test('Java evidence uses physical line numbers for CRLF and stable identities across repeated extraction', () => {
    const input = fixture({
        'Lines.java':
            'import org.springframework.web.bind.annotation.*;\r\n@RestController class Lines {\r\n  // emoji 😀\r\n  @GetMapping("/lines")\r\n  public void get() {}\r\n}\r\n',
    });
    const first = extract(input);
    const second = extract(input);
    assert.deepEqual(first, second);
    assert.ok(first.facts[0]!.evidence.some((item) => item.first === 4 && item.excerpt === '  @GetMapping("/lines")'));
});

test('conditional declarations, custom Rabbit connections and postprocessor overloads carry explicit limitations', () => {
    const result = extract(
        fixture({
            'Conditional.java': `import org.springframework.web.bind.annotation.*;
import org.springframework.context.annotation.Profile;
@Profile("production") @RestController class Conditional {
  @GetMapping("/conditional") void get() {}
}
`,
            'Custom.java': `import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.amqp.rabbit.annotation.RabbitListener;
import org.springframework.beans.factory.annotation.Qualifier;
class Custom {
  @Qualifier("other") RabbitTemplate rabbit;
  void send(Object body) { rabbit.convertAndSend("queue", "body", message -> message); }
  @RabbitListener(queues = "queue", containerFactory = "otherFactory") void receive(Object body) {}
}
`,
        }),
    );
    assert.equal(result.facts.length, 3);
    assert.ok(result.facts.every((fact) => fact.limitations.length > 0));
    const publisher = result.facts.find((fact) => fact.kind === 'amqp_publisher');
    assert.ok(publisher?.limitations.some((value) => value.includes('Overload')));
    assert.ok(publisher?.limitations.some((value) => value.includes('qualificador')));
});

test('Java arguments shadowing constant fields remain unknown while explicit field qualification is preserved', () => {
    const result = extract(
        fixture({
            'Shadowed.java': `import org.springframework.web.client.RestTemplate;
class Shadowed {
  final String URL = "https://old.example/orders";
  RestTemplate http;
  void parameter(String URL) { http.getForObject(URL, String.class); }
  void local() { String URL = "https://other.example/orders"; http.getForObject(URL, String.class); }
  void qualified(String URL) { http.getForObject(this.URL, String.class); }
}
`,
        }),
    );
    const calls = result.facts.filter((fact) => fact.kind === 'http_call');
    assert.equal(calls.length, 3);
    for (const method of ['parameter', 'local']) {
        const call = calls.find((fact) => fact.symbol === `Shadowed.${method}`)!;
        assert.equal(call.url, null);
        assert.ok(call.limitations.some((value) => value.includes('sombreia')));
    }
    const qualified = calls.find((fact) => fact.symbol === 'Shadowed.qualified')!;
    assert.equal(qualified.url, 'https://old.example/orders');
    assert.deepEqual(qualified.limitations, []);
});

test('reassigned Value fields cannot supply their original URL or exchange to integration facts', () => {
    const result = extract(
        fixture({
            'Reassigned.java': `import org.springframework.web.client.RestTemplate;
import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.beans.factory.annotation.Value;
class Reassigned {
  RestTemplate http;
  RabbitTemplate rabbit;
  @Value("\u0024{api.url}") String url;
  @Value("\u0024{orders.exchange}") String exchange;
  void read() { url = "https://other.example/orders"; http.getForObject(url, String.class); }
  void send(Object body) { this.exchange += ".other"; rabbit.convertAndSend(exchange, "order.created", body); }
}
`,
            'application.properties': 'api.url=https://old.example/orders\norders.exchange=orders\n',
        }),
    );
    const call = result.facts.find((fact) => fact.kind === 'http_call')!;
    assert.equal(call.url, null);
    assert.ok(call.limitations.some((value) => value.includes('reatribuição')));
    const publisher = result.facts.find((fact) => fact.kind === 'amqp_publisher')!;
    assert.equal(publisher.exchange, null);
    assert.ok(publisher.limitations.some((value) => value.includes('reatribuição')));
    assert.ok(publisher.evidence.some((item) => item.excerpt.includes('this.exchange +=')));
});

test('reassigned RabbitTemplate and RestTemplate receivers carry explicit unresolved configuration', () => {
    const result = extract(
        fixture({
            'Receivers.java': `import org.springframework.web.client.RestTemplate;
import org.springframework.amqp.rabbit.core.RabbitTemplate;
class Receivers {
  RestTemplate http;
  RabbitTemplate rabbit;
  void read(RestTemplate replacement) { http = replacement; http.getForObject("https://orders.example/orders", String.class); }
  void send(RabbitTemplate replacement, Object body) { this.rabbit = replacement; rabbit.convertAndSend("orders", "order.created", body); }
}
`,
        }),
    );
    assert.equal(result.facts.length, 2);
    assert.ok(
        result.facts.every((fact) => fact.limitations.some((value) => value.includes('Receptor Java reatribuído'))),
    );
});

test('Spring RestClient follows consumed requests and local immutable URI construction with physical evidence', () => {
    const input = fixture({
        'Inventory.java': `import org.springframework.web.client.RestClient;
import org.springframework.web.util.UriComponentsBuilder;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpMethod;
import java.net.URI;
class Inventory {
  private final RestClient client;
  @Value("\u0024{inventory.base}") String base;
  void find() {
    try {
      final URI request = UriComponentsBuilder.fromUriString(base)
        .path("/items").build().toUri();
      this.client.get()
        .uri(request)
        .header("X-Tag", "a,b")
        .retrieve().body(String.class);
    } catch (Exception failure) {}
  }
  void save(RestClient api) {
    String url = "https://inventory.example/items";
    api.method(HttpMethod.POST).uri(url).body("data").retrieve().toEntity(String.class).getBody();
  }
  void remove() {
    RestClient local = RestClient.create();
    local.delete().uri(URI.create("https://inventory.example/items")).exchange((req, res) -> res.getStatusCode());
  }
  void update() {
    client.patch().uri(UriComponentsBuilder.fromUriString("https://inventory.example")
      .path("/status").toUriString()).retrieve().toBodilessEntity();
  }
}`.replaceAll('\n', '\r\n'),
        'application.properties': 'inventory.base=https://inventory.example/api/\n',
    });
    const result = extract(input);
    assert.deepEqual(extract(input), result);
    const calls = result.facts.filter((fact) => fact.kind === 'http_call');
    assert.equal(calls.length, 4);
    assert.deepEqual(calls.map((call) => [call.method, call.url]).sort(), [
        ['DELETE', 'https://inventory.example/items'],
        ['GET', 'https://inventory.example/api/items'],
        ['PATCH', 'https://inventory.example/status'],
        ['POST', 'https://inventory.example/items'],
    ]);
    assert(calls.every((call) => !call.limitations.length && call.targetService === null));
    const get = calls.find((call) => call.method === 'GET')!;
    assert.equal(get.symbol, 'Inventory.find');
    assert(get.evidence.some((item) => item.path === 'Inventory.java' && item.first === 13 && item.last === 16));
    assert(get.evidence.some((item) => item.path === 'Inventory.java' && item.first === 11 && item.last === 12));
    assert(get.evidence.some((item) => item.path === 'application.properties' && item.first === 1));
});

test('Spring RestClient keeps dynamic, relative, reassigned and unbound destinations unresolved', () => {
    const result = extract(
        fixture({
            'Calls.java': `import org.springframework.web.client.RestClient;
import org.springframework.web.util.UriComponentsBuilder;
import org.springframework.http.HttpMethod;
class Calls {
  RestClient client;
  final String base = "https://inventory.example";
  void dynamic(String base) {
    var uri = UriComponentsBuilder.fromUriString(base).path("/items").build().toUri();
    client.get().uri(uri).retrieve().body(String.class);
  }
  void relative() { client.put().uri("/items").retrieve().toBodilessEntity(); }
  void replace() {
    String url = "https://inventory.example";
    url = other();
    client.head().uri(url).retrieve().toBodilessEntity();
  }
  void unknown(HttpMethod verb) { client.method(verb).uri(base).retrieve().toBodilessEntity(); }
  void custom() { client.get().uri(builder -> builder.path("/items").build()).retrieve().toBodilessEntity(); }
  void stale(RestClient other) { other = client; other.get().uri(base).retrieve().toBodilessEntity(); }
  void template() { client.options().uri("https://inventory.example/{id}", 42).retrieve().toBodilessEntity(); }
  static final String raw = "\u0024{inventory.base}/items";
  void placeholder() { client.get().uri(raw).retrieve().toBodilessEntity(); }
  void collision(Object HttpMethod) { client.method(HttpMethod.GET).uri(base).retrieve().toBodilessEntity(); }
}`,
            'application.properties': 'inventory.base=https://inventory.example',
        }),
    );
    const calls = result.facts.filter((fact) => fact.kind === 'http_call');
    assert.equal(calls.length, 9);
    assert.deepEqual(
        calls
            .filter((call) => call.pathHint)
            .map((call) => [call.symbol, call.pathHint])
            .sort(),
        [
            ['Calls.dynamic', '/items'],
            ['Calls.relative', '/items'],
        ],
    );
    assert.equal(calls.find((call) => call.symbol === 'Calls.unknown')!.method, null);
    assert.equal(calls.find((call) => call.symbol === 'Calls.collision')!.method, null);
    for (const call of calls) {
        assert(call.limitations.length);
        if (call.method && call.symbol !== 'Calls.stale') assert.equal(call.url, null, call.symbol);
    }
    assert(
        calls
            .find((c) => c.symbol === 'Calls.replace')!
            .evidence.some((item) => item.excerpt.includes('url = other();')),
    );
    assert(calls.find((c) => c.symbol === 'Calls.stale')!.limitations.some((value) => value.includes('reatribuído')));
});

test('Spring RestClient ignores lookalikes, shadowed receivers and requests lacking a terminal consumer', () => {
    const result = extract(
        fixture({
            'A.java': `package example;
import org.springframework.web.client.*;
class A {
  RestClient client;
  void f() { client.get().uri("https://inventory.example").retrieve().body(String.class); }
}`,
            'Z.java': 'package example; class RestClient {}',
            'Other.java': `import org.springframework.web.client.RestClient;
class Other {
  private RestClient client;
  void incomplete() {
    client.get().uri("https://inventory.example").retrieve();
    client.post().uri("https://inventory.example").body("request");
    client.get().uri("https://inventory.example").fake().retrieve().toBodilessEntity();
  }
  void hidden(Object client) { client.get().uri("https://inventory.example").retrieve().body(String.class); }
  void local() { Fake client = new Fake(); client.delete().uri("https://inventory.example").exchange(f); }
  // client.get().uri("https://inventory.example").retrieve().toBodilessEntity();
}`,
        }),
    );
    assert.deepEqual(result.filesUnsupported, []);
    assert.equal(result.facts.length, 0);
    assert(result.diagnostics.some((d) => d.code === 'java_restclient_chain_unsupported'));
});

test('RestClient retains only safe literal path hints and never promotes a getter to an absolute URL', () => {
    const result = extract(
        fixture({
            'Lookup.java': `import org.springframework.web.client.RestClient;
import org.springframework.web.util.UriComponentsBuilder;
class Lookup {
  RestClient client;
  void run() {
    var target = UriComponentsBuilder.fromUriString(settings.getBase()).path("/v2/catalog").build().toUri();
    client.get().uri(target).retrieve().body(String.class);
    client.get().uri("/data?name=value").retrieve().body(String.class);
    client.get().uri("/user/{id}").retrieve().body(String.class);
    client.get().uri("/a/../b").retrieve().body(String.class);
    client.get().uri("//host/example").retrieve().body(String.class);
    client.get().uri("/path#fragment").retrieve().body(String.class);
    client.get().uri("/a%2Fb").retrieve().body(String.class);
  }
}`,
        }),
    );
    const calls = result.facts.filter((fact) => fact.kind === 'http_call');
    assert.equal(calls.length, 7);
    assert(calls.every((call) => call.url === null && call.limitations.length));
    assert.deepEqual(
        calls.flatMap((call) => call.pathHint ?? []),
        ['/v2/catalog'],
    );
});

test('type parameters and locally declared Value annotations do not prove Spring clients or injected URLs', () => {
    const result = extract(
        fixture({
            'Shadow.java': `import org.springframework.web.client.RestClient;
import org.springframework.beans.factory.annotation.*;
@interface Value { String value(); }
class Shadow<RestClient extends Fake> {
  RestClient client;
  void call() { client.get().uri("https://inventory.example/items").retrieve().body(String.class); }
}
class Other {
  RestClient client;
  @Value("https://inventory.example/items") String destination;
  void read() { client.get().uri(destination).retrieve().body(String.class); }
  <RestClient extends Fake> void check(RestClient api) {
    api.get().uri("https://inventory.example/items").retrieve().body(String.class);
  }
}`,
        }),
    );
    const calls = result.facts.filter((fact) => fact.kind === 'http_call');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.symbol, 'Other.read');
    assert.equal(calls[0]!.url, null);
    assert(calls[0]!.limitations.some((text) => text.includes('@Value')));
});

test('Spring context path remains unknown when the active application profile is unresolved', () => {
    const result = extract(
        fixture({
            'Orders.java': `import org.springframework.web.bind.annotation.*;
@RestController class Orders { @GetMapping("/orders") void read() {} }
`,
            'application.properties': 'spring.profiles.active=prod\n',
            'application-prod.properties': 'server.servlet.context-path=/production\n',
        }),
    );
    const endpoint = result.facts.find((fact) => fact.kind === 'http_endpoint')!;
    assert.equal(endpoint.path, null);
    assert.ok(endpoint.limitations.some((value) => value.includes('Contexto HTTP não resolvido')));
});

test('RestClient to controller preserves both snapshots and cannot resolve through a matching path alone', () => {
    const receiver = fixture(
        {
            'Calendar.java': [
                'import org.springframework.web.bind.annotation.*;',
                '@RestController class Calendar {',
                '  @GetMapping("/events") String read() { return "none"; }',
                '}',
            ].join('\n'),
        },
        { serviceId: 'calendar', httpBaseUrls: ['https://calendar.example/region'] },
    );
    const sender = fixture(
        {
            'Desk.java': [
                'import org.springframework.web.client.RestClient;',
                'class Desk {',
                '  RestClient calendar;',
                '  String show() { return calendar.get().uri("https://calendar.example/region/events").retrieve().body(String.class); }',
                '}',
            ].join('\n'),
        },
        { serviceId: 'desk' },
    );
    sender.projectKey = sender.sourceName = 'desk';
    sender.snapshot.meta = { ...sender.snapshot.meta, repo_identity: 'desk', snapshot_id: 'b'.repeat(64) };
    const project = collectIntegrationFacts(sender);
    const run = () => reconcileIntegrations([project, collectIntegrationFacts(receiver)]).projections.get('desk')!;
    const linked = run();
    const edge = linked.relations[0]!;
    assert.equal(edge.resolution, 'resolved');
    assert.equal(edge.source.symbol, 'Desk.show');
    assert.equal(edge.targets[0]?.symbol, 'Calendar.read');
    const text = [...renderIntegrationRecords(linked, () => true)].find((s) =>
        s.startsWith('### Integração ' + edge.id),
    )!;
    for (const value of [
        'Desk.java',
        'Calendar.java',
        sender.snapshot.meta.snapshot_id,
        receiver.snapshot.meta.snapshot_id,
        'Destino compatível',
    ])
        assert(text.includes(value), value);
    receiver.settings.httpBaseUrls = ['https://unrelated.example/region'];
    const unknown = run().relations[0]!;
    assert.equal(unknown.resolution, 'unresolved');
    assert.deepEqual(unknown.targets, []);
});
