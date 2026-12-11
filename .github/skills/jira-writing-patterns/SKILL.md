---
name: jira-writing-patterns
description: Redige e refina texto de cards Jira por tipo, com seções, aceites verificáveis e formatação portátil Cloud/Server/DC; não concede acesso ou publicação.
---

# Redação de cards Jira

Adaptação seletiva da [skill do Deep Agents](https://github.com/jezreel8858/deep-agents-copilot/blob/ab30431b01811ccad950d9d4353a7385629ba4c9/.github/skills/jira-writing-patterns/SKILL.md). Use no docs-engineer para JIRA_DRAFT/UPDATE/CREATE. O publisher usa somente o formato/contrato técnico de escrita; não muda requisitos ou decisões.

- Identifique tipo real ou pretendido, objetivo, público, pai/relações, convenções da squad e conteúdo fornecido. Não presuma hierarquia ou tipos customizados (Enabler/Spike). Selecione somente o tipo em [templates](references/issue-templates.md) e a variante de [formatação](references/formatting.md) compatível com o destino. Para prévia sem versão confirmada, use Markdown portátil.
- Título objetivo com ação/resultado; alvo até 80 caracteres, sem IDs duplicados ou dados sensíveis. Story: valor, conversa, confirmação; INVEST como critério de qualidade, não burocracia. Gherkin quando clarear comportamento; regras de negócio e aceites R/AC têm origem explícita. Diferencie aceite específico de DoD comum da equipe; não replique o DoD se basta referência.
- Preserve critérios existentes e decisões pendentes. Propostas de novos requisitos/aceites identificadas como PROPOSED; não invente responsável, estimativa, status, sprint, KPI, SLA ou prioridade.
- Para atualização, entregue somente campos textuais e mudanças solicitadas. Não reformate todo o card por conveniência. Se houver necessidade de preservar mídia/formatação, use o publisher para avaliar o campo atual; não prometa roundtrip perfeito de Markdown/ADF.
- Use títulos, listas, tabelas curtas, fences com linguagem, links descritivos e seções colapsáveis/status apenas quando comprovadamente suportados. Nunca cole logs integrais, segredos ou scripts executáveis. Diagramas com fallback textual.
- Antes de devolver, confira estrutura proporcional, aceite testável, pai de subtask, ausência de contradição e lacunas. A redação não publica. A escrita segue jira-mcp-usage e autorização específica.
