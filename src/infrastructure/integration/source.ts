import type { SelectedFile } from '../../domain/artifact.ts';
import type {
    IntegrationConfiguration,
    IntegrationEvidence,
    IntegrationInput,
    ResolvedIntegrationValue,
} from '../../domain/integration.ts';
import { hashIdentity } from '../../shared/identity.ts';
import { compare } from '../../domain/paths.ts';

const sourceCache = new WeakMap<SelectedFile, { text: string; starts: number[] }>();
function source(file: SelectedFile): { text: string; starts: number[] } {
    const cached = sourceCache.get(file);
    if (cached) return cached;
    const text = file.lines.join('\n') + (file.terminal_newline ? '\n' : '');
    const starts = [0];
    for (let offset = 0; offset < text.length; offset++) if (text[offset] === '\n') starts.push(offset + 1);
    const result = { text, starts };
    sourceCache.set(file, result);
    return result;
}

/** The presentation normalizes CRLF, but preserves physical source line numbers. */
export function sourceText(file: SelectedFile): string {
    return source(file).text;
}

export function sourceEvidence(
    input: IntegrationInput,
    filePath: string,
    first: number,
    last: number,
    kind: IntegrationEvidence['kind'] = 'code',
): IntegrationEvidence {
    const file = input.selected.get(filePath);
    if (
        !file ||
        !file.raw_sha256 ||
        !Number.isInteger(first) ||
        !Number.isInteger(last) ||
        first < 1 ||
        last < first ||
        last > file.lines.length
    ) {
        throw new Error(`Evidência de integração fora da seleção: ${filePath}:${first}-${last}`);
    }
    return {
        repoIdentity: input.snapshot.meta.repo_identity,
        snapshotId: input.snapshot.meta.snapshot_id,
        ...(input.snapshot.meta.commit ? { commit: input.snapshot.meta.commit } : {}),
        path: filePath,
        first,
        last,
        excerpt: file.lines.slice(first - 1, last).join('\n'),
        rawSha256: file.raw_sha256,
        kind,
    };
}

/** Offsets are UTF-16 positions in sourceText(), with an exclusive end. */
export function sourceEvidenceAt(
    input: IntegrationInput,
    filePath: string,
    start: number,
    end: number,
    kind: IntegrationEvidence['kind'] = 'code',
): IntegrationEvidence {
    const file = input.selected.get(filePath);
    if (!file) throw new Error(`Arquivo não selecionado: ${filePath}`);
    const text = sourceText(file);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > text.length) {
        throw new Error(`Offsets inválidos: ${filePath}:${start}-${end}`);
    }
    const starts = source(file).starts;
    const lineAt = (offset: number): number => {
        let low = 0;
        let high = starts.length;
        while (low < high) {
            const middle = (low + high) >>> 1;
            if (starts[middle]! <= offset) low = middle + 1;
            else high = middle;
        }
        return low;
    };
    const first = lineAt(start);
    const last = lineAt(Math.max(start, end - 1));
    return sourceEvidence(input, filePath, first, last, kind);
}

export function uniqueEvidence(evidence: IntegrationEvidence[]): IntegrationEvidence[] {
    const values = new Map(evidence.map((entry) => [hashIdentity(entry), entry]));
    return [...values.values()].sort(
        (a, b) =>
            compare(a.repoIdentity, b.repoIdentity) ||
            compare(a.path, b.path) ||
            a.first - b.first ||
            a.last - b.last ||
            compare(a.kind, b.kind),
    );
}

export function factId(
    input: IntegrationInput,
    kind: string,
    filePath: string,
    first: number,
    last: number,
    details: unknown = null,
): string {
    return hashIdentity([input.projectKey, input.snapshot.meta.snapshot_id, kind, filePath, first, last, details]);
}

/** Resolve only explicit selected properties/defaults; never read the host environment or run expressions. */
export function resolvePlaceholders(text: string, configuration: IntegrationConfiguration): ResolvedIntegrationValue {
    const evidence: IntegrationEvidence[] = [];
    const unresolved = new Set<string>();
    const uncertainConfiguration = configuration.diagnostics.some((item) =>
        [
            'CONFIGURATION_APPLICATION_UNRESOLVED',
            'CONFIGURATION_PROFILE_UNRESOLVED',
            'CONFIGURATION_AMBIGUOUS',
        ].includes(item.code),
    );
    const expand = (value: string, stack: Set<string>, depth: number): string | null => {
        if (depth > 16 || value.length > 65536) {
            unresolved.add('limite-de-expansao');
            return null;
        }
        if (value.includes('#{')) {
            unresolved.add('expressao-SpEL');
            return null;
        }
        let failed = false;
        const resolved = value.replace(/\$\{([^{}]+)\}/g, (_match, expression: string) => {
            const separator = expression.indexOf(':');
            const key = (separator < 0 ? expression : expression.slice(0, separator)).trim();
            if (!key || stack.has(key)) {
                unresolved.add(key || 'placeholder-vazio');
                failed = true;
                return '';
            }
            const property = configuration.properties.get(key);
            const fallback = separator < 0 ? null : expression.slice(separator + 1);
            if (!property && (fallback === null || uncertainConfiguration)) {
                unresolved.add(key);
                failed = true;
                return '';
            }
            if (property) evidence.push(...property.evidence);
            const next = expand(property?.value ?? fallback!, new Set([...stack, key]), depth + 1);
            if (next === null) failed = true;
            return next ?? '';
        });
        if (failed) return null;
        if (resolved.includes('${')) {
            if (resolved === value) {
                unresolved.add('placeholder-nao-suportado');
                return null;
            }
            return expand(resolved, stack, depth + 1);
        }
        return resolved;
    };
    return {
        value: expand(text, new Set(), 0),
        evidence: uniqueEvidence(evidence),
        unresolved: [...unresolved].sort(),
    };
}
