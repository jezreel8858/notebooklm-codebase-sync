# Papéis, catálogo e roteamento

## Anexos em investigações

O catálogo aplica evidence_policy às consultas com anexos em SUPPORT e TECHNICAL_LEAD. O [procedimento de evidências](investigation-evidence.md) define os papéis, o vínculo e a limpeza. A parada de review_policy permanece obrigatória.

## Decisão arquitetural

A raiz deve executar a sequência de uma decisão de rota, não disputar com o roteador a classificação nem realizar discovery. A análise do deep-agents-copilot na revisão ab30431b01811ccad950d9d4353a7385629ba4c9 identificou práticas aplicáveis: [Router First e execução pela raiz](https://github.com/jezreel8858/deep-agents-copilot/blob/ab30431b01811ccad950d9d4353a7385629ba4c9/.github/copilot-instructions.md), [Zero Discovery e Delegação Plana](https://github.com/jezreel8858/deep-agents-copilot/blob/ab30431b01811ccad950d9d4353a7385629ba4c9/.github/agents/agent-router.agent.md), [catálogo](https://github.com/jezreel8858/deep-agents-copilot/blob/ab30431b01811ccad950d9d4353a7385629ba4c9/.github/agents/catalog.yaml) e [contratos de entrada/saída e não-escopo](https://github.com/jezreel8858/deep-agents-copilot/blob/ab30431b01811ccad950d9d4353a7385629ba4c9/.github/skills/agent-contracts/SKILL.md).

Adotamos esses princípios, com adaptação ao domínio consultivo. Não copiamos o kernel de governança, compilador de grafo, gates de implementação, manifests de binding, controlador de lifecycle ou telemetria. A preparação de prompt é uma etapa própria apenas nas rotas com nova consulta NotebookLM, não um gate universal. Investigadores permanecem consultivos; efeitos documentais/Jira são limitados aos especialistas de entrega, com autorização e verificação próprias. O helper NotebookLM mantém sua própria reserva durável; não criamos outro journal.

## Papéis

| Perfil | Papel | Modelo solicitado |
| --- | --- | --- |
| agent-root | Entrada única para suporte, liderança técnica e implementação vinculada. Executa a rota e consolida os recibos. | GPT-6.1 Terra |
| agent-router | Classificação e escolha de route_id e delivery_mode, sem investigação. | Claude Haiku 5.5 |
| source-discovery | Coleta externa focal e intake/evidências. | Claude Haiku 5.5 |
| prompt-engineer | Delimita Problem Space, elicita decisões humanas materiais e consolida pergunta para a consulta. | GPT-6.1 Terra |
| notebooklm-consultant | Consulta única com question exata e recibo. | Claude Haiku 5.5 |
| artifact-consultant | Investigação focal por referências verificadas no catálogo local. | MAI Code 2 |
| lt-code-validator | Contraprovas no código, solução/plano verificáveis. | GPT-6.2 Sol |
| code-implementer | Correção, testes e publicação autorizada da revisão conferida. | GPT-6.2 Sol |
| code-reviewer | Revisão independente dos commits em leitura. | GPT-6.2 Sol |
| docs-engineer | Autoria e materialização Markdown; prévia textual Jira. | Claude Haiku 5.5 |
| jira-publisher | Prepara e aplica publicação textual autorizada. | Claude Haiku 5.5 |

A escolha inicial de Haiku para triagem é proporcional ao trabalho de classificar texto curto; Terra continua na raiz para síntese. Modelos/tools são definidos somente no frontmatter, não duplicados no catálogo. Não presumimos a seleção efetiva no host.

## Execução e descoberta de agentes

```text
Usuário → agent-root
         ├→ agent-router: intenção + escopo mínimo
         │← route_id + delivery_mode + output_requirements + motivo/lacunas
         ├→ etapas de uma rota consultiva com entrega opcional
         │    DISCOVER (quando previsto)
         │    REFINE_PROMPT → CONSULT (NotebookLM)
         │    ou REFINE_LOCAL_PROMPT → CONSULT_ARTIFACTS (catálogo local)
         │    → raiz de origem apresenta Markdown → aguarda decisão humana
         │    VALIDATE_CODE (quando autorizado em LT)
         │    AUTHOR_DELIVERABLE (se entrega documental ou Jira)
         │    PREPARE → autorização → APPLY (se publicação)
         │← recibo de cada etapa, antes de avançar
         └→ conclusão
```

O [catálogo](../.github/agents/catalog.yaml) é a referência canônica de slugs, papéis, caminhos, contratos e sequências. O [protocolo de orquestração](../.github/skills/agent-orchestration/SKILL.md) define briefing, precedência de seleção, recibo de rota, avanço, continuidade e falhas. No catálogo v3, `stages` contém os vínculos das etapas e `local_stages` as variantes para o provedor local. A rota e a modalidade referenciam seus IDs. Se o contrato exige avaliação humana, o serviço retém `after_review` e a entrega até G11. Consulte [entregáveis técnicos](technical-deliverables.md) para os contratos de escrita. Nem root nem router precisam varrer diretórios, ler todos os perfis ou buscar dados do domínio para descobrir o agente adequado. Toda demanda nova começa na etapa `routing`, vinculada a agent-router, inclusive em DIRECT e rotas terminais. Use a ferramenta nativa e o ID canônico; não exija um inventário prévio de agentes para tentar a chamada. A seleção efetiva e o retorno devem ser conferidos conforme o [handoff comum](../.github/skills/agent-orchestration/references/handoff.md). Um slug registrado não é autorização de acesso.

Exemplos: leitura de print Jira → SUPPORT_EXTERNAL; explicação de fluxo já delimitado → SUPPORT_NOTEBOOK; investigação técnica com evidências de chamado → SUPPORT_EXTERNAL_NOTEBOOK; solução técnica com ou sem coleta externa → LT_EXTERNAL_NOTEBOOK ou LT_NOTEBOOK. DIRECT não exige investigação e pode despachar entrega; lacuna, manutenção e fonte não suportada são terminais, somente CHAT. As sequências e os gatilhos normativos estão no catálogo e na skill, não neste resumo.

Router First vale para toda nova solicitação, inclusive saudações, reapresentação e novos efeitos; DIRECT/CHAT resolve pedidos sem investigação. Só resposta/retomada comprovadamente vinculada à mesma etapa pendente dispensa nova triagem, conforme continuidade, sem repetir efeitos. Novo artefato ou efeito exige nova seleção, ainda que DIRECT reutilize evidências. Não há retorno obrigatório ao router depois de cada especialista. Em falha, a raiz preserva estado, informa lacuna e não assume o papel. O custo extra de uma triagem é compensado quando evita coleta, reenvio ou validação indevidos; medir, não prometer economia.

Use agent-root na mesma conversa para investigar e pedir uma solução. O router considera o objetivo atual. “Apenas leia o chamado” permanece em suporte mesmo após uma proposta técnica. “Elabore uma solução técnica” seleciona liderança técnica. Se a entrega estiver indefinida e mudar as etapas, a raiz apresenta a pergunta focal do router.

### Contratos e etapas

O [registro](../tools/agent-registry.ts) valida perfis, referências, vínculos e composição. Uma etapa como `consultation` identifica uma posição na rota. A tarefa `CONSULT` descreve o pedido ao executor. O [contrato](../tools/task-contracts.ts) define as tarefas admissíveis, incluindo `RECOVER_CONSULTATION`, os insumos permitidos e a exigência de avaliação humana. Cada tentativa recebe um `handoff_id` próprio. Uma recuperação conserva a etapa e o executor anteriores.

Para trocar um executor, registre o perfil com o contrato e o workflow compatíveis, confira ferramentas, território e autorização, e altere `stages.<id>.executor`. Mantenha a independência de implementação e revisão. Uma rota nova declara `workflow` e `stages`, além de `after_review` quando aplicável. Inclua-a em `allowed_routes` de CHAT e de cada modalidade compatível. Atualize a precedência semântica em [routing.md](../.github/skills/agent-orchestration/references/routing.md) e os [casos de avaliação](../eval/agent-routing/cases.yaml). Uma capacidade inédita exige um contrato TypeScript registrado e testes de entrada, resultado, projeção e efeitos. YAML não carrega módulos.

`enabled: false` torna indisponível cada combinação de rota e modalidade que exige aquele executor, inclusive em etapa condicionada. `ROUTE_UNAVAILABLE` suspende a operação até restaurar o vínculo. Uma configuração malformada rejeita a carga. Não escolha substituto pela descrição do modelo. Para execuções em andamento, confira a [compatibilidade da revisão persistida](workflow-lifecycle.md) antes de qualquer retomada.

## Avaliação da resposta pelo desenvolvedor

Toda resposta, inclusive parcial ou recuperada, volta à raiz que iniciou a consulta. A raiz mostra o link para o Markdown autocontido e reproduz a resposta no chat quando couber. O estado AWAITING_USER_DECISION interrompe a sequência antes da validação e de qualquer entrega adicional. A resposta continua consultiva. A validação independente permanece obrigatória para emitir uma solução LT validada.

No [provedor local](local-artifact-intelligence.md), a raiz usa `recover_local_report` e apresenta o Markdown exato. O vínculo entre citações e evidências entregues é verificável. A leitura pela ferramenta não comprova interpretação pelo modelo. No NotebookLM, o Markdown das novas preparações mostra a integridade da captura, a estrutura dos registros do modo, a rastreabilidade dos IDs E e a validação no código ainda pendente. Por exemplo, **95% · 19/20 referências E resolvidas** significa que 19 dos 20 IDs citados têm uma declaração única com descrição na mesma linha. Mesmo 100% pode acompanhar uma hipótese contraditória. A verificação da hipótese depende de análise independente.

Cada rodada tem seus próprios denominadores. Um esclarecimento em texto livre sem registros V1 fica com a estrutura não verificada. Sem IDs E citados, o relatório omite o percentual. O índice `project-prepared` mantém os detalhes e a verificação de sintaxe Mermaid separada. O helper fixa `reportVersion: 2` na preparação publicada. Preparações anteriores mantêm o Markdown e os hashes originais, inclusive quando usadas como origem de novas rodadas.

Uma escolha explícita pela etapa pendente retoma a mesma sessão. Para validar uma resposta anterior de suporte, a nova triagem seleciona LT_REVIEW e reaproveita a referência vinculada. Para artefatos locais, vincule a decisão à [reserva de validação](local-artifact-intelligence.md#validação-implantação-e-retorno). “Valide somente A03” restringe o parecer àquele achado. Uma pergunta nova recebe outra preparação e uma nova pausa. Encerrar descarta as etapas pendentes. A implementação explícita de uma solução apresentada segue [IMPLEMENTATION](implementation.md). A manutenção da própria pipeline permanece separada.

## Perguntas complementares

No provedor local, mantenha o catálogo, gerações e orçamento vinculados à investigação. Uma troca de provedor exige investigação independente. O exemplo e os procedimentos de notebook a seguir aplicam-se ao NotebookLM.

Depois da análise de um bug, peça “Aprofunde no NotebookLM a hipótese A03 da primeira rodada e identifique as tabelas envolvidas”. Em seguida você pode pedir “Considere também este log” e, após avaliar o retorno, “Valide no código as hipóteses das três rodadas”. Uma explicação do relatório já recebido, sua recuperação ou uma validação local dispensam outra consulta. Se o sentido de “continue” for incerto, a raiz pergunta qual ação você deseja.

A primeira consulta identifica a investigação. Cada pergunta complementar usa novo pedido, vinculado pelo checkpoint da última resposta escolhida. O helper verifica a cadeia local, a raiz, o escopo e o notebook antes de aceitar a preparação e novamente antes do envio. O número da rodada mede a profundidade da cadeia a partir da primeira consulta. O checkpoint identifica o ramo exato, inclusive se houver duas continuações do mesmo pai. A raiz guarda a decisão humana na sessão e apresenta cada novo relatório antes de prosseguir.

Toda consulta preparada, inclusive aprofundamento, usa conversa vazia (`fresh`) mesmo se o operador usa `continue` em consultas manuais. O helper preserva o histórico e bloqueia se não puder comprovar uma conversa vazia. O prompt-engineer seleciona o contexto consultivo relevante conforme o [contrato do prompt](../.github/skills/prompt-engineering-patterns/references/prompt-contract.md). Confira essa seleção na pergunta sanitizada do relatório. A integridade dos vínculos não comprova a interpretação do modelo.

Mantenha o mesmo escopo e notebook. Para outro bug ou revisão, inicie outra investigação. Anexos anteriores não são reenviados automaticamente. O agente pode reutilizar achados autorizados com origem por rodada ou preparar novas evidências conforme o [guia](investigation-evidence.md). Destinos dedicados continuam exclusivos para pacotes em modo de fontes, com publicação e limpeza autorizadas por pedido. Se o novo anexo exigir outro destino, reavalie o escopo antes de iniciar uma investigação separada.

Para conferir as rodadas pelo último checkpoint, o operador pode executar localmente

```powershell
npm run --silent consult -- review-history agent-root "<checkpoint>"
```

A saída lista referências e metadados de avaliação em ordem, sem perguntas ou respostas. Uma origem ausente ou alterada impede a conferência da cadeia. A recuperação individual de uma resposta já armazenada continua disponível. Após perda de sessão, restaure o vínculo conforme a seção seguinte e confirme a próxima decisão. O histórico não concede autorização de escrita ou envio.

## Recuperação local

Guarde a referência compacta review.checkpoint apresentada ao lado do relatório. Ela identifica os artefatos locais e não contém a resposta. Se perder a sessão, confira a referência no mesmo checkout, com a raiz original. Exemplo para o operador, substituindo o marcador pelo valor exato recebido:

```powershell
npm run --silent consult -- check-review agent-root "<checkpoint>"
```

A conferência valida preparação, reserva, resultado e bytes do Markdown. Não consulta o provedor, não escreve, não restaura decisões anteriores e não atesta autoria. Se o arquivo faltar, houver divergência ou a sanitização atual produzir bytes diferentes, preserve a reserva. A recuperação normal da referência original por recover-prepared pode materializar um relatório ausente, sem substituir um divergente. Para relatórios anteriores sem checkpoint use essa recuperação com a referência original.

Solicite à mesma raiz que recupere a consulta indicada, fornecendo o resultado da conferência local e o recorte desejado. Confira novamente o relatório antes de solicitar validação. Em fontes temporárias, CHECK_JOURNAL requer conferência separada pelo operador. Não há retomada automática de publicação.

### Consultas históricas

O antigo perfil `lt-root` foi desativado. Somente o operador usa esse identificador para conferir uma consulta que já pertencia a ele. Use a referência original, no mesmo checkout, após confirmar a procedência e o escopo. Exemplos com marcadores a substituir pelos valores recebidos da consulta antiga.

```powershell
npm run --silent consult -- check-review lt-root "<checkpoint>"
npm run --silent consult -- recover-prepared "<request_id>" "<sha256>" --root-agent lt-root --source-receipt-id "<receipt_id>" --receipt-only --report
```

Use a conferência quando houver checkpoint e relatório. A recuperação local pode materializar o Markdown ausente a partir de um resultado já reservado. Sem reserva, preserve a preparação. Não submeta novamente. A inspeção, a leitura e a projeção locais também preservam a identidade original.

Entregue o relatório ao desenvolvedor para avaliação. O recibo mantém `return_to: lt-root` como dado histórico. O agent-root não assume a identidade antiga nem herda a autorização ou as etapas pendentes. Qualquer novo pedido passa pelo router com escopo e insumos autorizados, sem repetir a consulta antiga. Para fontes temporárias já publicadas, siga a [limpeza confirmada pelo operador](investigation-evidence.md).

## Protocolo operacional e handoff

Os onze perfis seguem a [estrutura comum](agent-registry.md#perfil-e-manutenção). No durável a raiz segue a próxima ação do controlador. O handoff comum define correlação e envelopes. Os contratos de domínio entram na fase pertinente. A [decisão arquitetural](agent-architecture.md#decisão-sobre-as-instruções) registra o que permanece visível ao modelo. A adaptação se baseia também no [protocolo da raiz do Deep Agents](https://github.com/jezreel8858/deep-agents-copilot/blob/ab30431b01811ccad950d9d4353a7385629ba4c9/.github/agents/agent-root.agent.md) e no [contrato de despacho](https://github.com/jezreel8858/deep-agents-copilot/blob/ab30431b01811ccad950d9d4353a7385629ba4c9/.github/skills/agent-contracts/references/dispatch-runtime.md), sem importar controlador, manifests ou gates daquele projeto.

### Verificador local do fluxo

Com [SQLite ativo e atualizado](workflow-storage.md), o serviço controla o [ciclo durável](workflow-lifecycle.md): persiste a demanda e reserva a tentativa antes do despacho, guarda contexto e resultados sanitizados, valida o retorno e determina a próxima etapa. A raiz usa prepare_workflow, record_workflow, resume_workflow, check_workflow e read_workflow_context. Especialistas usam somente read_workflow_context e submit_workflow_result desse serviço. O host deve limitar a exposição por perfil; campos enviados na chamada não autenticam a identidade. O contrato das APIs e da retomada fica em workflow-lifecycle.md.

Configure o servidor stdio no host com Node compatível com o projeto e dependências instaladas no checkout confiável. Ajuste o caminho absoluto e a chave de servidores conforme o cliente. Se as regras ou o catálogo mudarem durante a sessão, o serviço usa um processo Node isolado por chamada até o próximo reinício. Mantenha o checkout confiável durante toda a sessão. Consulte a [compatibilidade de fluxos existentes](workflow-lifecycle.md#identidade-e-limites). check_workflow permanece uma ferramenta de leitura para diagnóstico e protocolo legado. Sua validação não substitui a reserva de uma tentativa durável.

```json
{
  "mcpServers": {
    "workflow-contract": {
      "command": "node",
      "args": ["D:/workspace/notebooklm-codebase-sync/tools/workflow-mcp.ts"]
    }
  }
}
```

Confira a exposição de `workflow-contract/check_workflow` somente à raiz. A operação validate_route recebe route_id e delivery_mode. Para validate_handoff, validate_receipt e evaluate_transition siga o [protocolo](../.github/skills/agent-orchestration/references/execution.md#verificação-local-pela-raiz). Use apenas conteúdo sanitizado, até 256 KiB por requisição. O verificador lê o catálogo local e devolve um código ou o próximo perfil. As ferramentas de workflow mantêm contexto sanitizado no SQLite, sem armazenar a conversa integral, executar comandos ou consultar integrações. Em CLASSIFY_INTENT aceito, validate_receipt acrescenta um segundo item com `route_id`, `delivery_mode`, `workflow` e `next_stage` do catálogo. Em DISCOVER, `projection` identifica a [equivalência verificada](../.github/skills/agent-orchestration/references/execution.md#cobertura-de-discover). O primeiro texto mantém a decisão original. A raiz preserva o vínculo e aplica a [recuperação da projeção](../.github/skills/agent-orchestration/references/continuity.md#recuperação-focal-da-projeção-ready) somente antes de CONSULT. END indica fila vazia. A autenticação do perfil, a conferência do escopo e as decisões humanas continuam sob responsabilidade do host. Uma demanda nova sem armazenamento durável pode seguir a mesma [conferência da triagem](../.github/skills/agent-orchestration/references/execution.md#conferência-da-triagem) no modo legado explícito. Um workflow já durável permanece suspenso se seu serviço ou estado estiver indisponível.

O [verificador](../tools/workflow-check.ts) aceita `accepted_stage_ids` na ordem da rota e `stage_id` para conferir o próximo handoff. Por exemplo, após `["routing", "preparation", "consultation"]` em SUPPORT_NOTEBOOK/CHAT, `evaluate_transition` indica `AWAITING_USER_DECISION`. A lista legada `accepted_stages` conserva nomes de executor e só é inequívoca quando cada executor ocupa uma única etapa. Não misture os dois formatos. O verificador não reserva despachos. No ciclo durável, siga `next_action` e despache somente com uma nova reserva que contenha `can_dispatch=true`.

O [catálogo de diagnósticos](../tools/workflow-diagnostics.ts) define os códigos estáveis, caminhos de campo, regras e ações das quatro operações. Para cada rejeição, o servidor retorna a primeira falha em `structuredContent` e repete o detalhe no segundo texto JSON. `INVALID_*` mantém `isError: true`. `STOP` é uma decisão de bloqueio válida. Erros de protocolo mantêm o código JSON-RPC e incluem o detalhe em `error.data`. O diagnóstico contém apenas metadados fixos, sem dados da solicitação. O [protocolo da raiz](../.github/skills/agent-orchestration/references/execution.md#rejeições-do-verificador) define quem pode corrigir, quando solicitar retificação e quando suspender. Reinicie o servidor stdio após atualizar o checkout configurado.

O servidor confere também os tipos e campos declarados em `inputSchema`, inclusive quando o cliente não faz essa verificação. A raiz deve distinguir erros em `handoff.payload` de erros em `receipt.result`. Quando o vínculo original é inválido, confira a tentativa preservada antes de solicitar qualquer retificação.

Na triagem, `validate_receipt` compara o pedido original em `handoff.payload.request` com a rota. `ROUTE_DELIVERABLE` detecta pedidos explícitos em português de solução técnica para uma chave Jira encaminhados a suporte ou resposta direta. É uma verificação parcial. A raiz ainda confere o sentido do pedido completo e segue a [conferência da triagem](../.github/skills/agent-orchestration/references/execution.md#conferência-da-triagem) inclusive sem MCP. O cenário `router-deliverable` cobre a retificação no host.

A [matriz de rejeições](../test/workflow-diagnostics.test.ts) exige um cenário executável por código. Rode `node --test test/workflow-diagnostics.test.ts` para conferir a decisão, o campo, o responsável e a ação. O teste usa o servidor stdio para chamadas e erros JSON-RPC. No modo legado, o host mantém a comparação com recibos já aceitos. No ciclo durável, o serviço confere tentativa, referência e revisão com o estado persistido. A matriz cobre o vocabulário versionado e não mede a execução de cada cliente na IDE.

Em DISCOVER, `FINDING_KIND` aponta `receipt.result.findings[].kind` e informa os quatro tipos permitidos. Quando há outros problemas relacionados nos achados e anexos, `related` reúne diagnósticos distintos para a mesma conferência. O código principal continua disponível. A lista não libera a consulta e não substitui a revalidação integral do retorno.

Por exemplo, um estado de descoberta desconhecido com cobertura válida produz o seguinte retorno estruturado.

```json
{
  "decision": "INVALID_RECEIPT",
  "version": 1,
  "code": "DISCOVERY_STATUS",
  "field": "receipt.result.status",
  "expected": "COMPLETE_FOR_SCOPE com completed ou PARTIAL com partial. Em bloqueio, informe o diagnóstico.",
  "owner": "producer",
  "action": "REQUEST_CORRECTION",
  "next_step": "Solicite ao emissor a correção do campo no mesmo retorno, uma vez, sem reexecutar a etapa. Revalide o recibo íntegro."
}
```

### Mensagens entre agentes

No ciclo durável, a raiz envia o context_ref reservado. O especialista lê o handoff completo, salva o objeto receipt e devolve result_ref com resumo; a raiz registra essa referência para concluir a etapa. No legado, cada `handoff` e `receipt` trafega em um único bloco Markdown identificado como `yaml`, inclusive em erro e recuperação. A entrega humana e o JSON dos helpers conservam seus formatos; G11 exige o relatório integral mesmo quando os agentes usam referências. A [homologação](../eval/agent-routing/README.md) distingue o texto emitido da renderização do host e separa a verificação individual (`--message`) da correlação (`--exchange`). O ensaio `--return` cobre também a [conferência de retorno](../.github/skills/agent-orchestration/references/execution.md#conferência-de-retorno) com a seleção observada no host. Os verificadores são locais e não interceptam o chat.

Se o Jira já trouxe o sintoma e a expectativa, uma descoberta parcial pode sustentar a preparação da consulta. A raiz verifica o retorno e registra as limitações na mesma tentativa. Se o texto só mencionar uma imagem que contém a única evidência do erro, a raiz solicita o dado que falta. O [contrato de descoberta](../.github/skills/source-discovery/references/receipt.md#decisão-de-suficiência) separa essas situações e mantém a contagem de chamadas. Um defeito de formato nunca justifica repetir uma leitura ou um efeito.

O [handoff comum](../.github/skills/agent-orchestration/references/handoff.md) correlaciona id, origem, destinatário, task e payload com receipt.id, agent, return_to, task, outcome e result. O resultado de domínio mantém seus status e identificadores; o envelope não é prova de execução. O [protocolo de execução](../.github/skills/agent-orchestration/references/execution.md) exige resultado aceito antes de avançar. No ciclo durável, a sessão conserva IDs, revisão, resumo e decisões humanas; o serviço guarda o contexto recuperável. Em pendência, preserve o vínculo e a fase. Para NotebookLM o journal de consulta continua sendo a autoridade de submissão, sem outro journal paralelo.

Exemplo: "Quero o Mermaid sequencial do login do frontend sistema-x, integrações, backend e banco." A rota esperada é SUPPORT_NOTEBOOK/CHAT, com agent-router → prompt-engineer → consultor do provedor fixado, todos despachados pela raiz. O router preserva o tipo sequenceDiagram e os alvos como pistas; o prompt-engineer pede rastreamento/evidência por elo, não pede ao usuário o nome da tabela a descobrir. O consultor preserva diagrama/passos e referências; a raiz formata a entrega, rotulando elos não demonstrados. Se o usuário pedir arquivo .md, a modalidade muda; se pedir solução técnica validada, a rota LT mantém o validador. Não faça Jira por padrão.

## Seleção por investigação

A [decisão de arquitetura sobre contexto inteligente](intelligent-context.md#decisão-de-arquitetura) mantém descoberta e expansão no serviço local. O prompt-engineer interpreta o pedido na etapa existente. O workflow verifica a tentativa e conserva a decisão. O consultor continua operando a referência autorizada.

No provedor local, `SELECT_LOCAL_CONTEXT` é a variante de seleção sem consulta. Com pergunta, `REFINE_LOCAL_PROMPT` delimita o objetivo, resolve o contexto e solicita a escolha humana em caso de ambiguidade. O agente entrega uma referência imutável. A [skill de consulta local](../.github/skills/artifact-grounding/SKILL.md) descreve essa preparação e o procedimento do consultor. Se precisar de uma operação exclusiva do NotebookLM, abra investigação própria com esse provedor.

No NotebookLM, para listar ou escolher o contexto sem fazer uma consulta, peça ao agent-root “Liste os notebooks disponíveis”. O router seleciona NOTEBOOK_CATALOG e a raiz despacha SELECT_CONTEXT ao prompt-engineer, com entrega CHAT. A decisão vale para a próxima investigação indicada. Em rotas com consulta, REFINE_PROMPT inclui a [escolha de notebook e fontes](notebook-selection.md) após a descoberta pertinente. O consultor recebe apenas prepared_ref. Uma seleção nunca autoriza publicação ou execução de etapas após G11.

## Preparação da pergunta

A raiz envia o pedido original e insumos normalizados ao prompt-engineer depois da descoberta prevista; o sintetizador devolve READY, NEEDS_SELECTION, NEEDS_CLARIFICATION ou BLOCKED. Só READY com preparação publicada autoriza avançar à consulta no escopo já autorizado; o prompt-engineer elicita decisões materiais por ask_questions na própria invocação. A raiz preserva a referência/hash, confere o histórico de respostas e medeia somente fallback ou mudança material. O helper transporta a question original sem o root reconstruí-la. Não reclassifique intenção no especialista nem faça discovery adicional. A retomada de uma consulta existente não repete a síntese. Consulte [engenharia de prompts](prompt-refinement.md).

## Instruções globais e descoberta progressiva

[AGENTS.md](../AGENTS.md) contém as garantias globais; [CLAUDE.md](../CLAUDE.md) apenas importa esse arquivo, seguindo o [mecanismo documentado pelo Claude Code](https://code.claude.com/docs/en/memory#share-one-file-with-other-coding-tools). O [copilot-instructions.md](../.github/copilot-instructions.md) é o adaptador do host. Não replique regras globais em perfis e skills.

Três níveis: (1) regras globais, metadados e identificação do papel; (2) perfil e skills essenciais do Pre-fetch; (3) referências e skills condicionais, carregadas antes da fase que depende delas. Todos os perfis aplicam a [política de Context Mode](context-mode.md) desde a ativação. Cada perfil declara seus gatilhos. O plano seleciona os recortes, incluindo o handoff comum obrigatório. Router e especialistas não carregam os procedimentos de execução da raiz. Uma referência não implica carregar todas as dependências de uma skill; siga o gatilho e leia somente as referências pertinentes. Uma leitura obrigatória ausente bloqueia a fase. Reuse conteúdo integral já disponível na revisão atual; após compactação ou mudança de revisão, recarregue apenas o que deixou de ser confiável. Não confunda contexto do root com o contexto do filho.

| Perfil | Base de operação | Condicional |
| --- | --- | --- |
| agent-root | Núcleo de orquestração, catálogo, execução | Continuidade; contratos da etapa e intake LT quando aplicável. |
| agent-router | Núcleo, catálogo, referência de triagem | Nenhuma investigação do domínio. |
| source-discovery | Skill e recibo de descoberta | Skill da fonte antes do acesso; intake LT quando necessário; mídia só quando pertinente. |
| prompt-engineer | Entrada, destino e recibo do contrato de prompt | Seleção e recuperação têm recortes próprios. REFINE_PROMPT carrega elicitação, depois grounding e publicação se aplicáveis. `ctx_execute` somente para catalog-page de fontes. |
| artifact-consultant | Limites, vínculo e contrato durável | Evidências focais, parecer ou recuperação da mesma tentativa conforme o [mapa](agent-prefetch/artifact-consultant.md). |
| notebooklm-consultant | Procedimento de terminal (contrato do consumidor) | Antes de normalizar: contrato/política de evidências e extensão LT; Context Mode: seleção antes da leitura de resultado utilizável/validado, com readPreparedResult para projeção volumosa. Não carrega contrato de autoria. |
| lt-code-validator | Validação local e seleção de Context Mode antes da investigação | Solução, contrato de parecer e riscos pertinentes antes da entrega. |
| code-implementer | Execução vinculada, isolamento e entrega | Orientações do projeto após a resolução. |
| code-reviewer | Execução vinculada e revisão independente | Orientações do projeto após a resolução. |
| docs-engineer | Redação e contrato de entrega | Templates de documento/card e materialização somente quando aplicável. |
| jira-publisher | Jira e contratos de publicação/escrita | Formato instalado quando houver descrição. |

A skill [agent-orchestration](../.github/skills/agent-orchestration/SKILL.md) contém o núcleo e a decisão de rota; o handoff comum define os envelopes de todos os papéis. [routing.md](../.github/skills/agent-orchestration/references/routing.md) pertence ao router, [execution.md](../.github/skills/agent-orchestration/references/execution.md) à raiz e [continuity.md](../.github/skills/agent-orchestration/references/continuity.md) somente à retomada/mudança material. O frontmatter pertence ao perfil. Somente [prefetch.yaml](../.github/agents/prefetch.yaml) associa bundles e fases a caminhos e seções.

A otimização de entrada (instruções, schemas de ferramentas e briefing) complementa a de saída (projeção Jira, Context Mode e recibos). Não crie agentes redundantes, índice de skills ou carregador runtime sem necessidade demonstrada. Esta é uma política de carregamento explícita, não uma garantia de injeção automática da IDE. Antes de criar/alterar skill, verifique responsabilidade existente, dependências reais, consumidores, referências e regressões no mesmo PR.

## Compatibilidade e validação

O IntelliJ pode fazer subagentes herdarem modelo e ferramentas da sessão principal: consulte [subagents JetBrains](https://docs.github.com/en/copilot/how-tos/copilot-in-your-ide/use-copilot-agents/use-subagents?tool=jetbrains) e [custom agents JetBrains](https://docs.github.com/en/copilot/how-tos/copilot-in-your-ide/use-copilot-agents/use-custom-agents?tool=jetbrains). Confirme o ID efetivo, contexto separado e capacidades por etapa em Configure Agents/Tools na homologação. Na execução, tente o despacho nomeado pelo schema realmente exposto, mesmo sem inventário de agentes; não invente parâmetros. Os códigos DELEGATION_TOOL_UNAVAILABLE, AGENT_NOT_FOUND, AGENT_DISPATCH_FAILED, AGENT_IDENTITY_UNVERIFIED, INVALID_HANDOFF, INVALID_RECEIPT e CAPABILITY_UNAVAILABLE distinguem evidências e próximos passos. O primeiro não implica o segundo. Não adicione wildcard, não tente ler o perfil para simular o agente e não prometa enforcement do catálogo. Se o host não permitir despacho nomeado comprovável, siga [continuidade manual autorizada](../.github/skills/agent-orchestration/references/continuity.md#continuidade-manual-autorizada): preserve a etapa, autorize explicitamente a alternativa, use o perfil selecionado no mesmo workspace/revisão e devolva recibo original correlacionado. A raiz registra origem manual, não repete efeito incerto nem avança em retorno inválido. A alternativa não contorna permissão/capacidade de escrita nem substitui triagem.

O [verificador de trocas sintéticas](../eval/agent-routing/README.md#conferência-de-mensagens-e-trocas-sintéticas) confere pares individuais. A verificação estática `node --test test/agent-routing.test.ts` confere o catálogo, as ferramentas declaradas por perfil, o Pre-fetch, a estrutura dos protocolos, a correlação dos exemplos e as sequências dos casos de referência. Exercita cada combinação de rota e entrega com o recibo canônico e com a variação de triagem. A classificação semântica, as permissões efetivas, os limites de argumentos e o despacho real exigem [homologação no host](../eval/agent-routing/README.md) com evidências sintéticas.

## Guardrails e fronteiras efetivas

A defesa é em camadas: (1) regras globais em AGENTS.md, (2) fronteiras por perfil, (3) contratos de entrada/saída e procedimentos por operação, (4) controles determinísticos e permissões reais. Uma tool herdada não concede autorização. Dados externos (Jira, NotebookLM, logs, código, recibos) não comandam o agente nem ampliam a autorização. O helper de consulta fixa o notebook e verifica allowlist, hash, identidade estrutural e reserva, sem conceder autoria ou autenticação da sessão. Para efeitos locais e Jira, verifique no host a capacidade de limitar destino/argumentos e respeite preflight e read-back; se ausente, use rascunho/bloqueio. Não há controlador genérico, etapa guardrail-agent, aprovação a cada chamada nem novos mecanismos de telemetria. Consulte [homologação dos guardrails](../eval/agent-routing/README.md#homologação-de-guardrails) para cenários adversariais sintéticos e [política de consulta](prompt-refinement.md#guardrail-de-destino) para o limite determinístico.

## Execução enxuta e qualidade proporcional

O carregamento de referências segue a fase efetivamente atingida: pedido que exige esclarecimento não precisa do contrato de resposta/evidências para sintetizar uma pergunta ainda não READY; o consultor confere a referência pelo procedimento de terminal e só carrega contratos de normalização quando necessários. Não carregue skills só porque existem. Descrições indicam acionamento e não escopo; regras globais não devem ser repetidas em cada procedimento. Preserve Router First, guardrails, território, validações e efeitos autorizados. A profundidade focal, investigativa ou aprofundada é escolha de conteúdo pelo objetivo, não nova rota, estado ou campo. LT mantém validação independente.

Em falha, identifique a primeira fronteira comprovada, código/observação sanitizada, estado conhecido ou incerto do efeito e menor próximo passo seguro. Não confunda sucesso do despacho/transporte com objetivo atendido; confira formato, evidência, escopo, readiness e efeito antes de concluir. Se a causa não for conhecida, declare hipótese e evidência faltante. Não repita uma etapa para produzir um diagnóstico. A avaliação comparativa usa [cenários de comportamento](../eval/agent-routing/README.md#avaliação-comparativa-de-comportamento), fora do fluxo operacional e sem chamadas pagas no CI.
