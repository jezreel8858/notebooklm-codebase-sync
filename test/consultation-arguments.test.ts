import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { projectRoot } from '../src/shared/project-root.ts';
import { parsePreparedArguments, type PreparedCommand } from '../tools/consultation-arguments.ts';
import { PreparationError } from '../tools/consultation-preparation.ts';

const id = 'prep-11111111-2222-4333-8444-555555555555';
const sha256 = 'a'.repeat(64);
const sourceReceiptId = 'T01-02-01';

function named(rootAgent: string): string[] {
    return ['--root-agent', rootAgent, '--source-receipt-id', sourceReceiptId];
}

function code(expected: string) {
    return (error: unknown): boolean =>
        error instanceof PreparationError && error.code === expected && error.diagnostic.submission === 'not_sent';
}

test('durable CLI flags remain a pair and correlate the current envelope without replacing the original preparation receipt', () => {
    const workflowId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const flags = ['--workflow-id', workflowId, '--handoff-id'];
    const prepared = parsePreparedArguments('prepare', [id, ...named('agent-root'), ...flags, sourceReceiptId]);
    assert.deepEqual(prepared.workflow, { workflow_id: workflowId, handoff_id: sourceReceiptId });
    const recover = parsePreparedArguments('inspect-prepared', [
        id,
        sha256,
        ...named('agent-root'),
        ...flags,
        'T01-02-02',
        '--receipt-yaml',
        'T01-02-02',
    ]);
    assert.equal(recover.workflow?.handoff_id, 'T01-02-02');
    assert('ref' in recover && recover.ref.source_receipt_id === sourceReceiptId);
    for (const tail of [
        ['--workflow-id', workflowId],
        ['--handoff-id', sourceReceiptId],
        [...flags, '../step'],
        ['--workflow-id', '../workflow', '--handoff-id', sourceReceiptId],
        [...flags, sourceReceiptId, '--workflow-id', workflowId],
        [...flags, 'T01-02-02'],
        [...flags, sourceReceiptId, '--receipt-yaml', 'T01-02-02'],
    ])
        assert.throws(
            () => parsePreparedArguments('prepare', [id, ...named('agent-root'), ...tail]),
            code('INVALID_PREPARATION_ARGUMENTS'),
        );
});

