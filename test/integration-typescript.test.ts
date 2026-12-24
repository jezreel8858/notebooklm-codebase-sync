import assert from 'node:assert/strict';
import test from 'node:test';
import { extractTypeScript } from '../src/infrastructure/integration/typescript.ts';
import { extractConfiguration } from '../src/infrastructure/integration/configuration.ts';
import { integrationFixture } from './helpers/integration-fixture.ts';

test('Angular calls resolve selected imports, HttpClient aliases and original CRLF coordinates', () => {
    const input = integrationFixture({
        'src/environment.ts': "export const environment = { api: 'https://orders.example/api' };\n",
        'src/orders.ts': [
            "import { HttpClient as Client } from '@angular/common/http';",
            "import { environment } from './environment';",
            'export class Orders {',
            '  constructor(private http: Client) {}',
            '  create(id: string) {',
            "    return this.http.post(`${environment.api}/orders/${id}`, {}, {headers: {'X-Mode': 'fast'}});",
            '  }',
            '}',
        ].join('\r\n'),
    });
    const result = extractTypeScript(input, extractConfiguration(input));
    assert.equal(result.facts.length, 1);
    const fact = result.facts[0]!;
    assert.equal(fact.kind, 'http_call');
    if (fact.kind !== 'http_call') throw new Error('Expected HTTP call');
    assert.equal(fact.method, 'POST');
    assert.equal(fact.url, 'https://orders.example/api/orders/{id}');
    assert.equal(fact.symbol, 'Orders.create');
    assert.deepEqual(fact.constraints?.headers, ['x-mode=fast']);
    assert(fact.evidence.some((entry) => entry.path === 'src/orders.ts' && entry.first === 6 && entry.last === 6));
    assert(fact.evidence.some((entry) => entry.path === 'src/environment.ts'));
});

test('Angular inject is recognized while URL bases, comments and unrelated clients are not guessed', () => {
    const input = integrationFixture({
        'src/client.ts': [
            "import { inject } from '@angular/core';",
            "import { HttpClient } from '@angular/common/http';",
            'const http = inject(HttpClient);',
            "http.get(dynamicBase + '/orders');",
            "http.get('/orders/' + orderId);",
            "// http.get('https://fake.example/ignored');",
            'const decoy = "http.post(\'https://fake.example/ignored\')";',
            "const api = { get: (value:string) => value }; api.get('/not-proven');",
        ].join('\n'),
    });
    const result = extractTypeScript(input, extractConfiguration(input));
    const calls = result.facts.filter((fact) => fact.kind === 'http_call');
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.url, null);
    assert.equal(calls[1]!.url, '/orders/{orderId}');
    assert(result.diagnostics.some((entry) => entry.code === 'HTTP_RECEIVER_UNSUPPORTED'));
});

test('Angular active file replacements use only selected profile files', () => {
    const input = integrationFixture(
        {
            'angular.json': JSON.stringify({
                projects: {
                    app: {
                        architect: {
                            build: {
                                configurations: {
                                    production: {
                                        fileReplacements: [
                                            { replace: 'src/environment.ts', with: 'src/environment.prod.ts' },
                                        ],
                                    },
                                },
                            },
                        },
                    },
                },
            }),
            'src/environment.ts': "export const environment = { api: 'https://dev.example/api' };",
            'src/environment.prod.ts': "export const environment = { api: 'https://prod.example/api' };",
            'src/client.ts':
                "import { HttpClient } from '@angular/common/http';\nimport { environment } from './environment';\nclass Client { constructor(private http:HttpClient) {} run(){return this.http.get(environment.api + '/orders');}}",
        },
        { environment: 'production' },
    );
    const result = extractTypeScript(input, extractConfiguration(input));
    assert.equal(result.facts[0]?.kind, 'http_call');
    assert.equal(result.facts[0]?.kind === 'http_call' && result.facts[0].url, 'https://prod.example/api/orders');
    assert(result.facts[0]?.evidence.some((entry) => entry.path === 'src/environment.prod.ts'));
    assert(result.facts[0]?.evidence.some((entry) => entry.path === 'angular.json' && entry.kind === 'configuration'));
});

