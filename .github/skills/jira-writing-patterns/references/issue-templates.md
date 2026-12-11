# Templates por tipo de item

Adapte ao tipo e convenção real, mantendo somente seções relevantes. Não converta proposta em decisão de negócio. Não use H1 duplicando o summary; use H2/H3 no corpo.

| Tipo | Estrutura base |
| --- | --- |
| Épico | Objetivo de negócio/capacidade, contexto, escopo/não escopo, solução macro e integrações, features verticais completas/filhos, critérios de sucesso verificáveis, riscos/dependências. KPI somente se conhecido. |
| História | Objetivo/valor (Como... quero... para... quando útil), contexto, requisitos/regras e exceções, critérios de aceite, solução técnica quando solicitada, validação e dependências. |
| Task técnica | Objetivo técnico, motivação, escopo, abordagem/contratos, critérios de conclusão, validação e rollback pertinente. |
| Subtask | Objetivo atômico coerente, referência ao pai real, alterações necessárias, critérios de conclusão e verificação focal. Não repetir a arquitetura do pai. |
| Bug/incidente | Sintoma, ambiente/versão/impacto, passos de reprodução conhecidos, atual vs esperado, evidências, causa confirmada ou hipótese, correção proposta, regressão/mitigação. |
| Enabler | Capacidade/consumidores, motivação, escopo e solução, adoção/compatibilidade/operação, aceite verificável. |
| Spike | Pergunta/decisão, contexto e hipóteses, alternativas, experimento e limites, evidências/entregável e critério de decisão. |

História: preserve os IDs existentes; exemplos de critérios (fictícios, não adicionar se não sustentados):

```markdown
## Critérios de aceite

- AC01 — Dado um upload pendente com identidade comprovada,
  quando a recuperação for solicitada,
  então as fontes ativas permanecem protegidas.
- AC02 — Dado um ID não comprovado,
  quando houver falha de indexação,
  então a recuperação não remove a fonte.
```

Use Gherkin para comportamento com condições/exceções; para tarefas técnicas uma condição verificável direta pode ser melhor. Inclua sucesso e casos negativos relevantes, sem inventar requisito. INVEST: independente quando possível, negociável, valioso, estimável, pequeno o suficiente e testável. DoR/DoD conforme convenção conhecida. Subtask exige pai existente e autorizado; não invente issue type, vínculo ou campo customizado.
