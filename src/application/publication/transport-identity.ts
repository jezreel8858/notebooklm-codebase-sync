import type { TransportIdentity } from '../../domain/artifact.ts';

const owner = '[a-fA-F0-9]{16}';
const hash = '[a-fA-F0-9]{64}';
const operation = '[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-4[a-fA-F0-9]{3}-[89aAbB][a-fA-F0-9]{3}-[a-fA-F0-9]{12}';
const marker =
    `NLM_SYNC_V1\\s+owner\\s*=\\s*(${owner})\\s+operation\\s*=\\s*(${operation})\\s+` +
    `artifact\\s*=\\s*(${hash})\\s+snapshot\\s*=\\s*(${hash})\\s+` +
    `generation\\s*=\\s*(${hash})\\s+digest\\s*=\\s*(${hash})\\s+END_NLM_SYNC_V1(?=\\s|$)`;
const headerPattern = new RegExp(`^\\s*${marker}`);
const identityFields = ['owner', 'operationId', 'artifactKey', 'snapshotId', 'generationId', 'digest'] as const;

function fromMatch(match: RegExpMatchArray): TransportIdentity | null {
    const [, owner, operationId, artifactKey, snapshotId, generationId, digest] = match;
    if (!owner || !operationId || !artifactKey || !snapshotId || !generationId || !digest) return null;
    return {
        owner: owner.toLowerCase(),
        operationId: operationId.toLowerCase(),
        artifactKey: artifactKey.toLowerCase(),
        snapshotId: snapshotId.toLowerCase(),
        generationId: generationId.toLowerCase(),
        digest: digest.toLowerCase(),
    };
}

function sameIdentity(left: TransportIdentity, right: TransportIdentity): boolean {
    return identityFields.every((key) => typeof right[key] === 'string' && left[key] === right[key].toLowerCase());
}

/**
 * Read the uploaded V1 header from indexed text, not from a filename or body mention.
 * NLM 0.16.9 joins RPC text fragments with blank lines, so field separators may change.
 * A complete conflicting marker makes ownership ambiguous and must fail closed.
 */
export function parseTransportIdentity(content: string): TransportIdentity | null {
    const header = headerPattern.exec(content);
    if (!header) return null;
    const identity = fromMatch(header);
    if (!identity) return null;
    const markers = new RegExp(`(?<![A-Za-z0-9_])${marker}`, 'g');
    for (const candidate of content.slice(header[0].length).matchAll(markers)) {
        const other = fromMatch(candidate);
        if (!other || !sameIdentity(identity, other)) return null;
    }
    return identity;
}

export function identifiesTransport(content: string, expected: TransportIdentity): boolean {
    const identity = parseTransportIdentity(content);
    return identity !== null && sameIdentity(identity, expected);
}
