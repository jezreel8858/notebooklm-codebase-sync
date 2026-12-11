# Contrato de demanda

## Origem Jira

No MCP Atlassian configurado no Copilot, prefira a ferramenta read-only `mcp-atlassian/jira_get_issue` com a chave exata. Use `mcp-atlassian/jira_search` apenas se necessário para filhos ou dependências diretamente pertinentes, com JQL restrita ao item/projeto autorizado, campos mínimos e limite inicial de 20 itens; informe se houver paginação não lida. Consulte o esquema real da ferramenta; aliases variam por cliente. Sem MCP, solicite o texto da demanda ou use o que o usuário forneceu. Não execute chamadas HTTP por terminal, não procure tokens e não escreva comentários, transições ou novos itens.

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
objective: "Resultado de negócio/técnico"
requirements:
  - id: R01
    description: "Requisito fornecido, sem acrescentar regra"
    origin: USER_TEXT
acceptance:
  - id: AC01
    description: "Critério informado"
    origin: USER_TEXT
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

Campos desconhecidos são null/omitidos, nunca preenchidos com hipótese apresentada como fato. As chaves R/AC são locais para rastreabilidade, não IDs reais de Jira. Uma proposta de requisito ou aceite precisa marcar origin: PROPOSED. Use EARS ou Given/When/Then para critérios complexos, se ajudar, preservando o significado original.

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
