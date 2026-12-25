import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { generateArtifacts, generationMetadata, transportMarker } from '../src/application/generation/artifacts.ts';
import { reconcileIntegrations } from '../src/application/integration/reconcile.ts';
import { renderIntegrationRecords } from '../src/application/integration/render.ts';
import { validateIntegrationEvidence } from '../src/application/integration/validate.ts';
import { blockIndex } from '../src/application/local/blocks.ts';
import { countWords } from '../src/domain/limits.ts';
import { hashIdentity, sha256 } from '../src/shared/identity.ts';
import type { GenerationTask, SelectedFile } from '../src/domain/artifact.ts';
import type { IntegrationInput, IntegrationProjectFacts, IntegrationProjection } from '../src/domain/integration.ts';

function source(key: string, content: string): { input: IntegrationInput; facts: IntegrationProjectFacts } {
    const sourceLines = content.split('\n');
    const file: SelectedFile = {
        path: 'service.ts',
        reason: null,
        raw_sha256: sha256(content),
        lines: sourceLines,
        line_count: sourceLines.length,
        encoding: 'utf-8',
        bom: false,
        newline: 'LF',
        terminal_newline: false,
        inclusion: 'included',
    };
    const snapshot = {
        repo_identity: `https://github.com/example/${key}`,
        branch: 'develop',
        snapshot_type: 'git' as const,
        snapshot_id: hashIdentity(['snapshot', key]),
        commit: hashIdentity(['commit', key]).slice(0, 40),
    };
    const settings = {
        enabled: true,
        environment: 'hml',
        serviceId: key,
        httpBaseUrls: [`https://${key}.example`],
        properties: {},
        rabbitmq: { broker: null, virtualHost: null },
    };
    const common = { projectKey: key, sourceName: `project-${key}`, notebookId: 'notebook', settings };
    const evidence = {
        repoIdentity: snapshot.repo_identity,
        snapshotId: snapshot.snapshot_id,
        commit: snapshot.commit,
        path: file.path,
        first: 1,
        last: sourceLines.length,
        excerpt: content,
        rawSha256: file.raw_sha256!,
        kind: 'code' as const,
    };
    return {
        input: {
            ...common,
            snapshot: { root: '/unused', meta: snapshot, inventory: new Map([[file.path, file]]) },
            selected: new Map([[file.path, file]]),
        },
        facts: {
            ...common,
            snapshot,
            diagnostics: [],
            filesAnalyzed: [file.path],
            filesUnsupported: [],
            facts:
                key === 'frontend'
                    ? [
                          {
                              id: `${key}-http`,
                              kind: 'http_call',
                              method: 'POST',
                              url: 'https://backend.example/orders',
                              targetService: null,
                              basis: 'code',
                              evidence: [evidence],
                              limitations: [],
                          },
                      ]
                    : [
                          {
                              id: `${key}-http`,
                              kind: 'http_endpoint',
                              method: 'POST',
                              path: '/orders',
                              basis: 'code',
                              evidence: [evidence],
                              limitations: [],
                          },
                      ],
        },
    };
}

function outputDirectory(t: TestContext): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'integration-artifact-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    return directory;
}

function task(limits: { rmMaxBytes: number; rmMaxWords: number }): GenerationTask {
    return {
        sourceName: 'frontend-orders',
        profile: 'angular',
        enableRepomix: true,
        enableCodegraph: false,
        moduleRoots: [],
        limits,
    };
}

function overview(projection: IntegrationProjection) {
    const [relation] = projection.relations;
    assert(relation);
    const record = [...renderIntegrationRecords(projection, () => true)].find((s) =>
        s.startsWith(`### Integração ${relation.id}\n`),
    );
    assert(record);
    return record;
}

