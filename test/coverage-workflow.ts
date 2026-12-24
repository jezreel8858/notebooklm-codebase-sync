import { globSync } from 'node:fs';
import path from 'node:path';
import { run, type EventData } from 'node:test';
import { spec } from 'node:test/reporters';
import { pathToFileURL } from 'node:url';

const workflowModules = 'tools/workflow-*.ts';
const sharedModules = [
    'src/infrastructure/persistence/workflow-db.ts',
    'tools/agent-communication.ts',
    'tools/local-review.ts',
    'tools/compare-agent-evals.ts',
    'tools/discovery-receipt.ts',
];
const tests = [
    'test/workflow-*.test.ts',
    'test/agent-*.test.ts',
    'test/sqlite-workflow.test.ts',
    'test/consultation-preparation.test.ts',
];

type FileCoverage = EventData.TestCoverage['summary']['files'][number];
type Counts = Pick<
    FileCoverage,
    | 'path'
    | 'coveredLineCount'
    | 'totalLineCount'
    | 'coveredBranchCount'
    | 'totalBranchCount'
    | 'coveredFunctionCount'
    | 'totalFunctionCount'
>;

// The native report omits modules that were never loaded. Check the inventory and
// exact counts as well, without relying on a rounded percentage or an aggregate.
export function coverageFailures(expected: string[], files: Counts[]) {
    const reported = new Map(files.map((file) => [path.resolve(file.path), file]));
    const failures: string[] = [];
    for (const name of expected) {
        const file = reported.get(path.resolve(name));
        if (!file || !file.totalLineCount) {
            failures.push(`${name} sem cobertura medida`);
            continue;
        }
        for (const metric of ['Line', 'Branch', 'Function'] as const) {
            const covered = file[`covered${metric}Count`];
            const total = file[`total${metric}Count`];
            if (covered !== total) failures.push(`${name} ${metric} ${covered}/${total}`);
        }
    }
    return failures;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    const expected = [...globSync(workflowModules), ...sharedModules];
    const stream = run({
        files: globSync(tests),
        concurrency: true,
        coverage: true,
        coverageIncludeGlobs: [workflowModules, ...sharedModules],
        lineCoverage: 100,
        functionCoverage: 100,
        branchCoverage: 100,
    });
    let measured = false;
    let passed = false;
    stream.on('test:coverage', ({ summary }) => {
        const failures = coverageFailures(expected, summary.files);
        for (const failure of failures) console.error(failure);
        for (const file of summary.files) {
            const missing = file.branches.filter((b) => !b.count).map((b) => b.line);
            if (missing.length)
                console.error(`${path.basename(file.path)} ramos sem cobertura nas linhas ${missing.join(', ')}`);
        }
        measured = failures.length === 0;
    });
    stream.on('test:summary', ({ success, file, counts }) => {
        if (!file) passed = success && counts.passed > 0;
    });
    stream.on('end', () => {
        if (!passed || !measured) process.exitCode = 1;
    });
    stream.pipe(new spec()).pipe(process.stdout);
}
