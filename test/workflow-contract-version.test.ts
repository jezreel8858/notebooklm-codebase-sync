import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { projectRoot } from '../src/shared/project-root.ts';
import { workflowContractHash } from '../tools/workflow-contract-version.ts';
import { reviewedUpgrade } from '../tools/workflow-upgrades.ts';

test('migration policy fails closed on a different target, missing or malformed release manifest', (t) => {
    const current = workflowContractHash();
    assert.equal(reviewedUpgrade('1b70e48a529aebb4490049d25644372c1be64e8aae04e3da246e9cc325452079', current), true);
    assert.equal(reviewedUpgrade('454f409c5eb9191be65d954e44082f6e89116a9bf91c37ecbf9fa94de368f913', current), true);
    assert.equal(reviewedUpgrade('e5bd6fd4deed219a9dd42116e7d3b8b025d9c5fc938950724ba5593bdc156309', current), true);
    assert.equal(reviewedUpgrade('2400780a35d1b0cabcabace748f5ebb2f77edcf9fb3f61d9bbfb5256d091ff5b', current), true);
    assert.equal(reviewedUpgrade('394f9259c8664a261c31746b285c3191211028647f03235c811c9be8c587c228', current), true);
    assert.equal(reviewedUpgrade('66cf2044dd1e8e793813f0f6ac14b85c4296e905fedb9895fe267064407c382f', current), true);
    assert.equal(reviewedUpgrade('ea1138771b8f8facfa679ace89006b97931abbeb8b7776e03397950463828f16', current), true);
    assert.equal(reviewedUpgrade('e8e4cbd8e9e710a15d6576240370aa2a8fdcd4a3efb3dacc78e75a65badc7d1d', current), true);
    const previous = '65d618ea249e0454f4e39dec5290698394ba4390c10a06c15ea92ac1916fe209';
    assert.equal(reviewedUpgrade('d1d7fd040af9738daea9405a56c7f60fe2bc5fcfc2b0ef34712e3d22641b474b', current), true);
    assert.equal(reviewedUpgrade(previous, current), true);
    assert.equal(reviewedUpgrade('c44740348a75cb14cef5d451332e6e32cc26fc480cb8cc993d4bb9b9e277cd57', current), true);
    assert.equal(reviewedUpgrade('5be7f29f422a17130d4df0d6e21e5b9ca6d88be193dca152d3dbba8598e3df07', current), true);
    assert.equal(reviewedUpgrade('e3965732dfa4b520abf01134e473e7df119baff1d749bb7dbe9210e70e24c631', current), true);
    assert.equal(reviewedUpgrade('77991a8e29214de3682d94c9bee400f56786c702950fd49b01e51fe164b2fcc6', current), true);
    assert.equal(reviewedUpgrade('3f89f9323551933b5c61355d27edf0066bab2d83858ace7f2c9584d4204104ca', current), true);
    assert.equal(reviewedUpgrade('19a731d7faed6b9f5190f0be4bef4877ea091cc7afcb1e6581c5fcb5ad486681', current), true);
    assert.equal(reviewedUpgrade('46013965b7e2fa6276a21ab3403ebfb9f1602f1cebefca08bb53ff034d414bad', current), true);
    assert.equal(reviewedUpgrade('d7e8ec61cf19abc42121b78e14e6c96c4c2d72e8dd50964892eb548515b0a24f', current), true);
    assert.equal(reviewedUpgrade('3f242d29a1b4ea2dce71eddc45535b348db88edd204884f828c3655183350b16', current), true);
    assert.equal(reviewedUpgrade('58e09851baee203499eeca971fd436430d52eeadb397d408127ab165f28ddb40', current), true);
    assert.equal(reviewedUpgrade('493c0961fa2c7c5b9700cba4661815b06404b5c027b90b5fd8c01ac2081c47cc', current), true);
    assert.equal(reviewedUpgrade('5209a50d4cbf8ccba544ebd70d63324dbb238c4163f1b5b8a931a72fd8e12fe5', current), true);
    assert.equal(reviewedUpgrade('fecb7d5bdb23d6e07537e0e5a69f63a0ea69bbd98496f47121f03aaa39a79881', current), true);
    assert.equal(reviewedUpgrade('5cc539ae24845f8074a9b6eda8d89135cfba1b1adefd468cdad52209ae9184d0', current), true);
    assert.equal(reviewedUpgrade('f'.repeat(64), current), false);
    assert.equal(reviewedUpgrade(previous, 'f'.repeat(64)), false);
    const read = fs.readFileSync;
    let manifest = JSON.stringify({ to: current, from: previous });
    t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) =>
        args[0] === path.join(projectRoot, 'tools/workflow-upgrades.json') ? manifest : read(...args),
    );
    assert.equal(reviewedUpgrade(previous, current), false);
    manifest = 'invalid';
    assert.equal(reviewedUpgrade(previous, current), false);
});

