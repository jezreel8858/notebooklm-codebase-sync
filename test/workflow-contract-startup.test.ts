import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { projectRoot } from '../src/shared/project-root.ts';

// Use a fresh test process so the initial import cannot reuse a successful baseline.
test('restoring a guard after a failed startup requires a clean contract reload', async (t) => {
    const target = path.join(projectRoot, '.github/agents/catalog.yaml');
    const read = fs.readFileSync;
    const fault = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
        if (args[0] === target) throw new Error('catalog unavailable');
        return read(...args);
    });
    const { workflowContractHash } = await import('../tools/workflow-contract-version.ts');
    assert.throws(workflowContractHash, /WORKFLOW_CONTRACT_UNAVAILABLE/);
    fault.mock.restore();
    assert.ok(fs.readFileSync(target).length);
    assert.throws(workflowContractHash, /WORKFLOW_CONTRACT_UNAVAILABLE/);
});
