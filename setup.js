'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const { engines } = require('./package.json');
const { loadPipelineConfig } = require('./src/_lib_config');
const { loadEnvFile, maskSecrets } = require('./src/_lib_env');
const {
    commandEnvironment, commandInvocation, projectToolsDir, resolveExecutable, resolvePipelineExecutable,
} = require('./src/_lib_runtime');

const root = __dirname;
const templates = {
    '.env': '.env.example',
    'pipeline.config.ts': 'pipeline.config.example.ts',
};
const installPackages = {
    codegraph: '@optave/codegraph@3.17.0',
    repomix: 'repomix@1.19.0',
    nlm: 'notebooklm-mcp-cli==0.16.9',
};
const capabilities = {
    codegraph: [[['build'], '--db', 'graph.db'], [[], '--user-config']],
    nlm: [
        [['source', 'list'], '--json'],
        [['source', 'add'], '--file', '--json'],
        [['source', 'get'], '--json'],
        [['source', 'rename'], '--notebook'],
        [['source', 'delete'], '--confirm'],
    ],
};

function run(executable, args, options) {
    const invocation = commandInvocation(executable, args);
    return spawnSync(invocation.executable, invocation.args, {
        cwd: root, encoding: 'utf8', ...invocation.options, ...options,
    });
}

