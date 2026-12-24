import { main } from './src/bootstrap.ts';
import { maskSecrets } from './src/infrastructure/config/environment.ts';
import { errorMessage } from './src/shared/validation.ts';
import { writeTerminalLine } from './src/presentation/cli/logging.ts';

void main().catch((error: unknown) => {
    writeTerminalLine(`[ERRO] ${maskSecrets(errorMessage(error), [process.env.GIT_TOKEN])}`, 'ERRO');
    process.exitCode = 1;
});
