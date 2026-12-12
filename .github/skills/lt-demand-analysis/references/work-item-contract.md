# Contrato de demanda

## Origem Jira

A [skill jira-mcp-usage](../../jira-mcp-usage/SKILL.md) é a regra canônica de coleta remota, executada somente por source-discovery. O especialista devolve esta estrutura de intake no [recibo de descoberta](../../source-discovery/references/receipt.md) para TECHNICAL_LEAD. O agent-root a reutiliza e complementa fatos humanos sem perder IDs e origem. Sem MCP seguro/disponível, utilize o texto do LT com a cobertura real. Não execute chamadas HTTP por terminal, não procure tokens e não escreva comentários, transições ou novos itens.

Não assuma que Enabler é um tipo nativo ou uma hierarquia universal do Jira. Use tipo e vínculo reais da squad. Capture critérios explícitos, inclusive campos customizados quando retornados, e identifique critérios propostos separadamente.

## Estrutura mínima de intake

```yaml
workflow: TECHNICAL_LEAD
work_item:
  key: null
  type: STORY
  title: "Título informado"
  source: USER_TEXT
  updated_at: null
jira_retrieval:
  status: NOT_NEEDED
  calls: 0
  items_read: []
  missing_or_omitted: []
objective: "Resultado de negócio/técnico"
requirements:
  - id: R01
    description: "Requisito fornecido, sem acrescentar regra"
    origin: USER_TEXT
    origin_ref: null
acceptance:
  - id: AC01
    description: "Critério informado"
    origin: USER_TEXT
    origin_ref: null
constraints: []
out_of_scope: []
related_items: []
target:
  notebook_id: null
  repositories: []
  branch_or_revision: null
  environment: null
assumptions: []
open_questions: []
```

Campos desconhecidos são null/omitidos, nunca preenchidos com hipótese apresentada como fato. As chaves R/AC são locais para rastreabilidade, não IDs reais de Jira. Para conteúdo Jira, use origin: JIRA e origin_ref com chave/campo e, quando disponível, versão/data observada (ex.: SQUAD-123:description); para comentários decisivos, identifique data/ID se retornados. Uma proposta de requisito ou aceite precisa marcar origin: PROPOSED. Use EARS ou Given/When/Then para critérios complexos, se ajudar, preservando o significado original.

## Recibo compacto de coleta Jira

- jira_retrieval.status: NOT_NEEDED (texto suficiente), COMPLETE_FOR_SCOPE (recorte necessário obtido), PARTIAL (faltas, paginação ou resultados insuficientes), BLOCKED (falha sem dados suficientes). COMPLETE_FOR_SCOPE não significa cobertura de todo o backlog.
- calls: quantidade real de chamadas ao MCP Jira nesta demanda/recorte, inclusive falhas. items_read: chaves, updated observado e campos relevantes efetivamente lidos; diferencie item apenas listado de detalhe lido.
- missing_or_omitted: critérios/campos ausentes, cobertura desconhecida, paginação/itens não lidos e motivo. Preserve a diferença entre campo não pedido, não retornado e retornado vazio. Não transforme ausência de aceite em requisito inexistente.
- Use o recibo do source-discovery no recorte atual; não releia Jira durante o handoff. Se o LT solicitar nova revisão do ticket ou houver atualização conhecida, obtenha somente os campos necessários e registre a revisão atual. Não reutilize silenciosamente dados antigos de outra instância ou demanda.
- Repasse apenas o intake, origem e lacunas ao validador; ao Gemini, compacte o mínimo autorizado de R/AC e restrições. Não carregue o payload Jira bruto no handoff. A meta do intake é concisão, não truncamento de requisito crítico; delimite o recorte quando não couber.

## Ajuste por tipo de trabalho

| Tipo | Investigue | Entregável esperado |
| --- | --- | --- |
| Épico | Objetivo, capacidades, limites, dependências entre squads/sistemas, filhos conhecidos | Visão técnica e fatias verticais completas, mapa de dependências, evolução/migração e critérios por entrega. |
| História | Resultado do usuário, fluxo atual, regras, exceções, contratos, critérios | Solução focal de ponta a ponta, alterações e testes vinculados aos aceites. |
| Enabler / tarefa técnica | Capacidade habilitada, motivo, restrições, critérios técnicos, consumidor futuro | Solução que habilita resultado mensurável, compatibilidade, adoção, operação e verificação. Não invente limiares. |
| Bug / incidente | Sintoma observado, comportamento esperado, reprodução, dados disponíveis | Hipóteses e contraprovas, causa somente quando sustentada, correção candidata, regressão e mitigação. |
| Spike / investigação | Pergunta a responder, incerteza, decisão a habilitar, limites | Hipóteses/opções, experimento e critério de decisão. Não prometa código implementado nem feche lacuna por suposição. |
| Outro tipo | Use descrição e regras reais do Jira | Formato proporcional ao resultado desejado, sem forçar classificação. |

## Qualidade de requisito

Preserve singularidade, clareza, verificabilidade e origem. Separe necessidade de negócio, requisito funcional, atributo de qualidade e solução sugerida. Pergunte sobre condição, exceção ou limite quando sua ausência alterar decisão. Não invente volume, SLA, orçamento, story points, prazo, responsável ou dependência organizacional. Se relevante, proponha como decisão aberta.