test('profile replacements outside selection and written URL variables remain unresolved', () => {
    const input = integrationFixture(
        {
            'angular.json': JSON.stringify({
                projects: {
                    app: {
                        architect: {
                            build: {
                                configurations: {
                                    production: {
                                        fileReplacements: [
                                            { replace: 'src/environment.ts', with: 'src/not-selected.ts' },
                                        ],
                                    },
                                },
                            },
                        },
                    },
                },
            }),
            'src/environment.ts': "export const environment = { api: 'https://dev.example/api' };",
            'src/client.ts':
                "import { inject } from '@angular/core'; import { HttpClient } from '@angular/common/http'; import {environment} from './environment'; const http=inject(HttpClient); let base='https://old.example'; base=dynamic(); http.get(base+'/orders'); http.get(environment.api+'/orders');",
        },
        { environment: 'production' },
    );
    const result = extractTypeScript(input, extractConfiguration(input));
    assert.equal(result.facts.length, 2);
    assert(result.facts.every((fact) => fact.kind === 'http_call' && fact.url === null));
    assert(result.diagnostics.some((entry) => entry.code === 'ANGULAR_REPLACEMENT_UNAVAILABLE'));
});

test('syntax errors cannot publish partial calls and excluded imports remain unknown', () => {
    const input = integrationFixture({
        'broken.ts': "import { HttpClient } from '@angular/common/http'; const broken = {",
        'client.ts':
            "import { HttpClient } from '@angular/common/http'; import { env } from './not-selected'; class Client { constructor(private http:HttpClient){} run(){return this.http.get(env.base + '/orders');}}",
    });
    const result = extractTypeScript(input, extractConfiguration(input));
    assert(result.filesUnsupported.includes('broken.ts'));
    assert.equal(result.facts.length, 1);
    assert.equal(result.facts[0]?.kind === 'http_call' && result.facts[0].url, null);
});

test('configuration names never override lexical TypeScript bindings or fabricate unresolved variables', () => {
    const input = integrationFixture({
        'application.yaml': 'apiBase: https://wrong.example\nmissingBase: https://also-wrong.example\n',
        'client.ts': [
            "import { inject } from '@angular/core';",
            "import { HttpClient } from '@angular/common/http';",
            'const http = inject(HttpClient);',
            "const apiBase = 'https://correct.example';",
            "http.get(apiBase + '/orders');",
            "http.get(missingBase + '/orders');",
        ].join('\n'),
    });
    const result = extractTypeScript(input, extractConfiguration(input));
    const calls = result.facts.filter((fact) => fact.kind === 'http_call');
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.url, 'https://correct.example/orders');
    assert.equal(calls[1]!.url, null);
});

test('reassigned HttpClient receivers are not accepted as proved HTTP clients', () => {
    const input = integrationFixture({
        'client.ts': [
            "import { inject } from '@angular/core';",
            "import { HttpClient } from '@angular/common/http';",
            'let http = inject(HttpClient);',
            'http = makeFakeClient();',
            "http.get('https://orders.example/orders');",
        ].join('\n'),
    });
    const result = extractTypeScript(input, extractConfiguration(input));
    assert.equal(result.facts.length, 0);
    assert(result.diagnostics.some((entry) => entry.code === 'HTTP_RECEIVER_UNSUPPORTED'));
});

test('changed object roots, shorthand dependencies, aliases and escaped objects never retain stale URLs', () => {
    for (const source of [
        "let env = {api: 'https://old.example'}; env = dynamicEnvironment(); http.get(env.api + '/orders');",
        "let api = 'https://old.example'; api = dynamicEnvironment(); const env = {api}; http.get(env.api + '/orders');",
        "const env = {api: 'https://old.example'}; Object.assign(env, {api:'https://new.example'}); http.get(env.api + '/orders');",
        "const env = {api: 'https://old.example'}; const alias = env; Object.assign(alias, {api:'https://new.example'}); http.get(env.api + '/orders');",
        "const env = {api: 'https://old.example'}; const alias = env; env.api = 'https://new.example'; http.get(alias.api + '/orders');",
        "const env = {api: 'https://old.example'}; changeEnvironment(env); http.get(env.api + '/orders');",
    ]) {
        const input = integrationFixture({
            'client.ts': `import { inject } from '@angular/core'; import { HttpClient } from '@angular/common/http'; const http = inject(HttpClient); ${source}`,
        });
        const result = extractTypeScript(input, extractConfiguration(input));
        assert.equal(result.facts.length, 1, source);
        assert.equal(result.facts[0]?.kind === 'http_call' && result.facts[0].url, null, source);
        assert(result.facts[0]!.limitations.length > 0, source);
    }
});
