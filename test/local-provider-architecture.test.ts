import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { registry } from '../tools/agent-registry.ts';
import { taskContracts } from '../tools/task-contracts.ts';
import { localTools } from '../tools/local-actions.ts';
import { lifecycleTools } from '../tools/workflow-lifecycle.ts';
import { composition } from '../tools/workflow-composition.ts';
import { projectRoot } from '../src/shared/project-root.ts';

test('one catalog binds both providers to the same logical slots and gates', () => {
    const variants = registry.localStages;
    assert.equal(variants.consultation!.executor, 'artifact-consultant');
    assert.equal(variants.consultation!.contract, 'CONSULT_ARTIFACTS');
    assert(!registry.agents['artifact-consultant']!.portable);
    for (const [mode, delivery] of Object.entries(registry.deliveries)) {
        for (const route of delivery.allowed_routes) {
            const remote = composition(route, mode);
            const local = composition(route, mode, 'local');
            const gates = (stages: typeof remote) => stages.map((s) => [s.id, !!taskContracts[s.contract]?.review]);
            assert.deepEqual(gates(local), gates(remote));
            for (const [i, stage] of local.entries()) {
                if (taskContracts[stage.contract]!.review) {
                    assert.equal(local[i - 1]!.contract, 'REFINE_LOCAL_PROMPT');
                    assert.equal(stage.contract, 'CONSULT_ARTIFACTS');
                } else if (!['REFINE_LOCAL_PROMPT', 'SELECT_LOCAL_CONTEXT'].includes(stage.contract))
                    assert.deepEqual(stage, remote[i]);
            }
        }
    }
    for (const tool of localTools) {
        assert.equal(lifecycleTools.filter((t) => t.name === tool.name).length, 1);
        assert.deepEqual(tool.inputSchema.required.slice(0, 2), ['workflow_id', 'handoff_id']);
        assert.equal(tool.inputSchema.additionalProperties, false);
        for (const key of Object.keys(tool.inputSchema.properties))
            assert(!['sql', 'path', 'url', 'command', 'provider'].includes(key));
    }
});

test('local service boundaries have no execution, provider adapter, server or database constructors', () => {
    for (const name of ['catalog', 'registration', 'blocks', 'retrieval', 'schema', 'verified-file']) {
        const file = path.join(projectRoot, 'src/application/local', name + '.ts');
        const ast = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
        function visit(node: ts.Node) {
            if (
                ts.isImportDeclaration(node) &&
                !node.importClause?.isTypeOnly &&
                ts.isStringLiteral(node.moduleSpecifier)
            ) {
                const spec = node.moduleSpecifier.text;
                assert.doesNotMatch(
                    spec,
                    /child_process|node:(?:sqlite|vm|http|https|net|worker_threads)|notebooklm|consultation-|workflow-mcp|context\/publications|infrastructure\/runtime/,
                );
                if (['retrieval', 'catalog', 'registration'].includes(name)) assert.notEqual(spec, 'node:fs');
            }
            if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
                assert.notEqual(node.expression.kind, ts.SyntaxKind.ImportKeyword);
                if (ts.isIdentifier(node.expression))
                    assert(
                        !['eval', 'Function', 'DatabaseSync', 'fetch', 'require', 'workflowServer'].includes(
                            node.expression.text,
                        ),
                    );
            }
            ts.forEachChild(node, visit);
        }
        visit(ast);
    }
});
