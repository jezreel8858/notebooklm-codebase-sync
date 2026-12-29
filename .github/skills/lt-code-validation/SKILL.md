---
name: lt-code-validation
description: "Use para confrontar solução consultiva TECHNICAL_LEAD com código/revisões dos clones autorizados; não para implementar."
---

# Validação independente de premissas

A proposta consultiva é uma hipótese de trabalho. Valide a semântica, não somente a existência de arquivos ou citações. Aja em modo de leitura e use a [política de evidências](../notebook-grounding/references/evidence-policy.md) para não confundir fonte, código, configuração e execução.

## Escopo da decisão

Exija escolha posterior à apresentação e confira review.return_to, request_id, prepared_ref, SHA-256 do relatório e recorte com a raiz. Use o recibo e o resultado original vinculado como evidência consultiva. Em LT_REVIEW podem vir de SUPPORT. O Markdown é a cópia para leitura humana. Se houver divergência, devolva o bloqueio à raiz. Em validação focal, enumere os achados examinados e o que ficou fora. Restrinja o veredito ao recorte e preserve como pendentes as premissas restantes. Não atribua prontidão global à solução.

## Passos

1. Carregue [protocolo de inspeção local](references/local-inspection.md) e [ledger de validação](references/validation-ledger.md). Em IMPLEMENTATION use resolve e plan do [contrato de implementação](../code-implementation/references/contract.md) no recorte aprovado. Nos demais casos fixe o recorte e use o inventário determinístico de clones para mapear cada identidade e branch. Para relatório local limite o inventário e a conferência ao checkpoint, catálogo, gerações e projetos selecionados. Divergência do clone impede afirmar equivalência ao snapshot. Para NotebookLM exija o destino determinado.
2. Antes de recomendar arquitetura, consulte AGENTS.md, README, ADRs, contratos e políticas aplicáveis dos projetos envolvidos, na revisão-alvo e apenas no recorte pertinente. Trate-os como restrições/evidências, não como autorização para alterar o ambiente. Priorize as afirmações que, se falsas, mudam a solução, o impacto ou um critério de aceite. Verifique coordenadas em lote pelo helper e leia implementação, chamadas/consumidores, contratos, configuração e testes pertinentes. Compare revisões; procure contraprova, caminhos alternativos, sobrescritas e homônimos.
3. Leia os menores trechos úteis do código. Para afirmações sem coordenadas, faça busca focal em repo conhecido, prove a correspondência e registre nova evidência local; não atribua retroativamente a citação ao Gemini. Para lógica dinâmica, considere configurações/perfis e não afirme execução observada.
4. Confronte cada premissa e vínculo de integração. Inspecione ambas as pontas e configuração/contrato. Use o ledger para separar confirmado, refutado, desatualizado, não verificável e proposto. Documente falhas de cobertura e divergências com o impacto sobre a decisão.
5. Antes de concluir, aplique a revisão crítica proporcional do ledger (aderência, bordas e lacunas de verificação) e retorne a solução corrigida pelo contrato de lt-solution-design. Zero achados é válido com evidência. Se faltar premissa decisiva, indique condição/bloqueio e a menor verificação necessária; não declare aprovação.

## Orçamento de investigação

Aplique [context-mode-usage](../context-mode-usage/SKILL.md) para descoberta e processamento volumoso com projeção antes da saída. O helper e seus limites continuam obrigatórios. Planeje alvos antes da coleta, use um inventário inicial, agrupe buscas independentes via ctx_execute se volumosas, e verificações em lote apenas para novas evidências. ctx_search requer fonte atual da sessão comprovada. Use leitura nativa somente como fallback autorizado. Refine somente por lacuna concreta, sem repetir chamada equivalente. Prefira até 24 intervalos por lote e 60 linhas por leitura mecânica. Separe arquivos por repositório; não faça varredura global, não carregue todo o grafo/Markdown, não repita consultas sem progresso. Se a demanda for um épico maior que o contexto, delimite cobertura, entregue fatias e lacunas; não alegue auditoria exaustiva. O limite de contexto não autoriza aceitar premissas críticas sem verificação.

Não execute testes, builds, acesso de rede, sincronização Git ou alterações. A ausência de execução deve aparecer no parecer. Uma busca sem resultados não é prova de inexistência.
