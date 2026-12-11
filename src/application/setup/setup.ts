import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from 'node:child_process';
import { parseArgs } from 'node:util';
import { loadPipelineConfig } from '../../infrastructure/config/config.ts';
import { loadEnvFile } from '../../infrastructure/config/environment.ts';
import {
    commandEnvironment,
    commandInvocation,
    projectToolsDir,
    resolveExecutable,
    resolvePipelineExecutable,
} from '../../infrastructure/runtime/runtime.ts';
import { createDiagnosticSanitizer, formatProcessFailure } from '../../infrastructure/runtime/process-diagnostics.ts';
import type { ToolName } from '../../domain/config.ts';
import { projectRoot } from '../../shared/project-root.ts';
import { errorMessage, hasErrorCode, isRecord } from '../../shared/validation.ts';
import {
    ensureWritableDirectory,
    prepareNlmStorage,
    resolveNlmStorage,
} from '../../infrastructure/runtime/nlm-storage.ts';

const root = projectRoot;
type InstallableTool = Exclude<ToolName, 'git'>;
type Capability = [command: string[], ...markers: string[]];
type ToolCheck =
    | { executable: string; version: string; issue?: never }
    | { issue: string; executable?: never; version?: never };
interface ProbeOptions {
    timeoutMs: number | undefined;
    sanitize: (text: string) => string;
}

function parseProbeTimeout(value: string | undefined): number | undefined {
    if (value === undefined) return undefined;
    const timeout = Number(value);
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(timeout) || timeout > 600_000) {
        throw new Error('--probe-timeout-ms deve ser um inteiro entre 1 e 600000 milissegundos.');
    }
    return timeout;
}

function minimumNodeVersion(): string {
    const metadata: unknown = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    if (!isRecord(metadata) || !isRecord(metadata.engines) || typeof metadata.engines.node !== 'string') {
        throw new Error('package.json não informa a versão mínima do Node.js.');
    }
    return metadata.engines.node;
}

const templates = {
    '.env': '.env.example',
    'pipeline.config.ts': 'pipeline.config.example.ts',
};
const installPackages: Record<InstallableTool, string> = {
    codegraph: '@optave/codegraph@3.17.0',
    repomix: 'repomix@1.19.0',
    nlm: 'notebooklm-mcp-cli==0.16.9',
};
const capabilities: Partial<Record<ToolName, Capability[]>> = {
    codegraph: [
        [['build'], '--db', 'graph.db'],
        [[], '--user-config'],
    ],
    nlm: [
        [['source', 'list'], '--json'],
        [['source', 'add'], '--file', '--json'],
        [['source', 'get'], '--json'],
        [['source', 'rename'], '--notebook'],
        [['source', 'delete'], '--confirm'],
    ],
};

function run(
    executable: string,
    args: readonly string[],
    options: Omit<SpawnSyncOptionsWithStringEncoding, 'encoding'>,
): SpawnSyncReturns<string> {
    const invocation = commandInvocation(executable, args);
    return spawnSync(invocation.executable, invocation.args, {
        cwd: root,
        encoding: 'utf8',
        ...invocation.options,
        ...options,
    });
}

function probe(tool: ToolName, executable: string, args: readonly string[], options: ProbeOptions): string {
    const timeoutMs = options.timeoutMs ?? (tool === 'nlm' ? 60_000 : 20_000);
    const command = [tool, ...args].join(' ');
    let result: SpawnSyncReturns<string>;
    try {
        result = run(executable, args, {
            env: { ...commandEnvironment(tool), NO_COLOR: '1', NO_UPDATE_NOTIFIER: '1', COLUMNS: '120' },
            timeout: timeoutMs,
        });
    } catch (error) {
        throw new Error(formatProcessFailure(command, { error }, { sanitize: options.sanitize }), { cause: error });
    }
    if (result.error || result.status !== 0) {
        const message = formatProcessFailure(command, result, {
            timeoutMs,
            sanitize: options.sanitize,
            includeStdout: args.includes('--help') || args.includes('--version'),
        });
        const hint = hasErrorCode(result.error, 'ETIMEDOUT')
            ? '\nPara ampliar o diagnóstico, execute npm run doctor -- --probe-timeout-ms 120000.'
            : '';
        throw new Error(message + hint);
    }
    return (result.stdout + result.stderr).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
}

