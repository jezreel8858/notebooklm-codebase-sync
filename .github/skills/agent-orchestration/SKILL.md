---
name: agent-orchestration
description: Núcleo de orquestração consultiva e contrato de rota compartilhado por agent-root, lt-root e agent-router; carregue somente a referência correspondente ao papel e à fase.
---

# Orquestração consultiva

Aplique as garantias de [AGENTS.md](../../../AGENTS.md). O [catálogo](../../agents/catalog.yaml) registra IDs, papéis, contratos, rotas de investigação e modalidades de entrega. Modelos/tools pertencem exclusivamente ao frontmatter; o catálogo não é runtime de autorização. Use o ID exato efetivamente exposto pela IDE, sem varredura de agentes/skills. Se catálogo ou contrato obrigatório estiver ausente/inconsistente, pare.

## Carregamento por papel

- Router: [routing.md](references/routing.md) para classificar. Não carregue execução, continuidade ou skills de domínio.
- Raiz: [execution.md](references/execution.md) antes do despacho/avanço; [continuity.md](references/continuity.md) somente em retomada, mudança material ou lacuna de continuidade; [delivery.md](references/delivery.md) antes das etapas de entrega se a modalidade não for CHAT. Não carregue critérios internos de triagem.
- Especialistas: somente perfil, Pre-fetch e contratos da própria etapa; não precisam carregar esta skill nem o catálogo.

## Entrada e continuidade

Em nova demanda técnica ou mudança material, a primeira delegação da raiz é agent-router. Saudações/agradecimentos e mera reapresentação do mesmo conteúdo no chat, sem novo artefato ou investigação, dispensam delegação. A retomada explícita da mesma tentativa identificada usa a referência de continuidade, sem nova triagem. Nova ação, alvo, revisão, fonte ou entregável exige reavaliação pelo router; não classifique no root.

## Briefing de rota

Entrada mínima da raiz: identidade (agent-root/lt-root), preferência (AUTO/TECHNICAL_LEAD), pedido atual sanitizado, objetivo e formato solicitado, escopo literalmente informado (chave/fonte/projeto, notebook, ambiente e revisão quando conhecidos), fatos e referências já suficientes, lacunas e, quando relevante, resumo da rota anterior. Não envie anexos, corpo do Jira, recibos completos, segredos ou descrições redundantes.

## Recibo de rota

O router retorna uma decisão YAML curta (alvo 2 KiB, sem suprimir alvos ou lacunas decisivas):

```yaml
router: agent-router
route_id: SUPPORT_EXTERNAL_NOTEBOOK
delivery_mode: CHAT
delivery_target: null
objective: "Investigar o erro do chamado e localizar o fluxo afetado"
reason: "Falta a evidência do chamado; há pedido de investigação técnica"
scope:
  sources:
    - type: JIRA
      reference: SQUAD-123
      projects: [SQUAD]
  notebook_id: null
  repositories: []
  revision: null
  environment: null
missing: []
question: null
```

Exemplo fictício. Use question apenas em CLARIFY, com uma questão que destrave o pedido; em OUTSIDE_SCOPE indique a incompatibilidade. Selecione delivery_mode e delivery_target (tipo documental/card, caminho ou instância/projeto/chave/pai, operação e campos, somente dados conhecidos; sem payload). Não repita a sequência do catálogo, que a raiz resolverá pelo par. A decisão seleciona uma rota, não é evidência de domínio, permissão de acesso, execução ou sucesso. Requisitos e aceites completos pertencem ao intake da etapa, não à triagem.

A raiz valida o par e concatena as etapas da rota de investigação e modalidade permitida. DIRECT não investiga e pode ter entrega. CLARIFY, MAINTENANCE_HANDOFF e OUTSIDE_SCOPE aceitam apenas CHAT e não despacham especialistas. O recibo não autoriza escrita; não invente execução, rota ou acesso.