test('integration facts and cross-repository evidence stay in the context artifact', (t) => {
    const frontend = source('frontend', 'http.post("https://backend.example/orders", order);');
    const backend = source('backend', '@PostMapping("/orders")\npublic void create() {}');
    frontend.facts.facts[0]!.symbol = 'submit';
    backend.facts.facts[0]!.symbol = 'create';
    validateIntegrationEvidence([frontend.input, backend.input], [frontend.facts, backend.facts]);
    const projection = reconcileIntegrations([frontend.facts, backend.facts]).projections.get('frontend')!;
    const directory = outputDirectory(t);
    const generationTask = task({ rmMaxBytes: 100_000, rmMaxWords: 15_000 });
    const meta = generationMetadata(frontend.input.snapshot, generationTask, {}, {}, 'fixture-generator', projection);
    const manifest = generateArtifacts({
        task: generationTask,
        directory,
        meta,
        snapshot: frontend.input.snapshot,
        selected: frontend.input.selected,
        integrations: projection,
    });
    assert.deepEqual(
        manifest.artifacts.map(({ category, sections }) => [category, sections]),
        [
            ['code', ['codigo']],
            ['context', ['integracoes', 'indice']],
        ],
    );
    assert.deepEqual(fs.readdirSync(directory).sort(), [
        'frontend-orders-code.md',
        'frontend-orders-context.md',
        'manifest.json',
    ]);
    const text = fs.readFileSync(path.join(directory, 'frontend-orders-context.md'), 'utf8');
    assert.match(text, /## Integrações/);
    assert.match(text, /Tipo: "http_call"[^#]+Alcance: "Chamada no cliente/);
    assert.match(text, /L000001 \| @PostMapping\("\/orders"\)/);
    assert(text.includes(backend.input.snapshot.meta.snapshot_id));
    assert(text.includes('não comprova execução'));
    assert.equal(manifest.integration_fingerprint, projection.fingerprint);
    assert.equal(manifest.integrations?.fingerprint, projection.fingerprint);
    const summary = overview(projection);
    assert(text.includes(summary));
    assert.match(summary, /Protocolo: "http"\nResolução: "resolved"\nRegra de resolução: "http.service-method-path"/);
    assert.match(summary, /Análise estática. Não comprova execução/);
    const origin = summary.split('\n').find((s) => s.startsWith('Origem: '))!;
    const target = summary.split('\n').find((s) => s.startsWith('Destino compatível 1: '))!;
    assert.match(origin, /project-frontend.*"submit".*"service.ts".*L000001–L000001/);
    assert.match(target, /project-backend.*"create".*"service.ts".*L000001–L000002/);
    assert(origin.includes(frontend.input.snapshot.meta.commit!));
    assert(target.includes(backend.input.snapshot.meta.commit!));
    assert(!summary.includes('@PostMapping'));

    // Local retrieval must still expose only the relation ID, never a remote excerpt or coordinates.
    const index = blockIndex('frontend', manifest);
    for (const part of manifest.artifacts)
        index.index(part.artifactKey, fs.readFileSync(path.join(directory, part.localPath)));
    const links = index.finish().blocks.filter((block) => block.kind === 'relation');
    assert.equal(links.length, 1);
    const link = links[0]!;
    assert.equal(
        Buffer.from(text)
            .subarray(link.offset, link.offset + link.size)
            .toString(),
        `### Integração ${projection.relations[0]!.id}`,
    );
});

test('a shared remote revision does not assign pooled evidence to one of two candidate endpoints', () => {
    const frontend = source('frontend', 'submit()');
    const backend = source('backend', 'create()\nupdate()');
    const first = backend.facts.facts[0]!;
    const span = first.evidence[0]!;
    first.symbol = 'create';
    first.evidence = [{ ...span, last: 1, excerpt: 'create()' }];
    backend.facts.facts.push({
        ...first,
        id: 'alternative',
        symbol: 'update',
        evidence: [{ ...span, first: 2, excerpt: 'update()' }],
    });
    validateIntegrationEvidence([frontend.input, backend.input], [frontend.facts, backend.facts]);
    const { projections } = reconcileIntegrations([frontend.facts, backend.facts]);
    const remote = overview(projections.get('frontend')!);
    assert.match(remote, /Resolução: "ambiguous"/);
    assert.doesNotMatch(remote, /Destino compatível/);
    const candidates = remote.split('\n').filter((s) => s.startsWith('Destino candidato'));
    assert.equal(candidates.length, 2);
    assert(candidates.every((s) => s.includes('"coordenadas":null')));
    const local = overview(projections.get('backend')!);
    assert.match(local, /"create".*L000001–L000001/);
    assert.match(local, /"update".*L000002–L000002/);
});

test('an unconfirmed destination is a coverage gap and never a fabricated link', () => {
    const frontend = source('frontend', 'submit()');
    const projection = reconcileIntegrations([frontend.facts]).projections.get('frontend')!;
    const summary = overview(projection);
    assert.match(summary, /Resolução: "unresolved"/);
    assert.match(summary, /Destino: "Não identificado nesta projeção/);
    assert.doesNotMatch(summary, /Destino (compatível|candidato)/);
});

test('static scope distinguishes clients, receiver code, contracts, publishing, consumption and topology', () => {
    const { facts } = source('backend', 'handler()');
    const base = facts.facts[0]!;
    const code = { basis: 'code' as const, evidence: base.evidence, limitations: [] };
    const soap = {
        url: null,
        soapAction: null,
        operation: 'submit',
        portType: null,
        payload: null,
        service: null,
        port: null,
        soapVersion: null,
    };
    const amqp = { ...code, broker: null, virtualHost: null };
    facts.facts.push(
        { ...code, ...soap, id: 'client', kind: 'soap_call', targetService: null },
        { ...code, ...soap, id: 'receiver', kind: 'soap_endpoint' },
        {
            ...code,
            ...soap,
            id: 'wsdl',
            kind: 'soap_endpoint',
            basis: 'contract',
            evidence: [{ ...base.evidence[0]!, kind: 'contract' }],
        },
        { ...amqp, id: 'publish', kind: 'amqp_publisher', exchange: 'orders', routingKey: 'created' },
        { ...amqp, id: 'consume', kind: 'amqp_consumer', queue: 'events' },
        { ...amqp, id: 'exchange', kind: 'amqp_exchange', exchange: 'orders', exchangeType: 'topic' },
    );
    const projection = reconcileIntegrations([facts]).projections.get('backend')!;
    const records = [...renderIntegrationRecords(projection, () => true)];
    const fact = (id: string) => records.find((s) => s.startsWith(`### Fato de integração ${id}\n`))!;
    assert.match(fact('backend-http'), /Código do receptor/);
    assert.match(fact('client'), /Chamada no cliente/);
    assert.match(fact('receiver'), /Código do receptor/);
    assert.match(fact('wsdl'), /Contrato declarado. Não comprova implementação/);
    assert.doesNotMatch(fact('wsdl'), /Código do receptor/);
    assert.match(fact('publish'), /Publicação.*Entrega e ACK não observados/);
    assert.match(fact('consume'), /Consumo.*Recebimento e ACK não observados/);
    assert.match(fact('exchange'), /Tipo: "amqp_exchange"[^#]+Tipo de exchange: "topic"[^#]+Topologia declarada/);
});

test('integration records split only at physical limits and preserve long Unicode evidence without broken surrogates', (t) => {
    const text = '🎸'.repeat(1800);
    const frontend = source('frontend', text);
    const backend = source('backend', '@PostMapping("/orders")');
    const projection = reconcileIntegrations([frontend.facts, backend.facts]).projections.get('frontend')!;
    const records = [
        ...renderIntegrationRecords(
            projection,
            (record) => Buffer.byteLength(record) <= 700 && countWords(record) <= 200,
        ),
    ];
    assert(records.every((record) => Buffer.byteLength(record) <= 700 && countWords(record) <= 200));
    const id = projection.relations[0]!.id;
    const links = records.filter((record) => record.startsWith(`### Integração ${id}\n`));
    assert(links.some((record) => record.includes('Origem: ') && record.includes('project-frontend')));
    assert(links.some((record) => record.includes('Destino compatível 1: ') && record.includes('project-backend')));
    assert(links.some((record) => record.includes('Análise estática')));
    const fragments = records.filter(
        (record) => record.includes('Fato de integração frontend-http') && record.includes('Trecho literal L000001'),
    );
    assert(fragments.length > 1);
    const restored = fragments
        .map((record) => {
            const serialized = record.slice(record.indexOf(': ', record.indexOf('Trecho literal')) + 2).trim();
            const value: unknown = JSON.parse(serialized);
            assert.equal(typeof value, 'string');
            assert(!/[\uD800-\uDBFF]$/.test(String(value)));
            assert(!/^[\uDC00-\uDFFF]/.test(String(value)));
            return value;
        })
        .join('');
    assert.equal(restored, text);

    const directory = outputDirectory(t);
    const generationTask = task({ rmMaxBytes: 4500, rmMaxWords: 900 });
    const meta = generationMetadata(frontend.input.snapshot, generationTask, {}, {}, 'fixture-generator', projection);
    const manifest = generateArtifacts({
        task: generationTask,
        directory,
        meta,
        snapshot: frontend.input.snapshot,
        selected: frontend.input.selected,
        integrations: projection,
    });
    assert(manifest.artifacts.filter(({ category }) => category === 'context').length > 1);
    for (const artifact of manifest.artifacts) {
        assert.match(artifact.displayTitle, /^frontend-orders-(code|context)-parte-[a-z]+\.md$/);
        const body = fs.readFileSync(path.join(directory, artifact.localPath), 'utf8');
        const marker = transportMarker({
            owner: '0123456789abcdef',
            operationId: '8fceca58-035d-431c-bd15-cfb3283b82ae',
            snapshotId: manifest.snapshot_id,
            generationId: manifest.generation_id,
            ...artifact,
        });
        const payload = `${marker}\n\n${body}`;
        assert.equal(artifact.uploadBytes, Buffer.byteLength(payload));
        assert.equal(artifact.uploadWords, countWords(payload));
        assert(artifact.uploadBytes <= generationTask.limits.rmMaxBytes);
        assert(artifact.uploadWords <= generationTask.limits.rmMaxWords);
        assert.equal(sha256(body), artifact.digest);
    }
});

test('artifact generation refuses a projection that does not match its generation identity', (t) => {
    const frontend = source('frontend', 'http.post("https://backend.example/orders", order);');
    const projection = reconcileIntegrations([frontend.facts]).projections.get('frontend')!;
    const generationTask = task({ rmMaxBytes: 100_000, rmMaxWords: 15_000 });
    const meta = generationMetadata(frontend.input.snapshot, generationTask, {}, {}, 'fixture-generator', projection);
    const changed: IntegrationProjection = { ...projection, fingerprint: hashIdentity('changed') };
    assert.throws(
        () =>
            generateArtifacts({
                task: generationTask,
                directory: outputDirectory(t),
                meta,
                snapshot: frontend.input.snapshot,
                selected: frontend.input.selected,
                integrations: changed,
            }),
        /integra/i,
    );
});
