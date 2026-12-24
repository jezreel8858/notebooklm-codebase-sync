import fs from 'node:fs';
import path from 'node:path';
import { constants } from 'node:os';
import { spawn } from 'node:child_process';
import { loadPipelineConfig } from '../../infrastructure/config/config.ts';
import { loadEnvFile } from '../../infrastructure/config/environment.ts';
import {
    commandEnvironment,
    commandInvocation,
    resolvePipelineExecutable,
} from '../../infrastructure/runtime/runtime.ts';
import { createDiagnosticSanitizer, formatProcessFailure } from '../../infrastructure/runtime/process-diagnostics.ts';
import { projectRoot } from '../../shared/project-root.ts';
import { prepareNlmStorage, resolveNlmStorage } from '../../infrastructure/runtime/nlm-storage.ts';

/** Both callers load the operator environment first. Never fall back from a configured binary. */
export async function resolveProjectNlmExecutable(): Promise<string> {
    const configPath = path.join(projectRoot, 'pipeline.config.ts');
    let baseDir = projectRoot;
    let bin = process.env.NLM_BIN || 'nlm';
    if (fs.existsSync(configPath)) {
        const { config } = await loadPipelineConfig(configPath, { dryRun: true, skipUpload: true });
        baseDir = config.baseDir;
        bin = config.runtime.binaries.nlm;
    }
    const executable = resolvePipelineExecutable('nlm', bin, baseDir);
    if (!executable) {
        throw new Error(
            'Executável nlm não encontrado. Execute npm run setup ou configure NLM_BIN / runtime.binaries.nlm.',
        );
    }
    return executable;
}

/** Stable entrypoint for the publication CLI and its portable auth profile. */
export async function runNlmCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
    const envResult = loadEnvFile(path.join(projectRoot, '.env'));
    const sanitize = createDiagnosticSanitizer(envResult.secrets);
    const executable = await resolveProjectNlmExecutable();
    const storage = resolveNlmStorage({ projectRoot });
    prepareNlmStorage(storage);
    for (const warning of storage.warnings) console.error(sanitize(`[AVISO] ${warning}`));
    console.error(sanitize(`[NLM] Diretório de dados: ${storage.dataDir}`));
    const invocation = commandInvocation(executable, argv);
    return new Promise<number>((resolve) => {
        const child = spawn(invocation.executable, invocation.args, {
            ...invocation.options,
            cwd: process.cwd(),
            env: commandEnvironment('nlm'),
            shell: false,
            stdio: 'inherit',
        });
        let settled = false;
        let interrupted: NodeJS.Signals | undefined;
        const interrupt = (signal: NodeJS.Signals): void => {
            interrupted = signal;
            child.kill(signal);
        };
        const onSigint = (): void => interrupt('SIGINT');
        const onSigterm = (): void => interrupt('SIGTERM');
        const finish = (code: number): void => {
            if (settled) return;
            settled = true;
            process.removeListener('SIGINT', onSigint);
            process.removeListener('SIGTERM', onSigterm);
            resolve(code);
        };
        process.on('SIGINT', onSigint);
        process.on('SIGTERM', onSigterm);
        child.once('error', (error) => {
            console.error(sanitize(`[ERRO] ${formatProcessFailure('nlm', { error }, { sanitize })}`));
            finish(1);
        });
        child.once('close', (code, signal) => {
            const finalSignal = signal ?? interrupted;
            finish(code ?? (finalSignal ? 128 + (constants.signals[finalSignal] ?? 1) : 1));
        });
    });
}
