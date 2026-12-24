import path from 'node:path';
import ts from 'typescript';
import type {
    HttpCallFact,
    HttpConstraints,
    IntegrationConfiguration,
    IntegrationEvidence,
    IntegrationDiagnostic,
    IntegrationExtraction,
    IntegrationInput,
    ResolvedIntegrationValue,
} from '../../domain/integration.ts';
import { isRecord } from '../../shared/validation.ts';
import { compare } from '../../domain/paths.ts';
import { factId, resolvePlaceholders, sourceEvidenceAt, sourceText, uniqueEvidence } from './source.ts';

const root = '/integration-selected/';
const verbs = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'request']);
const absolute = (file: string) => path.posix.join(root, file);
const relative = (file: string) => file.slice(root.length);
interface Value extends ResolvedIntegrationValue {
    dynamic: boolean;
}
const unknown = (name: string): Value => ({ value: null, evidence: [], unresolved: [name], dynamic: false });

function replacements(
    input: IntegrationInput,
    configuration: IntegrationConfiguration,
): {
    targets: Map<string, string>;
    evidence: Map<string, IntegrationEvidence[]>;
    diagnostics: IntegrationDiagnostic[];
} {
    const result = {
        targets: new Map<string, string>(),
        evidence: new Map<string, IntegrationEvidence[]>(),
        diagnostics: [] as IntegrationDiagnostic[],
    };
    if (input.settings.environment === 'default') return result;
    for (const document of configuration.documents) {
        if (
            path.posix.basename(document.path) !== 'angular.json' ||
            !isRecord(document.data) ||
            !isRecord(document.data.projects)
        )
            continue;
        for (const [projectName, project] of Object.entries(document.data.projects)) {
            if (!isRecord(project)) continue;
            const targets = project.architect ?? project.targets;
            if (!isRecord(targets) || !isRecord(targets.build) || !isRecord(targets.build.configurations)) continue;
            const active = targets.build.configurations[input.settings.environment];
            if (!isRecord(active) || !Array.isArray(active.fileReplacements)) continue;
            for (const [index, replacement] of active.fileReplacements.entries()) {
                if (
                    !isRecord(replacement) ||
                    typeof replacement.replace !== 'string' ||
                    typeof replacement.with !== 'string'
                )
                    continue;
                if (!input.selected.has(replacement.replace)) continue;
                const from = absolute(replacement.replace);
                const to = input.selected.has(replacement.with) ? absolute(replacement.with) : '';
                const pointer = `/projects/${projectName.replace(/~/g, '~0').replace(/\//g, '~1')}/${project.architect ? 'architect' : 'targets'}/build/configurations/${input.settings.environment.replace(/~/g, '~0').replace(/\//g, '~1')}/fileReplacements/${index}`;
                const proof = [
                    document.pointers.get(`${pointer}/replace`),
                    document.pointers.get(`${pointer}/with`),
                ].filter((entry): entry is IntegrationEvidence => entry !== undefined);
                result.evidence.set(to, uniqueEvidence([...(result.evidence.get(to) ?? []), ...proof]));
                if (result.targets.has(from) && result.targets.get(from) !== to) {
                    result.targets.set(from, '');
                    result.diagnostics.push({
                        code: 'ANGULAR_REPLACEMENT_AMBIGUOUS',
                        message: 'Projetos Angular declaram substituições diferentes para o mesmo arquivo.',
                        path: document.path,
                        evidence: proof,
                    });
                } else if (!result.targets.has(from)) result.targets.set(from, to);
                if (!to)
                    result.diagnostics.push({
                        code: 'ANGULAR_REPLACEMENT_UNAVAILABLE',
                        message: 'O arquivo de substituição do ambiente não faz parte da seleção autorizada.',
                        path: document.path,
                        evidence: proof,
                    });
            }
        }
    }
    return result;
}

