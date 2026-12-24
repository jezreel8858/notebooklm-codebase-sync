import assert from 'node:assert/strict';
import test from 'node:test';
import { transportMarker } from '../src/application/generation/artifacts.ts';
import { identifiesTransport, parseTransportIdentity } from '../src/application/publication/transport-identity.ts';
import type { TransportIdentity } from '../src/domain/artifact.ts';

const identity: TransportIdentity = {
    owner: '0123456789abcdef',
    operationId: '01234567-89ab-4cde-8fab-0123456789ab',
    artifactKey: 'a'.repeat(64),
    snapshotId: 'b'.repeat(64),
    generationId: 'c'.repeat(64),
    digest: 'd'.repeat(64),
};
const marker = transportMarker(identity);
const body = '\n\n# Projeto\n\nL000001 | export const value = 42;\n';

test('reads the exact uploaded V1 header and matches every identity field', () => {
    assert.deepEqual(parseTransportIdentity(marker + body), identity);
    assert(identifiesTransport(marker + body, identity));
    for (const key of Object.keys(identity) as (keyof TransportIdentity)[]) {
        assert.equal(identifiesTransport(marker + body, { ...identity, [key]: 'different' }), false, key);
    }
});

test('reads RPC text fragments, CRLF, BOM and nonbreaking whitespace without changing values', () => {
    // SourceMixin.get_source_fulltext() joins each recursively extracted text leaf with two newlines.
    const leaves = marker.split(' ');
    for (const separator of ['\n\n', '\r\n\r\n', '\t', '\u00a0']) {
        const extracted = '\ufeff\r\n ' + leaves.join(separator) + body;
        assert.deepEqual(parseTransportIdentity(extracted), identity);
        assert(identifiesTransport(extracted, identity));
    }
    const fragmentedField = marker.replace('owner=', 'owner\n\n=\n\n');
    assert.deepEqual(parseTransportIdentity(fragmentedField + body), identity);
    assert.equal(
        parseTransportIdentity(marker.replace(identity.digest, `${'d'.repeat(32)}\n\n${'d'.repeat(32)}`)),
        null,
    );
});

test('compares hexadecimal values without depending on their letter casing', () => {
    const uppercase: TransportIdentity = {
        owner: identity.owner.toUpperCase(),
        operationId: identity.operationId.toUpperCase(),
        artifactKey: identity.artifactKey.toUpperCase(),
        snapshotId: identity.snapshotId.toUpperCase(),
        generationId: identity.generationId.toUpperCase(),
        digest: identity.digest.toUpperCase(),
    };
    const upperMarker = marker.replace(/[a-f0-9-]{16,}/g, (value) => value.toUpperCase());
    assert.deepEqual(parseTransportIdentity(upperMarker), identity);
    assert(identifiesTransport(upperMarker, uppercase));
});

test('requires a complete strict V1 header instead of a marker mentioned in source content', () => {
    for (const text of [
        '',
        'example.md',
        body + marker,
        '# Projeto\n' + marker,
        '```text\n' + marker + '\n```',
        'prefix' + marker,
        marker.replace('NLM_SYNC_V1', 'NLM_SYNC_V2'),
        marker.replace(' END_NLM_SYNC_V1', ''),
        marker.replace(' END_NLM_SYNC_V1', ' END_NLM_SYNC_V1_suffix'),
        marker.replace(`owner=${identity.owner}`, ''),
        marker.replace(`owner=${identity.owner}`, `owner=${identity.owner} owner=${identity.owner}`),
        marker.replace(' digest=', ' unexpected=value digest='),
        marker.replace('owner=', 'OWNER='),
        marker.replace(identity.owner, 'a'.repeat(15)),
        marker.replace(identity.owner, 'a'.repeat(17)),
        marker.replace(identity.operationId, '01234567-89ab-1cde-8fab-0123456789ab'),
        marker.replace(identity.operationId, '01234567-89ab-4cde-7fab-0123456789ab'),
        marker.replace(identity.operationId, 'not-a-uuid'),
        ...(['artifactKey', 'snapshotId', 'generationId', 'digest'] as const).flatMap((key) => [
            marker.replace(identity[key], 'a'.repeat(63)),
            marker.replace(identity[key], 'a'.repeat(65)),
            marker.replace(identity[key], 'g'.repeat(64)),
        ]),
    ]) {
        assert.equal(parseTransportIdentity(text), null, text);
        assert.equal(identifiesTransport(text, identity), false);
    }
});

test('rejects contradictory complete markers, including markers in later RPC blocks', () => {
    for (const key of Object.keys(identity) as (keyof TransportIdentity)[]) {
        const alternative: TransportIdentity = {
            ...identity,
            [key]:
                key === 'owner'
                    ? 'fedcba9876543210'
                    : key === 'operationId'
                      ? 'fedcba98-7654-4321-8abc-fedcba987654'
                      : 'e'.repeat(64),
        };
        const conflict = transportMarker(alternative).split(' ').join('\n\n');
        assert.equal(parseTransportIdentity(marker + body + '\n\n' + conflict), null, key);
        assert.equal(identifiesTransport(marker + body + '\n\n' + conflict, identity), false, key);
    }
});

test('allows repeated identical headers but ignores incomplete marker literals in code', () => {
    assert.deepEqual(parseTransportIdentity(marker + body + '\n\n' + marker), identity);
    const implementation = '\nconst template = `NLM_SYNC_V1 owner=${record.owner} END_NLM_SYNC_V1`;';
    assert.deepEqual(parseTransportIdentity(marker + body + implementation), identity);
});
