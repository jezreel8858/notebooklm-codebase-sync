import { main } from './src/bootstrap.ts';
import { maskSecrets } from './src/infrastructure/config/environment.ts';
import { errorMessage } from './src/shared/validation.ts';

void main().catch((error: unknown) => {
    console.error(`[ERRO] ${maskSecrets(errorMessage(error), [process.env.GIT_TOKEN])}`);
    process.exitCode = 1;
});
