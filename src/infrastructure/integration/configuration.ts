import path from 'node:path';
import { isAlias, isMap, isScalar, isSeq, parseAllDocuments, type ParsedNode } from 'yaml';
import type {
    ConfigurationValue,
    IntegrationConfiguration,
    IntegrationDocument,
    IntegrationEvidence,
    IntegrationInput,
} from '../../domain/integration.ts';
import { isRecord } from '../../shared/validation.ts';
import { compare } from '../../domain/paths.ts';
import { sourceEvidence, sourceEvidenceAt, sourceText, uniqueEvidence } from './source.ts';

const sensitiveKey = /(?:password|passwd|secret|token|credential|private.?key|authorization)/i;
const pointerSegment = (key: string) => key.replace(/~/g, '~0').replace(/\//g, '~1');
const applicationFile = (filePath: string) =>
    /^(?:application|bootstrap)(?:-[^/.]+)?\./i.test(path.posix.basename(filePath));

/** Credentials never become derived configuration facts. The original selected code remains separately governed. */
function safeProperty(key: string, value: string): boolean {
    return !sensitiveKey.test(key) && !/^[a-z][a-z\d+.-]*:\/\/[^/\s]*@/i.test(value);
}

function profileRank(filePath: string, environment: string): number | null {
    const match = /^(?:application|bootstrap)(?:-([^/.]+))?\.(?:ya?ml|properties)$/i.exec(
        path.posix.basename(filePath),
    );
    if (!match?.[1]) return 0;
    return environment !== 'default' && match[1] === environment ? 1 : null;
}

function decodeProperty(value: string): string {
    return value.replace(/\\(u[\da-fA-F]{4}|.)/g, (_match, escaped: string) => {
        if (escaped.startsWith('u') && escaped.length === 5)
            return String.fromCharCode(Number.parseInt(escaped.slice(1), 16));
        return ({ n: '\n', r: '\r', t: '\t', f: '\f' } as Record<string, string>)[escaped] ?? escaped;
    });
}

/** Java .properties logical lines, separators and escapes; no interpolation is performed here. */
function propertiesLines(lines: string[]): Array<{ key: string; value: string; first: number; last: number }> {
    const entries: Array<{ key: string; value: string; first: number; last: number }> = [];
    for (let index = 0; index < lines.length; index++) {
        const first = index + 1;
        let line = lines[index]!.trimStart();
        if (!line || /^[#!]/.test(line)) continue;
        while ((/\\+$/.exec(line)?.[0].length ?? 0) % 2 === 1 && index + 1 < lines.length) {
            line = line.slice(0, -1) + lines[++index]!.trimStart();
        }
        let boundary = line.length;
        let escaped = false;
        for (let position = 0; position < line.length; position++) {
            const character = line[position]!;
            if (!escaped && /[\s=:]/.test(character)) {
                boundary = position;
                break;
            }
            if (character === '\\') escaped = !escaped;
            else escaped = false;
        }
        const key = decodeProperty(line.slice(0, boundary));
        const remainder = line.slice(boundary).replace(/^\s*[=:]?\s*/, '');
        if (key) entries.push({ key, value: decodeProperty(remainder), first, last: index + 1 });
    }
    return entries;
}

export function extractConfiguration(input: IntegrationInput): IntegrationConfiguration {
    const result: IntegrationConfiguration = { properties: new Map(), documents: [], diagnostics: [] };
    const ranks = new Map<string, number>();
    const conflicts = new Set<string>();
    let unselectedProfile = false;
    let unreadableApplication = false;
    const invalidateApplication = (filePath: string) => {
        if (!applicationFile(filePath)) return;
        unreadableApplication = true;
        result.diagnostics.push({
            code: 'CONFIGURATION_APPLICATION_UNRESOLVED',
            message:
                'Configuração de aplicação selecionada não pôde ser avaliada; propriedades potencialmente sobrescritas permanecem desconhecidas.',
            path: filePath,
        });
    };
    const profileSelection = (entries: Map<string, ConfigurationValue>, filePath: string) => {
        if (!applicationFile(filePath)) return;
        const active = entries.get('spring.profiles.active');
        const include = entries.get('spring.profiles.include');
        const includeArray = [...entries.keys()].some((key) => key.startsWith('spring.profiles.include.'));
        const group = [...entries.keys()].some(
            (key) =>
                key.startsWith(`spring.profiles.group.${input.settings.environment}.`) ||
                key === `spring.profiles.group.${input.settings.environment}`,
        );
        if ((active && input.settings.environment === 'default') || include || includeArray || group) {
            unselectedProfile = true;
            result.diagnostics.push({
                code: 'CONFIGURATION_PROFILE_UNRESOLVED',
                message:
                    'Ativação adicional de profiles exige um ambiente explícito e uma seleção suportada; propriedades de aplicação não foram presumidas.',
                path: filePath,
                evidence: [...(active?.evidence ?? []), ...(include?.evidence ?? [])],
            });
        }
    };
    const addProperty = (key: string, value: string, evidence: IntegrationEvidence[], rank: number) => {
        if (!safeProperty(key, value)) return;
        const previousRank = ranks.get(key);
        if (previousRank !== undefined && previousRank > rank) return;
        const previous = result.properties.get(key);
        if (previousRank === rank && (conflicts.has(key) || (previous && previous.value !== value))) {
            result.properties.delete(key);
            if (!conflicts.has(key))
                result.diagnostics.push({
                    code: 'CONFIGURATION_AMBIGUOUS',
                    message: `Mais de um valor na mesma precedência para a propriedade ${key}.`,
                    evidence: uniqueEvidence([...(previous?.evidence ?? []), ...evidence]),
                });
            conflicts.add(key);
            return;
        }
        if (previousRank === rank && previous) {
            previous.evidence = uniqueEvidence([...previous.evidence, ...evidence]);
            return;
        }
        conflicts.delete(key);
        ranks.set(key, rank);
        result.properties.set(key, { value, evidence });
    };

    for (const [filePath, file] of [...input.selected].sort(([a], [b]) => compare(a, b))) {
        if (!/\.(?:ya?ml|json|properties)$/i.test(filePath) || !file.line_count) continue;
        const rank = profileRank(filePath, input.settings.environment);
        if (rank === null) continue;
        if (/\.properties$/i.test(filePath)) {
            const entries = new Map<string, ConfigurationValue>();
            for (const entry of propertiesLines(file.lines)) {
                const evidence = [sourceEvidence(input, filePath, entry.first, entry.last, 'configuration')];
                entries.set(entry.key, { value: entry.value, evidence });
                addProperty(entry.key, entry.value, evidence, rank);
            }
            profileSelection(entries, filePath);
            continue;
        }
        const text = sourceText(file);
        try {
            if (/\.json$/i.test(filePath)) JSON.parse(text);
            const documents = parseAllDocuments(text, {
                schema: 'core',
                uniqueKeys: true,
                stringKeys: true,
                resolveKnownTags: false,
            });
            for (const document of documents) {
                if (document.errors.length || document.warnings.length) {
                    result.diagnostics.push({
                        code: 'CONFIGURATION_PARSE_ERROR',
                        message: 'Documento de configuração inválido ou com tags não suportadas.',
                        path: filePath,
                    });
                    invalidateApplication(filePath);
                    continue;
                }
                if (!document.contents) continue;
                const pointers = new Map<string, IntegrationEvidence>();
                const values = new Map<string, ConfigurationValue>();
                const walk = (node: ParsedNode | null, pointer: string, propertyKey: string): unknown => {
                    if (!node) return null;
                    if (isAlias(node)) throw new Error('Alias YAML não suportado na extração de integração.');
                    const end = node.range[1];
                    const start = node.range[0];
                    const evidence = sourceEvidenceAt(
                        input,
                        filePath,
                        start,
                        Math.max(start + 1, end),
                        'configuration',
                    );
                    pointers.set(pointer, evidence);
                    if (isScalar(node)) {
                        const value: unknown = node.value;
                        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
                            values.set(propertyKey, { value: String(value), evidence: [evidence] });
                        return value;
                    }
                    if (isSeq(node))
                        return node.items.map((child, index) =>
                            walk(child, `${pointer}/${index}`, propertyKey ? `${propertyKey}.${index}` : String(index)),
                        );
                    if (isMap(node)) {
                        const object: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
                        for (const pair of node.items) {
                            if (!isScalar(pair.key) || typeof pair.key.value !== 'string')
                                throw new Error('Chave de configuração não textual.');
                            const key = pair.key.value;
                            const childPointer = `${pointer}/${pointerSegment(key)}`;
                            object[key] = walk(pair.value, childPointer, propertyKey ? `${propertyKey}.${key}` : key);
                            const end = pair.value?.range[1] ?? pair.key.range[1];
                            pointers.set(
                                childPointer,
                                sourceEvidenceAt(input, filePath, pair.key.range[0], end, 'configuration'),
                            );
                        }
                        return object;
                    }
                    throw new Error('Nó de configuração não suportado.');
                };
                const data = walk(document.contents, '', '');
                const active =
                    values.get('spring.config.activate.on-profile')?.value ?? values.get('spring.profiles')?.value;
                if (active !== undefined) {
                    if (!/^[\w.-]+(?:\s*,\s*[\w.-]+)*$/.test(active)) {
                        result.diagnostics.push({
                            code: 'CONFIGURATION_PROFILE_UNSUPPORTED',
                            message: 'Expressão de ativação de profile não suportada.',
                            path: filePath,
                        });
                        invalidateApplication(filePath);
                        continue;
                    }
                    if (
                        input.settings.environment === 'default' ||
                        !active
                            .split(',')
                            .map((value) => value.trim())
                            .includes(input.settings.environment)
                    )
                        continue;
                }
                const documentEvidence = pointers.get('');
                if (!documentEvidence) continue;
                const item: IntegrationDocument = { path: filePath, data, evidence: documentEvidence, pointers };
                result.documents.push(item);
                if (
                    isRecord(data) &&
                    (typeof data.openapi === 'string' ||
                        typeof data.asyncapi === 'string' ||
                        typeof data.swagger === 'string')
                )
                    continue;
                if (/^(?:package(?:-lock)?|angular|tsconfig(?:\.[^/]+)?)\.json$/i.test(path.posix.basename(filePath)))
                    continue;
                profileSelection(values, filePath);
                for (const [key, property] of values)
                    addProperty(key, property.value, property.evidence, rank + (active === undefined ? 0 : 1));
            }
        } catch {
            result.diagnostics.push({
                code: 'CONFIGURATION_PARSE_ERROR',
                message: 'Configuração não analisada: sintaxe, alias ou estrutura não suportada.',
                path: filePath,
            });
            invalidateApplication(filePath);
        }
    }
    if (unselectedProfile || unreadableApplication) result.properties.clear();
    for (const [key, value] of Object.entries(input.settings.properties).sort(([a], [b]) => compare(a, b)))
        addProperty(key, value, [], 3);
    return result;
}
