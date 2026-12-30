# NotebookLM Codebase RAG Pipeline

Pipeline multiplataforma em TypeScript e Node.js para sincronizar repositórios Git, extrair grafos de dependências com Codegraph, empacotar código-fonte com Repomix e publicar os artefatos de forma incremental no Gemini NotebookLM.

---

## Sumário

- [Visão Geral e Arquitetura](#visão-geral-e-arquitetura)
- [Principais Recursos](#principais-recursos)
- [Pré-requisitos](#pré-requisitos)
- [Estrutura do Projeto](#estrutura-do-projeto)
- [Instalação e Configuração Inicial](#instalação-e-configuração-inicial)
- [Integração com o NotebookLM](#integração-com-o-notebooklm)
- [Suporte ao ecossistema com Copilot](docs/copilot-notebook-support.md)
- [Escolher notebooks e fontes pelo chat](docs/notebook-selection.md)
- [Investigação com anexos do chat e Jira](docs/investigation-evidence.md)
- [Consultas pelo nlm e revisão das respostas](docs/notebooklm-web-parity.md)
- [Liderança técnica — soluções Jira verificadas no código](docs/technical-lead-workflow.md)
- [Entregáveis técnicos — Markdown e publicação Jira](docs/technical-deliverables.md)
- [Referência de Variáveis (`.env`)](#referência-de-variáveis-env)
- [Configuração Tipada (`pipeline.config.ts`)](#configuração-tipada-pipelineconfigts)
- [Uso e Opções de Linha de Comando (CLI)](#uso-e-opções-de-linha-de-comando-cli)
- [Logs no Terminal](#logs-no-terminal)
- [Execução no Windows e Agendamento](#execução-no-windows-e-agendamento)
- [Artefatos Gerados e Convenção de Nomes](#artefatos-gerados-e-convenção-de-nomes)
- [Integrações entre Projetos](#integrações-entre-projetos)
- [Boas Práticas](#boas-práticas)
- [Desenvolvimento e Validação](#desenvolvimento-e-validação)
- [Troubleshooting](#troubleshooting)

---

## Visão Geral e Arquitetura

A pipeline processa repositórios em paralelo e serializa a publicação por `notebookId`. Um limite global controla os envios simultâneos.

1. **Repositórios.** A pipeline conclui a clonagem ou atualização de todos os projetos selecionados, confere o `origin` e fixa as referências Git que serão analisadas. Com `--skip-git`, verifica as cópias locais. Essa fase termina antes da extração de fatos de qualquer projeto.
2. **Fatos locais.** Em cada execução, materializa snapshots privados e usa o JSON do Repomix para autorizar os arquivos de código. Extratores coletam novamente fatos HTTP/SOAP/AMQP e configuração de cada snapshot. Aguarda todas as preparações antes de cruzar as referências.
3. **Reconciliação global.** Relaciona os fatos do conjunto preparado, separando os projetos por notebook e ambiente. As projeções finais registram evidências de cada ponta e os projetos indisponíveis.
4. **Artefatos e publicação.** O CodeGraph fornece símbolos e relações internas. A pipeline separa o código do contexto de cada projeto e branch. O contexto reúne integrações, grafo compacto e índice. Depois verifica capacidade, persiste cada ID retornado e confirma o lote do projeto antes de retirar seus IDs antigos gerenciados. A reconciliação remota de gerações em cache também ocorre nesta fase.

Configuração intermediária, banco e saídas ficam fora da árvore exportável. Configuração, ferramentas, produtor e revisões externas referenciadas participam da invalidação incremental.

O código usa ESM e TypeScript estrito, executado diretamente pelo Node.js 22.18 ou superior. O Node remove os tipos na execução; a verificação estática é feita por `npm run typecheck`. Não há etapa de transpilação nem cópia gerada em `dist/`.

| Camada | Responsabilidade |
| :--- | :--- |
| `domain` | Contratos de configuração, snapshots, artefatos, publicação e persistência; regras puras de caminhos e limites. |
| `application` | Processamento dos projetos, geração de código e contexto, recuperação de pendências, publicação e avaliação de citações. |
| `infrastructure` | Adaptadores de Git, Repomix/configuração, CodeGraph/SQLite, NotebookLM, sistema de arquivos e processos. |
| `presentation` e `bootstrap` | Argumentos de linha de comando e entrada da aplicação. |
| `shared` | Identidade, validação de dados desconhecidos, tempo e primitivas de concorrência. |

As dependências de publicação são recebidas por interfaces: `NotebookClient`, `StateRepository`, executor de comandos e controle de concorrência. A composição ocorre na inicialização do pipeline. O repositório de estado faz a gravação atômica; o publicador controla as fases persistidas de cada intenção. Essas separações permitem testar falhas e retomadas sem uma conta real do NotebookLM.

---

## Principais Recursos

- **Orquestração em Node.js nativo**. A pipeline usa módulos nativos, incluindo `node:sqlite`, e invoca os executáveis externos listados nos pré-requisitos.
- **Configuração fortemente tipada (`pipeline.config.ts`)**: Implementa `PipelineConfig<TProfile>` com autocomplete na IDE e validação de tipos em tempo de edição, mantendo o arquivo local ignorado pelo Git.
- **Agrupamento flexível de repositórios**: Organize repositórios por squad, domínio ou stack, compartilhando `branch`, `baseUrl`, `notebookId` e `profile`, com suporte a *override* individual.
- **Suporte multi-branch sem colisão**: Permite indexar o mesmo repositório em branches diferentes simultaneamente (ex.: `develop` e `release/2.1`), isolando diretórios locais e nomes de fontes no NotebookLM.
- **Configuração orientada a `.env`**: Interpolação nativa de `${VAR}` e `${VAR:-padrao}` (além de acesso direto a `process.env`), com mascaramento automático de tokens e senhas nos logs.
- **Proteção contra rejeição no NotebookLM**: Garante que nenhum arquivo ultrapasse os limites rígidos de **200 MB** e **500.000 palavras** (usando margem segura padrão de 190 MB / 490.000 palavras).
- **Concorrência em dois níveis**. Cada fase usa um pool de até `concurrency` repositórios e espera sua conclusão antes de avançar. `uploadConcurrency` limita os envios simultâneos; as etapas remotas de cada publicação são serializadas por notebook.
- **Mapa de integrações com evidências**. Relaciona padrões suportados de Angular/Spring HTTP, SOAP/Spring-WS/JAX-WS, contratos WSDL e Spring AMQP, com contexto de configuração, linhas originais e revisões de cada ponta. Registra relações ambíguas, desconhecidas e não suportadas, além das resolvidas estaticamente.

---

## Pré-requisitos

| Ferramenta | Disponibilidade | Finalidade |
| :--- | :--- | :--- |
| [Node.js](https://nodejs.org/) e npm | Node.js `>= 22.18.0`. O CI roda nas versões 22.18.0 e 24 em Windows e Linux. | Executam a pipeline e o instalador. |
| [Git](https://git-scm.com/downloads) | Disponível no `PATH` ou configurado em `runtime.binaries.git`. | Sincroniza os repositórios. |
| [uv](https://docs.astral.sh/uv/getting-started/installation/) | Necessário quando o setup precisa instalar o `nlm`. O pacote requer Python `>= 3.11`, que o uv pode providenciar. | Instala o `notebooklm-mcp-cli` em um ambiente isolado. |
| [`@optave/codegraph`](https://github.com/optave/ops-codegraph-tool) | O setup instala a versão 3.17.0 quando a etapa está habilitada e precisa do executável. | Gera o banco SQLite analisado pela pipeline. |
| [`repomix`](https://repomix.com/guide/installation) | O setup instala a versão 1.19.0 quando a etapa está habilitada e precisa do executável. | Seleciona arquivos e verifica seu conteúdo antes da geração de evidências. |
| [`notebooklm-mcp-cli`](https://pypi.org/project/notebooklm-mcp-cli/) | O setup instala a versão 0.16.9 quando o upload está habilitado e precisa do executável. | Fornece o comando `nlm`. A publicação exige uma sessão Google com acesso ao notebook. |

---

## Estrutura do Projeto

```text
.
├── .env.example                           # Modelo de variáveis de ambiente
├── .gitignore                             # Ignora .env, pipeline.config.ts, repos/, logs/, lock e state
├── package.json / package-lock.json       # Comandos e versões fixadas das ferramentas de desenvolvimento
├── tsconfig.json                          # TypeScript strict, NodeNext e sintaxe nativa do Node
├── eslint.config.mjs / .prettierrc.json    # Análise estática e formatação
├── pipeline.types.ts                      # Interfaces fortemente tipadas da configuração (versionado)
├── pipeline.config.example.ts             # Modelo tipado de configuração (versionado)
├── pipeline.config.ts                     # Configuração local do ambiente (ignorado no Git)
├── pipeline.ts / setup.ts / update.ts    # Entradas TypeScript da pipeline, instalador e atualização
├── nlm.ts                                # Wrapper estável da CLI NLM
├── pipeline.js / setup.js                 # Entradas de compatibilidade para comandos existentes
├── run-pipeline.bat                       # Wrapper para execução manual ou agendada no Windows
├── src/
│   ├── bootstrap.ts                      # Entrada da aplicação
│   ├── domain/                           # Contratos e regras sem I/O
│   ├── application/                      # Casos de uso de geração, publicação e execução
│   ├── infrastructure/                   # Adaptadores e persistência
│   ├── presentation/cli/                 # Leitura dos argumentos
│   └── shared/                           # Identidade, concorrência e validação
├── test/                                  # Testes TypeScript com node:test
├── tools/score-notebook-answers.ts         # Avaliação de citações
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
npm ci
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

Para trabalhar com os artefatos locais, use `npm run setup -- --local-only`, `npm run doctor -- --local-only` e `npm run dry-run`. Use `npm start -- --skip-upload` para gerar e manter os artefatos no disco sem acessar o NotebookLM.

### Atualizar a CLI NLM

Com `uv` disponível no `PATH`, execute na raiz do projeto:

```bash
npm run update
```

O comando busca a versão estável mais recente de `notebooklm-mcp-cli` disponível no índice Python configurado. O projeto usa o executável `nlm` desse pacote para publicar e verificar fontes. A atualização não exige login, um notebook acessível ou repositórios habilitados. O comando também pode ser usado antes do setup, sem criar `.env` ou `pipeline.config.ts`.

Para selecionar uma versão específica ou ampliar os tempos de espera:

```bash
npm run update -- --version 0.16.9
npm run update -- --probe-timeout-ms 120000 --install-timeout-ms 1800000
npm run update -- --help
```

`--probe-timeout-ms` limita cada verificação a 60 segundos por padrão, com máximo de 600 segundos. `--install-timeout-ms` limita a instalação a 15 minutos por padrão, com máximo de uma hora. `--version` aceita uma versão estável do pacote; omiti-lo seleciona a versão estável mais recente. Se o índice oferecer uma versão inferior à instalação gerenciada ativa, o update sem `--version` recusa a troca e mantém a versão atual. Para escolher deliberadamente uma versão anterior, informe-a com `--version`.

Cada tentativa usa uma nova instalação em `.pipeline-tools/nlm-releases/`. Depois de conferir a versão e as opções da CLI utilizadas pela pipeline, o projeto ativa a instalação por meio de `.pipeline-tools/nlm-active.json`. Se a instalação ou uma verificação falhar, a versão anterior continua selecionada. As instalações anteriores permanecem no disco, permitindo que processos já iniciados terminem normalmente. Duas atualizações simultâneas são impedidas por um lock próprio.

Se a versão resolvida já estiver ativa e passar pelas verificações, o comando preserva o ponteiro e os caminhos existentes. Ele informa que a instalação já está atualizada e descarta apenas o candidato temporário dessa tentativa.

As próximas execuções da pipeline e de `npm run nlm` usam a instalação ativada. Os processos em execução usam a versão com a qual foram iniciados. O comando preserva `.env`, `pipeline.config.ts`, os perfis e credenciais do NLM, `.pipeline-state.json`, os artefatos e as dependências npm do projeto. CodeGraph e Repomix continuam sendo preparados pelo setup. Caches, temporários e instalações de Python utilizados pelo atualizador ficam em `.pipeline-tools`, seguindo a organização para máquinas corporativas.

O atualizador gerencia somente as ferramentas locais deste projeto. Se `NLM_BIN` ou `runtime.binaries.nlm` selecionar um executável personalizado, ele interrompe a operação antes da instalação. Para usar as versões gerenciadas, mantenha `NLM_BIN=nlm` e `runtime.binaries.nlm: 'nlm'` — o modelo de configuração já usa esse padrão. Executáveis instalados globalmente ou selecionados diretamente por outros programas permanecem sob o controle desses programas.

### Git Credential Manager via navegador

Para HTTPS com Git Credential Manager (GCM), mantenha o executável Git já configurado,
o helper e as permissões do sistema. Não é necessário informar PAT ou usar SSH.
Em `pipeline.config.ts`, configure `gitAuthFromEnv: false` nos repositórios/grupos
que devem usar exclusivamente o helper nativo (ou em `defaults` se for o caso).
A opção impede a injeção de `GIT_TOKEN`, mesmo que exista no ambiente.

Para selecionar explicitamente OAuth via navegador do GCM para GitHub, acrescente ao
`.env`:

```dotenv
GCM_GITHUB_AUTHMODES=browser
GCM_INTERACTIVE=true
GCM_GUI_PROMPT=true
GIT_TIMEOUT_MS=300000
```

A pipeline repassa as configurações não secretas do GCM ao Git, sem modificar o
`.gitconfig` global nem remover credenciais. Quando o modo browser é selecionado,
a fase Git de repositórios HTTPS que não usam o cabeçalho Basic da pipeline é
serializada para evitar prompts concorrentes; as fases seguintes e os demais modos
mantêm a concorrência configurada. O GCM reutiliza credenciais válidas e abre
o navegador quando precisa autenticar. O login, acesso ao repositório e eventuais
políticas SSO continuam sob responsabilidade do Git/GCM e do provedor.

Cada comando Git iniciado pelo executor da pipeline tem prazo de cinco minutos
por padrão, configurável em milissegundos por `GIT_TIMEOUT_MS` (1 a 1800000).
Esse prazo inclui a espera pela autenticação. Clone e fetch registram progresso
a cada 30 segundos e falhas exibem diagnóstico limitado e mascarado. Em caso de
timeout/interrupção, o executor tenta encerrar a árvore de processos e registra
a falha da tarefa; não repete autenticação nem apaga credenciais automaticamente.
Um clone incompleto deve ser inspecionado antes de reutilizar a pasta.
As operações Git locais executadas diretamente fora do executor (como cat-file
da captura de snapshot) não são abrangidas por esse prazo.

Teste com `npm run dry-run -- --repo nome-do-repositorio --concurrency 1 --verbose`
antes de publicar. Se o Git direto também falhar, confira o acesso e o GCM com o
mesmo executável configurado na pipeline. Não desative a validação TLS nem altere
as políticas corporativas para contornar falhas de autenticação.

## Consulta de artefatos locais

Com [SQLite ativo](docs/workflow-storage.md), execute `npm start -- --skip-upload`. Confira os IDs de escopo com `node tools/workflow-storage.ts status`. Autorize explicitamente os escopos em `CONSULT_LOCAL_ALLOWED_SCOPES` e configure `CONSULTATION_PROVIDER=local` para novas investigações. Consulte o [guia do Artifact Consultant](docs/local-artifact-intelligence.md) para geração sem notebook, recuperação, validação e exemplo até G11.

NotebookLM continua padrão. A escolha do provedor consultivo não controla upload. O perfil local solicita MAI Code 2 ao Copilot. A inferência pode enviar os trechos autorizados ao host remoto. Consulte o [benchmark comparativo](eval/providers/README.md) antes de avaliar qualidade ou custos.

## Integração com o NotebookLM

As consultas manuais pelo `nlm` conferem as citações no lote local vinculado. A [revisão pelo MAI Code 2](docs/notebooklm-web-parity.md#revisão-da-resposta-manual) é opcional e consome créditos do Copilot. Com autorização, use `--with-mai` para enviar os trechos iniciais dos commits, `--with-mai-git` para permitir também leituras restritas do Git ou [`--with-mai-graph`](docs/notebooklm-web-parity.md#revisão-com-o-mcp-nativo-do-codegraph) para combinar o Git com o MCP nativo do CodeGraph. A conferência local funciona sem essa autorização.

A pipeline executa o `nlm` do pacote comunitário `notebooklm-mcp-cli`. Para instalar manualmente, use `uv tool install 'notebooklm-mcp-cli==0.16.9'`, coloque o executável no `PATH` ou configure seu caminho absoluto em `NLM_BIN` no `.env` do modelo. [Pacote no PyPI](https://pypi.org/project/notebooklm-mcp-cli/)

Execute estes comandos na pasta do projeto. Eles funcionam em Bash, Git Bash, CMD e PowerShell, inclusive quando `.pipeline-tools/bin` não está no `PATH`:

```bash
npm run nlm -- --version
npm run nlm -- login
npm run nlm -- source list ID_DO_NOTEBOOK --json
```

`npm run nlm:login` é um atalho para o login. `npm run setup -- --login` continua disponível para instalar e autenticar em uma única execução. O comando `nlm` nativo também funciona quando a instalação está no `PATH`. [Guia de autenticação](https://github.com/jacob-bd/gemini-notebook-mcp-cli/blob/main/docs/AUTHENTICATION.md)

O wrapper carrega o `.env` do projeto e respeita `runtime.binaries.nlm` e `baseDir` de `pipeline.config.ts`. Quando a configuração ainda não existe, usa `NLM_BIN` ou o nome padrão `nlm`. Para o nome padrão, procura primeiro a instalação gerenciada pelo projeto e depois o `PATH`, assim como a pipeline. Os argumentos depois de `--` são encaminhados à CLI, com entrada e saída interativas e o código de término preservado. Para consumir JSON sem os cabeçalhos do npm, use `npm run --silent nlm -- source list ID_DO_NOTEBOOK --json` ou `node nlm.ts source list ID_DO_NOTEBOOK --json`.

Os executáveis nativos são iniciados diretamente pelo Node. Launchers `.cmd` e `.bat` usam o CMD com argumentos delimitados; caracteres que não podem ser encaminhados com segurança são recusados com diagnóstico. O ambiente do NLM recebe `PYTHONUTF8=1`, `PYTHONIOENCODING=utf-8` e `PYTHONUNBUFFERED=1`. Credenciais Git continuam restritas às operações Git.

### Armazenamento portátil e máquinas corporativas

Por padrão, os dados do NLM ficam em `.pipeline-runtime/notebooklm` dentro da raiz deste projeto. Se o checkout estiver em `D:/workspace/notebooklm-codebase-sync`, os perfis, dados de autenticação, cache e temporários gerenciados também ficam nessa unidade. Setup, doctor, login e publicação usam o mesmo resolvedor de diretório em Windows, Linux e macOS.

O caminho é independente do terminal e pode ser configurado com uma única linha no `.env`:

```dotenv
NLM_DATA_DIR=.pipeline-runtime/notebooklm
```

Um caminho relativo é sempre resolvido a partir da raiz do projeto, mesmo quando o comando é chamado de outro diretório ou `PIPELINE_BASE_DIR` aponta para outro local. Para outro volume, informe um caminho literal gravável, por exemplo `NLM_DATA_DIR=D:/dados/notebooklm` no Windows ou `NLM_DATA_DIR=/dados/notebooklm` no Linux. Os diretórios são criados e verificados antes de iniciar o NLM; uma falha de escrita identifica o destino e orienta a configuração.

A precedência é `NLM_DATA_DIR`, depois um `NOTEBOOKLM_MCP_CLI_PATH` legado válido, depois o diretório local padrão. Expressões de shell legadas como `$(cygpath ...)` são reconhecidas como configuração inválida: o projeto avisa e usa o padrão local. Uma configuração explícita inválida em `NLM_DATA_DIR` interrompe a operação com diagnóstico. Valores do `.env` não são executados como Bash, CMD ou PowerShell.

O NLM recebe seu diretório de dados pelo parâmetro de ambiente suportado pela CLI, `NOTEBOOKLM_MCP_CLI_PATH`. Os temporários e o cache do processo são direcionados para subdiretórios locais, sem mudar `HOME`, `USERPROFILE`, `APPDATA` ou `LOCALAPPDATA`. As instalações gerenciadas pelo setup também usam caches, temporários e instalação de Python sob `.pipeline-tools`, evitando os destinos padrão do perfil do sistema.

Novos perfis usam o modo `file` padrão da CLI. Se o perfil já existe, seu modo é preservado; um `NLM_AUTH_STORAGE=file` ou `NLM_AUTH_STORAGE=protected` explícito continua sendo respeitado. O modo `protected` depende das proteções do sistema operacional. Esta correção não reescreve `storage-mode.json`, não apaga credenciais nem remove operações pendentes. A pasta `.pipeline-runtime/` é ignorada pelo Git; mantenha qualquer diretório personalizado de autenticação fora do versionamento e dos artefatos publicados.

Depois de atualizar o projeto, use os mesmos comandos em qualquer terminal:

```bash
npm run doctor
npm run nlm -- auth storage status
npm run nlm -- login
```

Ao começar a usar um diretório de dados novo, faça o login uma vez nesse diretório. Perfis que estavam em outro local permanecem preservados. Use os comandos npm acima para receber a configuração portátil do projeto; chamar um `nlm` global diretamente segue o ambiente próprio desse executável. Os modos `--validate-only`, `--dry-run` e `--skip-upload` não precisam preparar armazenamento NLM.

A seleção do navegador continua sendo responsabilidade da CLI. Se a empresa fornece um navegador fora dos locais padrão, `NLM_BROWSER_PATH` pode indicar seu executável. Navegadores distribuídos por Snap no Linux continuam sujeitos ao diretório permitido pelo confinamento do próprio Snap; o modo `protected` também usa mecanismos específicos do sistema. A portabilidade aqui cobre os diretórios de dados, cache e temporários gerenciados pelo projeto. [Contrato de armazenamento da CLI 0.16.9](https://github.com/jacob-bd/gemini-notebook-mcp-cli/blob/v0.16.9/src/notebooklm_tools/utils/config.py)

| Comando da integração | Uso na pipeline |
| :--- | :--- |
| `nlm source list <notebook-id> --json` | Lê IDs e títulos das fontes para confirmar a publicação e identificar as versões anteriores. |
| `nlm source get <source-id> --json` | Lê o conteúdo remoto para verificar os marcadores e a integridade da fonte. |
| `nlm source add <notebook-id> --file <arquivo> --json` | Envia cada parte e obtém seu ID. A confirmação do conteúdo acontece nas leituras posteriores. |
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
| `UPLOAD_RETRIES` | `2` | Retentativas quando a pipeline confirma que o processo de upload nem chegou a iniciar. |
| `UPLOAD_RETRY_DELAY_MS` | `3000` | Tempo de espera (ms) entre tentativas de upload. |
| `NLM_READ_*` | Política descrita abaixo | Timeout, número de tentativas e orçamento das [leituras do NotebookLM](#leituras-do-notebooklm). Independentes das retentativas de upload. |
| `REPOMIX_MAX_OLD_SPACE_MB` | `4096` | Limite de memória heap (`--max-old-space-size`) alocado para o Repomix. |
| `FORCE_BUILD` | `0` | Se `1`, força reconstrução mesmo sem novos commits; a publicação reconcilia e reutiliza documentos idênticos. |
| `GIT_BIN` / `NLM_BIN` / `CODEGRAPH_BIN` / `REPOMIX_BIN` | nomes padrão | Caminho customizado para os executáveis caso não estejam no `PATH`. |
| `NLM_DATA_DIR` | `.pipeline-runtime/notebooklm` | Diretório de dados NLM; caminhos relativos usam a raiz deste projeto. Tem prioridade sobre a variável legada abaixo. |
| `NOTEBOOKLM_MCP_CLI_PATH` | Diretório local resolvido pelo projeto | Override legado da CLI, aceito quando contém um caminho literal válido e `NLM_DATA_DIR` está ausente. |
| `NLM_AUTH_STORAGE` | Modo existente do perfil; `file` para novos perfis | Override explícito da CLI: `file` ou `protected`. O projeto preserva os marcadores de modo e as credenciais existentes. |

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
| `stateFile` | `.pipeline-state.json` | Estado incremental por grupo/repositório. O nome padrão também identifica a base no [modo SQLite](docs/workflow-storage.md). |
| `binaries` | `git`, `nlm`, `codegraph`, `repomix` | Mapa de caminhos/comandos dos binários externos utilizados. |
| `nlm` | Política descrita abaixo | Configura as [leituras do NotebookLM](#leituras-do-notebooklm) executadas pela pipeline. |

### Leituras do NotebookLM

O `.env` é carregado antes de `pipeline.config.ts`; `${NOTEBOOK_ID}` é interpolado na configuração e o `notebookId` efetivo segue a precedência repositório → grupo → defaults. Cada listagem usa esse destino explícito, sem recorrer ao notebook global dentro da CLI. IDs/aliases vazios, opções de CLI ou placeholders não resolvidos são rejeitados antes da publicação. O log local registra `nlm source list "ID_DO_NOTEBOOK" --json`, mesmo em modo quiet, mantendo o mascaramento de credenciais e sem gravar os corpos das fontes. Os demais argumentos de comandos quiet continuam omitidos. Não compartilhe logs com identificadores corporativos sem sanitização.

A pipeline aplica a política abaixo a cada chamada de `nlm source list` e `nlm source get`. Por padrão, cada tentativa tem até **120 segundos**, com **até três tentativas** e um orçamento de **360 segundos por chamada**, incluindo as esperas. O limite da última tentativa é reduzido ao tempo restante. O encerramento e a limpeza de um processo interrompido podem acrescentar um breve período de finalização a esse orçamento; uma tentativa nova só começa depois que a anterior terminou.

| Propriedade em `runtime.nlm` | Variável de ambiente | Padrão | Faixa aceita |
| :--- | :--- | :--- | :--- |
| `readTimeoutMs` | `NLM_READ_TIMEOUT_MS` | `120000` ms | `1` a `600000` ms |
| `readMaxAttempts` | `NLM_READ_MAX_ATTEMPTS` | `3`, incluindo a primeira tentativa | `1` a `5` |
| `readRetryDelayMs` | `NLM_READ_RETRY_DELAY_MS` | `1000` ms | `0` a `60000` ms |
| `readRetryMaxDelayMs` | `NLM_READ_RETRY_MAX_DELAY_MS` | `10000` ms | `0` a `60000` ms |
| `readTotalTimeoutMs` | `NLM_READ_TOTAL_TIMEOUT_MS` | `360000` ms | `1` a `1800000` ms |

Os valores devem ser inteiros. O orçamento total precisa ser maior ou igual ao timeout por tentativa, e o atraso máximo precisa ser maior ou igual ao atraso inicial. As esperas crescem exponencialmente, com variação aleatória dentro do limite configurado para reduzir retentativas simultâneas.

A precedência, para cada propriedade, é **valor explícito em `runtime.nlm` → variável de ambiente → padrão**. Configurações existentes recebem os novos padrões e aceitam as variáveis de ambiente mesmo sem incluir `runtime.nlm` ou placeholders. Valores explícitos inválidos causam erro de configuração.

Para permitir até três minutos por tentativa e dez minutos por chamada, adicione ao seu `.env`:

```dotenv
NLM_READ_TIMEOUT_MS=180000
NLM_READ_TOTAL_TIMEOUT_MS=600000
```

Esses valores funcionam em Bash, CMD e PowerShell, pois são lidos pelo projeto como configuração. Se essas propriedades já estiverem definidas explicitamente em `runtime.nlm`, ajuste-as ali ou remova os valores explícitos para usar o `.env`. O projeto não reescreve o arquivo do usuário.

As retentativas tratam somente falhas transitórias reconhecidas: timeout, interrupções de rede, limite de requisições, indisponibilidade temporária do serviço e resposta de conteúdo vazio da CLI (`content: ""`, `char_count: 0`) em `source get`. Erros de autenticação, permissão, configuração, JSON inválido ou cancelamento encerram a leitura sem novas tentativas. O log informa a tentativa, o motivo, a espera e o orçamento restante. `readMaxAttempts=1` desativa as retentativas.

Essa política não repete `source add`, `source rename` ou `source delete`. `UPLOAD_RETRIES` continua limitado aos uploads cujo processo comprovadamente não chegou a iniciar. Durante a indexação, o progresso distingue fontes processando (1), preparando (5), ausentes da listagem e com status desconhecido. O timeout identifica o título, ID e status das fontes pendentes. Essa informação não implica que o notebook esteja incorreto nem comprova a causa da demora remota. Uma listagem que falhou nunca é interpretada como um notebook vazio: a publicação preserva o journal e não usa a falta de resposta como autorização para criar ou remover fontes.

**Há dois limites de tempo distintos.** `readTimeoutMs` controla o processo da CLI iniciado pela pipeline. Nas versões verificadas, **0.16.9 e 0.18.2**, o cliente HTTP interno do NLM usa **30 segundos** para as operações de conexão, leitura, escrita e obtenção de conexão do pool; esse valor não é um orçamento total da chamada HTTP. Aumentar `readTimeoutMs` não altera esse timeout interno. Consulte a [configuração HTTP da CLI 0.18.2](https://github.com/jacob-bd/gemini-notebook-mcp-cli/blob/v0.18.2/src/notebooklm_tools/core/base.py#L656-L677), a [implementação na 0.16.9](https://github.com/jacob-bd/gemini-notebook-mcp-cli/blob/v0.16.9/src/notebooklm_tools/core/base.py#L654-L675) e os [tipos de timeout do HTTPX](https://www.python-httpx.org/advanced/timeouts/).

`source list` não oferece `--timeout` nessas versões: veja suas opções na [0.16.9](https://github.com/jacob-bd/gemini-notebook-mcp-cli/blob/v0.16.9/src/notebooklm_tools/cli/commands/source.py#L20-L56) e na [0.18.2](https://github.com/jacob-bd/gemini-notebook-mcp-cli/blob/v0.18.2/src/notebooklm_tools/cli/commands/source.py#L20-L56). A opção [`source add --wait-timeout`](https://github.com/jacob-bd/gemini-notebook-mcp-cli/blob/v0.18.2/src/notebooklm_tools/cli/commands/source.py#L59-L81), usada na espera pelo processamento de uma fonte, não altera o tempo de `source list`.

A política de leitura pertence à pipeline. O comando manual `npm run nlm -- ...` continua encaminhando os argumentos à CLI, e o timeout dos probes de `npm run doctor` continua sendo configurado por `--probe-timeout-ms`.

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
| `integrations` | Defaults / Grupo / Repo | Ambiente, identidade do serviço, bases HTTP e configuração não secreta para o mapa de integrações. Consulte a seção abaixo. |

---

## Uso e Opções de Linha de Comando (CLI)

O [guia de contexto inteligente](docs/intelligent-context.md) explica como preparar um segundo notebook, publicar os mesmos projetos e comparar a seleção manual e a descoberta local. `NOTEBOOK_QUERY_MODE=baseline` mantém o fluxo habitual. A publicação experimental depende de uma opção explícita.

### Atalhos via `npm`

```bash
npm start          # Executa a pipeline completa
npm run setup      # Prepara a configuração local e instala as ferramentas
npm run doctor     # Diagnostica os executáveis das etapas habilitadas
npm run nlm -- --version # Executa a CLI NLM selecionada pela pipeline
npm run nlm:login   # Autentica a conta Google com a CLI selecionada
npm run validate   # Valida .env, pipeline.config.ts e arquivos de perfil sem alterar nada
npm run dry-run    # Executa extração local e simula ações no NotebookLM
npm run force      # Ignora cache de commits e reprocessa tudo
npm run typecheck  # Verifica tipos em código, testes e configuração de exemplo
npm run lint       # Analisa o código TypeScript com ESLint
npm run format:check # Confere formatação sem alterar arquivos
```

### Flags da CLI (`node pipeline.ts [opcoes]`)

Os comandos antigos `node pipeline.js`, `node setup.js` e `node tools/score-notebook-answers.js` continuam disponíveis por entradas de compatibilidade que carregam a implementação TypeScript. O wrapper Windows continua aceitando os mesmos argumentos.

| Flag | Descrição |
| :--- | :--- |
| `-c, --config <path>` | Usa um arquivo `.ts`, `.js` ou `.json` alternativo (padrão: `./pipeline.config.ts`). |
| `-e, --env <path>` | Usa um arquivo `.env` alternativo (padrão: `./.env`). |
| `-g, --group <ids>` | Filtra um ou mais grupos separados por vírgula (ex.: `--group squad-core,frontend`). |
| `-r, --repo <nomes>` | Filtra repositórios específicos (ex.: `--repo servico-pedidos`). |
| `-b, --branch <branch>` | Sobrescreve temporariamente a branch de todos os repositórios filtrados. |
| `--concurrency <n>` | Define quantos repositórios serão processados em paralelo. |
| `--upload-concurrency <n>` | Define o limite máximo global de uploads simultâneos no NotebookLM. |
| `--publication-target baseline` ou `--publication-target intelligent` | Restringe o plano aos projetos de NOTEBOOK_ID e escolhe o destino. Sem a opção, valem todos os destinos configurados. |
| `--force` | Força o rebuild mesmo sem novos commits. Documentos remotos comprovadamente idênticos são reutilizados. |
| `--recover-missing <ids>` | Autoriza a substituição dos IDs pendentes especificamente indicados, separados por vírgula, após conferência remota. Exige filtro `--repo` ou `--group` e publicação real. |
| `--dry-run` | Gera e valida os arquivos localmente e descreve a publicação, sem acessar o NotebookLM nem gravar o estado incremental. |
| `--validate-only` | Verifica o plano e o JSON dos perfis habilitados sem executar as ferramentas externas. Retorna código de erro se um perfil for inválido ou se a seleção estiver vazia. |
| `--include-disabled` | Inclui grupos e repositórios marcados com `"enabled": false`. |
| `--skip-git` | Pula `clone`, `fetch` e `reset`. Exige que a cópia local do projeto já exista em `repos/`. |
| `--skip-codegraph` | Pula a geração e exportação do grafo de dependências. |
| `--skip-repomix` | Pula a geração e divisão do arquivo Markdown do código-fonte. |
| `--local-packaging hybrid` | Explicita o empacotamento padrão. O uso da opção exige `--skip-upload` e SQLite ativo. |
| `--adopt-local` | Registra uma geração já confirmada pelo estado confiável de uma única tarefa com `--skip-upload`. |
| `--skip-upload` | Gera os artefatos localmente sem enviá-los ao NotebookLM. |
| `--verbose` | Exibe em tempo real no terminal toda a saída dos comandos externos. |
| `-h, --help` | Exibe a ajuda completa no terminal. |

---

## Logs no Terminal

Os logs usam cores automaticamente quando o destino é um terminal compatível. Data e hora ficam em tom discreto; os identificadores de projeto, as etapas e os cabeçalhos recebem destaque. Os rótulos continuam presentes para leitura sem cores.

| Informação | Destaque |
| :--- | :--- |
| `INFO`, projeto e etapa | Ciano |
| `AVISO`, `PARCIAL` e `SEM_ARQUIVOS` | Amarelo |
| `ERRO` e estados `ERRO_*` | Vermelho |
| `OK` e `LOCAL_OK` | Verde |
| `PULADO` | Cinza |
| `SIMULADO` | Ciano |

Cada projeto emite uma linha `[RESULTADO]` ao terminar, com status, fontes, uploads, remoções, erros e duração. O resumo final mantém os detalhes por projeto e acrescenta totais por status. Se houver interrupção, informa separadamente os projetos que ficaram sem iniciar. Erros de configuração ou Git também aparecem com uma contagem de erros maior que zero.

Informações e o resumo continuam em `stdout`; avisos e erros continuam em `stderr`. As cores são avaliadas por destino, de modo que redirecionar `stdout` não desativa o destaque de erros que ainda chegam ao terminal. Os arquivos `logs/pipeline_*.log` recebem as linhas sem os estilos adicionados pela pipeline, mantendo o mascaramento de segredos.

O comportamento segue o [`styleText` nativo do Node](https://nodejs.org/download/release/v22.18.0/docs/api/util.html#utilstyletextformat-text-options): `NO_COLOR=1` ou `FORCE_COLOR=0` desativam as cores; `FORCE_COLOR=1` solicita cores também em consoles de IDE ou saídas redirecionadas. Use apenas uma dessas opções por execução para evitar configurações conflitantes. Não é necessário alterar `pipeline.config.ts`.

Exemplo no PowerShell, caso a IDE não seja reconhecida como terminal:

```powershell
$env:FORCE_COLOR = '1'
npm start
Remove-Item Env:FORCE_COLOR
```

---

## Execução no Windows e Agendamento

Para o NLM, prefira `npm run nlm -- login` no Git Bash, CMD ou PowerShell. Não é necessário editar o `PATH`. Se precisar chamar a instalação gerenciada diretamente, a sintaxe depende do terminal:

| Terminal | Comando na pasta do projeto |
| :--- | :--- |
| Git Bash | `./.pipeline-tools/bin/nlm.exe login` |
| CMD | `".\.pipeline-tools\bin\nlm.exe" login` |
| PowerShell | `& ".\.pipeline-tools\bin\nlm.exe" login` |

No Bash, um caminho Windows com barras invertidas sem aspas perde essas barras durante a interpretação do comando. Use barras `/`, como `"D:/Meu Projeto/.pipeline-tools/bin/nlm.exe" login`. No `.env`, prefira `NLM_BIN=D:/Meu Projeto/.pipeline-tools/bin/nlm.exe`; o wrapper trata o valor inteiro como o caminho do executável. Caminhos de unidade do Git Bash, como `/d/Meu Projeto/nlm.exe`, também são aceitos pela resolução de executáveis quando o Node está rodando no Windows.

O script `run-pipeline.bat` detecta automaticamente seu próprio diretório (`%~dp0`), configura UTF-8 (`chcp 65001`) e repassa todos os argumentos para o `pipeline.js`:

```bat
:: Execução manual (exibe "Pressione qualquer tecla para continuar" ao final)
run-pipeline.bat --group squad-core --upload-concurrency 4

:: Execução automatizada via Agendador de Tarefas do Windows ou CI (sem pausa)
run-pipeline.bat --no-pause
```

---

## Artefatos Gerados e Convenção de Nomes

### Estado incremental e histórico em SQLite

O [armazenamento local em SQLite](docs/workflow-storage.md) é opcional por diretório. Ele preserva as reservas de consulta e sustenta o [ciclo durável de agentes](docs/workflow-lifecycle.md): a demanda e a tentativa são salvas antes do despacho, especialistas usam contexto e resultados por referência, e o serviço valida a próxima etapa. A raiz recupera o andamento pelo workflow_id, com revisão, resumo e pendências. O modo legado por arquivos continua ativo até a migração; uma execução já durável não muda de modo após falha. Com os processos parados e uma cópia de segurança, execute na raiz do checkout atualizado

```sh
node tools/workflow-storage.ts migrate
node tools/workflow-storage.ts status
```

Reinicie o servidor `workflow-contract` após a migração e habilite as ferramentas indicadas por perfil. A migração atualiza os schemas 1 a 4 para o 5 com backup. Os guias cobrem retomada, vínculo dos helpers, bases externas, métricas e limpeza. Os arquivos de entrada, anexos e relatórios continuam necessários; G11 preserva a apresentação integral ao desenvolvedor.

### Fontes publicadas

Cada tarefa usa `hybrid`. O código selecionado pelo Repomix vai para `<sourceName>-code.md`. O índice, as integrações disponíveis e o grafo do CodeGraph vão para `<sourceName>-context.md`. Uma execução apenas com grafo produz somente contexto. Sem grafo, o contexto continua trazendo o índice.

Cada categoria é dividida separadamente pelos limites de palavras e bytes. Por exemplo, uma tarefa pode gerar `<sourceName>-code-parte-a.md`, `<sourceName>-code-parte-b.md` e `<sourceName>-context.md`. A sequência passa de `-parte-z` para `-parte-aa`. `sourcePrefix` e a distinção entre branches continuam compondo `sourceName`.

O código cita repositório, snapshot, caminho e linhas físicas como `L000003`. Snapshots Git incluem commit completo, árvore e links permanentes para repositórios do GitHub. Um snapshot local identifica os bytes congelados e omite a associação a commit. Linhas vazias e indentação são preservadas. O manifesto registra BOM, padrão de newline, quantidade de linhas e SHA-256 dos arquivos incluídos. Uma linha dividida mantém o número original e os offsets de continuação em unidades UTF-16.

O grafo identifica definições e relações com as limitações do analisador. A linha de definição localiza o símbolo. A linha exata de chamada fica indisponível no grafo e a confiança permanece um escore do analisador. Um destino sintético de chamada dinâmica registra uma lacuna de resolução. O índice interno associa caminhos, símbolos e linhas a IDs de evidência e registra exclusões conhecidas. Quando o Repomix apenas omite um arquivo, o índice registra `not_exported_by_repomix`.

Os parâmetros `packaging` e `graphFormat` são opcionais em `defaults`, no grupo ou no repositório de `pipeline.config.ts`. Os únicos valores aceitos são `hybrid` e `compact`, respectivamente. Omitir ambos produz o mesmo resultado. Tanto a geração local como as publicações nos destinos `baseline` e `intelligent` seguem esse padrão.

Cada parte que contém relações traz as definições completas dos símbolos que usa. Por exemplo, `S8 Pedido.salvar vendas/Pedido.ts L42` remete ao símbolo `S8` da mesma parte. A definição registra o caminho completo. As relações ficam agrupadas pela origem e mantêm os atributos do analisador, inclusive `target: null` quando o destino é desconhecido. Símbolos isolados, código, integrações e índice continuam disponíveis. A relação e as definições necessárias precisam caber juntas. Se excederem o limite de uma parte vazia, a geração falha sem cortar o registro.

Com o CodeGraph ativo, o manifesto registra `packaging.policy` como `hybrid` e `packaging.graphFormat` como `compact-v1`. O campo `graphFormat` fica ausente no manifesto sem grafo. Para conferir documentos, palavras e bytes antes de publicar, gere com `--skip-upload`. Consulte o [roteiro de avaliação](eval/README.md) para validar citações e respostas.

O corte de código procura a fronteira de símbolo mais próxima do alvo de 120 linhas, com tolerância de 15 linhas. Os limites de palavras e bytes prevalecem. Cada relação do grafo ocupa um registro com as referências resolvidas na própria parte. Para usar uma geração anterior em `compact-v2`, regenere as fontes com `--skip-upload` e valide o novo lote antes de publicá-lo.

Ao comparar duas versões do gerador, mantenha as revisões, os perfis e as ferramentas fixos. Verifique o SHA-256 de cada arquivo com seu próprio manifesto. Mudanças no produtor podem alterar `generator` e `generation_id` no cabeçalho mesmo quando o conteúdo é equivalente. Para medir essa equivalência, compare os nomes, a divisão em partes e todos os demais bytes, sem modificar os arquivos ou substituir os hashes de integridade.

### Codificação dos arquivos de origem

O padrão `sourceEncoding: 'auto'` trata cada arquivo separadamente. O gerador reconhece BOM de UTF-8, UTF-16 e UTF-32, aceita UTF-8 válido e usa `chardet` para estimar outras codificações. A detecção pode errar, especialmente em textos curtos. Confira o campo `encoding` no inventário do manifesto e os acentos no Markdown.

Se um EJB mistura UTF-8 com ISO-8859-1, configure apenas a entrada dele em `repos` no `pipeline.config.ts`.

```ts
{ url: 'https://example.org/equipe/legado-ejb.git', sourceEncoding: 'auto: iso-8859-1' }
```

Com `auto:<codec>`, o BOM tem prioridade. Sem BOM, o gerador preserva UTF-8 válido e usa o codec informado para os demais arquivos, sem consultar o `chardet`. Assim, até um comentário curto como `// mês` em ISO-8859-1 dispensa uma estimativa. O espaço depois de `auto:` é opcional.

Se todos os arquivos sem BOM usam a mesma codificação, indique o nome diretamente, por exemplo `sourceEncoding: 'ISO-8859-1'`. Esse modo aplica o codec mesmo a bytes que formariam UTF-8 válido. Ambos os modos aceitam codificações de texto do `iconv-lite`, como `windows-1252`, `Shift_JIS`, `GB18030` e `UTF-16LE`. O valor do repositório prevalece sobre o do grupo e o de `defaults`.

As regras de exclusão de `.gitignore`, `.ignore` e `.repomixignore` em UTF-8 são preservadas mesmo quando o código usa outro formato. Se o gerador não conseguir ler uma dessas regras por BOM, UTF-8 ou codificação explícita, ele interrompe a geração para evitar a inclusão indevida de arquivos.

O gerador converte apenas a cópia temporária usada pelo Repomix e pelo CodeGraph. Os arquivos de origem permanecem intactos. O SHA-256 no manifesto identifica os bytes originais. A conversão precisa reproduzir esses bytes na volta. Um arquivo selecionado sem leitura válida ou com texto divergente bloqueia o lote e preserva as fontes anteriores. Os caminhos Git continuam em UTF-8.

Symlinks, gitlinks e ponteiros Git LFS ficam fora dos bytes materializados. `enableRepomix` e `enableCodegraph` são independentes. O modo `graph_only` descreve a cobertura do analisador, sem publicar corpos.

Os documentos canônicos e `manifest.json` ficam em `repos/.artifacts/<tarefa>/<geração>/`. O log informa os caminhos, a quantidade de documentos, os limites efetivos e o tamanho de cada parte com o envelope de transporte. Use `npm start -- --skip-upload` para inspecionar a geração no disco sem acessar o NotebookLM. Os `.md` de execuções antigas que ainda estiverem dentro dos clones são arquivos legados. O manifesto fica no disco e associa as evidências e os hashes aos Markdown enviados.

`EMPTY_CODE_COVERAGE` indica que o Repomix selecionou zero arquivos ou que o manifesto apresenta cobertura de código ausente ou inconsistente. A pipeline interrompe a publicação, preserva as fontes anteriores e mantém `.pipeline-state.json`. Ao ajustar a seleção, mantenha esse arquivo para que a próxima execução use o histórico incremental e reavalie o fingerprint.

| Configuração herdável | Padrão | Efeito |
| :--- | :--- | :--- |
| `limits` | Margens seguras da configuração | Código usa `rmMaxBytes` e `rmMaxWords`, grafo usa `dbMaxBytes` e `dbMaxWords`, e o modo combinado usa o menor teto de cada unidade. Os tetos cobrem o documento inteiro e o envelope de transporte. |
| `moduleRoots` | `[]` | Define títulos internos de código. Se várias raízes corresponderem ao arquivo, vale a mais específica. |
| `packaging` | `'hybrid'` | Separa código e contexto em fontes distintas. |
| `graphFormat` | `'compact'` | Reutiliza definições de símbolos dentro de cada parte do grafo. |
| `targetSourceWords` | Campo legado | Configurações antigas são aceitas com um aviso por execução. A divisão usa os tetos de `limits`. |
| `notebookSourceLimit` | `50` | Capacidade de planejamento. Ajuste ao limite real da conta e use o mesmo valor para todas as tarefas daquele notebook. |

Os limites são herdados por campo. A configuração do repositório prevalece sobre a do grupo, depois vêm `defaults` e os limites seguros. Continuam valendo os tetos físicos de 200 MB e 500.000 palavras.

Perfis Repomix personalizados devem manter a verificação de segurança habilitada e omitir `input.processors` ou deixá-lo vazio. Desabilite compressão, remoção de comentários ou linhas vazias, numeração pelo Repomix e truncamento de Base64. A pipeline controla estilo JSON, caminho de saída e caminhos relativos ao alvo. Padrões `directoryStructureOnly` ficam sem corpo.

### Publicação e migração

Para migrar, remova valores antigos de `packaging` e `graphFormat` ou defina `hybrid` e `compact` em todos os níveis onde esses campos aparecem. Se usar o destino experimental, remova `NOTEBOOK_INTELLIGENT_PACKAGING` ou configure `NOTEBOOK_INTELLIGENT_PACKAGING=hybrid`. Nos scripts locais, omita `--local-packaging` ou use `--local-packaging hybrid`. Valores incompatíveis são recusados.

A atualização do gerador muda a identidade da geração e pode republicar projetos sem mudança no código de origem. Confira a capacidade para as partes novas e as fontes antigas ainda ativas. Preserve `.pipeline-state.json` e `repos/.artifacts/` para reconciliar pendências. O estado permanece na versão 2 e a recuperação de publicação continua lendo manifestos nas versões 1 e 2. Para indexação local, gere novamente os artefatos que usavam formatos anteriores.

O estado separa `artifactKey`, `displayTitle`, `localPath` e o `sourceId` remoto. O arquivo de staging já tem o basename limpo. Um marcador textual no corpo registra a operação, a tarefa, o artefato, o snapshot, a geração e o digest. O digest canônico cobre o documento sem esse envelope de transporte. A pipeline localiza, renomeia e confirma o conteúdo de cada fonte pelo ID.

Executar `npm start` novamente reconcilia as fontes remotas antes de criar novos uploads. Quando tarefa, artefato, snapshot, geração e digest correspondem ao marcador, a fonte existente é reutilizada. Isso também recupera fontes do projeto quando o registro local de publicação não está disponível. O título, sozinho, não comprova propriedade: uma fonte homônima sem identidade comprovada é preservada e bloqueia uma nova criação com o mesmo título quando não há uma fonte gerenciada reutilizável.

Uma geração local já concluída continua usando o manifesto e os artefatos em cache, mas verifica as fontes no notebook antes de retornar `PULADO`. A verificação pode reparar duplicatas comprovadas sem executar novamente os geradores. Se o lote já estava pronto e não houve mutação ou nova espera, reutiliza a prova de identidade obtida na mesma tentativa, sem buscar o mesmo conteúdo remoto duas vezes. O parser do marcador aceita as quebras de linha e os blocos de texto devolvidos pela CLI, preservando a validação de todos os campos da identidade.

As cópias redundantes e as gerações anteriores comprovadas são removidas depois que o lote alvo está pronto e verificado. Além da recuperação de uploads pendentes terminalmente falhos descrita abaixo, se faltar capacidade para a substituição, o pipeline só pode antecipar a remoção de cópias estritamente equivalentes: mesmo proprietário, artefato, snapshot, geração e digest, com uma cópia pronta preservada e reconferida antes de cada exclusão. Se essa redução ainda não permitir o novo lote, nenhuma exclusão antecipada é feita. Versões distintas não são tratadas como duplicatas apenas por compartilharem o nome. A publicação continua sem transação remota; uma atualização real pode mostrar a versão antiga e a nova temporariamente até a confirmação do lote.

Um estado `PARCIAL` conserva intenções e IDs. Com ID conhecido, a próxima execução retoma indexação, título ou verificação. O orçamento de espera pela indexação é de 10 minutos por tentativa de confirmação do lote, medido pelo relógio monotônico. IDs não visíveis têm uma janela de 60 segundos a partir da primeira observação da ausência nesta tentativa; uma pendência que já registrou ausência é conferida novamente e interrompida sem esperar outro ciclo de 10 minutos. Não se inicia outra listagem se restarem menos de 10 segundos úteis. O estado `visibility_timeout` e `firstMissingAt` distinguem ausência de processamento, sem usar data de upload como prazo. O timestamp original do upload continua preservado no journal. A listagem durante a espera recebe o menor orçamento entre o prazo restante de indexação e a política de leitura. A espera começa em 5 segundos, dobra sem mudança até 30 segundos e volta a 5 quando houver progresso. O log informa quantidade pronta, prazo restante e títulos/IDs em falha terminal. O encerramento de subprocessos e operações fora da espera ainda podem acrescentar tempo. Para IDs pendentes conhecidos que ainda não estão prontos, a leitura do marcador é adiada até a prontidão; a confirmação do conteúdo continua obrigatória antes de remover versões anteriores. Se o retorno da criação foi perdido, a pipeline só adota um ID novo em relação ao baseline quando o marcador corresponde de forma inequívoca. Se várias fontes tiverem exatamente o mesmo marcador de operação, uma cópia pronta é escolhida de forma determinística e as redundantes só são limpas após confirmar o lote. Falha de leitura ou ausência de uma cópia pronta entre múltiplos resultados mantém a pendência sem repetir o upload. Uma criação indeterminada pode exigir inspeção do estado e das fontes remotas antes que o lote avance. A limpeza usa a lista durável de IDs e confirma a ausência dos antigos.

**Recuperação de IDs ausentes:** uma listagem sem um ID não comprova exclusão. Primeiro a reconciliação procura fontes equivalentes com marcador válido. Se o ID continuar ausente, o lote permanece PARCIAL e o log informa os IDs e o procedimento. Confira a instância, o perfil NLM e a listagem local antes de autorizar a substituição. Não apague o journal, não use --force como recuperação e não exclua fontes manualmente.

```sh
npm run --silent nlm -- --version
npm run --silent nlm -- source list "ID_DO_NOTEBOOK" --json
npm start -- --repo nome-do-repositorio --recover-missing ID_PENDENTE_1,ID_PENDENTE_2
```

Use somente os IDs efetivamente ausentes identificados no journal/log e o filtro correspondente. A autorização é pontual: o pipeline recusa IDs desconhecidos, ambíguos, ativos ou fora do filtro. A recuperação confere recibo/identidade e digest local quando disponível, refaz a listagem, consulta o ID diretamente e exige resposta fulltext válida sem metadados/conteúdo, não um erro de leitura, e refaz a listagem antes de substituir. Títulos sem marcador não autorizam adoção. Uma resposta vazia continua inconclusiva; a opção explícita aceita o risco residual de reaparecimento posterior. Nenhuma exclusão é realizada por ausência. A intenção anterior fica em `unresolvedUploads` no estado v2, mesmo após confirmar a nova geração. Se a fonte reaparecer, somente prova atual do marcador permite reutilização/limpeza. Se a recuperação for registrada e a execução interrompida antes do upload, retome sem repetir a autorização já consumida. O status OK se refere à geração atual confirmada; o log informa recibos antigos ainda não observáveis. A espera continua exclusiva por notebook para proteger capacidade e limpeza, mas não repete o prazo integral para IDs ausentes.

**Recuperação de status 3:** em uma nova tentativa, somente um upload pendente com recibo de criação válido, ID exclusivo que não pertence ao baseline, às fontes ativas ou às adotadas, identidade correspondente ao manifesto e status 3 confirmado em listagem atualizada pode ser descartado antes da substituição. O título também deve corresponder. O corpo de um documento terminal pode estar indisponível; nesse caso a autoridade para o descarte é o recibo durável de criação, não o título. Registra-se `retiring_failed` antes de excluir e confirma-se a ausência antes de liberar nova criação. Uma interrupção mantém o recibo para retomada. Fontes ativas, IDs indeterminados, erros de transporte, ausência sem intenção de descarte e status desconhecido não autorizam exclusão. A substituição de um upload com falha é limitada a uma por artefato por tentativa; se falhar novamente, permanece `PARCIAL` para investigação. A limpeza de fontes anteriores só ocorre após confirmação do lote novo.

Se uma pendência antiga tiver um manifesto com cobertura de código vazia, a execução falha e registra o identificador da geração e o caminho do manifesto. As fontes remotas e o estado incremental, incluindo a geração ativa, a pendência, as intenções e seus IDs, ficam preservados para investigação.

A migração de fontes fragmentadas usa os IDs gerenciados em `.pipeline-state.json`. Mantenha esse arquivo e os manifestos antigos para a retomada. Uma geração pendente válida que parou por capacidade antes do primeiro upload pode dar lugar à nova geração híbrida. Com o manifesto anterior disponível, uploads já iniciados normalmente são retomados antes da nova geração. Se a pendência anterior contém falha terminal registrada ou IDs ausentes explicitamente autorizados, todos os IDs são conhecidos, não há limpeza iniciada e a identidade do manifesto anterior é válida, a geração atual pode substituí-la após reconciliar os IDs restantes, evitando reenviar artefatos obsoletos.

Se o diretório ou manifesto anterior desapareceu, uma nova geração válida pode substituir a pendência quando todos os uploads iniciados têm IDs conhecidos e ainda não existe registro de limpeza. A pipeline valida a identidade de cada intenção, lista o notebook e confere o marcador completo de cada ID ainda presente. IDs ausentes seguem a mesma política de recuperação explícita e preservação de recibos, mesmo sem manifesto anterior; uma correspondência exata de marcador permite reconciliação sem novo upload obsoleto. Falha de leitura ou marcador divergente interrompe a recuperação e preserva o estado anterior. Títulos iguais não comprovam propriedade.

Após essa conferência, a pipeline grava atomicamente a nova pendência, mantém as fontes ativas e transfere os IDs comprovados para o campo `legacyOwnedIds`, que também conserva IDs gerenciados de gerações anteriores. O lote novo segue o mesmo controle de capacidade, prontidão e conteúdo; só depois da confirmação suas fontes anteriores são removidas. Esses IDs continuam registrados se faltar capacidade ou se a execução for interrompida, inclusive quando outra geração substituir uma pendência sem novos uploads. O log informa quantos IDs foram comprovados e quantos estavam ausentes.

A pipeline também reconhece o namespace legado completo `--sync-<owner>-<UUID>` emitido para a tarefa. Fontes manuais, inclusive homônimas, são preservadas. O pico de capacidade soma todas as fontes já existentes no notebook e as partes novas ainda a enviar. Os IDs antigos são removidos depois da confirmação do lote novo.

A fixture de 12 perguntas, o protocolo de comparação e o comando para pontuar citações de respostas JSON/JSONL estão no [guia de avaliação](eval/README.md).

O `GIT_TOKEN` é disponibilizado apenas ao Git nas operações de rede HTTP(S) e o cabeçalho é restrito à origem configurada. Redirecionamentos HTTP são desabilitados quando esse token é usado. As credenciais do NotebookLM fornecidas em variáveis `NLM_*` ou `NOTEBOOKLM_*` são encaminhadas à CLI `nlm`.

---

## Integrações entre Projetos

O mapa é habilitado por padrão quando há seleção de código (`enableRepomix`). Ele usa TypeScript Compiler API, CST Java, AST YAML/JSON e análise XML com namespaces para coletar fatos sem executar as aplicações. A reconciliação ocorre somente entre projetos do mesmo `notebookId` e `integrations.environment`. A relação publicada inclui regra de resolução, configuração utilizada e evidências literais das pontas: repositório, snapshot, commit quando disponível, arquivo, linhas físicas e hash original.

### Ordem de execução e concorrência

Para dez repositórios com `concurrency: 4`, a pipeline primeiro sincroniza os dez, usando até quatro operações Git simultâneas. Depois prepara os fatos locais dos dez com o mesmo limite de concorrência. A reconciliação global recebe todo o conjunto preparado antes de gerar os documentos finais e publicar. Assim, uma chamada encontrada no último repositório pode aparecer também no artefato do primeiro, com as evidências e revisões correspondentes.

```bash
npm start -- --concurrency 4
```

Os logs identificam as quatro fases e suas conclusões. A mensagem `[INTEGRAÇÕES LOCAIS] Descoberta executada no snapshot selecionado` registra a nova extração de cada projeto; o resumo de relações globais aparece após concluir a preparação do conjunto. O limite de concorrência controla quantos projetos trabalham ao mesmo tempo dentro de cada fase.

As referências Git são fixadas individualmente na fase de sincronização e utilizadas na preparação posterior. Isso registra quais revisões foram analisadas; não representa uma transação Git simultânea entre origens independentes. Com `--skip-git`, os snapshots registram os arquivos locais capturados na preparação.

Filtros como `--repo` e `--group` definem os participantes da execução. Projetos habilitados do mesmo notebook e ambiente que ficaram fora do filtro são registrados como indisponíveis nesse conjunto. Para analisar as integrações dos dez projetos juntos, selecione os dez numa única execução e use `--concurrency 4` para limitar o trabalho paralelo. Catálogos de notebooks ou ambientes inteiramente fora da seleção permanecem intactos.

### Configuração

O objeto `integrations` herda valores de `defaults`, grupo e repositório, nessa ordem. Propriedades e campos RabbitMQ são combinados por chave; `httpBaseUrls` é substituído pela lista mais específica.

| Campo | Padrão | Uso |
| :--- | :--- | :--- |
| `enabled` | `true` | Desabilite com `false` para publicar somente código/grafo/índice. |
| `environment` | `'default'` | Um perfil explícito por tarefa, por exemplo `'homolog'`. Separa conjuntos e seleciona configurações de ambiente suportadas. Não significa ambiente de produção descoberto. |
| `serviceId` | Slug do repositório | Identidade lógica para clientes como Feign; informe o nome efetivamente usado pelo código. |
| `httpBaseUrls` | `[]` | Origens/prefixos públicos atribuídos ao serviço, sem credenciais, query ou fragmento. Em HTTP, o prefixo é retirado antes de comparar a rota. Em SOAP, identifica o projeto provedor antes de comparar endereço e assinatura da operação. |
| `properties` | `{}` | Overrides explícitos de propriedades não secretas usadas pelos extratores. Valores dinâmicos não resolvidos permanecem lacunas. |
| `rabbitmq.broker` | `null` | Identidade comum do broker, quando não comprovada pela configuração selecionada. Não abre conexão com RabbitMQ. |
| `rabbitmq.virtualHost` | `null` | Virtual host explícito. Ausência não é assumida como `'/'`. |

Exemplo de fragmentos para integrar à configuração existente:

```typescript
// defaults ou grupo dos projetos que compartilham o ambiente:
integrations: {
    enabled: true,
    environment: 'homolog',
    rabbitmq: { broker: 'rabbit-soma-homolog', virtualHost: '/soma' },
},

// overrides do repositório que expõe a API:
integrations: {
    serviceId: 'orders-api',
    httpBaseUrls: ['https://api.example.invalid/orders-service'],
},
```

Nesse exemplo, `https://api.example.invalid/orders-service/orders` pode corresponder ao endpoint `/orders` daquele serviço se método e restrições forem compatíveis. Caminhos iguais em projetos distintos, sozinhos, não comprovam uma integração. Bases relativas, gateways com reescrita não declarada e identidades ambíguas ficam sem resolução afirmativa. Os aliases configurados manualmente aparecem como configuração explícita; não recebem linhas fictícias de um arquivo de aplicação.

O extrator lê somente arquivos autorizados pelo Repomix. Para aproveitar contratos e configuração, inclua explicitamente os arquivos relevantes no perfil: `application*.yml`, `.properties`, `angular.json`, ambientes Angular e contratos OpenAPI/AsyncAPI/WSDL, conforme o projeto. Os perfis de backend Spring Boot e EJB fornecidos incluem `**/*.wsdl`; perfis personalizados precisam incluir seus próprios contratos. Mantenha as verificações de segurança e exclusões de segredos. O extrator não usa variáveis do computador para preencher silenciosamente placeholders da aplicação, não busca referências remotas e não executa SpEL. O `pipeline.config.ts` continua com sua interpolação de configuração já existente.

### Cobertura e significado das relações

| Entrada | Cobertura implementada | Limitações explícitas |
| :--- | :--- | :--- |
| Angular/TypeScript | `HttpClient` com importação/tipo comprovado, injeção por construtor ou `inject`, constantes e substituições de ambiente Angular selecionadas. | Wrappers sem tipo comprovado, valores reatribuídos e configurações ausentes não recebem destino confirmado. |
| Spring HTTP | Mappings de classe e método, Feign e chamadas identificáveis de `RestTemplate`, com método, rota e restrições declaradas. | RestClient, WebClient, Kotlin, reflexão, mappings herdados e expressões não suportadas são lacunas. A análise é estática. |
| Spring AMQP | Publicações, filas, exchanges, bindings e listeners; reconciliação `direct`, `topic`, `fanout` e exchange padrão. | Exige broker/vhost conhecidos. `headers`, topologia dinâmica e factories customizadas não são tratados como rotas comprovadas. |
| OpenAPI/AsyncAPI | Declarações de interfaces/operações, referências locais e configuração compatível. | A base permanece `contract`: contrato não comprova implementação, publicação de mensagem nem execução remota. |
| Spring-WS | Endpoints com `@PayloadRoot`/`@SoapAction` e chamadas identificáveis de `WebServiceTemplate`/`WebServiceOperations`, com URL e callback de ação comprovados. | URI padrão, wrappers e callbacks dinâmicos exigem evidência adicional; expressões não resolvidas permanecem lacunas. |
| JAX-WS legado e Jakarta | Metadados `javax`/`jakarta` de `@WebService`, `@WebMethod`, wrappers e bindings; interfaces são contratos e classes concretas são código. Chamadas tipadas à interface selecionada conservam a evidência da invocação. | O endereço do cliente exige configuração direta de `BindingProvider` imediatamente antes da chamada. A presença de um cliente gerado, de `wsdlLocation` ou de um nome de método não comprova uma chamada. |
| Clientes SOAP legados dinâmicos | Chamadas SAAJ `SOAPConnection.call` conservam o endereço comprovado; Axis/CXF/JAX-RPC/Dispatch reconhecidos recebem diagnóstico explícito. | Payloads, callbacks, reflexão e contratos dinâmicos não são adivinhados. Esses casos ficam sem resolução afirmativa quando falta evidência da operação. |
| SOAP sobre HTTP | Chamadas HTTP selecionadas com `SOAPAction` e `text/xml`, ou `application/soap+xml` com parâmetro `action`, preservando URL, headers e linhas originais. | XML genérico não é classificado como SOAP. Ações conflitantes, opções dinâmicas e métodos não suportados ficam sem resolução afirmativa. |
| WSDL 1.1 | Bindings SOAP 1.1/1.2, endereço de porta, operação, ação, serviço, portType e QName de entrada `document/literal` com uma parte `element`. | Contratos têm base `contract`. Referências importadas, DTD, WSDL 2.0, RPC/encoded e payloads não suportados são lacunas explícitas; não há busca remota nem execução de entidades. |

`resolved` significa correspondência estática dentro do escopo analisado. `ambiguous` indica candidatos conflitantes; `unresolved`, evidência insuficiente; `unsupported`, uma regra ou construção ainda não suportada. Uma rota RabbitMQ representa destino potencial. Consumidores da mesma fila podem competir; não se afirma que todos receberam uma mensagem. O código original e suas coordenadas continuam disponíveis para o modelo conferir cada conclusão.

### SOAP e serviços legados

Para atribuir um endpoint SOAP ao projeto provedor, configure sua base pública. Exemplo no repositório que oferece o serviço:

```typescript
integrations: {
    serviceId: 'legacy-orders',
    httpBaseUrls: ['https://legacy.example.invalid/services/orders'],
},
```

A correspondência exige uma ação SOAP, um QName de payload ou a combinação de operação e QName de portType. QNames com o mesmo nome local e namespaces diferentes são identidades diferentes; prefixos XML não definem a identidade. Campos conhecidos que se contradizem, como ação, versão SOAP ou endereço, impedem uma resolução afirmativa. Nomes de métodos semelhantes não ligam projetos automaticamente.

Um WSDL copiado em um cliente não transforma esse cliente no provedor. Quando endereço e assinatura correspondem a um provedor explicitamente configurado, a relação pode apontar a um contrato declarado, mantendo essa distinção. Se o contrato também corresponde a um handler selecionado, suas evidências corroboram o código — por exemplo, ligando `SOAPAction` ao `@PayloadRoot` por meio do QName do elemento de entrada.

As regras seguem os conceitos de [binding, operação e endereço do WSDL 1.1](https://www.w3.org/TR/wsdl.html), dos [mappings de Spring-WS](https://docs.spring.io/spring-ws/docs/current/reference/html/) e dos [metadados Jakarta XML Web Services](https://jakarta.ee/specifications/xml-web-services/4.0/jakarta-xml-ws-spec-4.0). Tecnologias legadas fora dos padrões reconhecidos, como integrações JMS, EJB remoto, JNDI ou mainframe específicas da aplicação, continuam exigindo extratores próprios; a ausência de uma relação não comprova ausência de integração.

### Atualizações, cache e publicação parcial

Cada execução refaz a descoberta de integrações dos projetos habilitados e selecionados, mesmo quando os clones já existem e o commit não mudou. A pipeline captura o snapshot, aplica novamente a seleção e a verificação de segurança do Repomix, executa os extratores e reconcilia o conjunto antes de decidir se pode reutilizar a geração. `--skip-git` também refaz a análise, usando as cópias locais disponíveis; ele apenas dispensa a sincronização Git.

O cache de fatos de versões anteriores, em `repos/.integration-cache/`, deixou de ser consultado. Clones, estado de publicação e artefatos canônicos continuam reaproveitáveis. Quando fatos, projeções e demais entradas permanecem iguais e as fontes remotas já estão reconciliadas, não há novo upload nem remoção de fontes. A verificação remota continua podendo reparar fontes ausentes ou duplicatas comprovadas. Mudar somente B pode atualizar o artefato de A quando a relação de A depende de B. A descoberta consome novamente processamento local de seleção e análise; `concurrency` continua limitando esse trabalho.

O fingerprint do gerador conserva os módulos que podem alterar os artefatos, excluindo módulos exclusivos de publicação, persistência e logs. A versão NLM é diagnosticada separadamente e não participa da identidade dos artefatos. A mudança desta política pode invalidar uma vez gerações anteriores; preserve o journal. Configurações, versões das ferramentas geradoras e dependências continuam participando da identidade da geração. Ao atualizar um extrator, o próximo `npm start` usa suas regras atuais e pode gerar artefatos com novos achados mesmo com os mesmos commits dos repositórios. Não é necessário `--force` para reconhecer essa evolução. A identidade dos artefatos é determinística e não inclui o horário da execução.

O catálogo fica em `repos/.integrations/<conjunto>/catalog.json` e o recibo local da publicação em `publication.json`. Esses JSON não são enviados ao notebook. As integrações entram no Markdown do próprio projeto e contam nos mesmos limites de palavras, bytes e transporte. Não há fonte adicional por protocolo, diretório ou integração.

A confirmação e a recuperação continuam organizadas por projeto, com retomada de pendências e preservação das fontes antigas até confirmar as novas. As fontes podem ficar visíveis progressivamente durante o envio; não existe transação remota envolvendo todos os projetos. O recibo só marca `complete: true` quando todas as publicações participantes estão confirmadas e nenhum projeto do conjunto ficou indisponível. Execuções filtradas, projetos com análise desabilitada, ou falhas de preparação podem deixar esse recibo parcial. A geração com `--skip-upload` preserva os recibos de publicação remota e usa um catálogo próprio no SQLite. Consulte o estado e os logs antes de concluir que todas as revisões referenciadas já chegaram ao notebook.

Se a sincronização de um projeto falhar, a pipeline registra a falha e preserva as fontes anteriores desse projeto. Os demais podem concluir com cobertura explicitamente parcial. Uma cópia antiga do projeto que falhou não é usada para declarar que a sincronização foi concluída. Falhas e interrupções ficam visíveis nos resultados por projeto e no recibo do conjunto.

Depois de atualizar, execute `npm ci` para instalar os parsers fixados. A nova identidade do gerador pode republicar uma vez as fontes existentes. Preserve `.pipeline-state.json` e `repos/.artifacts/` para retomada. Para inspecionar o resultado antes de publicar:

```bash
npm start -- --skip-upload
```

O [roteiro de avaliação de integrações](eval/integrations/README.md) separa testes determinísticos da extração/empacotamento das perguntas que precisam ser aplicadas ao Gemini. Este mapa melhora as evidências disponíveis; não garante acerto universal do LLM nem comprova comportamento observado em produção.

---

## Boas Práticas

1. **Nunca versione arquivos locais/sensíveis**: Mantenha `.env`, `pipeline.config.ts`, `.pipeline-state.json`, `pipeline.lock`, `logs/` e `repos/` no `.gitignore`. Versione apenas `.env.example`, `pipeline.types.ts` e `pipeline.config.example.ts`.
2. **Use união literal para `TProfile`**: Ao declarar `type ProjectProfile = 'springboot' | 'angular' | ...` no `pipeline.config.ts`, qualquer erro de digitação em `profile` ou `defaultProfile` será sinalizado imediatamente pelo editor.
3. **Crie novos perfis em `configs/`**: Ao adicionar uma nova stack (ex.: Python, Go, React), crie um par `.codegraphrc-<stack>.json` e `repomix-<stack>.config.json` dentro de `configs/` e registre-o na seção `profiles`.
4. **Ajuste as concorrências com equilíbrio**:
   - Use `PIPELINE_CONCURRENCY` entre `2` e `4` para não esgotar memória RAM durante execuções simultâneas do `repomix` e `codegraph`.
   - Use `UPLOAD_CONCURRENCY` entre `3` e `6` para acelerar envios de múltiplos arquivos sem provocar *rate limit* (`HTTP 429`) na API do NotebookLM.
5. **Distribua repositórios grandes entre notebooks**. Use `notebookId` por grupo e ajuste `notebookSourceLimit` à capacidade da conta.

---

## Implementação de correções aprovadas

Após a revisão humana da resposta, “Implemente A03” ativa validação, resolução das fontes, checkout independente, implementação, testes e revisão. Configure `IMPLEMENTATION_ROOT` conforme o [guia de implementação](docs/implementation.md). O PR exige autorização própria. Mantenha alterações de desenvolvimento fora de `repos/`, pois a sincronização pode redefinir os clones.

## Desenvolvimento e Validação

Instale as ferramentas de desenvolvimento com `npm ci`. O lockfile fixa as versões de TypeScript, tipos do Node, ESLint e Prettier. Os adaptadores de produção continuam usando módulos nativos do Node e as CLIs externas instaladas pelo setup.

```bash
npm run typecheck
npm run lint
npm run format:check
npm run test:workflow-coverage

# Exemplo de regressão focal de publicação e recuperação
node --test test/publication.test.ts test/pending-recovery.test.ts
```

O job `workflow-contract (100%)` roda em cada push e pull request com Node 24.15.0. Use essa versão para reproduzir a medição do V8. Cada arquivo precisa atingir **100% de linhas, funções e ramificações**. O CI compara as contagens inteiras, sem arredondamento. Uma única linha, função ou ramificação sem cobertura já reprova o job, assim como um módulo ausente do relatório.

O comando inclui automaticamente `tools/workflow-*.ts` e cobre também `src/infrastructure/persistence/workflow-db.ts`, `tools/agent-communication.ts`, `tools/compare-agent-evals.ts` e `tools/discovery-receipt.ts`. Ao extrair lógica do MCP para outro caminho, inclua o módulo em `sharedModules` em [test/coverage-workflow.ts](test/coverage-workflow.ts). O relatório mede execução de código com testes locais e integrações simuladas. A homologação no host continua separada.

Escolha localmente os testes afetados pela mudança. A validação ampla roda no GitHub Actions: checagem de tipos, lint, formatação e a suíte completa em Windows e Linux com Node 22.18 e 24. A integração instala a versão real do Repomix 1.19.0 e usa uma CLI NotebookLM simulada; não publica fontes em uma conta real. Os testes de terminal executam Bash no Linux e Git Bash e CMD no Windows, incluindo caminhos com espaços e acentos, argumentos, ambiente UTF-8 e códigos de término. `npm test` é o comando da suíte utilizado pelo CI.

Dados externos entram como `unknown` e são validados antes de se tornarem contratos internos. O compilador verifica também acessos possivelmente ausentes e propriedades opcionais. Novos módulos devem usar imports ESM com extensão `.ts` e somente sintaxe TypeScript apagável, compatível com o runtime nativo. Fixtures JavaScript em `eval/fixtures/` representam o código analisado e continuam nesse formato.

---

## Troubleshooting

- **Erro `Arquivo de configuracao nao encontrado: .../pipeline.config.ts`**:
  - Copie `pipeline.config.example.ts` para `pipeline.config.ts` (o arquivo é ignorado pelo Git para manter suas configurações locais isoladas).
- **Executável `nlm` ausente ou incompatível**. Execute `npm run setup` ou aponte `NLM_BIN` para um executável já instalado. Rode `npm run doctor` para conferir a interface selecionada.
- **`command not found` no Git Bash ao colar um caminho Windows**. Use `npm run nlm -- login`. O `PATH` e a sintaxe manual do terminal não são necessários para a instalação gerenciada.
- **`WinError 123` com `$(cygpath ...)` no caminho**. O valor é texto de shell que chegou literalmente à CLI. O projeto reconhece esse formato na variável legada e usa o diretório local com um aviso. Configure `NLM_DATA_DIR=.pipeline-runtime/notebooklm` no `.env` para tornar a escolha explícita e execute `npm run doctor`.
- **Permissão de escrita negada no diretório NLM**. Configure `NLM_DATA_DIR` para um diretório gravável. O caminho relativo padrão acompanha o volume do projeto e não exige escrita no perfil de usuário do sistema. O doctor apresenta o diretório efetivo e identifica a falha antes de executar ou reinstalar a CLI.
- **NLM localizado, mas `doctor` retorna timeout ou código de erro**. O diagnóstico informa o subcomando que falhou, o tipo da falha e o final da saída de erro com credenciais mascaradas. Cada probe do NLM tem 60 segundos por padrão; os demais executáveis têm 20 segundos. Para uma inicialização lenta, use `npm run doctor -- --probe-timeout-ms 120000`; o valor se aplica a cada probe. Para observar a execução interativa da versão, use `npm run nlm -- --version`. Um timeout ou `exit 1` depois de localizar o executável exige analisar essa saída; não equivale a ausência do comando no `PATH`.
- **Timeout em `nlm source list` ou `source get` durante a pipeline**. As leituras têm 120 segundos por tentativa e retentativas transitórias com orçamento total de 360 segundos por chamada. Para ajustar esses valores, consulte [Leituras do NotebookLM](#leituras-do-notebooklm). Um erro de processo com `tempo limite excedido (30000 ms)` identifica o limite antigo da pipeline; uma mensagem `httpx.ReadTimeout` pode indicar o timeout HTTP interno da CLI, que é independente. Preserve o journal e confira o motivo no log antes de repetir a execução. `source list` não aceita a opção `--timeout` nas versões verificadas.
- **Sessão expirada ou notebook inacessível**. Execute `npm run nlm -- login` e confira se a conta autenticada tem acesso ao ID configurado.
- **Erro `Colisao de sourceName "..." no notebook "..."`**:
  - Ocorre quando o mesmo repositório aponta duas vezes para a mesma branch e o mesmo `notebookId`. Remova a duplicidade no `pipeline.config.ts` ou configure `sourcePrefix` / `branch` distintos.
- **Publicação parcial**. Consulte o log e preserve `.pipeline-state.json`. Sem intenções de upload nem registro de limpeza, uma nova geração válida pode substituir a pendência mantendo os IDs gerenciados já registrados. Com o manifesto anterior ausente, uploads com IDs conhecidos podem ser reconciliados pela identidade e pelo marcador remoto, conforme [Publicação e migração](#publicação-e-migração). Intenções sem ID, registro de limpeza anterior, manifesto inválido ou identidade não comprovada continuam exigindo recuperação do manifesto ou inspeção da pendência. A pipeline preserva o estado e as fontes nesses casos.
- **Fontes duplicadas após repetir `npm start`**. Atualize o projeto e execute novamente preservando `.pipeline-state.json` e `repos/.artifacts/`. O pipeline reaproveita documentos idênticos e remove somente cópias cuja propriedade pode confirmar. Se uma fonte homônima não tiver marcador válido, a execução informa a colisão e preserva essa fonte. Confira o caminho do arquivo de estado registrado no início do log; mudar de configuração, diretório de estado ou identidade da tarefa não autoriza excluir fontes apenas pelo nome.
- **`--skip-git ativo, mas pasta nao existe`**. A cópia local ainda não está disponível em `repos/`. Execute uma vez `npm start -- --repo <nome-do-repositorio>` sem `--skip-git` para clonar o projeto; depois retome o uso da opção se necessário.
- **Capacidade insuficiente**. Compare o pico informado no log com a capacidade real da conta. O notebook precisa comportar temporariamente o lote novo junto das fontes existentes.


## Suporte ao ecossistema com Copilot

O desenvolvedor escolhe o [notebook e as fontes](docs/notebook-selection.md) por investigação. A consulta pode abranger todos os projetos ou apenas grupos selecionados. Perguntas complementares mantêm essa seleção até que o desenvolvedor peça uma mudança.

Cada resposta do NotebookLM volta à raiz solicitante como [Markdown autocontido para avaliação](docs/copilot-notebook-support.md#ler-e-decidir). A raiz aguarda a decisão do desenvolvedor antes de seguir para validação ou entrega. Uma validação posterior pode reutilizar a consulta existente.

A [decisão arquitetural](docs/agent-architecture.md) descreve os contratos, as etapas e os controles de compatibilidade. Consulte o [registro e Pre-fetch](docs/agent-registry.md) para alterar agentes ou skills e a [exportação seletiva](docs/agent-export.md) para instalar o revisor ou o redator em outro workspace.

Para manter as instruções, edite os gatilhos no perfil e os recortes em [prefetch.yaml](.github/agents/prefetch.yaml). Rode `npm run agent:prefetch:generate` e `npm run agent:prefetch:check` e versione os [mapas derivados](docs/agent-registry.md#mapas-derivados). A [leitura alternativa](docs/context-mode.md#leitura-alternativa) é restrita a indisponibilidade técnica comprovada.

Antes de retomar uma base SQLite anterior ao schema 6, siga a [migração local](docs/workflow-storage.md).

O workspace oferece `agent-root` como entrada consultiva padrão, `agent-router` para triagem sem discovery, `source-discovery` para coleta focal de fontes externas (Jira atualmente), `prompt-engineer` para refinamento e publicação local validada antes de nova consulta e `notebooklm-consultant` para submissão/recuperação por referência (ID, SHA-256 e recibo de origem). O [catálogo](.github/agents/catalog.yaml) define as rotas; a raiz executa delegações planas e recebe recibos compactos. As regras globais ficam em [AGENTS.md](AGENTS.md); cada perfil define Pre-fetch essencial e condicional, com referências carregadas por papel/fase. A descoberta externa só integra a rota quando necessária. Consulte [papéis e roteamento](docs/agent-orchestration.md). O helper aguarda a resposta do NotebookLM com prazo limitado e reserva local. Consulte o [guia de configuração, uso e homologação no IntelliJ](docs/copilot-notebook-support.md). Drafts, preparações, reservas e resultados ficam em `.pipeline-runtime/consultations/` e não alteram as fontes nem o estado de publicação.

Todas as consultas ao NotebookLM usam o mesmo `nlm` do pacote `notebooklm-mcp-cli` configurado para a publicação. A consulta manual usa a conversa padrão da CLI. A preparada pede uma conversa nova e envia os IDs selecionados, incluindo fontes temporárias autorizadas. O helper não apaga o histórico. Veja [instalação e exemplos](docs/notebooklm-web-parity.md).


## Liderança técnica com Copilot

Use `agent-root` para soluções de demandas Jira com consulta única ao notebook e validação independente do código local pelo `lt-code-validator`. O router seleciona a rota TECHNICAL_LEAD conforme a intenção; a raiz não consulta Jira diretamente. O coletor e o consultor são compartilhados. Use o [guia LT](docs/technical-lead-workflow.md) para modelos, skills, evidências locais e homologação. A investigação é consultiva e não altera Jira, clones ou fontes. A modalidade de entrega pode delegar autoria Markdown ao `docs-engineer` e publicação textual ao `jira-publisher`, com alvo/payload autorizados e verificação. Consulte [entregáveis técnicos](docs/technical-deliverables.md) para configuração e limites.