function checkTool(tool: ToolName, bin: string, baseDir: string, options: ProbeOptions): ToolCheck {
    const executable = resolvePipelineExecutable(tool, bin, baseDir);
    if (!executable) return { issue: `comando "${bin}" não encontrado` };

    try {
        const version = probe(tool, executable, ['--version'], options).trim().split(/\r?\n/)[0] ?? '';
        for (const [command, ...markers] of capabilities[tool] ?? []) {
            const help = probe(tool, executable, [...command, '--help'], options);
            const helpOptions: string[] = help.match(/--[\w-]+/g) ?? [];
            const supported = markers.every((marker) =>
                marker.startsWith('--') ? helpOptions.includes(marker) : help.includes(marker),
            );
            if (!supported) {
                throw new Error(`interface incompatível em "${[tool, ...command, '--help'].join(' ')}"`);
            }
        }
        return { executable, version };
    } catch (err) {
        return { issue: `falha em "${executable}" (${errorMessage(err)})` };
    }
}

function prepareInstallerDirectory(directory: string): void {
    try {
        ensureWritableDirectory(directory);
    } catch (error) {
        throw new Error(
            `Diretório do instalador indisponível para escrita: "${directory}" (${errorMessage(error)}). ` +
                'Use uma cópia do projeto em um diretório permitido e gravável.',
            { cause: error },
        );
    }
}

