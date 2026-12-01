# NotebookLM Codebase RAG Pipeline

Pipeline multiplataforma em Node.js para sincronizar repositórios Git, extrair grafos de dependências com Codegraph, empacotar código-fonte com Repomix e publicar os artefatos de forma incremental no Gemini NotebookLM.

---

## Sumário

- [Visão Geral e Arquitetura](#visão-geral-e-arquitetura)
- [Principais Recursos](#principais-recursos)
- [Pré-requisitos](#pré-requisitos)
- [Estrutura do Projeto](#estrutura-do-projeto)
- [Instalação e Configuração Inicial](#instalação-e-configuração-inicial)
- [Integração com o NotebookLM](#integração-com-o-notebooklm)
- [Referência de Variáveis (`.env`)](#referência-de-variáveis-env)
- [Configuração Tipada (`pipeline.config.ts`)](#configuração-tipada-pipelineconfigts)
- [Uso e Opções de Linha de Comando (CLI)](#uso-e-opções-de-linha-de-comando-cli)
- [Execução no Windows e Agendamento](#execução-no-windows-e-agendamento)
- [Artefatos Gerados e Convenção de Nomes](#artefatos-gerados-e-convenção-de-nomes)
- [Boas Práticas](#boas-práticas)
- [Troubleshooting](#troubleshooting)

---

## Visão Geral e Arquitetura

A pipeline executa **6 etapas** por repositório habilitado. Os repositórios são processados em paralelo, com uma publicação por vez em cada `notebookId` e um limite global de uploads simultâneos.

```text
┌───────────────────┐     ┌────────────────────┐     ┌────────────────────┐
│  .env + Config TS │────▶│  1. Git Sync       │────▶│  2. Perfis & Clean │
│  (Tipagem Forte e │     │  (Clone/Fetch e    │     │  (.codegraphrc e   │
│   Validação)      │     │   Check de Commit) │     │   repomix.config)  │
└───────────────────┘     └────────────────────┘     └─────────┬──────────┘
                                                               │
┌───────────────────┐     ┌────────────────────┐     ┌─────────▼──────────┐
│  6. NotebookLM    │◀────│  5. Repomix +      │◀────│  3-4. Codegraph +  │
│  (Validar, enviar │     │     Split Markdown │     │       Dump SQLite  │
│   e limpar)       │     │     (Bytes/Words)  │     │       (graph.db)   │
│   Upload)         │     └────────────────────┘     └────────────────────┘
└───────────────────┘
```

1. **Git Sync**. Clona ou atualiza a branch configurada após conferir o `origin` de clones existentes. O commit e a configuração efetiva determinam se a publicação anterior pode ser reutilizada.
2. **Perfis e Limpeza**: Aplica as regras de inclusão/exclusão do perfil técnico (`springboot`, `angular`, `ejb` ou customizado) e remove artefatos antigos.
3. **Codegraph Build**: Gera o índice estrutural do código (`.codegraph/graph.db`).
4. **DB Dump**: Exporta as tabelas do `graph.db` em arquivos `.txt` compactos e paginados.
5. **Repomix + Split**: Gera o dump Markdown do repositório e divide em partes menores caso ultrapasse o limite seguro de bytes ou palavras, preservando blocos de código (` ``` `).
6. **Publicação**. Valida o lote inteiro, envia as partes em paralelo até o teto de `uploadConcurrency` e confirma as novas fontes antes de excluir as anteriores por ID. Pendências de upload ou limpeza ficam no estado para a próxima execução.

---

## Principais Recursos

- **Orquestração em Node.js nativo**. A pipeline usa módulos nativos, incluindo `node:sqlite`, e invoca os executáveis externos listados nos pré-requisitos.
- **Configuração fortemente tipada (`pipeline.config.ts`)**: Implementa `PipelineConfig<TProfile>` com autocomplete na IDE e validação de tipos em tempo de edição, mantendo o arquivo local ignorado pelo Git.
- **Agrupamento flexível de repositórios**: Organize repositórios por squad, domínio ou stack, compartilhando `branch`, `baseUrl`, `notebookId` e `profile`, com suporte a *override* individual.
- **Suporte multi-branch sem colisão**: Permite indexar o mesmo repositório em branches diferentes simultaneamente (ex.: `develop` e `release/2.1`), isolando diretórios locais e nomes de fontes no NotebookLM.
- **Configuração orientada a `.env`**: Interpolação nativa de `${VAR}` e `${VAR:-padrao}` (além de acesso direto a `process.env`), com mascaramento automático de tokens e senhas nos logs.
- **Proteção contra rejeição no NotebookLM**: Garante que nenhum arquivo ultrapasse os limites rígidos de **200 MB** e **500.000 palavras** (usando margem segura padrão de 190 MB / 490.000 palavras).
- **Concorrência em dois níveis**. O pool processa até `concurrency` repositórios em paralelo, enquanto `uploadConcurrency` limita os envios simultâneos. As etapas remotas de cada publicação são serializadas por notebook.

---

## Pré-requisitos

| Ferramenta | Disponibilidade | Finalidade |
| :--- | :--- | :--- |
| [Node.js](https://nodejs.org/) e npm | Node.js `>= 22.18.0`. O CI roda nas versões 22.18.0 e 24 em Windows e Linux. | Executam a pipeline e o instalador. |
| [Git](https://git-scm.com/downloads) | Disponível no `PATH` ou configurado em `runtime.binaries.git`. | Sincroniza os repositórios. |
| [uv](https://docs.astral.sh/uv/getting-started/installation/) | Necessário quando o setup precisa instalar o `nlm`. O pacote requer Python `>= 3.11`, que o uv pode providenciar. | Instala o `notebooklm-mcp-cli` em um ambiente isolado. |
| [`@optave/codegraph`](https://github.com/optave/ops-codegraph-tool) | O setup instala a versão 3.17.0 quando a etapa está habilitada e precisa do executável. | Gera `.codegraph/graph.db`. |
| [`repomix`](https://repomix.com/guide/installation) | O setup instala a versão 1.19.0 quando a etapa está habilitada e precisa do executável. | Empacota o código-fonte em Markdown. |
| [`notebooklm-mcp-cli`](https://pypi.org/project/notebooklm-mcp-cli/) | O setup instala a versão 0.16.9 quando o upload está habilitado e precisa do executável. | Fornece o comando `nlm`. A publicação exige uma sessão Google com acesso ao notebook. |

---

## Estrutura do Projeto

```text
.
├── .env.example                           # Modelo de variáveis de ambiente
├── .gitignore                             # Ignora .env, pipeline.config.ts, repos/, logs/, lock e state
├── package.json                           # Metadados e atalhos npm
├── tsconfig.json                          # Configuração TypeScript para IntelliSense e typecheck
├── pipeline.types.ts                      # Interfaces fortemente tipadas da configuração (versionado)
├── pipeline.config.example.ts             # Modelo tipado de configuração (versionado)
├── pipeline.config.ts                     # Configuração local do ambiente (ignorado no Git)
├── pipeline.js                            # Orquestrador principal da pipeline
├── setup.js                               # Instalação inicial e diagnóstico
├── run-pipeline.bat                       # Wrapper para execução manual ou agendada no Windows
├── src/                                   # Módulos internos e scripts auxiliares
│   ├── _lib_env.js                        # Parser de .env, interpolação ${VAR} e mascaramento de segredos
│   ├── _lib_config.js                     # Loader dinâmico (.ts/.js/.json), validador e expansor de tasks
│   ├── _lib_limits.js                     # Contagem de palavras/bytes e gatekeeper pré-upload
│   ├── _dump_codegraph_db.js              # Exportador paginado do SQLite (.codegraph/graph.db)
│   └── _split_repomix_md.js               # Divisor inteligente de Markdown por bytes e palavras
└── configs/                               # Perfis de extração por stack tecnológica
    ├── .codegraphrc-backend-ejb.json
    ├── .codegraphrc-backend-springboot.json
    ├── .codegraphrc-front-angular.json
    ├── repomix-backend-ejb.config.json
    ├── repomix-backend-springboot.config.json
    └── repomix-front-angular.config.json
```

---

## Instalação e Configuração Inicial

Na raiz do repositório, prepare as ferramentas e autentique a conta Google.

```bash
npm run setup -- --login
```

Use `npm run setup` para instalar sem abrir o navegador. O setup copia `.env.example` e `pipeline.config.example.ts` quando os arquivos locais ainda não existem. Ele reaproveita executáveis compatíveis e instala em `.pipeline-tools/` os que estiverem faltando ou forem incompatíveis. A pipeline usa caminhos personalizados de `runtime.binaries` e, para os nomes padrão, procura primeiro na instalação local e depois no `PATH`.

1. Em `.env`, substitua `NOTEBOOK_ID` pelo ID que aparece na URL do notebook de destino e preencha `GIT_BASE_URL` se a configuração usar URLs relativas. Para Git privado via HTTPS, você pode definir `GIT_USERNAME` e `GIT_TOKEN`.
2. Edite `pipeline.config.ts` e substitua os grupos e repositórios de exemplo pelos seus.
3. Verifique os executáveis e valide a configuração. Depois, use o modo de simulação, que ainda sincroniza o Git e gera artefatos localmente.

```bash
npm run doctor
npm run validate
npm run dry-run
```

O `doctor` verifica as versões e a interface dos comandos usados pela pipeline. `validate` verifica a configuração e os arquivos de perfil. A sessão Google e o acesso ao notebook podem ser confirmados conforme a seção abaixo. Depois de revisar o resultado da simulação, use `npm start` para publicar.

Para trabalhar apenas com os artefatos locais, use `npm run setup -- --local-only`, `npm run doctor -- --local-only` e `npm run dry-run`. Use `npm start -- --skip-upload` para uma execução local que grava o estado incremental.

## Integração com o NotebookLM

A pipeline executa o `nlm` do pacote comunitário `notebooklm-mcp-cli`. O servidor MCP incluído no pacote é opcional e a pipeline funciona com a CLI. Para instalar manualmente, use `uv tool install 'notebooklm-mcp-cli==0.16.9'`, coloque o executável no `PATH` ou configure seu caminho absoluto em `NLM_BIN` no `.env` do modelo. [Pacote no PyPI](https://pypi.org/project/notebooklm-mcp-cli/)

Use `npm run setup -- --login` para autenticar com o executável selecionado pela pipeline, ou `nlm login` se ele estiver no `PATH`. Para confirmar o acesso ao destino sem publicar, execute `nlm source list ID_DO_NOTEBOOK --json` com a mesma conta. Para a instalação gerenciada pelo projeto, use `./.pipeline-tools/bin/nlm` no Linux/macOS ou `.\.pipeline-tools\bin\nlm.exe` no PowerShell no lugar de `nlm`. [Guia de autenticação](https://github.com/jacob-bd/gemini-notebook-mcp-cli/blob/main/docs/AUTHENTICATION.md)

| Comando da integração | Uso na pipeline |
| :--- | :--- |
| `nlm source list <notebook-id> --json` | Lê IDs e títulos das fontes para confirmar a publicação e identificar as versões anteriores. |
| `nlm source add <notebook-id> --file <arquivo> --wait` | Envia cada parte e aguarda o processamento. |
| `nlm source delete <source-id> --confirm` | Remove fontes anteriores após confirmar o lote novo. |

O pacote usa interfaces internas do NotebookLM. Ao atualizar o `nlm`, rode `npm run doctor` e confirme a listagem no notebook de destino antes de publicar. [Referência de comandos](https://github.com/jacob-bd/gemini-notebook-mcp-cli/blob/main/src/notebooklm_tools/data/references/command_reference.md)

---

## Referência de Variáveis (`.env`)

| Variável | Padrão | Descrição |
| :--- | :--- | :--- |
| `PROJECT_NAME` | `generic-rag-pipeline` | Nome exibido nos cabeçalhos de log e relatórios. |
| `PIPELINE_BASE_DIR` | `.` | Diretório raiz onde serão criados `repos/`, `logs/` e `.pipeline-state.json`. |
| `NOTEBOOK_ID` | *(vazio)* | ID padrão do notebook. Cada tarefa com upload precisa de um ID, que também pode vir do grupo ou repositório. |
| `GIT_BASE_URL` | `""` | Prefixo de URL usado quando o repositório na configuração é informado de forma relativa. |
| `GIT_USERNAME` | `oauth2` | Usuário usado na autenticação HTTP Basic do Git (quando `GIT_TOKEN` está definido). |
| `GIT_TOKEN` | `""` | Token de acesso pessoal/CI para repositórios Git privados. |
| `DEFAULT_BRANCH` | `develop` | Branch padrão aplicada aos grupos que não especificarem uma própria. |
| `SAFE_MAX_BYTES` | `190000000` | Tamanho máximo por arquivo gerado em bytes (teto máximo: `200000000`). |
| `SAFE_MAX_WORDS` | `490000` | Quantidade máxima de palavras por arquivo gerado (teto máximo: `500000`). |
| `PIPELINE_CONCURRENCY` | `2` no modelo | Quantidade de repositórios processados simultaneamente. |
| `UPLOAD_CONCURRENCY` | `4` em `.env.example`, `3` sem a variável | Quantidade máxima global de uploads simultâneos no NotebookLM. |
| `PIPELINE_MAX_LOGS` | `30` | Número máximo de arquivos `.log` mantidos em `logs/` (rotação automática). |
| `UPLOAD_RETRIES` | `2` | Número de retentativas em caso de falha no upload via `nlm`. |
| `UPLOAD_RETRY_DELAY_MS` | `3000` | Tempo de espera (ms) entre tentativas de upload. |
| `REPOMIX_MAX_OLD_SPACE_MB` | `4096` | Limite de memória heap (`--max-old-space-size`) alocado para o Repomix. |
| `FORCE_BUILD` | `0` | Se `1`, força reconstrução e upload mesmo sem novos commits. |
| `GIT_BIN` / `NLM_BIN` / `CODEGRAPH_BIN` / `REPOMIX_BIN` | nomes padrão | Caminho customizado para os executáveis caso não estejam no `PATH`. |

---

## Configuração Tipada (`pipeline.config.ts`)

O arquivo `pipeline.config.ts` é ignorado no Git e implementa `PipelineConfig<TProfile>` definida em `pipeline.types.ts`. A configuração segue uma hierarquia de herança em três níveis: **`defaults` → `groups` → `repos`**.

### Exemplo de Configuração Multi-Grupo e Multi-Branch

```ts
import { defineConfig, type PipelineConfig } from './pipeline.types.ts';

type ProjectProfile = 'springboot' | 'angular' | 'ejb';

const config: PipelineConfig<ProjectProfile> = defineConfig({
  projectName: '${PROJECT_NAME:-meu-projeto}',
  baseDir: '${PIPELINE_BASE_DIR:-.}',
  runtime: {
    concurrency: '${PIPELINE_CONCURRENCY:-2}',
    uploadConcurrency: '${UPLOAD_CONCURRENCY:-3}',
    maxLogFiles: '${PIPELINE_MAX_LOGS:-30}',
    stateFile: '.pipeline-state.json',
  },
  defaults: {
    branch: '${DEFAULT_BRANCH:-develop}',
    notebookId: '${NOTEBOOK_ID}',
    profile: 'springboot',
    enableCodegraph: true,
    enableRepomix: true,
    enableUpload: true,
    includeBranchInSourceName: false,
  },
  profiles: {
    springboot: {
      codegraph: '.codegraphrc-backend-springboot.json',
      repomix: 'repomix-backend-springboot.config.json',
    },
    angular: {
      codegraph: '.codegraphrc-front-angular.json',
      repomix: 'repomix-front-angular.config.json',
    },
    ejb: {
      codegraph: '.codegraphrc-backend-ejb.json',
      repomix: 'repomix-backend-ejb.config.json',
    },
  },
  groups: [
    {
      id: 'squad-core',
      description: 'Mesma branch e mesmo notebook para todo o grupo',
      branch: 'develop',
      baseUrl: '${GIT_BASE_URL}',
      defaultProfile: 'springboot',
      repos: [
        'servico-pedidos.git',
        'servico-pagamentos.git',
        {
          url: 'servico-pagamentos.git',
          branch: 'release/2.0',
          includeBranchInSourceName: true,
        },
      ],
    },
    {
      id: 'frontend',
      branch: 'main',
      notebookId: '${NOTEBOOK_ID_FRONT:-${NOTEBOOK_ID}}',
      baseUrl: '${GIT_BASE_URL}',
      defaultProfile: 'angular',
      sourcePrefix: 'web-',
      repos: [
        'portal-cliente.git',
      ],
    },
  ],
});

export default config;
```

### Propriedades de Runtime (`runtime`)

| Propriedade | Padrão | Descrição |
| :--- | :--- | :--- |
| `concurrency` | `1` | Número de repositórios processados simultaneamente no worker pool. |
| `uploadConcurrency` | `3` | Limite global de uploads paralelos (`nlm source add`) em toda a execução. |
| `maxLogFiles` | `30` | Quantidade máxima de arquivos de log preservados na pasta `logs/`. |
| `stateFile` | `.pipeline-state.json` | Arquivo de controle de estado incremental por grupo/repositório. |
| `binaries` | `git`, `nlm`, `codegraph`, `repomix` | Mapa de caminhos/comandos dos binários externos utilizados. |

### Propriedades Suportadas em Grupos e Repositórios

| Propriedade | Escopo | Descrição |
| :--- | :--- | :--- |
| `id` | Grupo | Identificador único do grupo (usado no filtro `--group` e nos logs). |
| `enabled` | Grupo / Repo | Se `false`, ignora o grupo ou repositório (exceto com `--include-disabled`). |
| `branch` | Grupo / Repo | Branch Git alvo. Repositórios podem sobrescrever a branch do grupo. |
| `notebookId` | Grupo / Repo | Permite direcionar um grupo ou repositório para um NotebookLM diferente. |
| `baseUrl` | Grupo | URL base concatenada automaticamente a repositórios informados apenas pelo nome. |
| `defaultProfile` / `profile` | Grupo / Repo | Nome do perfil definido em `profiles` (validado pela união `TProfile`). |
| `name` | Repo | Nome lógico customizado para o repositório (padrão: extraído da URL). |
| `sourcePrefix` | Grupo / Repo | Prefixo adicionado ao nome das fontes no NotebookLM (ex.: `legacy-`). |
| `includeBranchInSourceName` | Grupo / Repo | Inclui o nome da branch no arquivo/fonte (ativado automaticamente se o mesmo repo aparecer mais de uma vez). |
| `gitShallowClone` | Grupo / Repo | Executa `git clone --depth 1` para acelerar o clone inicial de repositórios grandes. |
| `enableCodegraph` / `enableRepomix` / `enableUpload` | Grupo / Repo | Habilita ou desabilita etapas específicas granularmente. |

---

## Uso e Opções de Linha de Comando (CLI)

### Atalhos via `npm`

```bash
npm start          # Executa a pipeline completa
npm run setup      # Prepara a configuração local e instala as ferramentas
npm run doctor     # Diagnostica os executáveis das etapas habilitadas
npm run validate   # Valida .env, pipeline.config.ts e arquivos de perfil sem alterar nada
npm run dry-run    # Executa extração local e simula ações no NotebookLM
npm run force      # Ignora cache de commits e reprocessa tudo
npm run typecheck  # Executa checagem estática TypeScript (caso tsc esteja instalado)
npm test           # Executa testes locais com Git e uma CLI NotebookLM simulada
```

### Flags da CLI (`node pipeline.js [opcoes]`)

| Flag | Descrição |
| :--- | :--- |
| `-c, --config <path>` | Usa um arquivo `.ts`, `.js` ou `.json` alternativo (padrão: `./pipeline.config.ts`). |
| `-e, --env <path>` | Usa um arquivo `.env` alternativo (padrão: `./.env`). |
| `-g, --group <ids>` | Filtra um ou mais grupos separados por vírgula (ex.: `--group squad-core,frontend`). |
| `-r, --repo <nomes>` | Filtra repositórios específicos (ex.: `--repo servico-pedidos`). |
| `-b, --branch <branch>` | Sobrescreve temporariamente a branch de todos os repositórios filtrados. |
| `--concurrency <n>` | Define quantos repositórios serão processados em paralelo. |
| `--upload-concurrency <n>` | Define o limite máximo global de uploads simultâneos no NotebookLM. |
| `--force` | Força o rebuild e upload mesmo sem novos commits. |
| `--dry-run` | Gera e valida os arquivos localmente e descreve a publicação, sem acessar o NotebookLM nem gravar o estado incremental. |
| `--validate-only` | Verifica o plano e o JSON dos perfis habilitados sem executar as ferramentas externas. Retorna código de erro se um perfil for inválido ou se a seleção estiver vazia. |
| `--include-disabled` | Inclui grupos e repositórios marcados com `"enabled": false`. |
| `--skip-git` | Não executa `git fetch/reset`; processa o código já presente em `repos/`. |
| `--skip-codegraph` | Pula a geração e exportação do grafo de dependências. |
| `--skip-repomix` | Pula a geração e divisão do arquivo Markdown do código-fonte. |
| `--skip-upload` | Gera os artefatos localmente sem enviá-los ao NotebookLM. |
| `--verbose` | Exibe em tempo real no terminal toda a saída dos comandos externos. |
| `-h, --help` | Exibe a ajuda completa no terminal. |

---

## Execução no Windows e Agendamento

O script `run-pipeline.bat` detecta automaticamente seu próprio diretório (`%~dp0`), configura UTF-8 (`chcp 65001`) e repassa todos os argumentos para o `pipeline.js`:

```bat
:: Execução manual (exibe "Pressione qualquer tecla para continuar" ao final)
run-pipeline.bat --group squad-core --upload-concurrency 4

:: Execução automatizada via Agendador de Tarefas do Windows ou CI (sem pausa)
run-pipeline.bat --no-pause
```

---

## Artefatos Gerados e Convenção de Nomes

Para cada repositório processado, os seguintes arquivos são gerados dentro de `repos/<diretorio-local>/` e enviados ao NotebookLM:

- **Código-fonte (Repomix)**:
  - `<sourceName>.md` (quando cabe em uma única parte)
  - `<sourceName>.1.md`, `<sourceName>.2.md`, ... (quando dividido pelo limite de bytes/palavras)
- **Grafo de Dependências (Codegraph)**:
  - `<sourceName>-graph.txt` (quando cabe em uma única parte)
  - `<sourceName>-graph-1.txt`, `<sourceName>-graph-2.txt`, ... (quando dividido)

> **Nota:** Quando o mesmo repositório é configurado em múltiplas branches, `<sourceName>` passa a incluir o sufixo da branch (ex.: `servico-pagamentos-release-2.0.md`), garantindo que as fontes não se sobrescrevam no NotebookLM.

Os clones gerenciados usam uma pasta derivada da identidade do repositório e da branch. A primeira execução migra a pasta antiga se ela pertencer a uma única tarefa e tiver o `origin` esperado.

Os títulos publicados recebem um sufixo `--sync-…` para identificar cada envio e retomar falhas sem reenviar partes já confirmadas. No primeiro envio, as fontes com nomes legados que correspondam a uma única tarefa podem ser substituídas. O notebook precisa ter espaço para receber o novo lote enquanto as fontes anteriores ainda estão presentes.

O `GIT_TOKEN` é disponibilizado apenas ao Git nas operações de rede HTTP(S) e o cabeçalho é restrito à origem configurada. Redirecionamentos HTTP são desabilitados quando esse token é usado. As credenciais do NotebookLM fornecidas em variáveis `NLM_*` ou `NOTEBOOKLM_*` são encaminhadas à CLI `nlm`.

---

## Boas Práticas

1. **Nunca versione arquivos locais/sensíveis**: Mantenha `.env`, `pipeline.config.ts`, `.pipeline-state.json`, `pipeline.lock`, `logs/` e `repos/` no `.gitignore`. Versione apenas `.env.example`, `pipeline.types.ts` e `pipeline.config.example.ts`.
2. **Use união literal para `TProfile`**: Ao declarar `type ProjectProfile = 'springboot' | 'angular' | ...` no `pipeline.config.ts`, qualquer erro de digitação em `profile` ou `defaultProfile` será sinalizado imediatamente pelo editor.
3. **Crie novos perfis em `configs/`**: Ao adicionar uma nova stack (ex.: Python, Go, React), crie um par `.codegraphrc-<stack>.json` e `repomix-<stack>.config.json` dentro de `configs/` e registre-o na seção `profiles`.
4. **Ajuste as concorrências com equilíbrio**:
   - Use `PIPELINE_CONCURRENCY` entre `2` e `4` para não esgotar memória RAM durante execuções simultâneas do `repomix` e `codegraph`.
   - Use `UPLOAD_CONCURRENCY` entre `3` e `6` para acelerar envios de múltiplos arquivos sem provocar *rate limit* (`HTTP 429`) na API do NotebookLM.
5. **Segmente domínios grandes em múltiplos Notebooks**: O NotebookLM possui limite de quantidade de fontes por notebook (50 no plano gratuito / 300 no Plus). Use `notebookId` por grupo no `pipeline.config.ts` para distribuir sistemas muito extensos.

---

## Troubleshooting

- **Erro `Arquivo de configuracao nao encontrado: .../pipeline.config.ts`**:
  - Copie `pipeline.config.example.ts` para `pipeline.config.ts` (o arquivo é ignorado pelo Git para manter suas configurações locais isoladas).
- **Executável `nlm` ausente ou incompatível**. Execute `npm run setup` ou aponte `NLM_BIN` para um executável já instalado. Rode `npm run doctor` para conferir a interface selecionada.
- **Sessão expirada ou notebook inacessível**. Execute `npm run setup -- --login` e confira se a conta autenticada tem acesso ao ID configurado.
- **Erro `Colisao de sourceName "..." no notebook "..."`**:
  - Ocorre quando o mesmo repositório aponta duas vezes para a mesma branch e o mesmo `notebookId`. Remova a duplicidade no `pipeline.config.ts` ou configure `sourcePrefix` / `branch` distintos.
- **Falhas intermitentes no upload em paralelo (`exit 1` no `nlm`)**:
  - Reduza `UPLOAD_CONCURRENCY` (ex.: de `6` para `2` ou `3`) e aumente `UPLOAD_RETRY_DELAY_MS` no `.env` para evitar estrangulamento de rede ou limite de requisições simultâneas.
- **Arquivo bloqueado na Etapa 6 (`Excede limite de palavras` ou `tamanho`)**:
  - Reduza `SAFE_MAX_BYTES` e `SAFE_MAX_WORDS` no `.env` (por exemplo, `150000000` bytes e `400000` palavras) e execute novamente com `--force` para redividir os arquivos em partes menores.
