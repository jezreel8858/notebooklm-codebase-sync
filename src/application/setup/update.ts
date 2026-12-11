import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadPipelineConfig } from '../../infrastructure/config/config.ts';
import { loadEnvFile } from '../../infrastructure/config/environment.ts';
import { createDiagnosticSanitizer } from '../../infrastructure/runtime/process-diagnostics.ts';
import { projectRoot } from '../../shared/project-root.ts';
import { errorMessage } from '../../shared/validation.ts';
import { checkCapabilities, probe } from './tool-probe.ts';
import { updateManagedNlm, validateNlmVersion } from './update-managed-nlm.ts';

function timeout(value: string | undefined, flag: string, fallback: number, maximum: number): number {
    if (value === undefined) return fallback;
    const parsed = Number(value);
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(parsed) || parsed > maximum)
        throw new Error(`${flag} deve ser um inteiro entre 1 e ${maximum} milissegundos.`);
    return parsed;
}

function printHelp(): void {
    console.log(`npm run update [-- --version <versão>]
               [--probe-timeout-ms <ms>] [--install-timeout-ms <ms>]

Atualiza a instalação gerenciada de notebooklm-mcp-cli, que fornece
os executáveis nlm e notebooklm-mcp. Sem --version, busca a versão estável
mais recente. A nova instalação só é ativada após validar os dois comandos.

--version <versão>       Instala uma versão estável específica do pacote.
--probe-timeout-ms <ms>  Limite de cada verificação: 1 a 600000 ms; padrão 60000.
--install-timeout-ms <ms> Limite da instalação: 1 a 3600000 ms; padrão 900000.
--help                  Exibe esta ajuda.

Use NLM_BIN=nlm e runtime.binaries.nlm="nlm" para a instalação gerenciada.
O comando preserva configurações, autenticação e estado de publicação.
Não realiza login nem acessa notebooks.`);
}

/** Upgrade the managed CLI/server together without rewriting local configuration or account data. */
export async function runUpdate(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
    const { values } = parseArgs({
        args: argv,
        options: {
            version: { type: 'string' },
            'probe-timeout-ms': { type: 'string' },
            'install-timeout-ms': { type: 'string' },
            help: { type: 'boolean', short: 'h' },
        },
    });
    if (values.help) return printHelp();
    const version = values.version === undefined ? undefined : validateNlmVersion(values.version);
    const probeTimeoutMs = timeout(values['probe-timeout-ms'], '--probe-timeout-ms', 60_000, 600_000);
    const installTimeoutMs = timeout(values['install-timeout-ms'], '--install-timeout-ms', 900_000, 3_600_000);

    // Registry/proxy settings come from the caller; project credentials are not installer inputs.
    const installerEnv = { ...process.env };
    const envResult = loadEnvFile(path.join(projectRoot, '.env'));
    const sanitize = createDiagnosticSanitizer(envResult.secrets);
    const rejectCustomBinary = (setting: string) => {
        throw new Error(
            `${setting} seleciona um executável personalizado. npm run update gerencia somente as ferramentas ` +
                'locais deste projeto. Configure NLM_BIN=nlm e runtime.binaries.nlm="nlm" para usar essa instalação; ' +
                'nenhum executável externo foi alterado.',
        );
    };
    if (process.env.NLM_BIN && process.env.NLM_BIN !== 'nlm') rejectCustomBinary('NLM_BIN');
    const configPath = path.join(projectRoot, 'pipeline.config.ts');
    if (fs.existsSync(configPath)) {
        const { config } = await loadPipelineConfig(configPath, { dryRun: true, skipUpload: true });
        if (config.runtime.binaries.nlm !== 'nlm') rejectCustomBinary('runtime.binaries.nlm');
    }

    const result = await updateManagedNlm({
        ...(version === undefined ? {} : { version }),
        installerEnv,
        installTimeoutMs,
        sanitize,
        log: (message) => console.log(sanitize(message)),
        verify(candidate, probeEnv) {
            const options = { timeoutMs: probeTimeoutMs, sanitize, env: probeEnv };
            const output = probe('nlm', candidate.nlmExecutable, ['--version'], options);
            const detected = output.match(/(?:^|\r?\n)\s*nlm version ([^\s]+)\s*(?:\r?\n|$)/i)?.[1];
            if (!detected) throw new Error('A CLI candidata não informou uma versão NLM reconhecível.');
            const installedVersion = validateNlmVersion(detected);
            checkCapabilities('nlm', candidate.nlmExecutable, options);
            try {
                const help = probe('nlm', candidate.mcpExecutable, ['--help'], options);
                const helpOptions: string[] = help.match(/--[\w-]+/g) ?? [];
                if (!helpOptions.includes('--transport') || !/\bstdio\b/i.test(help))
                    throw new Error('Interface incompatível: a ajuda não apresenta --transport e stdio.');
            } catch (error) {
                throw new Error(`Validação de notebooklm-mcp falhou: ${errorMessage(error)}`, { cause: error });
            }
            return installedVersion;
        },
    });
    console.log(
        sanitize(
            result.changed
                ? `[OK] notebooklm-mcp-cli ${result.version} ativado para este projeto.`
                : `[OK] notebooklm-mcp-cli ${result.version} já está atualizado; instalação ativa preservada.`,
        ),
    );
    if (result.changed && result.previousVersion)
        console.log(sanitize(`[ANTERIOR] ${result.previousVersion} preservada no disco.`));
    console.log(sanitize(`[NLM] ${result.nlmExecutable}`));
    console.log(sanitize(`[MCP] ${result.mcpExecutable}`));
}
