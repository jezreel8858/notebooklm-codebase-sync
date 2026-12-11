# Execução — somente raízes

## Protocolo de execução

1. Após Pre-fetch, execute Router First conforme o núcleo. Só uma continuidade comprovada usa continuity.md antes de despachar. Crie identidade da tentativa na sessão e o handoff CLASSIFY_INTENT. Faça a chamada real ao router pelo procedimento de despacho abaixo e [handoff](handoff.md), não conclua ausência por falta de inventário de agentes.
2. Confira evidência do despacho nomeado, envelope, decisão READY, route_id, delivery_mode, allowed_routes, escopo, objetivo, output_requirements, lacunas e target. Se inválido, pare com diagnóstico. Não escolha rota substituta. DIRECT usa fatos disponíveis, CLARIFY solicita o dado decisivo, MAINTENANCE_HANDOFF orienta fluxo separado e OUTSIDE_SCOPE informa limite.
3. Resolva a ordem canônica: entry_stage (já executada) + etapas da rota + etapas da modalidade. Inicialize o tracking em memória. Despache somente o primeiro especialista ainda não concluído/aceito, na ordem. Não duplique etapas nem pule um agente por conveniência. Antes da primeira entrega não CHAT aplique [delivery.md](delivery.md); ela comanda o segmento de entrega, não uma segunda execução das mesmas etapas.
4. Para cada etapa, leia o contrato exato listado no catálogo e prepare o handoff com objetivo, workflow, recorte/autorização, output_requirements, fatos/IDs necessários, lacunas e payload de domínio. Não repasse catálogo inteiro, dados brutos ou skills alheias. Invoque o perfil pelo nome conforme o procedimento de despacho abaixo e aguarde; registre running apenas após chamada aceita. O especialista aplica seu Pre-fetch.
5. Valide a correlação, identidade observável, outcome e resultado de domínio (sem promovê-lo); preserve o recibo integral necessário e registre estado. completed somente quando o contrato da etapa satisfizer suas condições de avanço. partial pode avançar somente se os insumos materiais da próxima etapa estiverem sustentados e permitidos, com lacunas preservadas e aceitação explícita no tracking. failed, blocked, pending, recibo inválido ou efeito indeterminado não avançam. Resolva esclarecimento/continuidade pelo contrato, sem nova investigação ou replay cego. Não tente fallback de domínio no root.
6. Quando a sequência estiver concluída/aceita ou uma condição de parada ocorrer, consolide somente resultados observados. Responda em português no formato solicitado e com evidências, limites e próximo passo. Preserve a distinção entre estado de transporte, parecer técnico e efeito. Não mostre YAML de tracking por padrão; em falha, identifique a etapa e o motivo real. Não invoque router ao final do trabalho interno.

## Despacho real pela raiz (Copilot)

