import path from 'node:path';
import type { CliOptions } from '../../domain/config.ts';
import { DEFAULT_PACKAGING } from '../../domain/notebook.ts';
import { validId } from '../../domain/publication.ts';
import { projectRoot } from '../../shared/project-root.ts';

export function parseCliArgs(argv: string[]): CliOptions {
    const opts: CliOptions = {
        configPath: path.join(projectRoot, 'pipeline.config.ts'),
        envPath: path.join(projectRoot, '.env'),
        force: false,
        dryRun: false,
        verbose: false,
        validateOnly: false,
        includeDisabled: false,
        skipGit: false,
        skipCodegraph: false,
        skipRepomix: false,
        skipUpload: false,
        branchOverride: null,
        concurrency: null,
        uploadConcurrency: null,
        onlyGroups: [],
        onlyRepos: [],
        recoverMissingIds: [],
        help: false,
    };

    const splitCsv = (val: string) =>
        String(val || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const next = () => {
            if (i + 1 >= argv.length) throw new Error(`Argumento ausente apos ${arg}`);
            const value = argv[++i];
            if (value === undefined) throw new Error(`Argumento ausente apos ${arg}`);
            return value;
        };

        switch (arg) {
            case '-h':
            case '--help':
                opts.help = true;
                break;
            case '-c':
            case '--config':
                opts.configPath = next();
                break;
            case '-e':
            case '--env':
                opts.envPath = next();
                break;
            case '-g':
            case '--group':
                opts.onlyGroups.push(...splitCsv(next()));
                break;
            case '-r':
            case '--repo':
                opts.onlyRepos.push(...splitCsv(next()));
                break;
            case '-b':
            case '--branch':
                opts.branchOverride = next();
                break;
            case '--concurrency':
                opts.concurrency = Number(next());
                break;
            case '--upload-concurrency':
                opts.uploadConcurrency = Number(next());
                break;
            case '--recover-missing': {
                const ids = splitCsv(next());
                if (!ids.length || !ids.every(validId)) throw new Error('IDs inválidos em --recover-missing.');
                (opts.recoverMissingIds ??= []).push(...ids);
                break;
            }
            case '--force':
                opts.force = true;
                break;
            case '--dry-run':
                opts.dryRun = true;
                break;
            case '--verbose':
                opts.verbose = true;
                break;
            case '--no-pause':
                // The Windows launcher handles this option.
                break;
            case '--validate-only':
                opts.validateOnly = true;
                break;
            case '--include-disabled':
                opts.includeDisabled = true;
                break;
            case '--skip-git':
                opts.skipGit = true;
                break;
            case '--skip-codegraph':
                opts.skipCodegraph = true;
                break;
            case '--skip-repomix':
                opts.skipRepomix = true;
                break;
            case '--publication-target': {
                const target = next();
                if (opts.publicationTarget || (target !== 'baseline' && target !== 'intelligent'))
                    throw new Error('Use --publication-target baseline ou intelligent uma única vez.');
                opts.publicationTarget = target;
                break;
            }
            case '--local-packaging': {
                const policy = next();
                if (opts.localPackaging || policy !== DEFAULT_PACKAGING)
                    throw new Error('Use --local-packaging hybrid uma única vez ou omita a opção.');
                opts.localPackaging = policy;
                break;
            }
            case '--adopt-local':
                opts.adoptLocal = true;
                break;
            case '--skip-upload':
                opts.skipUpload = true;
                break;
            default:
                throw new Error(`Opcao desconhecida: ${arg} (use --help para ver as opcoes)`);
        }
    }

    if ((opts.localPackaging || opts.adoptLocal) && (!opts.skipUpload || opts.publicationTarget))
        throw new Error('--local-packaging e --adopt-local exigem --skip-upload sem --publication-target.');
    if (
        opts.adoptLocal &&
        (opts.localPackaging || opts.dryRun || opts.validateOnly || opts.force || opts.branchOverride)
    )
        throw new Error('--adopt-local é uma operação de registro sem regeneração, simulação ou alteração de branch.');
    if (opts.recoverMissingIds?.length) {
        opts.recoverMissingIds = [...new Set(opts.recoverMissingIds)];
        if (
            (!opts.onlyRepos.length && !opts.onlyGroups.length) ||
            opts.dryRun ||
            opts.skipUpload ||
            opts.validateOnly
        ) {
            throw new Error('--recover-missing exige --repo ou --group e publicação real habilitada.');
        }
    }
    return opts;
}

export function printHelp(): void {
    console.log(`
Uso: node pipeline.ts [opcoes]

Opcoes:
  -c, --config <path>           Caminho do arquivo de configuracao .ts/.js/.json (padrao: ./pipeline.config.ts)
  -e, --env <path>              Caminho do arquivo .env (padrao: ./.env)
  -g, --group <ids>             Executa apenas os grupos informados (aceita virgula ou repeticao)
  -r, --repo <nomes>            Executa apenas os repositorios informados (aceita virgula ou repeticao)
  -b, --branch <branch>         Sobrescreve temporariamente a branch de todos os repos filtrados
      --concurrency <n>         Numero de repositorios processados em paralelo
      --upload-concurrency <n>  Numero maximo global de uploads simultaneos no NotebookLM
      --recover-missing <ids>   Autoriza substituir IDs pendentes ausentes (lista separada por virgula; exige filtro)
      --force                   Forca rebuild/upload mesmo sem novos commits
      --dry-run                 Executa geracao local mas simula remocao e upload no NotebookLM
      --validate-only           Apenas valida .env, pipeline.config.ts, perfis e plano de execucao
      --include-disabled        Inclui grupos/repos marcados com "enabled": false
      --skip-git                Pula clone/fetch/reset (usa o diretorio local como esta)
      --skip-codegraph          Pula build e dump do Codegraph
      --skip-repomix            Pula geracao e split do Repomix
      --publication-target modo Publica os projetos de NOTEBOOK_ID em baseline ou intelligent
      --local-packaging hybrid  Explicita o padrão hybrid com --skip-upload e SQLite ativo
      --adopt-local             Registra com --skip-upload uma geração verificável pelo estado SQLite
      --skip-upload             Gera apenas os arquivos locais sem enviar ao NotebookLM
      --verbose                 Exibe saida completa dos comandos externos no console
  -h, --help                    Exibe esta ajuda
`);
}