/** Analyze only the already authorized selected files. No module is executed or read from disk. */
export function extractTypeScript(
    input: IntegrationInput,
    configuration: IntegrationConfiguration,
): IntegrationExtraction {
    const result: IntegrationExtraction = { facts: [], diagnostics: [], filesAnalyzed: [], filesUnsupported: [] };
    const files = new Map<string, ts.SourceFile>();
    for (const [filePath, file] of input.selected) {
        if (!/\.[cm]?[jt]sx?$/i.test(filePath) || /\.d\.ts$/i.test(filePath)) continue;
        files.set(
            absolute(filePath),
            ts.createSourceFile(absolute(filePath), sourceText(file), ts.ScriptTarget.Latest, true),
        );
    }
    if (!files.size) return result;
    const replaced = replacements(input, configuration);
    result.diagnostics.push(...replaced.diagnostics);
    const compilerOptions: ts.CompilerOptions = {
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.ESNext,
        noLib: true,
        allowJs: true,
        noEmit: true,
    };
    const host: ts.CompilerHost = {
        getSourceFile: (filename) => files.get(filename),
        getDefaultLibFileName: () => `${root}lib.d.ts`,
        writeFile: () => undefined,
        getCurrentDirectory: () => root,
        getDirectories: () => [],
        getCanonicalFileName: (filename) => filename,
        useCaseSensitiveFileNames: () => true,
        getNewLine: () => '\n',
        fileExists: (filename) => files.has(filename),
        readFile: (filename) => files.get(filename)?.text,
        resolveModuleNames: (names, containingFile) =>
            names.map((name) => {
                if (!name.startsWith('.')) return undefined;
                const target = path.posix.normalize(path.posix.join(path.posix.dirname(containingFile), name));
                const candidates = [
                    target,
                    ...['.ts', '.tsx', '.js', '.mjs', '.mts', '/index.ts', '/index.js'].map(
                        (suffix) => target + suffix,
                    ),
                ];
                const resolved = candidates.find((candidate) => files.has(candidate));
                if (!resolved) return undefined;
                const replacement = replaced.targets.get(resolved);
                if (replacement === '') return undefined;
                return { resolvedFileName: replacement ?? resolved, isExternalLibraryImport: false };
            }),
    };
    const program = ts.createProgram([...files.keys()], compilerOptions, host);
    const checker = program.getTypeChecker();
    const written = new Set<ts.Symbol>();
    const mutatedObjects = new Set<ts.Symbol>();
    const calls: ts.CallExpression[] = [];
    const symbolOf = (node: ts.Node): ts.Symbol | undefined => {
        const symbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(node) ? node.name : node);
        if (!symbol || !(symbol.flags & ts.SymbolFlags.Alias)) return symbol;
        try {
            return checker.getAliasedSymbol(symbol);
        } catch {
            return symbol;
        }
    };
    const markMutation = (node: ts.Expression, visited = new Set<ts.Node>()): void => {
        if (visited.has(node)) return;
        visited.add(node);
        if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) {
            markMutation(node.expression, visited);
            return;
        }
        const symbol = symbolOf(node);
        if (symbol) {
            mutatedObjects.add(symbol);
            for (const declaration of symbol.declarations ?? []) {
                if (
                    (ts.isVariableDeclaration(declaration) || ts.isPropertyDeclaration(declaration)) &&
                    declaration.initializer &&
                    (ts.isIdentifier(declaration.initializer) || ts.isPropertyAccessExpression(declaration.initializer))
                )
                    markMutation(declaration.initializer, visited);
            }
        }
        if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
            markMutation(node.expression, visited);
    };
    const markWritten = (node: ts.Expression) => {
        const symbol = symbolOf(node);
        if (symbol) written.add(symbol);
        if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) markMutation(node.expression);
    };
    for (const file of files.values()) {
        const scan = (node: ts.Node): void => {
            if (
                ts.isBinaryExpression(node) &&
                node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
                node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
            )
                markWritten(node.left);
            if (
                (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
                (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
            )
                markWritten(node.operand);
            if (ts.isDeleteExpression(node)) markWritten(node.expression);
            if (ts.isCallExpression(node)) calls.push(node);
            ts.forEachChild(node, scan);
        };
        scan(file);
    }
    const evidence = (node: ts.Node): IntegrationEvidence =>
        sourceEvidenceAt(input, relative(node.getSourceFile().fileName), node.getStart(), node.getEnd());
    const declarations = (node: ts.Node): readonly ts.Declaration[] => {
        const symbol = checker.getSymbolAtLocation(node);
        if (!symbol) return [];
        if (symbol.flags & ts.SymbolFlags.Alias) {
            try {
                return checker.getAliasedSymbol(symbol).declarations ?? symbol.declarations ?? [];
            } catch {
                return symbol.declarations ?? [];
            }
        }
        return symbol.declarations ?? [];
    };
    const changed = (node: ts.Expression, visited = new Set<ts.Node>()): boolean => {
        if (visited.has(node)) return false;
        visited.add(node);
        if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node))
            return changed(node.expression, visited);
        const symbol = symbolOf(node);
        if (symbol && (written.has(symbol) || mutatedObjects.has(symbol))) return true;
        if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
            if (changed(node.expression, visited)) return true;
        for (const declaration of symbol?.declarations ?? []) {
            if (
                (ts.isVariableDeclaration(declaration) || ts.isPropertyDeclaration(declaration)) &&
                declaration.initializer &&
                (ts.isIdentifier(declaration.initializer) || ts.isPropertyAccessExpression(declaration.initializer)) &&
                changed(declaration.initializer, visited)
            )
                return true;
        }
        return false;
    };
    const imported = (node: ts.Node, exported: string, module: string): boolean => {
        const symbol = checker.getSymbolAtLocation(node);
        for (const declaration of symbol?.declarations ?? []) {
            if (ts.isImportSpecifier(declaration)) {
                const owner = declaration.parent.parent.parent;
                if (
                    ts.isImportDeclaration(owner) &&
                    ts.isStringLiteral(owner.moduleSpecifier) &&
                    owner.moduleSpecifier.text === module &&
                    (declaration.propertyName?.text ?? declaration.name.text) === exported
                )
                    return true;
            }
        }
        if (ts.isPropertyAccessExpression(node) && node.name.text === exported) {
            const namespace = checker.getSymbolAtLocation(node.expression);
            return (namespace?.declarations ?? []).some(
                (declaration) =>
                    ts.isNamespaceImport(declaration) &&
                    ts.isImportDeclaration(declaration.parent.parent) &&
                    ts.isStringLiteral(declaration.parent.parent.moduleSpecifier) &&
                    declaration.parent.parent.moduleSpecifier.text === module,
            );
        }
        if (ts.isQualifiedName(node) && node.right.text === exported) {
            const namespace = checker.getSymbolAtLocation(node.left);
            return (namespace?.declarations ?? []).some(
                (declaration) =>
                    ts.isNamespaceImport(declaration) &&
                    ts.isImportDeclaration(declaration.parent.parent) &&
                    ts.isStringLiteral(declaration.parent.parent.moduleSpecifier) &&
                    declaration.parent.parent.moduleSpecifier.text === module,
            );
        }
        return false;
    };
    const httpReceiver = (node: ts.Expression, visited = new Set<ts.Node>()): boolean => {
        if (visited.has(node) || changed(node)) return false;
        visited.add(node);
        if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node))
            return httpReceiver(node.expression, visited);
        if (
            ts.isCallExpression(node) &&
            imported(node.expression, 'inject', '@angular/core') &&
            node.arguments[0] &&
            imported(node.arguments[0], 'HttpClient', '@angular/common/http')
        )
            return true;
        if (ts.isNewExpression(node) && imported(node.expression, 'HttpClient', '@angular/common/http')) return true;
        for (const declaration of declarations(ts.isPropertyAccessExpression(node) ? node.name : node)) {
            if (
                ts.isParameter(declaration) ||
                ts.isPropertyDeclaration(declaration) ||
                ts.isVariableDeclaration(declaration)
            ) {
                if (
                    declaration.type &&
                    ts.isTypeReferenceNode(declaration.type) &&
                    imported(declaration.type.typeName, 'HttpClient', '@angular/common/http')
                )
                    return true;
                if (declaration.initializer && httpReceiver(declaration.initializer, visited)) return true;
            }
        }
        return false;
    };
    // Objects passed to unknown code or used as mutable receivers can no longer be
    // treated as their original literal. This also catches Object.assign aliases.
    for (const call of calls) {
        const objectArgument = (node: ts.Expression): boolean =>
            (checker.getTypeAtLocation(node).flags & ts.TypeFlags.Object) !== 0 && !httpReceiver(node);
        if (ts.isPropertyAccessExpression(call.expression) && objectArgument(call.expression.expression))
            markMutation(call.expression.expression);
        for (const argument of call.arguments) if (objectArgument(argument)) markMutation(argument);
    }
    const resolve = (node: ts.Expression | undefined, visited = new Set<ts.Node>()): Value => {
        if (!node || visited.has(node) || visited.size > 24) return unknown('expressao-dinamica');
        visited.add(node);
        if (
            ts.isParenthesizedExpression(node) ||
            ts.isAsExpression(node) ||
            ts.isNonNullExpression(node) ||
            ts.isSatisfiesExpression(node)
        )
            return resolve(node.expression, visited);
        if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) {
            const value = resolvePlaceholders(node.text, configuration);
            return { ...value, evidence: uniqueEvidence([evidence(node), ...value.evidence]), dynamic: false };
        }
        if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword)
            return {
                value: node.kind === ts.SyntaxKind.TrueKeyword ? 'true' : 'false',
                evidence: [evidence(node)],
                unresolved: [],
                dynamic: false,
            };
        const append = (left: Value, rightNode: ts.Expression, suffix: string): Value => {
            const right = resolve(rightNode, new Set(visited));
            if (left.value === null)
                return { ...left, evidence: uniqueEvidence([...left.evidence, ...right.evidence]) };
            if (right.value !== null)
                return {
                    value: left.value + right.value + suffix,
                    evidence: uniqueEvidence([...left.evidence, ...right.evidence]),
                    unresolved: [...left.unresolved, ...right.unresolved],
                    dynamic: left.dynamic || right.dynamic,
                };
            const prefix = left.value;
            const pathPrefix = prefix.startsWith('/') || /^https?:\/\/[^/]+\//i.test(prefix);
            if (!pathPrefix || !prefix.endsWith('/') || /[?#]/.test(prefix))
                return {
                    value: null,
                    evidence: uniqueEvidence([...left.evidence, ...right.evidence]),
                    unresolved: right.unresolved,
                    dynamic: false,
                };
            const parameter =
                rightNode
                    .getText()
                    .replace(/[^a-zA-Z\d_]/g, '_')
                    .slice(0, 64) || 'param';
            return {
                value: `${prefix}{${parameter}}${suffix}`,
                evidence: left.evidence,
                unresolved: left.unresolved,
                dynamic: true,
            };
        };
        if (ts.isTemplateExpression(node)) {
            let value: Value = { value: node.head.text, evidence: [evidence(node)], unresolved: [], dynamic: false };
            for (const span of node.templateSpans) value = append(value, span.expression, span.literal.text);
            return value;
        }
        if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
            return append(resolve(node.left, new Set(visited)), node.right, '');
        if (changed(node)) return unknown('valor-alterado-em-codigo');
        for (const declaration of declarations(ts.isPropertyAccessExpression(node) ? node.name : node)) {
            if (
                (ts.isVariableDeclaration(declaration) ||
                    ts.isPropertyDeclaration(declaration) ||
                    ts.isPropertyAssignment(declaration) ||
                    ts.isEnumMember(declaration)) &&
                declaration.initializer
            ) {
                const value = resolve(declaration.initializer, new Set(visited));
                return { ...value, evidence: uniqueEvidence([...value.evidence, evidence(declaration)]) };
            }
            if (ts.isShorthandPropertyAssignment(declaration)) {
                const symbol = checker.getShorthandAssignmentValueSymbol(declaration);
                if (symbol && (written.has(symbol) || mutatedObjects.has(symbol)))
                    return unknown('valor-alterado-em-codigo');
                for (const origin of symbol?.declarations ?? [])
                    if (ts.isVariableDeclaration(origin) && origin.initializer)
                        return resolve(origin.initializer, new Set(visited));
            }
        }
        return unknown('expressao-dinamica');
    };
    const symbolName = (node: ts.Node): string | undefined => {
        const parts: string[] = [];
        for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
            if (
                (ts.isMethodDeclaration(current) ||
                    ts.isFunctionDeclaration(current) ||
                    ts.isClassDeclaration(current)) &&
                current.name
            )
                parts.unshift(current.name.getText());
        }
        return parts.length ? parts.join('.') : undefined;
    };
    const optionsConstraints = (
        node: ts.Expression | undefined,
    ): { constraints: HttpConstraints; evidence: IntegrationEvidence[]; limitations: string[] } => {
        const constraints: HttpConstraints = { params: [], headers: [], consumes: [], produces: [] };
        const proof: IntegrationEvidence[] = [];
        const limitations: string[] = [];
        if (!node) return { constraints, evidence: proof, limitations };
        if (!ts.isObjectLiteralExpression(node))
            return { constraints, evidence: proof, limitations: ['Opções HTTP dinâmicas não analisadas.'] };
        for (const property of node.properties) {
            if (!ts.isPropertyAssignment(property)) {
                limitations.push('Opções HTTP com spread/método não analisadas.');
                continue;
            }
            const name = ts.isIdentifier(property.name) || ts.isStringLiteral(property.name) ? property.name.text : '';
            if (name !== 'params' && name !== 'headers') continue;
            let value = property.initializer;
            if (
                ts.isNewExpression(value) &&
                imported(value.expression, name === 'headers' ? 'HttpHeaders' : 'HttpParams', '@angular/common/http') &&
                value.arguments?.[0]
            )
                value = value.arguments[0];
            if (!ts.isObjectLiteralExpression(value)) {
                limitations.push(`${name} HTTP dinâmicos não analisados.`);
                continue;
            }
            for (const pair of value.properties) {
                if (!ts.isPropertyAssignment(pair) || (!ts.isIdentifier(pair.name) && !ts.isStringLiteral(pair.name))) {
                    limitations.push(`${name} HTTP parcialmente analisados.`);
                    continue;
                }
                const resolved = resolve(pair.initializer);
                if (resolved.value === null) {
                    limitations.push(`${name} HTTP com valor dinâmico.`);
                    continue;
                }
                const key = name === 'headers' ? pair.name.text.toLowerCase() : pair.name.text;
                constraints[name].push(`${key}=${resolved.value}`);
                proof.push(...resolved.evidence, evidence(pair));
                if (name === 'headers' && key === 'content-type') constraints.consumes.push(resolved.value);
                if (name === 'headers' && key === 'accept')
                    constraints.produces.push(...resolved.value.split(',').map((part) => part.trim()));
            }
        }
        return { constraints, evidence: proof, limitations };
    };

    for (const [filename, source] of [...files].sort(([a], [b]) => compare(a, b))) {
        const filePath = relative(filename);
        if (program.getSyntacticDiagnostics(source).length) {
            result.filesUnsupported.push(filePath);
            result.diagnostics.push({
                code: 'TYPESCRIPT_PARSE_ERROR',
                message: 'Arquivo não analisado por conter erros de sintaxe.',
                path: filePath,
            });
            continue;
        }
        result.filesAnalyzed.push(filePath);
        let unsupportedReceiver = false;
        const visit = (node: ts.Node): void => {
            if (
                ts.isCallExpression(node) &&
                ts.isPropertyAccessExpression(node.expression) &&
                verbs.has(node.expression.name.text)
            ) {
                const receiver = node.expression.expression;
                if (httpReceiver(receiver)) {
                    const operation = node.expression.name.text;
                    const method =
                        operation === 'request'
                            ? resolve(node.arguments[0])
                            : { value: operation.toUpperCase(), evidence: [] };
                    const url = resolve(node.arguments[operation === 'request' ? 1 : 0]);
                    const options = optionsConstraints(
                        node.arguments[operation === 'request' || ['post', 'put', 'patch'].includes(operation) ? 2 : 1],
                    );
                    const local = evidence(node);
                    const limitations = [...options.limitations];
                    if (url.value === null)
                        limitations.push('URL não resolvida: expressão dinâmica ou configuração indisponível.');
                    if (url.dynamic)
                        limitations.push(
                            'Parâmetro de caminho representado por placeholder; valor de execução não conhecido.',
                        );
                    const normalizedMethod = method.value?.toUpperCase() ?? null;
                    if (
                        !normalizedMethod ||
                        !['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(normalizedMethod)
                    )
                        limitations.push('Método HTTP não resolvido ou não suportado.');
                    const name = symbolName(node);
                    const proof = uniqueEvidence([local, ...url.evidence, ...method.evidence, ...options.evidence]);
                    const replacementProof = proof.flatMap(
                        (entry) => replaced.evidence.get(absolute(entry.path)) ?? [],
                    );
                    const fact: HttpCallFact = {
                        id: factId(input, 'http_call', filePath, local.first, local.last, node.getStart()),
                        kind: 'http_call',
                        basis: 'code',
                        ...(name ? { symbol: name } : {}),
                        method:
                            normalizedMethod &&
                            ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(normalizedMethod)
                                ? normalizedMethod
                                : null,
                        url: url.value,
                        targetService: null,
                        constraints: options.constraints,
                        evidence: uniqueEvidence([...proof, ...replacementProof]),
                        limitations,
                    };
                    result.facts.push(fact);
                } else if (!unsupportedReceiver && /http|api|client/i.test(receiver.getText())) {
                    unsupportedReceiver = true;
                    result.filesUnsupported.push(filePath);
                    result.diagnostics.push({
                        code: 'HTTP_RECEIVER_UNSUPPORTED',
                        message: 'Possível wrapper HTTP sem receptor HttpClient comprovado; ligação não inferida.',
                        path: filePath,
                        evidence: [evidence(node)],
                    });
                }
            }
            ts.forEachChild(node, visit);
        };
        visit(source);
    }
    result.filesUnsupported = [...new Set(result.filesUnsupported)].sort();
    return result;
}