function installTool(tool: InstallableTool, installerEnv: NodeJS.ProcessEnv): void {
    const manager = tool === 'nlm' ? 'uv' : 'npm';
    const executable = resolveExecutable(manager, root);
    if (!executable) {
        const url = tool === 'nlm' ? 'https://docs.astral.sh/uv/getting-started/installation/' : 'https://nodejs.org/';
        throw new Error(`Instale ${manager} e deixe o comando no PATH. ${url}`);
    }

    const packageSpec = installPackages[tool];
    let args: string[];
    const env = { ...installerEnv };
    const tmpDir = path.join(projectToolsDir, 'tmp');
    const overrides: NodeJS.ProcessEnv = { TEMP: tmpDir, TMP: tmpDir, TMPDIR: tmpDir };
    if (tool === 'nlm') {
        overrides.UV_TOOL_DIR = path.join(projectToolsDir, 'uv');
        overrides.UV_TOOL_BIN_DIR = path.join(projectToolsDir, 'bin');
        overrides.UV_CACHE_DIR = path.join(projectToolsDir, 'cache', 'uv');
        overrides.UV_PYTHON_INSTALL_DIR = path.join(projectToolsDir, 'python');
        args = ['tool', 'install', '--reinstall', packageSpec];
    } else {
        const prefix = path.join(projectToolsDir, tool);
        prepareInstallerDirectory(prefix);
        overrides.npm_config_cache = path.join(projectToolsDir, 'cache', 'npm');
        args = [
            'install',
            '--prefix',
            prefix,
            '--no-save',
            '--no-package-lock',
            '--no-audit',
            '--no-fund',
            packageSpec,
        ];
    }
    for (const directory of new Set(Object.values(overrides))) {
        if (directory) prepareInstallerDirectory(directory);
    }
    // Eliminate inherited case variants before Node constructs a Windows environment.
    const managed = new Set(Object.keys(overrides).map((key) => key.toUpperCase()));
    for (const key of Object.keys(env)) {
        if (managed.has(key.toUpperCase())) delete env[key];
    }
    Object.assign(env, overrides);

    console.log(`[INSTALAÇÃO] ${packageSpec}`);
    const result = run(executable, args, { env, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${manager} terminou com código ${result.status ?? result.signal}`);
}

function printHelp(): void {
    console.log(`npm run setup [-- --local-only | --login] [--probe-timeout-ms <ms>]
npm run doctor [-- --local-only] [--probe-timeout-ms <ms>]

setup        Cria os arquivos locais e instala as ferramentas que faltam.
doctor       Verifica as ferramentas habilitadas e a interface dos comandos.
--local-only Ignora o NotebookLM para preparar uma execução local.
--login      Abre o login do Google após o setup.
--probe-timeout-ms <ms> Limite de cada verificação, de 1 a 600000 ms.
             Padrão: 60000 ms para nlm e 20000 ms para as demais ferramentas.
--help       Exibe esta ajuda.`);
}

export async function runSetup(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
    const [mode, ...args] = argv;
    const { values } = parseArgs({
        args,
        options: {
            'local-only': { type: 'boolean' },
            login: { type: 'boolean' },
            'probe-timeout-ms': { type: 'string' },
            help: { type: 'boolean', short: 'h' },
        },
    });
    if (values.help) return printHelp();
    if (mode !== 'install' && mode !== 'doctor') throw new Error('Use npm run setup ou npm run doctor.');
    const probeTimeoutMs = parseProbeTimeout(values['probe-timeout-ms']);
    const installing = mode === 'install';
    if (values.login && (!installing || values['local-only'])) {
        throw new Error('--login requer npm run setup com o NotebookLM habilitado.');
    }

    const installed = process.versions.node.split('.').map(Number);
    const nodeRequirement = minimumNodeVersion();
    const minimum = nodeRequirement.slice(2).split('.').map(Number);
    const differentPart = minimum.findIndex((part, index) => installed[index] !== part);
    if (differentPart >= 0 && (installed[differentPart] ?? 0) < (minimum[differentPart] ?? 0)) {
        throw new Error(`Node.js ${nodeRequirement} é necessário. Instale em https://nodejs.org/.`);
    }
    console.log(`[OK] Node.js ${process.versions.node}`);

    // Package managers use the caller's environment, before loading project credentials.
    const installerEnv = { ...process.env };
    if (installing) {
        for (const [name, template] of Object.entries(templates)) {
            try {
                fs.copyFileSync(path.join(root, template), path.join(root, name), fs.constants.COPYFILE_EXCL);
                console.log(`[CRIADO] ${name}`);
            } catch (err) {
                if (!hasErrorCode(err, 'EEXIST')) throw err;
                console.log(`[EXISTENTE] ${name}`);
            }
        }
    }

    const configPath = path.join(root, 'pipeline.config.ts');
    if (!fs.existsSync(configPath)) throw new Error('Execute npm run setup para criar pipeline.config.ts.');
    const envResult = loadEnvFile(path.join(root, '.env'));
    const sanitize = createDiagnosticSanitizer(envResult.secrets);
    const probeOptions: ProbeOptions = { timeoutMs: probeTimeoutMs, sanitize };
    const { config, tasks } = await loadPipelineConfig(configPath, {
        dryRun: true,
        skipUpload: values['local-only'] ?? false,
    });
    if (tasks.length === 0) throw new Error('Configure ao menos um repositório habilitado em pipeline.config.ts.');
    const required = {
        git: true,
        codegraph: tasks.some((task) => task.enableCodegraph),
        repomix: tasks.some((task) => task.enableRepomix),
        nlm: tasks.some((task) => task.enableUpload),
    };
    if (values.login && !required.nlm) throw new Error('Habilite o upload na configuração para usar --login.');
    if (required.nlm) {
        // Storage is a preflight concern, not a reason to reinstall the executable.
        const storage = resolveNlmStorage({ projectRoot: root });
        prepareNlmStorage(storage);
        for (const warning of storage.warnings) console.error(sanitize(`[AVISO] ${warning}`));
        console.error(sanitize(`[NLM] Diretório de dados: ${storage.dataDir}`));
    }

    let nlm: string | undefined;
    for (const tool of ['git', 'codegraph', 'repomix', 'nlm'] as const) {
        const needed = required[tool];
        if (!needed) continue;
        const bin = config.runtime.binaries[tool];
        let result = checkTool(tool, bin, config.baseDir, probeOptions);
        if (result.issue && installing && bin === tool && tool !== 'git') {
            try {
                installTool(tool, installerEnv);
                result = checkTool(tool, bin, config.baseDir, probeOptions);
            } catch (err) {
                result = { issue: errorMessage(err) };
            }
        }
        if (result.issue) {
            const hint =
                tool === 'git'
                    ? ' Instale ou configure o Git. https://git-scm.com/downloads'
                    : installing
                      ? ` Confira runtime.binaries.${tool} e o README.md.`
                      : ' Execute npm run setup ou confira o binário configurado.';
            const diagnosticHint = tool === 'nlm' ? ' Diagnóstico manual: npm run nlm -- --version.' : '';
            console.error(sanitize(`[ERRO] ${tool} — ${result.issue}.${hint}${diagnosticHint}`));
            process.exitCode = 1;
            continue;
        }
        if (tool === 'nlm') nlm = result.executable;
        console.log(sanitize(`[OK] ${tool} — ${result.version} (${result.executable})`));
    }
    if (process.exitCode) return;

    if (values.login) {
        if (!nlm) throw new Error('Executável nlm indisponível para login.');
        const result = run(nlm, ['login'], { env: commandEnvironment('nlm'), stdio: 'inherit' });
        if (result.error || result.status !== 0) {
            throw new Error(formatProcessFailure('nlm login', result, { sanitize }));
        }
    } else if (installing && nlm) {
        console.log('Para autenticar sua conta Google, execute npm run nlm -- login.');
    }
    if (installing) console.log('Revise .env e pipeline.config.ts. Depois, execute npm run validate.');
}