function probe(tool, executable, args) {
    const result = run(executable, args, {
        env: { ...commandEnvironment(tool), NO_COLOR: '1', NO_UPDATE_NOTIFIER: '1', COLUMNS: '120' },
        timeout: 20_000,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`exit ${result.status ?? result.signal}`);
    return (result.stdout + result.stderr).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
}

function checkTool(tool, bin, baseDir) {
    const executable = resolvePipelineExecutable(tool, bin, baseDir);
    if (!executable) return { issue: `comando "${bin}" não encontrado` };

    try {
        const version = probe(tool, executable, ['--version']).trim().split(/\r?\n/)[0];
        for (const [command, ...markers] of capabilities[tool] ?? []) {
            const help = probe(tool, executable, [...command, '--help']);
            const options = help.match(/--[\w-]+/g) ?? [];
            const supported = markers.every((marker) =>
                marker.startsWith('--') ? options.includes(marker) : help.includes(marker));
            if (!supported) throw new Error(`interface incompatível em "${tool} ${command.join(' ')}"`);
        }
        return { executable, version };
    } catch (err) {
        return { issue: `falha em "${executable}" (${err.message})` };
    }
}

function installTool(tool, installerEnv) {
    const manager = tool === 'nlm' ? 'uv' : 'npm';
    const executable = resolveExecutable(manager, root);
    if (!executable) {
        const url = tool === 'nlm'
            ? 'https://docs.astral.sh/uv/getting-started/installation/'
            : 'https://nodejs.org/';
        throw new Error(`Instale ${manager} e deixe o comando no PATH. ${url}`);
    }

    const packageSpec = installPackages[tool];
    let args;
    const env = { ...installerEnv };
    if (tool === 'nlm') {
        env.UV_TOOL_DIR = path.join(projectToolsDir, 'uv');
        env.UV_TOOL_BIN_DIR = path.join(projectToolsDir, 'bin');
        args = ['tool', 'install', '--reinstall', packageSpec];
    } else {
        const prefix = path.join(projectToolsDir, tool);
        fs.mkdirSync(prefix, { recursive: true });
        args = ['install', '--prefix', prefix, '--no-save', '--no-package-lock', '--no-audit', '--no-fund', packageSpec];
    }

    console.log(`[INSTALAÇÃO] ${packageSpec}`);
    const result = run(executable, args, { env, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${manager} terminou com código ${result.status ?? result.signal}`);
}

function printHelp() {
    console.log(`npm run setup [-- --local-only | --login]
npm run doctor [-- --local-only]

setup        Cria os arquivos locais e instala as ferramentas que faltam.
doctor       Verifica as ferramentas habilitadas e a interface dos comandos.
--local-only Ignora o NotebookLM para preparar uma execução local.
--login      Abre o login do Google após o setup.
--help       Exibe esta ajuda.`);
}

async function main() {
    const [mode, ...args] = process.argv.slice(2);
    const { values } = parseArgs({
        args,
        options: {
            'local-only': { type: 'boolean' },
            login: { type: 'boolean' },
            help: { type: 'boolean', short: 'h' },
        },
    });
    if (values.help) return printHelp();
    if (mode !== 'install' && mode !== 'doctor') throw new Error('Use npm run setup ou npm run doctor.');
    const installing = mode === 'install';
    if (values.login && (!installing || values['local-only'])) {
        throw new Error('--login requer npm run setup com o NotebookLM habilitado.');
    }

    const installed = process.versions.node.split('.').map(Number);
    const minimum = engines.node.slice(2).split('.').map(Number);
    const differentPart = minimum.findIndex((part, index) => installed[index] !== part);
    if (differentPart >= 0 && installed[differentPart] < minimum[differentPart]) {
        throw new Error(`Node.js ${engines.node} é necessário. Instale em https://nodejs.org/.`);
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
                if (err.code !== 'EEXIST') throw err;
                console.log(`[EXISTENTE] ${name}`);
            }
        }
    }

    const configPath = path.join(root, 'pipeline.config.ts');
    if (!fs.existsSync(configPath)) throw new Error('Execute npm run setup para criar pipeline.config.ts.');
    loadEnvFile(path.join(root, '.env'));
    const { config, tasks } = await loadPipelineConfig(configPath, {
        dryRun: true,
        skipUpload: values['local-only'],
    });
    if (tasks.length === 0) throw new Error('Configure ao menos um repositório habilitado em pipeline.config.ts.');
    const required = {
        git: true,
        codegraph: tasks.some((task) => task.enableCodegraph),
        repomix: tasks.some((task) => task.enableRepomix),
        nlm: tasks.some((task) => task.enableUpload),
    };
    if (values.login && !required.nlm) throw new Error('Habilite o upload na configuração para usar --login.');

    let nlm;
    for (const [tool, needed] of Object.entries(required)) {
        if (!needed) continue;
        const bin = config.runtime.binaries[tool];
        let result = checkTool(tool, bin, config.baseDir);
        if (result.issue && installing && bin === tool && installPackages[tool]) {
            try {
                installTool(tool, installerEnv);
                result = checkTool(tool, bin, config.baseDir);
            } catch (err) {
                result.issue = err.message;
            }
        }
        if (result.issue) {
            const hint = tool === 'git'
                ? ' Instale ou configure o Git. https://git-scm.com/downloads'
                : installing
                    ? ` Confira runtime.binaries.${tool} e o README.md.`
                    : ' Execute npm run setup ou confira o binário configurado.';
            console.error(maskSecrets(`[ERRO] ${tool} — ${result.issue}.${hint}`));
            process.exitCode = 1;
            continue;
        }
        if (tool === 'nlm') nlm = result.executable;
        console.log(maskSecrets(`[OK] ${tool} — ${result.version} (${result.executable})`));
    }
    if (process.exitCode) return;

    if (values.login) {
        const result = run(nlm, ['login'], { env: commandEnvironment('nlm'), stdio: 'inherit' });
        if (result.error) throw result.error;
        if (result.status !== 0) throw new Error(`nlm login terminou com código ${result.status ?? result.signal}.`);
    } else if (installing && nlm) {
        console.log('Para autenticar sua conta Google, execute npm run setup -- --login.');
    }
    if (installing) console.log('Revise .env e pipeline.config.ts. Depois, execute npm run validate.');
}

main().catch((err) => {
    console.error(maskSecrets(`[ERRO] ${err.message}`));
    process.exitCode = 1;
});
