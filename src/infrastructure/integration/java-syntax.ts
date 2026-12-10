import { lexAndParse, type CstNode, type IToken } from 'java-parser';

export interface JavaUnit {
    source: string;
    tree: CstNode;
    tokens: IToken[];
    imports: Map<string, string>;
    wildcardImports: Set<string>;
    packageName: string;
}

export interface JavaAnnotation {
    name: string;
    node: CstNode;
    arguments: Map<string, IToken[]>;
}

export function childNodes(node: CstNode): CstNode[] {
    const result: CstNode[] = [];
    for (const elements of Object.values(node.children)) {
        for (const element of elements) if ('children' in element) result.push(element);
    }
    return result;
}

/** Visit a lexical scope without taking declarations from a nested type. */
export function descendants(node: CstNode, names: ReadonlySet<string>, stopAtTypes = false): CstNode[] {
    const result: CstNode[] = [];
    const visit = (current: CstNode): void => {
        if (names.has(current.name)) result.push(current);
        if (
            stopAtTypes &&
            current !== node &&
            (current.name === 'classDeclaration' || current.name === 'interfaceDeclaration')
        )
            return;
        for (const child of childNodes(current)) visit(child);
    };
    visit(node);
    return result;
}

export function firstNode(node: CstNode, name: string): CstNode | undefined {
    if (node.name === name) return node;
    for (const child of childNodes(node)) {
        const found = firstNode(child, name);
        if (found) return found;
    }
    return undefined;
}

export function nodeTokens(unit: JavaUnit, node: CstNode): IToken[] {
    let low = 0;
    let high = unit.tokens.length;
    while (low < high) {
        const middle = (low + high) >>> 1;
        if (unit.tokens[middle]!.startOffset < node.location.startOffset) low = middle + 1;
        else high = middle;
    }
    const start = low;
    while (low < unit.tokens.length && unit.tokens[low]!.endOffset <= node.location.endOffset) low++;
    return unit.tokens.slice(start, low);
}

export function textOf(tokens: readonly IToken[]): string {
    return tokens.map((token) => token.image).join('');
}

/** Delimiters are parser tokens, so commas in comments or string literals never split arguments. */
export function splitTokens(tokens: readonly IToken[], delimiter = ','): IToken[][] {
    const result: IToken[][] = [];
    let group: IToken[] = [];
    let depth = 0;
    for (const token of tokens) {
        if (token.image === delimiter && depth === 0) {
            result.push(group);
            group = [];
            continue;
        }
        if (['(', '[', '{'].includes(token.image)) depth++;
        else if ([')', ']', '}'].includes(token.image)) depth--;
        group.push(token);
    }
    if (group.length) result.push(group);
    return result;
}

export function stripParentheses(tokens: readonly IToken[]): IToken[] {
    let result = [...tokens];
    while (result[0]?.image === '(' && matchingClose(result, 0) === result.length - 1) result = result.slice(1, -1);
    return result;
}

export function matchingClose(tokens: readonly IToken[], start: number): number {
    const expected = new Map([
        ['(', ')'],
        ['{', '}'],
        ['[', ']'],
    ]).get(tokens[start]?.image ?? '');
    if (!expected) return -1;
    let depth = 0;
    for (let index = start; index < tokens.length; index++) {
        const image = tokens[index]?.image;
        if (image === tokens[start]?.image) depth++;
        else if (image === expected && --depth === 0) return index;
    }
    return -1;
}

export function parseJava(source: string): JavaUnit {
    const { cst: tree, tokens } = lexAndParse(source);
    const unit: JavaUnit = { source, tree, tokens, imports: new Map(), wildcardImports: new Set(), packageName: '' };
    for (const node of descendants(tree, new Set(['importDeclaration']))) {
        const parts = nodeTokens(unit, node).map((token) => token.image);
        if (parts.includes('static')) continue;
        const qualified = parts.slice(1, -1).join('');
        if (qualified.endsWith('.*')) unit.wildcardImports.add(qualified.slice(0, -2));
        else unit.imports.set(qualified.split('.').at(-1)!, qualified);
    }
    const declaration = firstNode(tree, 'packageDeclaration');
    if (declaration) {
        const values = nodeTokens(unit, declaration).map((token) => token.image);
        const position = values.indexOf('package');
        unit.packageName = values.slice(position + 1, -1).join('');
    }
    return unit;
}

/** Resolve only explicit imports or the expected package's wildcard import. */
export function isImported(unit: JavaUnit, value: string, expected: string): boolean {
    if (value === expected) return true;
    if (value.includes('.')) return false;
    const imported = unit.imports.get(value);
    if (imported) return imported === expected;
    return expected.endsWith(`.${value}`) && unit.wildcardImports.has(expected.slice(0, expected.lastIndexOf('.')));
}

export function annotations(unit: JavaUnit, declaration: CstNode, modifier: string): JavaAnnotation[] {
    const result: JavaAnnotation[] = [];
    for (const child of childNodes(declaration).filter((node) => node.name === modifier)) {
        for (const node of childNodes(child).filter((item) => item.name === 'annotation')) {
            const annotation = annotationFromNode(unit, node);
            if (annotation) result.push(annotation);
        }
    }
    return result;
}

export function annotationFromNode(unit: JavaUnit, node: CstNode): JavaAnnotation | undefined {
    const type = childNodes(node).find((child) => child.name === 'typeName');
    if (!type) return undefined;
    const name = textOf(nodeTokens(unit, type));
    const argumentsMap = new Map<string, IToken[]>();
    const values = nodeTokens(unit, node);
    const open = values.findIndex((token) => token.image === '(');
    if (open >= 0) {
        const close = matchingClose(values, open);
        for (const group of splitTokens(values.slice(open + 1, close))) {
            // An '=' inside a nested annotation belongs to that annotation.
            const assignment = splitTokens(group, '=');
            if (assignment.length === 2) argumentsMap.set(textOf(assignment[0]!), assignment[1]!);
            else argumentsMap.set('value', group);
        }
    }
    return { name, node, arguments: argumentsMap };
}
