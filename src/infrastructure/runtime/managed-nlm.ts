import fs from 'node:fs';
import path from 'node:path';
import { hasErrorCode, isRecord } from '../../shared/validation.ts';

export interface ManagedNlmRelease {
    schemaVersion: 1;
    releaseId: string;
    version: string;
}

export interface ManagedNlmCandidate {
    releaseId: string;
    releaseDir: string;
    nlmExecutable: string;
    mcpExecutable: string;
}

const releaseIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export function validateNlmVersion(value: string): string {
    if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:\.post(?:0|[1-9]\d*))?$/.test(value)) {
        throw new Error(
            'Informe uma versão estável exata do NLM, como 0.18.2; pré-releases e expressões não são aceitas.',
        );
    }
    return value;
}

/** Compare accepted stable versions numerically, with a final release before its .post0 revision. */
export function compareNlmVersions(left: string, right: string): number {
    const leftParts = validateNlmVersion(left).replace('.post', '.').split('.');
    const rightParts = validateNlmVersion(right).replace('.post', '.').split('.');
    for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index++) {
        const leftPart = leftParts[index];
        const rightPart = rightParts[index];
        if (leftPart === undefined) return -1;
        if (rightPart === undefined) return 1;
        const leftNumber = BigInt(leftPart);
        const rightNumber = BigInt(rightPart);
        if (leftNumber !== rightNumber) return leftNumber < rightNumber ? -1 : 1;
    }
    return 0;
}

export const managedNlmManifestPath = (toolsDir: string): string => path.join(toolsDir, 'nlm-active.json');

export function managedNlmReleasePaths(toolsDir: string, releaseId: string) {
    if (!releaseIdPattern.test(releaseId)) throw new Error('Identificador da instalação gerenciada do NLM inválido.');
    const releaseDir = path.join(toolsDir, 'nlm-releases', releaseId);
    return { releaseDir, toolDir: path.join(releaseDir, 'uv'), binDir: path.join(releaseDir, 'bin') };
}

/** A missing receipt permits legacy discovery; an invalid receipt must never select another installation. */
export function readManagedNlmRelease(toolsDir: string): ManagedNlmRelease | null {
    const manifest = managedNlmManifestPath(toolsDir);
    let contents: string;
    try {
        contents = fs.readFileSync(manifest, 'utf8');
    } catch (error) {
        if (hasErrorCode(error, 'ENOENT')) return null;
        throw new Error(`Não foi possível ler a instalação ativa do NLM: ${manifest}`, { cause: error });
    }
    try {
        const value: unknown = JSON.parse(contents);
        if (
            !isRecord(value) ||
            value.schemaVersion !== 1 ||
            typeof value.releaseId !== 'string' ||
            !releaseIdPattern.test(value.releaseId) ||
            typeof value.version !== 'string' ||
            Object.keys(value).sort().join(',') !== 'releaseId,schemaVersion,version'
        ) {
            throw new Error('Formato de manifesto inválido.');
        }
        return { schemaVersion: 1, releaseId: value.releaseId, version: validateNlmVersion(value.version) };
    } catch (error) {
        throw new Error(`Manifesto da instalação ativa do NLM inválido: ${manifest}. Instalações preservadas.`, {
            cause: error,
        });
    }
}

export function resolveManagedNlmExecutables(
    toolsDir: string,
    resolve: (candidate: string) => string | null,
): (ManagedNlmCandidate & { version: string }) | null {
    const release = readManagedNlmRelease(toolsDir);
    if (!release) return null;
    const { releaseDir, binDir } = managedNlmReleasePaths(toolsDir, release.releaseId);
    const nlmExecutable = resolve(path.join(binDir, 'nlm'));
    const mcpExecutable = resolve(path.join(binDir, 'notebooklm-mcp'));
    if (!nlmExecutable || !mcpExecutable) {
        throw new Error(
            `Instalação ativa do NLM ${release.version} incompleta em ${releaseDir}. Execute npm run update para repará-la.`,
        );
    }
    return { releaseId: release.releaseId, releaseDir, version: release.version, nlmExecutable, mcpExecutable };
}
