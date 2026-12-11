import { runUpdate } from './src/application/setup/update.ts';
import { createDiagnosticSanitizer } from './src/infrastructure/runtime/process-diagnostics.ts';
import { errorMessage } from './src/shared/validation.ts';

await runUpdate().catch((error: unknown) => {
    console.error(createDiagnosticSanitizer()(`[ERRO] ${errorMessage(error)}`));
    process.exitCode = 1;
});
