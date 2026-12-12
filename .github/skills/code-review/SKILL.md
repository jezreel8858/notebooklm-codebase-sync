---
name: code-review
description: Revisão independente e somente leitura de commits vinculados à correção aprovada pelo desenvolvedor.
---

# Revisão de implementação

Aplique o [contrato de execução](../code-implementation/references/contract.md). Verifique o pedido humano, parecer, recorte, requisitos, testes e recibo da implementação. A aprovação da hipótese não é um veredito sobre o código.

1. Execute na raiz da pipeline `npm run --silent lt:evidence -- inspect <pedido> <plan_sha256>`. Exija INSPECTED, baseline_status CURRENT e igualdade de todos os alvos, branches, baseline, HEAD, arquivos, plan_sha256 e revision_sha256 com o handoff. Sem correspondência, bloqueie e preserve o trabalho.
2. Examine a diferença completa do baseline ao head em cada checkout por Git somente leitura, sem filtros externos, textconv ou submódulos. Leia apenas arquivos regulares pertinentes dentro do checkout. Revise causalidade, regressões, bordas, compatibilidade entre os projetos, segurança e cobertura de testes. Procure contraprovas. Distinga saída de teste recebida de execução própria. Não altere arquivos, rode código, publique ou delegue ao implementador.
3. Reconfira inspect antes do parecer. Em CHANGES_REQUESTED indique findings com prioridade, arquivo, linha, comportamento reproduzível, impacto e correção esperada. Falta de teste decisivo é pendência. Bloqueie em lacuna material de identidade ou escopo. Para REVIEWED exija testes pertinentes aprovados, findings vazio e revisão inalterada. Informe limitações sem promover parecer a autorização de PR.
