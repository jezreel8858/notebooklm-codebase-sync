# Escolher notebooks e fontes pelo chat

Use `agent-root`. Para começar, peça “Liste os notebooks e deixe-me escolher um” ou solicite diretamente a investigação. A rota `NOTEBOOK_CATALOG` termina após a listagem ou escolha. Quando há uma pergunta, o `prompt-engineer` faz a seleção antes de publicar a preparação. O desenvolvedor continua recebendo o Markdown integral para decidir o próximo passo.

## Como escolher

No [modo inteligente](intelligent-context.md), o lote comum identifica o notebook experimental e o prompt-engineer oferece uma recomendação local antes da decisão. A página de projetos reúne as categorias confirmadas do projeto. A página de grupos permite escolher só contexto ou código. Confira as limitações e a cobertura, especialmente com símbolos homônimos. Uma escolha explícita autorizada em outro notebook segue o seletor convencional.

- Escolha o notebook pelo título. Se houver homônimos, confira o identificador. Uma indicação inequívoca ou um único destino elegível dispensa a pergunta de notebook. Um destino explícito indisponível bloqueia a investigação.
- Com uma fonte, o agente informa e seleciona essa fonte. Com várias, escolha primeiro **Escolher por projeto**, **Usar todas**, **Pesquisar por título** ou **Escolher por grupo original**. Usar todas inclui todas as páginas e encerra a escolha. A pesquisa aceita um termo do título ou do nome exibido.
- Por projeto, marque uma ou mais opções, como **Backend · Arquivo (2 fontes)** e **UI · Orçamento (8 fontes)**. A lista segue a ordem alfabética dos nomes exibidos. Ações e navegação ficam separadas. Se dois nomes coincidirem, o número do primeiro grupo distingue as opções. Para conferir os títulos completos e seus números, use a visão de grupos originais.
- Partes como `portal parte a` e `portal parte b` aparecem juntas. O nome curto usa a camada indicada no título quando reconhecida. Fontes avulsas sem camada conservam o título. O vínculo com o repositório para implementação continua dependendo da publicação confirmada.
- O agente pode sugerir projetos a partir do pedido e do ticket. Por exemplo, um erro ao salvar pode envolver tanto a interface quanto a API. Se não conhecer o serviço responsável, considere também as bibliotecas e integrações. A sugestão depende da decisão do desenvolvedor.
- Sem `ask_questions` ou multisseleção no host, a raiz apresenta opções numeradas no chat. Essas escolhas ficam fora do limite de esclarecimentos técnicos. Se cancelar, não há envio.
- Para continuar, peça “Aprofunde a hipótese A03”. Para ampliar, peça “Inclua também o domínio comum e reavalie A03”. A [pergunta complementar](agent-orchestration.md#perguntas-complementares) mantém o notebook, a revisão e o escopo. Uma mudança de fontes pede nova decisão. Para trocar de notebook, inicie outra investigação. A seleção não vira uma preferência global do chat.
- Com [anexos](investigation-evidence.md), o modo inline usa o catálogo comum. O modo sources exige destino dedicado, pacote e aprovação separada do operador. As fontes temporárias verificadas entram obrigatoriamente, além das permanentes escolhidas, e seguem a limpeza do pacote. Após limpeza confirmada, uma pergunta complementar pode manter só as fontes permanentes escolhidas no mesmo notebook. O helper revalida a sessão e o inventário antes de reservar. A rodada seguinte não reutiliza seus uploads.

Em uma seleção parcial, “Selecionar tudo” pode ficar vazio ou com um traço. O helper confere os IDs de todas as fontes, os IDs marcados e os contadores disponíveis, inclusive antes do clique de envio. Se houver divergência, a mensagem de `BROWSER_SOURCES` indica qual verificação falhou. Preserve a referência original para a recuperação.

## Configuração pelo operador

1. Autentique a CLI `nlm` do projeto e o [perfil do Chrome](notebooklm-web-parity.md#instalação-para-consultas) com acesso ao mesmo notebook. O helper fixa `fresh` na consulta preparada, independentemente de `CONSULT_BROWSER_HISTORY` no ambiente do operador.
2. Mantenha `NOTEBOOK_ID` e, para outros destinos, configure `CONSULT_ALLOWED_NOTEBOOK_IDS` com UUIDs separados por vírgulas. Para montar a linha completa em terminal interativo privado, use `npm run --silent consult -- suggest-notebook-policy`. Confirme a listagem da conta e escolha os números dos destinos adicionais. Revise e aplique a linha no ambiente local. O comando não edita arquivos. Uma vez autorizados, os destinos podem ser alternados pelo chat. Permissões da pipeline de publicação não concedem acesso consultivo.
3. Para destinos de investigação dedicados, configure também `EVIDENCE_ISOLATED_NOTEBOOK_IDS`. O padrão não pode ser dedicado. Mantenha os títulos adequados para exposição ao chat. A lista do agente só contém destinos permitidos presentes na conta da CLI. O agente não lê nem modifica a configuração.
4. Opcionalmente use `CONSULT_NOTEBOOK_DESCRIPTIONS` como objeto JSON de UUID em minúsculas para descrição local. Sem descrição, o catálogo mostra uma prévia de IA se o operador tiver solicitado `npm run --silent consult -- describe-notebook <uuid>`. Essa operação chama o provedor e armazena até 280 caracteres sanitizados para uso nas próximas listagens. Renove explicitamente a prévia quando o conteúdo mudar. Na ausência das duas, ficam título e contagem.
5. A pipeline pode dividir um projeto em várias partes. O agrupamento compara IDs, títulos e publicação confirmada no arquivo `.pipeline-state.json` da raiz. Se necessário, indique o caminho do arquivo de estado em `CONSULT_STATE_FILE`. Sem vínculo verificável, cada fonte vira uma opção avulsa. Listagens incompletas ou fontes ainda em processamento exigem conferência.
6. Antes de homologar um ambiente, execute `node tools/consultation-browser-worker.ts check <uuid>` em um notebook autorizado de teste. Confira `source_identity.matched` e os demais indicadores do navegador. O diagnóstico não marca fontes nem envia perguntas.

Não publique configurações, títulos reais, catálogos ou respostas em issues e PRs. Proteja `.pipeline-runtime/consultations/`. Os catálogos locais contêm metadados sanitizados. As preparações publicadas incluem sua própria cópia dos grupos para conferência offline. Para cada ID com publicação confirmada, o catálogo sela a associação à tarefa, geração e snapshot. Só a [implementação vinculada](implementation.md) exige esse vínculo adicional, sem autorizar escrita pela seleção.

## Falha na listagem

Login e catálogo usam o mesmo resolvedor de executável do projeto e o mesmo armazenamento da CLI. Mantenha a configuração local confiável. Quando existe `pipeline.config.ts`, o helper carrega `runtime.binaries.nlm` relativo ao `baseDir` como no login. Sem esse arquivo, usa `NLM_BIN` ou `nlm`. Um caminho personalizado inválido interrompe a operação. O login pode validar a conta mesmo quando uma chamada posterior falha ou a política local permite menos notebooks.

Cada listagem de notebooks ou fontes, inclusive em `prepare-context`, admite até 60 segundos por processo e 120 segundos no total, incluindo a espera entre tentativas. O helper só inicia uma segunda tentativa após o encerramento da primeira, se a falha for transitória e ainda houver tempo. O encerramento do processo pode acrescentar tempo. A geração de resumos continua com uma única tentativa de até 30 segundos.

Em `CATALOG_TIMEOUT`, `origem=processo` indica que o helper atingiu o prazo do último processo. `origem=cli` indica que a própria CLI informou um timeout. `origem=total` indica que o orçamento da listagem se esgotou ou não comportava a espera para tentar de novo. `decorrido_ms` mede a operação até o erro e `limite_ms` é o prazo dado ao último processo. Preserve código, etapa, origem, tentativas e tempos sem compartilhar saída bruta, títulos ou dados da conta.

Ao preparar uma pergunta, `list-sources <hash-notebooks> <uuid> --preflight` compara os IDs dessa mesma listagem com os do perfil do Chrome antes de apresentar as opções. Se faltarem linhas, o diagnóstico expande temporariamente grupos de fontes reconhecidos e depois restaura a visualização. Fecha o navegador sem alterar fontes, conversa ou rascunhos. A listagem simples e a paginação local dispensam o navegador. O helper de consulta reconfere o inventário e exige conversa vazia antes do envio.

| Código | Ação do operador |
|---|---|
| `CATALOG_AUTH` ou `CATALOG_PROFILE` | Confira perfil e diretório de dados. Para falha de autenticação, use `npm run nlm:login` no terminal do projeto. |
| `CATALOG_FORBIDDEN` | Confira o acesso da conta ao serviço. |
| `CATALOG_STARTUP`, `CATALOG_LOCAL`, `CATALOG_CLI` ou `CATALOG_FORMAT` | Confira configuração, permissões e `npm run --silent nlm -- notebook list --help`. |
| `CATALOG_NETWORK` ou `CATALOG_TLS` | Confira rede, proxy e certificado. |
| `CATALOG_TIMEOUT` | Confira a origem e os tempos acima. Verifique conectividade e disponibilidade antes de retomar. O timeout por si só não comprova sessão expirada. |
| `CATALOG_RATE_LIMIT` ou `CATALOG_SERVICE` | Aguarde a normalização do serviço. |
| `CATALOG_UNAVAILABLE` | Confira os metadados e as permissões dos arquivos do catálogo. |
| `CATALOG_CANCELLED` | Retome somente a pedido do desenvolvedor. |
| `INVALID_BROWSER_MODE` | Ajuste `CONSULT_BROWSER_HEADLESS` para `true` ou `false` no ambiente do operador. |
| `BROWSER_FRESH_CHAT` | Confira o perfil e a [limpeza automática](notebooklm-web-parity.md#limpeza-automática-do-chat). Se precisar, abra uma conversa vazia manualmente e valide com `check <uuid>`. Retome o mesmo fluxo. |
| `BROWSER_HISTORY_PROTECTED` | Preserve o histórico e reconcilie a consulta anterior antes da retomada. |
| `BROWSER_SOURCES` | Preserve as contagens e o motivo do [diagnóstico de identidade](notebooklm-web-parity.md#browser_sources-durante-a-homologação). Confira o painel, o perfil ou o layout conforme o motivo. |
| Demais `BROWSER_*` | Confira o [diagnóstico do navegador](notebooklm-web-parity.md#diagnóstico-e-limites) no perfil dedicado. |
| `CATALOG_UNKNOWN` | Preserve o código de saída. Confira a instalação com `npm run doctor`. A causa continua indeterminada. |

Após falha antes do draft com `submission: not_sent`, retome na mesma conversa a partir da primeira etapa pendente. Preserve a decisão sobre os anexos e o recibo do build. O campo `evidence.draft_path` acompanha o pacote mesmo quando a listagem falha.

Com pacote pronto, `prepare-context --resume <id> agent-root <sha256-do-build>` confere localmente o manifesto e os arquivos e devolve o caminho mesmo para recibos antigos com `MISSING_INPUT`. Não recria o pacote nem grava o draft. Uma preparação ou reserva já existente exige reconciliação.

- Se faltou listar notebooks em lote somente textual sem alvo escolhido, acrescente `--list-notebooks` à retomada. Com destino único, o lote também retorna as fontes após o preflight.
- Se falhou apenas `list-sources`, preserve o notebook e o hash da listagem e retome essa operação com `--preflight`.
- Com seleção e preflight válidos, siga ao draft com o UUID, hash do catálogo, método e grupos já escolhidos. Se precisar reconferir o preflight, preserve a escolha quando o hash e o destino coincidirem. Nunca reutilize índices de outro catálogo.

## Inspeção do catálogo

Na raiz do workspace, o prompt-engineer usa `node tools/consult-notebook.ts` seguido do comando autorizado para a etapa. O operador também pode usar `npm run --silent consult --` com os mesmos argumentos.

| Comando | Retorno |
|---|---|
| `prepare-context [--build <id> agent-root]` | Lote para nova consulta comum sem alvo indicado. Inclui o catálogo de fontes com preflight se houver um único destino elegível. |
| `prepare-context --resume <id> agent-root <sha256-do-build> [--list-notebooks]` | Recupera a alocação pré-draft localmente. A opção de listagem retoma o lote somente textual. |
| `list-notebooks` | Primeira página de destinos comuns com hash |
| `list-notebooks --isolated` | Destinos dedicados |
| `list-sources <hash-dos-notebooks> <uuid> [--preflight]` | Novo hash, total de fontes e grupos numerados. A opção verifica o navegador para a consulta preparada. |
| `catalog-page <hash> <offset> [filtro]` | Página local de até 12 itens, busca por trecho de título |
| `catalog-page <hash> <offset> [filtro] --projects` | Atalhos por título e grupos originais do catálogo de fontes |

O lote roda pelo terminal. Use `--build` apenas para o inventário novo com omissão de todos os anexos já aceita. O recibo fica em `evidence`. Se o pacote exigir avaliação do modo, o lote para após o build. Com vários notebooks, escolha a partir de `notebooks` antes de listar fontes. Com um único notebook e várias fontes, `sources` traz a primeira página de projetos e o hash a usar na seleção. Em falha, preserve os recibos e retome somente a etapa indicada por `stage` após correção.

O prompt-engineer prioriza [ctx_execute](../.github/skills/context-mode-usage/references/tool-routing.md#catálogo-local-de-fontes) para filtros e páginas locais ainda necessários. Reutilize a página já recebida pelo terminal. O filtro da visão de projetos considera o nome do atalho. O campo `by_title` indica agrupamento visual e `groups` contém os números a usar no draft. O preparador aceita uma lista ou `all`. Escolha uma única modalidade por vez.

Cada atualização explícita gera uma nova leitura. O filtro de um termo admite até 64 letras, números, pontos, hífens ou sublinhados. Não use valores externos em comandos de shell. O limite é de 1.000 fontes permanentes e 512 KiB por catálogo. A seleção utiliza o hash das **fontes**. O [contrato do agente](../.github/skills/prompt-engineering-patterns/references/prompt-contract.md#seleção-de-contexto) define os campos do draft e o caminho de mediação.

## Verificação e limites

O helper vincula os grupos e o UUID à preparação. Antes da reserva confere o inventário de IDs e títulos. Uma troca, remoção ou inclusão exige escolha atualizada. Antes de enviar, o navegador verifica a seleção exata, inclusive as temporárias. A recuperação lê o resultado original, sem consultar o catálogo remoto. Preparações históricas sem seleção mantêm as regras anteriores.

A confirmação por IDs depende do DOM autenticado e precisa de [homologação no ambiente de uso](notebooklm-web-parity.md#browser_sources-durante-a-homologação). O helper preserva a resposta mesmo se a restauração da interface não puder ser confirmada. Em `CHECK_REQUIRED`, confira o perfil dedicado antes da próxima operação. O hash comprova integridade e vínculo. A observação de quem respondeu à pergunta depende do host.

O Markdown registra a seleção e os tempos de preparação do navegador e de envio até a captura. Eles excluem a escolha humana, a listagem na CLI, a inicialização do Chrome e a restauração. Para avaliar desempenho, compare a mesma pergunta com todas as fontes e com recortes menores, usando conteúdo e histórico equivalentes. Registre separadamente o tempo total percebido, a correção das citações, as dependências omitidas e a causa raiz verificada no código. A seleção, por si só, não mede qualidade nem garante menor latência.
