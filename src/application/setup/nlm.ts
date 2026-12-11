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

/** Stable entrypoints for the managed package, with a shared portable auth profile. */
export async function runNlmCli(
    argv: readonly string[] = process.argv.slice(2),
    tool: 'nlm' | 'notebooklm-mcp' = 'nlm',
): Promise<number> {
    const envResult = loadEnvFile(path.join(projectRoot, '.env'));
    const sanitize = createDiagnosticSanitizer(envResult.secrets);
    const configPath = path.join(projectRoot, 'pipeline.config.ts');
    let baseDir = projectRoot;
    let bin = tool === 'nlm' ? process.env.NLM_BIN || 'nlm' : tool;
    if (tool === 'nlm' && fs.existsSync(configPath)) {
        const { config } = await loadPipelineConfig(configPath, { dryRun: true, skipUpload: true });
        baseDir = config.baseDir;
        bin = config.runtime.binaries.nlm;
    }
    const executable = resolvePipelineExecutable(tool, bin, baseDir);
    if (!executable) {
        throw new Error(
            tool === 'nlm'
                ? 'Executável nlm não encontrado. Execute npm run setup ou configure NLM_BIN / runtime.binaries.nlm.'
                : 'Executável notebooklm-mcp não encontrado. Execute npm run update para instalar o pacote gerenciado.',
        );
    }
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
            console.error(sanitize(`[ERRO] ${formatProcessFailure(tool, { error }, { sanitize })}`));
            finish(1);
        });
        child.once('close', (code, signal) => {
            const finalSignal = signal ?? interrupted;
            finish(code ?? (finalSignal ? 128 + (constants.signals[finalSignal] ?? 1) : 1));
        });
    });
}
