import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { projectRoot } from '../src/shared/project-root.ts';
import { workflowContractHash } from '../tools/workflow-contract-version.ts';

// Select guards independently of the fingerprint manifest. Only the reads made by
// the verifier see the changed bytes, leaving the checkout and other tests intact.
for (const [file, before, after] of [
    ['tools/evidence-jira.ts', '{1,48}', '{0,48}'],
    ['tools/consultation-paths.ts', 'preparedIdPattern.test(id)', 'true'],
    ['tools/consultation-arguments.ts', "values['retry-not-sent'] === true", 'false'],
    ['tools/consultation-output.ts', 'CONSULTATION_MAX_RESULT_BYTES = 32', 'CONSULTATION_MAX_RESULT_BYTES = 16'],
] as const) {
    test('a changed guard in ' + file + ' invalidates live and resumed workflows', async (t) => {
        const original = workflowContractHash();
        const target = path.join(projectRoot, file);
        const read = fs.readFileSync;
        const source = read(target, 'utf8');
        assert(source.includes(before));
        const updated = Buffer.from(source.replace(before, after));
        let available = true;
        const guard = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
            if (args[0] !== target) return read(...args);
            if (!available) throw new Error('guard unavailable during checkout update');
            return updated;
        });
        assert.throws(workflowContractHash, /WORKFLOW_CONTRACT_CHANGED/);
        const url = new URL('../tools/workflow-contract-version.ts', import.meta.url);
        url.searchParams.set('changed', file);
        const restarted = (await import(url.href)) as { workflowContractHash(): string };
        assert.notEqual(restarted.workflowContractHash(), original);
        available = false;
        assert.throws(workflowContractHash, /WORKFLOW_CONTRACT_UNAVAILABLE/);
        assert.throws(restarted.workflowContractHash, /WORKFLOW_CONTRACT_UNAVAILABLE/);
        guard.mock.restore();
        assert.equal(workflowContractHash(), original);
        assert.throws(restarted.workflowContractHash, /WORKFLOW_CONTRACT_CHANGED/);
    });
}
