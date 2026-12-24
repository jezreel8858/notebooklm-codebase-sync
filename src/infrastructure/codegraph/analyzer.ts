import fs from 'node:fs';
import path from 'node:path';
import type { Snapshot } from '../../domain/snapshot.ts';
import type { ProcessRunner } from '../runtime/command-runner.ts';
import { writeJsonAtomic } from '../runtime/runtime.ts';

export async function analyzeGraph(
    runCmd: ProcessRunner,
    work: string,
    snapshot: Snapshot,
    profile: Record<string, unknown>,
): Promise<string> {
    const configPath = path.join(work, 'codegraph-profile.json');
    const graphPath = path.join(work, 'graph.db');
    writeJsonAtomic(configPath, profile);
    // Project configs have precedence over --user-config. Keep tracked originals
    // available to Repomix and citations, while running CodeGraph with the task profile.
    const hidden: string[] = [];
    try {
        for (const name of ['.codegraphrc.json', '.codegraphrc', 'codegraph.config.json']) {
            if (snapshot.inventory.get(name)?.reason !== null) continue;
            fs.renameSync(path.join(snapshot.root, name), path.join(work, name));
            hidden.push(name);
        }
        const result = await runCmd(
            'codegraph',
            ['--user-config', configPath, 'build', snapshot.root, '--db', graphPath],
            {
                cwd: snapshot.root,
                quiet: true,
                env: { CODEGRAPH_REGISTRY_PATH: path.join(work, 'codegraph-registry.json') },
            },
        );
        if (result.code || !fs.existsSync(graphPath)) throw new Error(`Falha ao gerar graph.db (exit ${result.code}).`);
    } finally {
        for (const name of hidden) fs.renameSync(path.join(work, name), path.join(snapshot.root, name));
    }
    return graphPath;
}