// Select guards independently of the fingerprint manifest. Only the reads made by
// the verifier see the changed bytes, leaving the checkout and other tests intact.
for (const [file, before, after] of [
    ['tools/mcp-question-coverage.ts', "x.status === 'WITHHELD'", "x.status === 'GAP'"],
    ['tools/mcp-evidence-scope.ts', 'sameRevision(a, b)', 'false'],
    ['tools/mcp-claim-check.ts', "return 'OBSERVER'", "return 'CASE'"],
    ['tools/mcp-repository-evidence.ts', 'const maxSources = 40;', 'const maxSources = 50;'],
    ['tools/local-review.ts', "a.status='RESERVED'", "a.status='UNCERTAIN'"],
    ['tools/lt-evidence.ts', '--implementation-workflow', '--unbound'],
    ['tools/local-report.ts', 'LOCAL_UNUSED_REFERENCE', 'WEAK_REFERENCE'],
    ['src/application/generation/compact-graph.ts', 'if (!match)', 'if (false)'],
    ['src/domain/artifact.ts', 'packaging.policy !== DEFAULT_PACKAGING', 'false'],
    ['src/application/local/retrieval.ts', 'LOCAL_READ_BUDGET', 'WEAK_BUDGET'],
    ['tools/local-contract.ts', 'CONSULT_LOCAL_ALLOWED_SCOPES', 'UNTRUSTED_OVERRIDE'],
    ['tools/evidence-jira.ts', '{1,48}', '{0,48}'],
    ['tools/consultation-client.ts', "'--source-ids'", "'--all'"],
    ['tools/consultation-client.ts', "'--new-conversation'", "'--continue'"],
    ['tools/consult-notebook.ts', 'hasSourceOwner(manual.directory,', 'skipCheck(manual.directory,'],
    ['tools/consultation-catalog.ts', '!policy.allowedNotebookIds.includes(id)', 'false'],
    ['tools/consultation-paths.ts', 'preparedIdPattern.test(id)', 'true'],
    ['tools/consultation-arguments.ts', "values['retry-not-sent'] === true", 'false'],
    ['tools/consultation-output.ts', 'CONSULTATION_MAX_RESULT_BYTES = 32', 'CONSULTATION_MAX_RESULT_BYTES = 16'],
] as const) {
    test('a changed guard in ' + file + ' invalidates live and resumed workflows ' + before, async (t) => {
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
        url.searchParams.set('changed', file + ':' + before);
        const restarted = (await import(url.href)) as { workflowContractHash(): string };
        assert.notEqual(restarted.workflowContractHash(), original);
        assert.equal(reviewedUpgrade(original, restarted.workflowContractHash()), false);
        available = false;
        assert.throws(workflowContractHash, /WORKFLOW_CONTRACT_UNAVAILABLE/);
        assert.throws(restarted.workflowContractHash, /WORKFLOW_CONTRACT_UNAVAILABLE/);
        guard.mock.restore();
        assert.equal(workflowContractHash(), original);
        assert.throws(restarted.workflowContractHash, /WORKFLOW_CONTRACT_CHANGED/);
    });
}

test('Git CRLF conversion preserves the contract, while invalid UTF-8 never establishes a revision', (t) => {
    const original = workflowContractHash();
    const file = path.join(projectRoot, 'tools/workflow-rules.ts');
    const read = fs.readFileSync;
    const lf = read(file, 'utf8').replaceAll('\r\n', '\n');
    let bytes = Buffer.from(lf);
    t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => (args[0] === file ? bytes : read(...args)));
    assert.equal(workflowContractHash(), original);
    bytes = Buffer.from(lf.replaceAll('\n', '\r\n'));
    assert.equal(workflowContractHash(), original);
    bytes = Buffer.from([0xff]);
    assert.throws(workflowContractHash, /WORKFLOW_CONTRACT_UNAVAILABLE/);
});
