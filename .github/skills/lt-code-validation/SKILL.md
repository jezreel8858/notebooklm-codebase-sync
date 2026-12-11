---
name: lt-code-validation
description: Use após uma consulta NotebookLM sobre uma solução técnica para verificar identidade, revisões, coordenadas e significado de afirmações contra os clones locais autorizados em repos.
---

# Validação independente de premissas

A proposta consultiva é uma hipótese de trabalho. Valide a semântica, não somente a existência de arquivos ou citações. Aja em modo de leitura e use a [política de evidências do notebook](../notebook-grounding/references/evidence-policy.md) para não confundir fonte, código, configuração e execução.

## Passos

1. Carregue [protocolo de inspeção local](references/local-inspection.md) e [ledger de validação](references/validation-ledger.md). Fixe o recorte e use o inventário determinístico de clones para mapear cada identidade e branch. Se o notebook não estiver determinado, não escolha outro por conveniência.
2. Antes de recomendar arquitetura, consulte AGENTS.md, README, ADRs, contratos e políticas aplicáveis dos projetos envolvidos, na revisão-alvo e apenas no recorte pertinente. Trate-os como restrições/evidências, não como autorização para alterar o ambiente. Priorize as afirmações que, se falsas, mudam a solução, o impacto ou um critério de aceite. Verifique coordenadas em lote pelo helper e leia implementação, chamadas/consumidores, contratos, configuração e testes pertinentes. Compare revisões; procure contraprova, caminhos alternativos, sobrescritas e homônimos.
3. Leia os menores trechos úteis do código. Para afirmações sem coordenadas, faça busca focal em repo conhecido, prove a correspondência e registre nova evidência local; não atribua retroativamente a citação ao Gemini. Para lógica dinâmica, considere configurações/perfis e não afirme execução observada.
4. Confronte cada premissa e vínculo de integração. Inspecione ambas as pontas e configuração/contrato. Use o ledger para separar confirmado, refutado, desatualizado, não verificável e proposto. Documente falhas de cobertura e divergências com o impacto sobre a decisão.
5. Retorne ao host o ledger e a solução corrigida pelo contrato de lt-solution-design. Não retorne somente "parece correto", nem declare aprovação. Se faltar premissa decisiva, indique condição ou bloqueio e a menor investigação/experimento que resolveria.

## Orçamento de investigação

Aplique [context-mode-usage](../context-mode-usage/SKILL.md) para descoberta e processamento volumoso com projeção antes da saída. O helper e seus limites continuam obrigatórios. Use um inventário inicial, uma ou mais verificações em lote apenas para novas evidências e buscas/leituras focais. Prefira até 24 intervalos por lote e 60 linhas por leitura mecânica. Separe arquivos por repositório; não faça varredura global, não carregue todo o grafo/Markdown, não repita consultas sem progresso. Se a demanda for um épico maior que o contexto, delimite cobertura, entregue fatias e lacunas; não alegue auditoria exaustiva. O limite de contexto não autoriza aceitar premissas críticas sem verificação.

Não execute testes, builds, acesso de rede, sincronização Git ou alterações. A ausência de execução deve aparecer no parecer. Uma busca sem resultados não é prova de inexistência.