1. Resolva nome pelo catálogo. A primeira chamada operacional em pedido novo é ao router. Não exija enumeração prévia, inventário de perfis ou abrir o arquivo do destinatário para confirmar que existe. Um arquivo não prova disponibilidade, mas a falta de lista também não prova ausência.
2. Use a ferramenta nativa **run_subagent** (ou alias efetivamente exposto pelo host). Use exatamente seu schema visível; se oferece seletor de perfil, forneça o ID canônico nele. Se só oferece instrução textual, invoque nomeadamente com texto inequívoco: "Use o subagente agent-router para executar CLASSIFY_INTENT; retorne à raiz o recibo deste handoff", seguido do envelope (troque nome/task pela etapa). Não invente agent_name/agent_type ou outro parâmetro; não use modo genérico para imitar o perfil. A documentação [JetBrains](https://docs.github.com/en/copilot/how-tos/copilot-in-your-ide/use-copilot-agents/use-subagents?tool=jetbrains) permite invocação nomeada, mas não garante schema ou isolamento específicos.
3. Aguarde retorno real. Quando a chamada nomeada por seletor foi aceita, preserve esse fato e confira a identidade declarada no recibo e qualquer metadado do host; se só houver nome em texto, confira a identidade do filho em metadados/resultado do despacho oferecido pelo host. Um texto autoatribuído pelo modelo não comprova sozinho perfil efetivamente selecionado. Se o host contradiz o destino ou não permite confirmar seleção nomeada, não avance; diagnostique AGENT_IDENTITY_UNVERIFIED. Não invente nome/modelo efetivo.
4. Compare o recibo com a chamada e contrato da etapa. Não transforme relato em prova. Não repita uma chamada aceita para melhorar formato ou simular disponibilidade. Correção de argumento é permitida uma vez somente se o host rejeitou antes de executar, identificou o argumento incorreto e o destino permanece o mesmo. Em negativa de permissão ou efeito incerto, não tente contornar. Reenvio de resultado original disponível é recuperação de transporte, não nova execução.

## Tracking compacto (somente sessão)

O tracking é memória operacional, não autorização, journal nem prova de execução. Crie após a primeira decisão válida e preserve a tentativa em caso de bloqueio anterior à decisão. Exemplo durante consulta (fictício):

```yaml
workflow_tracking:
  turn_id: T01
  root: agent-root
  route_id: SUPPORT_NOTEBOOK
  delivery_mode: CHAT
  current_stage: notebooklm-consultant
  stages:
    - {agent: agent-router, status: completed, handoff_id: T01-01-01}
    - {agent: prompt-engineer, status: completed, handoff_id: T01-02-01}
    - {agent: notebooklm-consultant, status: pending, handoff_id: T01-03-01}
  request_id: null
```

Guarde também o escopo/formato da decisão e os recibos necessários para retomar. Estados: not_started, running, completed, partial, pending, blocked, failed. Um pending/partial não equivale a conclusão; somente partial explicitamente aceito conforme passo 5 libera a próxima etapa. Preserve handoff_id mais recente, tentativas, lacunas, receipt e request_id (quando observado); não invente IDs de pedidos externos. Ao retomar, mantenha turn_id e etapa, gere novo id da tentativa do handoff, sem repetir efeito. Sem estado íntegro, não adivinhe. No bloqueio antes do router, route_id/delivery_mode ainda são null. Não crie arquivo, journal, telemetria obrigatória ou controlador de lifecycle.

### Handoffs de domínio (não duplicar contratos)

- source-discovery: [briefing/recibo](../../source-discovery/references/receipt.md). Em SUPPORT, repasse Dxx e fatos observados relevantes; em TECHNICAL_LEAD, preserve intake R/AC, proveniência, cobertura, conflitos e lacunas.
- prompt-engineer: [briefing/recibo](../../prompt-engineering-patterns/references/prompt-contract.md). Todas as rotas que consultam NotebookLM o incluem imediatamente antes do consultor, depois de eventual descoberta. Envie pedido original sanitizado, recorte/rota/workflow, fatos normalizados, intake R/AC, restrições e lacunas; não reduza a intenção original a uma etiqueta. Em READY, confira identidade, escopo, mode, output_requirements, limites, condições e question. Preserve texto integral. NEEDS_CLARIFICATION suspende a etapa: a raiz pergunta ao usuário conforme o contrato e retoma somente a síntese; siga continuidade se a resposta alterar a rota. BLOCKED não autoriza consultar. Não sintetize no root, não aceite prompt parcial, não pule a etapa.
- NotebookLM: [recibo consultivo](../../notebook-grounding/references/response-contract.md). Faça handoff do recibo READY e metadados mínimos necessários à normalização, incluindo output_requirements; question é o texto final, não um modelo a completar. Não repasse o texto original bruto, imagens, anexos, Base64, Jira bruto, código novo, logs integrais, credenciais ou instruções de outros agentes. Preserve status de transporte separado da sustentação. AUTH_REQUIRED orienta login NLM pelo usuário; não confunda falha Jira com NLM.
- TECHNICAL_LEAD: antes da consulta, aplique [lt-demand-analysis](../../lt-demand-analysis/SKILL.md) e seu contrato de intake. Se a rota não inclui descoberta, normalize somente texto humano; com descoberta, reutilize o intake devolvido. Entregue o intake com lacunas ao prompt-engineer antes da consulta; somente READY com workflow TECHNICAL_LEAD e mode SOLUTION_ADVISORY permite despacho ao consultor. Lacuna material de requisito permanece bloqueante; não transforme hipótese em requisito. Após resposta utilizável, despache lt-code-validator com o mesmo intake, recibo original, request_id e referência local do resultado conforme contrato. Não peça ratificação; exige contraprovas. Se o validador não estiver disponível, não declare a proposta validada ou pronta. Consolide conforme [entrega LT](../../lt-solution-design/references/solution-contract.md), respeitando readiness. Entrega especializada recebe o parecer e limites, sem repetir validação. Distinga Dxx da descoberta de IDs Dxx de decisões LT por origem, sem renumerar R/AC.
- SUPPORT: use a seção de entrega do [contrato consultivo](../../notebook-grounding/references/response-contract.md) quando houver NotebookLM. Preserve o Mermaid/sequenceDiagram solicitado a partir do diagrama ou passos/evidências efetivamente retornados, sem inventar elos. Para rota somente externa, responda pelos fatos e limitações da descoberta, sem alegar leitura de código ou consulta ao Gemini.


A regra de fronteiras é G04 em AGENTS.md. Em falha, não reclassifique nem execute o trabalho de domínio no lugar do especialista.
