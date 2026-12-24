import assert from 'node:assert/strict';
import test from 'node:test';
import { coverageFailures } from './coverage-workflow.ts';

const name = 'tools/workflow-mcp.ts';
const complete = {
    path: name,
    coveredLineCount: 1000,
    totalLineCount: 1000,
    coveredFunctionCount: 1000,
    totalFunctionCount: 1000,
    coveredBranchCount: 1000,
    totalBranchCount: 1000,
};

test('workflow coverage rejects 99.9% in each metric and even a single miss rounded to 100.00%', () => {
    assert.deepEqual(coverageFailures([name], [complete]), []);
    for (const metric of ['Line', 'Function', 'Branch']) {
        for (const total of [1000, 100000]) {
            const partial = { ...complete, [`covered${metric}Count`]: total - 1, [`total${metric}Count`]: total };
            assert.deepEqual(coverageFailures([name], [partial]), [`${name} ${metric} ${total - 1}/${total}`]);
        }
    }
});

test('workflow coverage rejects a module missing from an otherwise complete report', () => {
    const unloaded = 'tools/workflow-new.ts';
    assert.deepEqual(coverageFailures([name, unloaded], [complete]), [`${unloaded} sem cobertura medida`]);
    assert.equal(coverageFailures([name], [{ ...complete, totalLineCount: 0, coveredLineCount: 0 }]).length, 1);
});
