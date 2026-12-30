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

Na seleção parcial, o helper envia somente os IDs vinculados à preparação e os IDs temporários obrigatórios. A consulta usa `--new-conversation` e preserva o histórico anterior.

## Configuração pelo operador

1. Autentique o perfil autorizado com `npm run nlm:login`.
2. Mantenha `NOTEBOOK_ID` e, para outros destinos, configure `CONSULT_ALLOWED_NOTEBOOK_IDS` com UUIDs separados por vírgulas. Para montar a linha completa em terminal interativo privado, use `npm run --silent consult -- suggest-notebook-policy`. Confirme a listagem da conta e escolha os números dos destinos adicionais. Revise e aplique a linha no ambiente local. O comando não edita arquivos. Uma vez autorizados, os destinos podem ser alternados pelo chat. Permissões da pipeline de publicação não concedem acesso consultivo.
3. Para destinos de investigação dedicados, configure também `EVIDENCE_ISOLATED_NOTEBOOK_IDS`. O padrão não pode ser dedicado. Mantenha os títulos adequados para exposição ao chat. A lista do agente só contém destinos permitidos presentes na conta da CLI. O agente não lê nem modifica a configuração.
4. Opcionalmente use `CONSULT_NOTEBOOK_DESCRIPTIONS` como objeto JSON de UUID em minúsculas para descrição local. Sem descrição, o catálogo mostra uma prévia de IA se o operador tiver solicitado `npm run --silent consult -- describe-notebook <uuid>`. Essa operação chama o provedor e armazena até 280 caracteres sanitizados para uso nas próximas listagens. Renove explicitamente a prévia quando o conteúdo mudar. Na ausência das duas, ficam título e contagem.
5. A pipeline pode dividir um projeto em várias partes. O agrupamento compara IDs, títulos e publicação confirmada no arquivo `.pipeline-state.json` da raiz. Se necessário, indique o caminho do arquivo de estado em `CONSULT_STATE_FILE`. Sem vínculo verificável, cada fonte vira uma opção avulsa. Listagens incompletas ou fontes ainda em processamento exigem conferência.
6. Confira a lista autorizada com `npm run --silent consult -- list-notebooks`.

Não publique configurações, títulos reais, catálogos ou respostas em issues e PRs. Proteja `.pipeline-runtime/consultations/`. Os catálogos locais contêm metadados sanitizados. As preparações publicadas incluem sua própria cópia dos grupos para conferência offline. Para cada ID com publicação confirmada, o catálogo sela a associação à tarefa, geração e snapshot. Só a [implementação vinculada](implementation.md) exige esse vínculo adicional, sem autorizar escrita pela seleção.

## Falha na listagem

Login e catálogo usam o mesmo resolvedor de executável do projeto e o mesmo armazenamento da CLI. Mantenha a configuração local confiável. Quando existe `pipeline.config.ts`, o helper carrega `runtime.binaries.nlm` relativo ao `baseDir` como no login. Sem esse arquivo, usa `NLM_BIN` ou `nlm`. Um caminho personalizado inválido interrompe a operação. O login pode validar a conta mesmo quando uma chamada posterior falha ou a política local permite menos notebooks.

Cada listagem de notebooks ou fontes, inclusive em `prepare-context`, admite até 60 segundos por processo e 120 segundos no total, incluindo a espera entre tentativas. O helper só inicia uma segunda tentativa após o encerramento da primeira, se a falha for transitória e ainda houver tempo. O encerramento do processo pode acrescentar tempo. A geração de resumos continua com uma única tentativa de até 30 segundos.

Em `CATALOG_TIMEOUT`, `origem=processo` indica que o helper atingiu o prazo do último processo. `origem=cli` indica que a própria CLI informou um timeout. `origem=total` indica que o orçamento da listagem se esgotou ou não comportava a espera para tentar de novo. `decorrido_ms` mede a operação até o erro e `limite_ms` é o prazo dado ao último processo. Preserve código, etapa, origem, tentativas e tempos sem compartilhar saída bruta, títulos ou dados da conta.

Ao preparar uma pergunta, `list-sources <hash-notebooks> <uuid> --preflight` valida o inventário retornado pelo `nlm` e informa a quantidade de fontes sem enviar uma pergunta. A paginação é local. O helper reconfere os IDs e títulos antes da reserva.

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
| `list-sources <hash-dos-notebooks> <uuid> [--preflight]` | Novo hash, total de fontes e grupos numerados. A opção inclui o diagnóstico do inventário da CLI. |
| `catalog-page <hash> <offset> [filtro]` | Página local de até 12 itens, busca por trecho de título |
| `catalog-page <hash> <offset> [filtro] --projects` | Atalhos por título e grupos originais do catálogo de fontes |

O lote roda pelo terminal. Use `--build` apenas para o inventário novo com omissão de todos os anexos já aceita. O recibo fica em `evidence`. Se o pacote exigir avaliação do modo, o lote para após o build. Com vários notebooks, escolha a partir de `notebooks` antes de listar fontes. Com um único notebook e várias fontes, `sources` traz a primeira página de projetos e o hash a usar na seleção. Em falha, preserve os recibos e retome somente a etapa indicada por `stage` após correção.

O prompt-engineer prioriza [ctx_execute](../.github/skills/context-mode-usage/references/tool-routing.md#catálogo-local-de-fontes) para filtros e páginas locais ainda necessários. Reutilize a página já recebida pelo terminal. O filtro da visão de projetos considera o nome do atalho. O campo `by_title` indica agrupamento visual e `groups` contém os números a usar no draft. O preparador aceita uma lista ou `all`. Escolha uma única modalidade por vez.

Cada atualização explícita gera uma nova leitura. O filtro de um termo admite até 64 letras, números, pontos, hífens ou sublinhados. Não use valores externos em comandos de shell. O limite é de 1.000 fontes permanentes e 512 KiB por catálogo. A seleção utiliza o hash das **fontes**. O [contrato do agente](../.github/skills/prompt-engineering-patterns/references/prompt-contract.md#seleção-de-contexto) define os campos do draft e o caminho de mediação.

## Verificação e limites

O helper vincula os grupos e o UUID à preparação. Uma mudança no inventário exige escolha atualizada. O relatório confere a lista de IDs passada ao `nlm` contra o hash da seleção e a quantidade de fontes temporárias. Uma citação fora do conjunto limita o resultado. As citações indicam o que a resposta apontou. A seleção por si só não comprova uso efetivo de cada fonte pelo serviço.

No Windows, o helper exige o executável direto do `nlm` e recusa arquivos `.cmd` e `.bat`. Antes de reservar, mede o comando completo em unidades UTF-16, incluindo aspas, escape, terminador e IDs temporários obrigatórios. Se ultrapassar 32.767 unidades, preserve o pedido e reveja a seleção com o desenvolvedor. Qualquer mudança de fontes exige nova seleção autorizada e nova preparação com hash próprio. O helper mantém a pergunta e todas as fontes em uma única consulta. Se a pergunta for recusada, preserve a sessão de fontes temporárias e siga a limpeza autorizada. A recusa não desfaz publicações anteriores. Siga a [recuperação da consulta](workflow-lifecycle.md) para conferir a reserva.

A recuperação lê o resultado original sem consultar o catálogo remoto. Preparações históricas sem seleção mantêm as regras anteriores.
