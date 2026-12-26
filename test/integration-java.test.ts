import assert from 'node:assert/strict';
import test from 'node:test';
import type { SelectedFile } from '../src/domain/artifact.ts';
import type { IntegrationInput, IntegrationSettings } from '../src/domain/integration.ts';
import { extractConfiguration } from '../src/infrastructure/integration/configuration.ts';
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
