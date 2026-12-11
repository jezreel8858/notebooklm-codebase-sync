---
name: agent-orchestration
description: Núcleo compartilhado de Router First, briefing, decisão de rota e execução plana; carregue somente as referências do papel e da fase.
---

# Orquestração consultiva

Aplique [AGENTS.md](../../../AGENTS.md). O [catálogo](../../agents/catalog.yaml) é a fonte de IDs, papéis, contratos, rotas e modalidades. Modelos/tools pertencem ao frontmatter; o catálogo não é runtime de autorização. Todos os perfis aplicam o [handoff comum](references/handoff.md), sem carregar as demais referências de orquestração por conveniência.

## Carregamento por papel

- Router: [routing.md](references/routing.md), somente triagem.
- Raiz: [execution.md](references/execution.md) antes do despacho/avanço; [continuity.md](references/continuity.md) somente em continuidade, mudança material ou lacuna de estado; [delivery.md](references/delivery.md) antes da entrega não CHAT.
- Especialistas: handoff comum, Pre-fetch e contrato de domínio; sem catálogo/triagem/execução da raiz.

## Router First — obrigatório

Toda nova solicitação humana dirigida a agent-root/lt-root, inclusive saudação, reapresentação, pedido simples ou follow-up com novo objetivo/efeito, requer triagem real. Após Pre-fetch, a primeira ação operacional é invocar agent-router pela ferramenta nativa conforme execution.md. A raiz não classifica nem responde por conta própria; sem investigação, o router seleciona DIRECT/CHAT. Falha de despacho segue diagnóstico/continuidade, nunca bypass da triagem.

Única exceção: resposta humana ou retomada explicitamente vinculada à mesma etapa pendente, com estado íntegro e sem mudança de objetivo, escopo, revisão ou efeito, conforme continuidade. Retorno interno ou manual autorizado e correlacionado à etapa pendente não é novo pedido; a alternativa manual segue continuity.md. Se houver dúvida sobre vínculo, não reaplique efeito: faça triagem com o contexto pendente ou peça o identificador decisivo conforme continuidade.

## Briefing de rota

Envie um handoff CLASSIFY_INTENT (from: identidade da raiz, to: agent-router), com payload abaixo. Preserve texto original sanitizado e termos técnicos, não uma intenção já classificada. Objetivo/formato são os solicitados literalmente, não invenção do root. Use null para desconhecido; lista vazia não é comprovação de ausência. Exemplo fictício:

```yaml
handoff:
  id: T01-01-01
  from: agent-root
  to: agent-router
  task: CLASSIFY_INTENT
  payload:
    preference: AUTO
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

previous_route, quando pertinente, resume rota/modalidade, escopo, estado, pedido/recibo e efeito pendentes, sem histórico integral. Não envie payload bruto de fonte, anexos, segredos ou contratos inteiros. A ausência de classe, endpoint, tabela ou nome exato de repo a descobrir dentro do notebook autorizado não é motivo automático para CLARIFY.

## Recibo de rota

O router devolve o envelope comum com a decisão em result. Alvo de 2 KiB, sem cortar condições materiais. Exemplo correspondente:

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

Não retorne etapas inventadas: a raiz resolve entry_stage e concatena routes[route_id].stages + deliveries[delivery_mode].stages. DIRECT não investiga, mas pode ter entrega. CLARIFY, MAINTENANCE_HANDOFF e OUTSIDE_SCOPE aceitam apenas CHAT. Não reclassifique na raiz, não aceite recibo divergente nem avance sem resultado válido do router.
