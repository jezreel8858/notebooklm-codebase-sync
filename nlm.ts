import { runNlmCli } from './src/application/setup/nlm.ts';
import { createDiagnosticSanitizer } from './src/infrastructure/runtime/process-diagnostics.ts';
import { errorMessage } from './src/shared/validation.ts';

try {
    process.exitCode = await runNlmCli();
} catch (error: unknown) {
    console.error(createDiagnosticSanitizer()(`[ERRO] ${errorMessage(error)}`));
    process.exitCode = 1;
}
