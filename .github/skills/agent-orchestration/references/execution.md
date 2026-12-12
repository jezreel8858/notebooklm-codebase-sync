# Execução — somente raízes

## Protocolo canônico

1. Após Pre-fetch, execute Router First pelo catálogo, com handoff CLASSIFY_INTENT. Continuidade vinculada segue continuity.md; o router não é repetido em retorno interno.
2. Confira seleção real, correlação e decisão READY: route_id, delivery_mode permitido, delivery_target, objetivo, escopo, output_requirements e lacunas. DIRECT usa fatos suficientes; CLARIFY pergunta o dado decisivo; MAINTENANCE_HANDOFF/OUTSIDE_SCOPE orientam o limite. Não escolha rota própria.
3. Resolva entry_stage já executada + etapas da rota + etapas da modalidade. Despache apenas a primeira etapa não concluída/aceita. delivery.md governa o segmento não CHAT, sem executá-lo duas vezes.
4. Leia o contrato exato do catálogo antes da etapa. Envie handoff correlacionado com insumos necessários; não envie contratos integrais, dados brutos ou histórico. Registre running somente após chamada aceita; o especialista aplica seu Pre-fetch.
5. Valide o recibo original e identidade: id/agent/return_to/task, outcome, status/readiness, escopo, evidências e efeito. completed só se o contrato autorizar avanço; partial só com insumos suficientes e aceitação explícita das lacunas no tracking. failed/blocked/pending, recibo inválido ou efeito incerto não avançam. Aplique continuidade, sem replay ou fallback de domínio na raiz.
6. Se a etapa for aceita, marque-a concluída, preserve a referência e **despache imediatamente a próxima etapa obrigatória** na mesma execução; retorne ao passo 3 até a rota terminar. Não trate READY do prompt-engineer como resposta final. Se só a projeção textual estiver divergente e o vínculo original for íntegro, aplique RECOVER_PREPARATION conforme continuidade antes de concluir bloqueio.
7. Antes de declarar conclusão, confira o pedido contra resultados observados: objetivo/formato, evidência, readiness LT e efeito. Responda em português com lacunas; não confunda etapa concluída, transporte OK ou recibo com verificação do objetivo. Em falha, identifique fronteira (triagem, preparação, transporte/consulta, normalização, validação ou entrega), código/observação sanitizada, efeito conhecido/incerto e menor próximo passo seguro. Tracking interno por padrão.

## Despacho real pela raiz (Copilot)

