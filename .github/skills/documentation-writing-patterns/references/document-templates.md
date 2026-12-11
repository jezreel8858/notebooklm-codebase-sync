# Estruturas documentais por finalidade

Escolha somente o tipo pertinente; a ordem abaixo é a base, não preencha campos com ficção. Preserve o contrato técnico do parecer LT quando aplicável.

| Tipo | Seções |
| --- | --- |
| Solução técnica | Resumo/recomendação, contexto e baseline, requisitos/aceites e não escopo, AS-IS, TO-BE e decisões/alternativas materiais, contratos e impactos, plano de entrega, validação, riscos/lacunas, referências. |
| ADR (MADR) | Status e data quando conhecidos, contexto/problema, opções consideradas, decisão, consequências, referências. Não trate proposta como aprovada. |
| Plano de implementação | Objetivo, revisão-alvo, escopo/não escopo, arquivos/contratos, tarefas coerentes e dependências, critérios de aceite e testes planejados, riscos/migração/rollback. Sem fragmentação artificial. |
| Runbook | Objetivo/sintoma, pré-requisitos e segurança, procedimento numerado, verificação, recuperação/rollback e escalonamento. Comandos somente quando sustentados e rotulados; não executar. |
| Postmortem | Resumo, impacto, timeline com datas/ambiente, evidências, causa confirmada ou lacuna, mitigação e ações corretivas. Sem culpabilização ou prazos inventados. |
| Regras de negócio | Contexto, glossário pertinente, regras identificadas com condições/resultado/exceções/origem, conflitos, cobertura e validação. |
| Integração | Objetivo, sistemas e responsabilidades, contratos/versões, fluxo, dados, erros/retries/idempotência quando aplicáveis, compatibilidade, operação, evidências das pontas. |
| Tutorial / how-to | Objetivo, público e pré-requisitos, passos verificáveis, exemplos focais, resultado esperado, solução de problemas. |
| Referência / README | Finalidade, instalação/configuração/uso ou contrato aplicável, exemplos, limites, validação, links. Não copie README de outro projeto. |
| RFC / PRD | Problema, objetivo/resultado mensurável quando conhecido, escopo, requisitos ou proposta, alternativas, impactos/riscos, decisões abertas. |

Metadados opcionais para artefato com ciclo de vida:

```yaml
---
title: "Solução técnica de recuperação"
type: technical-solution
status: draft
source_issue: PROJ-123
---
```

Exemplo fictício. Baseline real pode ficar em seção própria, evitando duplicação. Ao atualizar documento, mantenha status/data e conteúdo não afetados. Não invente autoria, aprovação ou cronograma. Use critérios objetivos em vez de prometer execução.
