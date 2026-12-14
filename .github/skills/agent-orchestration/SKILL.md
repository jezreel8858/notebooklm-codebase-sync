---
name: agent-orchestration
description: "Use na raiz ou no router para triagem, composição de rota, despacho e continuidade; não em investigação de domínio."
---

# Orquestração de consultas e implementação

Aplique [AGENTS.md](../../../AGENTS.md), [catálogo](../../agents/catalog.yaml) e [handoff comum](references/handoff.md). Use apenas rotas habilitadas. O catálogo liga etapas a contratos e executores. O frontmatter declara tools/modelo. Confira a autorização à parte.

## Carregamento por papel

- Router: [routing.md](references/routing.md), somente triagem.
- Raiz: aplique os recortes do seu Pre-fetch para [execution.md](references/execution.md) antes de cada despacho ou avanço e [continuity.md](references/continuity.md) somente em continuidade, mudança material ou lacuna de estado. Leia [delivery.md](references/delivery.md) antes da entrega não CHAT.
- Especialistas: handoff comum, Pre-fetch e contrato de domínio; sem catálogo/triagem/execução da raiz.

## Router First — obrigatório

Router First (G04) vale inclusive para saudação, reapresentação e novo objetivo/efeito. A raiz não classifica; router seleciona DIRECT/CHAT para informações já suficientes. Use NOTEBOOK_CATALOG/CHAT para listar ou escolher destinos e fontes sem consulta. Exceção única: retorno interno/manual autorizado ou resposta humana comprovadamente vinculada à etapa pendente, sem mudança material, conforme continuity.md. Falha ou vínculo incerto: preserve efeito/estado, não faça bypass; siga execution.md/continuidade.

## Briefing de rota

Com prepare_workflow disponível, [reserve antes da primeira delegação](../../../docs/workflow-lifecycle.md#execução-pela-raiz) e envie o context_ref. O exemplo abaixo descreve o handoff CLASSIFY_INTENT, enviado diretamente apenas no legado. Preserve texto original sanitizado e termos técnicos. Objetivo e formato são os solicitados literalmente. Use null para desconhecido. Lista vazia não comprova ausência.

```yaml
handoff:
  id: T01-01-01
  from: agent-root
  to: agent-router
  task: CLASSIFY_INTENT
  payload:
    request: "Quero o Mermaid sequencial do login do frontend sistema-x, integrações, backend e banco."
    objective: "Rastrear login até a persistência."
    output_requirements:
      format: mermaid
      diagram_type: sequenceDiagram
      requirements: ["frontend, integrações, backend e tabelas"]
    scope:
      sources: []
      notebook_id: null
      repositories: []
      target_hints: ["frontend sistema-x"]
      revision: null
      environment: null
      discover_integrations: true
    known_facts: []
    constraints: []
    missing: []
    previous_route: null
```

Para uma nova intenção sobre uma resposta apresentada, inclua em previous_route a raiz, request_id, SHA-256 do relatório, vínculo observado, recorte e decisão humana. Preserve o conteúdo local. previous_route, quando pertinente, resume rota/modalidade, escopo, estado, pedido/recibo e efeito pendentes, sem histórico integral. Não envie payload bruto de fonte, anexos, segredos ou contratos inteiros. A ausência de classe, endpoint, tabela ou nome exato de repo a descobrir dentro do notebook autorizado não é motivo automático para CLARIFY.

## Recibo de rota

Para READY, preencha todas as chaves do modelo abaixo, inclusive as nulas e listas vazias aplicáveis. O router confere a [saída](references/routing.md#conferência-de-saída). A raiz aplica a [conferência da triagem](references/execution.md#conferência-da-triagem) ao retorno observado antes de decidir se há bloqueio. Alvo de 2 KiB, preservando condições materiais.

```yaml
receipt:
  id: T01-01-01
  agent: agent-router
  return_to: agent-root
  task: CLASSIFY_INTENT
  outcome: completed
  result:
    router: agent-router
    status: READY
    route_id: SUPPORT_NOTEBOOK
    delivery_mode: CHAT
    delivery_target: null
    objective: "Rastrear login até a persistência."
    reason: "Investigação de fluxo existente no notebook, sem escrita ou Jira."
    output_requirements:
      format: mermaid
      diagram_type: sequenceDiagram
      requirements: ["frontend, integrações, backend e tabelas"]
    scope:
      sources: []
      notebook_id: null
      repositories: []
      target_hints: ["frontend sistema-x"]
      revision: null
      environment: null
      discover_integrations: true
    missing: []
    question: null
```

READY significa decisão de roteamento válida, não investigação, execução ou autorização. CLARIFY/CHAT também é decisão válida e contém uma pergunta focal; OUTSIDE_SCOPE indica a incompatibilidade. delivery_target identifica tipo/caminho ou instância/projeto/chave/pai/campos solicitados, nunca payload de escrita. scope preserva identidades informadas e pistas separadas: discover_integrations permite investigar relações somente no notebook/território autorizado, não amplia acesso. output_requirements preserva formato solicitado e condições, inclusive Mermaid/sequenceDiagram; nenhum formato cria efeito de escrita por si só.

A execução respeita review_policy (G11) antes de qualquer etapa subsequente. Com context_ref, salve o recibo e devolva result_ref. No legado, retorne o recibo completo em bloco YAML conforme o handoff comum, com apenas a decisão em result. A raiz segue o catálogo conforme execution.md. DIRECT não investiga, mas pode ter entrega. CLARIFY, MAINTENANCE_HANDOFF, NOTEBOOK_CATALOG, OUTSIDE_SCOPE e as rotas do workflow IMPLEMENTATION aceitam apenas CHAT. Não reclassifique na raiz, não aceite recibo divergente nem avance sem resultado válido do router.
