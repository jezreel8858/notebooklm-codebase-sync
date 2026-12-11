---
name: lt-solution-design
description: Use para elaborar e revisar uma solução técnica de Jira baseada em requisitos, alternativas, código verificado, impactos, critérios de aceite e plano de implementação, sem executar mudanças.
---

# Solução técnica pronta para revisão do LT

O validador realiza a análise técnica pesada e retorna uma recomendação fundamentada. O host consolida para o LT. Reuse os mecanismos existentes; proponha a menor solução completa e não introduza padrões ou dependências sem necessidade demonstrada.

## Desenho pelo validador

1. Parta dos requisitos e do ledger. Descreva AS-IS verificado versus TO-BE proposto. Se o Gemini sugeriu API, classe ou dependência inexistente, corrija a premissa ou marque claramente como nova. Não crie símbolo/arquivo de produção nesta etapa.
2. Compare alternativas materiais (inclusive reutilizar o mecanismo atual ou não mudar quando viável); explique trade-offs e escolha. Carregue [riscos e qualidade](references/risk-checklist.md) para decisões pertinentes, não como lista obrigatória de todos os padrões.
3. Defina contratos afetados: entradas/saídas, regras, dados, erros, integrações, segurança, compatibilidade, operação e migração/reversão quando relevantes. Cite as evidências que justificam fronteiras; decisões de negócio em aberto permanecem com o LT/PO.
4. Decomponha em entregas verticais coerentes: épico em capacidades completas, história em poucos passos executáveis, enabler com capacidade e consumidor, spike com pergunta/experimento/decisão. Identifique arquivos/símbolos existentes (evidência V) e novos (PROPOSED), ordem, dependências, critérios e testes. Não fragmente por camada ou por arquivo sem benefício.
5. Gere o parecer pela [estrutura de entrega](references/solution-contract.md). Mapeie R/AC → decisão → alterações → teste. Testes são planejados, não executados. Para bugs, proponha reproduzir/regressão antes da correção; para mudanças, cobertura positiva, negativa e compatibilidade conforme risco.

## Consolidação pelo host

Leia a seção de entrega ao LT do contrato. Não carregue o checklist inteiro ou invente análise complementar. Informe recomendação, readiness, o que mudou após contestar Gemini, referências decisivas, riscos, tarefas e critérios. Pode adaptar a apresentação ao Jira e ao tipo de demanda; omita seções irrelevantes. Não escreva no Jira nem materialize documentos pelo validador/raiz; modalidades do catálogo delegam autoria e publicação autorizada aos especialistas de entrega. Não implemente, gere PR, estime prazo ou declare validação de runtime sem mandato e evidência separados.