test('the CLI rejects a partial workflow binding before it can resolve or execute a preparation', () => {
    const result = spawnSync(
        process.execPath,
        [
            path.join(projectRoot, 'tools/consult-notebook.ts'),
            'prepared',
            id,
            sha256,
            ...named('agent-root'),
            '--workflow-id',
            'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        ],
        { cwd: projectRoot, encoding: 'utf8' },
    );
    assert.equal(result.status, 1);
    const output = JSON.parse(result.stdout);
    assert.equal(output.code, 'INVALID_PREPARATION_ARGUMENTS');
    assert.equal(output.diagnostic.submission, 'not_sent');
});

test('blocked receipt requires the current handoff, active root and report before any consultation', () => {
    for (const command of ['prepared', 'recover-prepared'] as const) {
        const base = [id, sha256, ...named('agent-root'), '--receipt-only', '--receipt-yaml'];
        const args = [...base, 'T01-03-01', '--report'];
        const parsed = parsePreparedArguments(command, args);
        assert('yamlId' in parsed && parsed.yamlId === 'T01-03-01');
        for (const invalid of [
            [...base, 'T01-03-01'],
            [...base, sourceReceiptId, '--report'],
            [...base, 'wrong', '--report'],
            args.map((a) => (a === 'agent-root' ? 'lt-root' : a)),
        ]) {
            assert.throws(() => parsePreparedArguments(command, invalid), code('INVALID_PREPARATION_ARGUMENTS'));
        }
    }
});

test('only local reads and recovery accept the retired root in named and positional syntax', () => {
    for (const rootAgent of ['agent-root', 'lt-root']) {
        const ref = { request_id: id, sha256, source_receipt_id: sourceReceiptId };
        const prepare = { command: 'prepare', requestId: id, rootAgent, sourceReceiptId };
        for (const args of [
            [id, ...named(rootAgent)],
            [id, rootAgent, sourceReceiptId],
        ]) {
            const parse = () => parsePreparedArguments('prepare', args);
            if (rootAgent === 'agent-root') assert.deepEqual(parse(), prepare);
            else assert.throws(parse, code('INVALID_ROOT_AGENT'));
        }
        const inspect = { command: 'inspect-prepared', ref, rootAgent };
        assert.deepEqual(parsePreparedArguments('inspect-prepared', [id, sha256, ...named(rootAgent)]), inspect);
        assert.deepEqual(parsePreparedArguments('inspect-prepared', [id, sha256, rootAgent, sourceReceiptId]), inspect);
        for (const command of ['prepared', 'recover-prepared'] as const) {
            const expected = { command, ref, rootAgent, receiptOnly: true };
            const args = [id, sha256, ...named(rootAgent), '--receipt-only'];
            if (command === 'prepared' && rootAgent === 'lt-root') {
                for (const input of [args, [...args, '--report'], [id, sha256, rootAgent, sourceReceiptId]]) {
                    assert.throws(() => parsePreparedArguments(command, input), code('INVALID_ROOT_AGENT'));
                }
                continue;
            }
            assert.deepEqual(parsePreparedArguments(command, args), expected);
            assert.throws(() => parsePreparedArguments(command, [...args, '--retry-not-sent']));
            const retry = [...args, '--retry-not-sent', '--report'];
            if (command === 'prepared')
                assert.deepEqual(parsePreparedArguments(command, retry), {
                    ...expected,
                    report: true,
                    retryNotSent: true,
                });
            else assert.throws(() => parsePreparedArguments(command, retry));
            assert.deepEqual(parsePreparedArguments(command, [...args, '--report']), { ...expected, report: true });
            assert.throws(
                () => parsePreparedArguments(command, [...args, '--report', '--report']),
                code('INVALID_PREPARATION_ARGUMENTS'),
            );
            assert.throws(
                () => parsePreparedArguments(command, [id, sha256, ...named(rootAgent), '--report']),
                code('INVALID_PREPARATION_ARGUMENTS'),
            );
            const legacy = [id, sha256, rootAgent, sourceReceiptId, '--receipt-only'];
            assert.deepEqual(parsePreparedArguments(command, legacy), expected);
        }
        assert.deepEqual(parsePreparedArguments('project-prepared', [id, sha256, ...named(rootAgent)]), {
            command: 'project-prepared',
            ref,
            rootAgent,
            unit: 'index',
            offset: 0,
        });
        assert.deepEqual(
            parsePreparedArguments('project-prepared', [id, sha256, ...named(rootAgent), '--unit', 'mermaid-1']),
            { command: 'project-prepared', ref, rootAgent, unit: 'mermaid-1', offset: 0 },
        );
        const page = { command: 'read-prepared', ref, rootAgent, field: 'answer', offset: 0 };
        const range = ['--field', 'answer', '--offset', '0'];
        assert.deepEqual(parsePreparedArguments('read-prepared', [id, sha256, ...named(rootAgent), ...range]), page);
        assert.deepEqual(
            parsePreparedArguments('read-prepared', [id, sha256, rootAgent, sourceReceiptId, 'answer', '0']),
            page,
        );
    }
});

test('prepared argument validation rejects ambiguous flags, paths and invalid references', () => {
    const valid = named('agent-root');
    const cases: { command: PreparedCommand; args: string[]; expected: string }[] = [
        {
            command: 'prepared',
            args: [id, sha256, ...named('D:/workspace/project')],
            expected: 'INVALID_ROOT_AGENT',
        },
        {
            command: 'prepared',
            args: [id, sha256, 'D:/workspace/project', sourceReceiptId],
            expected: 'INVALID_ROOT_AGENT',
        },
        {
            command: 'prepared',
            args: [id, sha256, '--source-receipt-id', sourceReceiptId],
            expected: 'INVALID_ROOT_AGENT',
        },
        {
            command: 'prepared',
            args: [id, sha256, '--root-agent', 'agent-root'],
            expected: 'INVALID_SOURCE_RECEIPT_ID',
        },
        {
            command: 'prepared',
            args: ['../outside', sha256, ...valid],
            expected: 'INVALID_REQUEST_ID',
        },
        {
            command: 'prepared',
            args: [id, 'wrong', ...valid],
            expected: 'INVALID_PREPARATION_HASH',
        },
        {
            command: 'prepared',
            args: [id, sha256, ...valid, '--root-agent', 'lt-root'],
            expected: 'INVALID_PREPARATION_ARGUMENTS',
        },
        {
            command: 'inspect-prepared',
            args: [id, sha256, ...valid, '--receipt-only'],
            expected: 'INVALID_PREPARATION_ARGUMENTS',
        },
        {
            command: 'prepared',
            args: [id, sha256, ...valid, '--field', 'answer'],
            expected: 'INVALID_PREPARATION_ARGUMENTS',
        },
        {
            command: 'prepared',
            args: [id, sha256, 'agent-root', '--source-receipt-id', sourceReceiptId],
            expected: 'INVALID_PREPARATION_ARGUMENTS',
        },
        {
            command: 'prepared',
            args: [id, sha256, ...valid, '--unexpected'],
            expected: 'INVALID_PREPARATION_ARGUMENTS',
        },
        {
            command: 'project-prepared',
            args: [id, sha256, ...valid, '--unit', '../other'],
            expected: 'INVALID_RESULT_RANGE',
        },
        {
            command: 'project-prepared',
            args: [id, sha256, ...valid, '--offset', '1'],
            expected: 'INVALID_RESULT_RANGE',
        },
        {
            command: 'prepared',
            args: [id, sha256, ...valid, '--unit', 'answer'],
            expected: 'INVALID_PREPARATION_ARGUMENTS',
        },
        {
            command: 'read-prepared',
            args: [id, sha256, ...valid, '--field', 'answer', '--offset', '-1'],
            expected: 'INVALID_PREPARATION_ARGUMENTS',
        },
    ];
    for (const item of cases) {
        assert.throws(() => parsePreparedArguments(item.command, item.args), code(item.expected));
    }
});

test('actual CLI rejects workspace as root-agent before looking up the prepared artifact', () => {
    const script = path.join(projectRoot, 'tools', 'consult-notebook.ts');
    const result = spawnSync(
        process.execPath,
        [script, 'prepared', id, sha256, ...named('D:/private-workspace/project'), '--receipt-only'],
        { cwd: projectRoot, encoding: 'utf8', timeout: 10_000 },
    );
    assert.equal(result.status, 1);
    const receipt = JSON.parse(result.stdout);
    assert.equal(receipt.status, 'BLOQUEADO');
    assert.equal(receipt.code, 'INVALID_ROOT_AGENT');
    assert.deepEqual(receipt.diagnostic, { phase: 'preparation', submission: 'not_sent' });
    assert.doesNotMatch(result.stdout, /private-workspace/);
});

test('projection CLI rejects an unconfirmed working directory before reading a journal', () => {
    const script = path.join(projectRoot, 'tools', 'consult-notebook.ts');
    const result = spawnSync(process.execPath, [script, 'project-prepared', id, sha256, ...named('agent-root')], {
        cwd: path.dirname(projectRoot),
        encoding: 'utf8',
        timeout: 10_000,
    });
    assert.equal(result.status, 1);
    const receipt = JSON.parse(result.stdout);
    assert.equal(receipt.code, 'WORKSPACE_MISMATCH');
});