1. Use run_subagent (ou alias nativo efetivamente exposto), sem exigir inventário ou ler o perfil do destinatário. Resolva o ID pelo catálogo; use o seletor de perfil do schema real. Se a ferramenta aceita somente instrução textual, solicite o agente pelo nome canônico e task e envie o handoff. Não invente agent_type/agent_name, não use agente genérico para imitar perfil.
2. Registre a seleção aceita pelo seletor e confira retorno/identidade; em despacho textual, exija confirmação do destino por metadado/resultado do host. Uma identidade autoatribuída pelo modelo não comprova seleção. Não afirme modelo ou isolamento sem evidência. A [documentação JetBrains](https://docs.github.com/en/copilot/how-tos/copilot-in-your-ide/use-copilot-agents/use-subagents?tool=jetbrains) não garante schema específico.
3. Compare recibo com a tentativa/contrato; preserve o retorno original. Se rejeição comprovadamente anterior à execução indicar argumento inválido, corrija apenas esse argumento uma vez. Retorno original disponível pode ser retransmitido, não reexecutado. Falha aceita, negativa de permissão, identidade não comprovada ou efeito incerto exigem parar, diagnosticar e, se pertinente, aplicar a continuidade manual autorizada. Nunca repita automaticamente.

## Diagnóstico do host

| code | Evidência necessária / ação |
| --- | --- |
| DELEGATION_TOOL_UNAVAILABLE | Ferramenta nativa ausente no host; habilitar/configurar subagents. Não inventar tentativa. |
| AGENT_NOT_FOUND | Rejeição explícita de destino nomeado; conferir perfil e checkout. Ausência de inventário não comprova ausência. |
| AGENT_DISPATCH_FAILED | Tentativa real falhou por outro motivo; preservar erro e estágio. |
| AGENT_IDENTITY_UNVERIFIED | Seleção nomeada não comprovada ou identidade divergente; verificar host, sem simulação. |
| INVALID_RECEIPT | Retorno ausente, inválido, divergente ou fora do escopo; não avançar nem fabricar recibo. |

INVALID_HANDOFF e CAPABILITY_UNAVAILABLE seguem [handoff.md](handoff.md). Não converta falha de integração em ausência de agente. A alternativa manual segue [continuity.md](continuity.md#continuidade-manual-autorizada), não substitui controles de acesso ou efeito.

## Tracking compacto (somente sessão)

Guarde somente turno, raiz, decisão/escopo/formato, etapa, estado, handoff_id/tentativa, origem do despacho, recibos/IDs necessários, lacunas, prepared_ref publicada e request_id quando observado. Estados: not_started, running, completed, partial, pending, blocked, failed. Antes da triagem válida, route_id/delivery_mode são null. Exemplo fictício:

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
  prepared_ref: null  # preservar a referência original assim que READY
  request_id: null
```

Preserve o vínculo ao retomar; novo id só para nova tentativa legítima da mesma etapa, não para retransmitir o mesmo retorno. Em alternativa manual, registre origem manual e evidência de seleção sem atribuir despacho nativo. Não invente IDs, não duplique recibos no tracking nem crie journal/telemetria/controlador. Memória de sessão não é autorização nem prova de execução. Sem estado íntegro, siga continuidade.

## Handoffs de domínio

Leia o contrato da etapa pelo catálogo apenas antes da fase. Preserve entrada/retorno:

- source-discovery: fatos Dxx e intake R/AC em LT, cobertura, conflitos e lacunas; sem investigação repetida na raiz.
- prompt-engineer: pedido original sanitizado, escopo/formato, fatos, restrições e intake quando LT. READY obrigatório em recibo YAML, com prepared_ref publicada pelo helper e metadados projetados preservados por valor; ask_questions do especialista refina na mesma etapa; NEEDS_CLARIFICATION suspende e retoma conforme continuidade. BLOCKED não consulta; RETRIAGE_REQUIRED com resposta humana material observada retorna ao router antes de qualquer efeito. Compare origem (root_agent da projeção, quando presente, deve ser sua identidade), rota, workflow, modo, rodada/histórico de elicitação, escopo/alvo (incluindo resolved_notebook_id) e formato com decisão e briefing. Reconcile respostas humanas observadas no intake R/AC existente, sem perder IDs/proveniência; não considere resposta do modelo prova de nova autorização. Siga contrato de prompt para validar prefixo e correlação. Não sintetize no root.
- NotebookLM: despache o envelope completo com id, from (sua identidade canônica agent-root ou lt-root), to: notebooklm-consultant, task e payload. No payload encaminhe somente prepared_ref original, completa e correlacionada (request_id, sha256, source_receipt_id) do READY aceito da etapa imediatamente anterior, segundo [contrato de prompt](../../prompt-engineering-patterns/references/prompt-contract.md). O helper valida a referência/destino, submete a question persistida e projeta metadados ao consultor, que não abre o artefato; não repasse question, reconstitua JSON ou procure pedidos. Separe transporte de sustentação; BROWSER_AUTH_REQUIRED orienta o operador a autenticar a conta no perfil do Chrome.
  Exemplo estrutural fictício (substitua pelos IDs e hash observados; não execute os valores do exemplo):

  ```yaml
  handoff:
    id: T01-03-01
    from: agent-root
    to: notebooklm-consultant
    task: CONSULT
    payload:
      prepared_ref:
        request_id: prep-11111111-2222-4333-8444-555555555555
        sha256: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
        source_receipt_id: T01-02-01
  ```

  Em lt-root, from é literalmente lt-root. Nunca substitua from pelo workspace. Em RECOVER_CONSULTATION, preserve from e prepared_ref, alterando somente task e id da tentativa.

- TECHNICAL_LEAD: antes da consulta, aplique [lt-demand-analysis](../../lt-demand-analysis/SKILL.md) e seu contrato de intake. Sem descoberta, normalize só texto humano; com descoberta, reutilize o intake. Entregue R/AC/lacunas ao prompt-engineer; somente READY em TECHNICAL_LEAD/SOLUTION_ADVISORY permite consulta. Lacuna material não vira requisito. Com resposta utilizável, despache lt-code-validator com o mesmo intake, recibo original, request_id e referência local exata. Exija contraprovas; se indisponível, não declare solução validada. Consolide conforme [entrega LT](../../lt-solution-design/references/solution-contract.md), preserve readiness, evidências e origens distintas Dxx; não renumere R/AC. Autoria reutiliza parecer, sem repetir validação.
- SUPPORT: consolide conforme [contrato consultivo](../../notebook-grounding/references/response-contract.md); ajuste profundidade ao objetivo sem perder formato/evidência. Em descoberta externa isolada, não alegue consulta Gemini ou leitura de código.
