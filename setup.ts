import { runSetup } from './src/application/setup/setup.ts';
import { maskSecrets } from './src/infrastructure/config/environment.ts';
import { errorMessage } from './src/shared/validation.ts';

await runSetup().catch((error: unknown) => {
    console.error(maskSecrets(`[ERRO] ${errorMessage(error)}`));
    process.exitCode = 1;
});
