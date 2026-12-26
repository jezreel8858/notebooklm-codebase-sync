import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { projectRoot } from '../src/shared/project-root.ts';
import { registry } from '../tools/agent-registry.ts';
import { taskContracts } from '../tools/task-contracts.ts';

function source(file: string) {
    return ts.createSourceFile(
        file,
        fs.readFileSync(path.join(projectRoot, 'tools', file), 'utf8'),
        ts.ScriptTarget.Latest,
        true,
    );
}

test('the registry never imports the controller or dynamically executes YAML references', () => {
    for (const file of ['agent-registry.ts', 'task-contracts.ts', 'agent-context.ts', 'agent-prefetch.ts']) {
        const tree = source(file);
        function visit(node: ts.Node) {
            if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
                const spec = node.moduleSpecifier.text;
                assert(!/workflow-|agent-communication|consultation-/.test(spec), file + ' imports ' + spec);
            }
            if (ts.isCallExpression(node)) assert.notEqual(node.expression.kind, ts.SyntaxKind.ImportKeyword, file);
            ts.forEachChild(node, visit);
        }
        visit(tree);
    }
});

test('the controller, history and transport dispatch by contract without specialist bindings', () => {
    const specialists = new Set(
        Object.keys(registry.agents).filter((id) => registry.agents[id]!.role === 'specialist'),
    );
    for (const file of ['workflow-mcp.ts', 'workflow-lifecycle.ts', 'workflow-history.ts', 'workflow-composition.ts']) {
        const tree = source(file);
        function visit(node: ts.Node) {
            if (ts.isStringLiteralLike(node)) assert(!specialists.has(node.text), file + ' couples to ' + node.text);
            if (
                file !== 'workflow-history.ts' &&
                ts.isImportDeclaration(node) &&
                ts.isStringLiteral(node.moduleSpecifier)
            ) {
                assert.doesNotMatch(
                    node.moduleSpecifier.text,
                    /^\.\/(consultation-|evidence-|implementation-|lt-)/,
                    file,
                );
            }
            ts.forEachChild(node, visit);
        }
        visit(tree);
    }
    for (const stage of [...Object.values(registry.stages), ...Object.values(registry.localStages)]) {
        assert.equal(taskContracts[stage.contract]!.tasks[0], stage.task);
        assert(registry.agents[stage.executor]!.contracts.includes(stage.contract));
    }
});
