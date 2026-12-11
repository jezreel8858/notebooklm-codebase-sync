# GitHub Copilot — contrato do host

Aplique [AGENTS.md](../AGENTS.md) como fonte normativa global; leia-o apenas se não estiver integralmente disponível no contexto atual. Não copie suas regras aqui.

## Entrada consultiva

- agent-root é a entrada padrão AUTO; lt-root é compatível com preferência TECHNICAL_LEAD. Em nova demanda técnica ou mudança material, delegue primeiro ao agent-router e execute a rota do [catálogo](agents/catalog.yaml), conforme [agent-orchestration](skills/agent-orchestration/SKILL.md).
- Somente a raiz despacha pelo ID efetivamente exposto. Em rota com NotebookLM, o catálogo exige prompt-engineer imediatamente antes do consultor; este recebe question READY sem reescrita. A raiz medeia esclarecimentos materiais conforme o contrato. Router e especialistas retornam recibos à raiz. Exceções e continuidade estão na skill, não em outro workflow.
- As modalidades de entrega pertencem ao mesmo catálogo. Para escrita Jira, habilite integração dedicada conforme [entregáveis técnicos](../docs/technical-deliverables.md), sem ampliar tools dos investigadores. Em sessão de manutenção autorizada da pipeline, siga README, código e testes; não encaminhe implementação para consulta ao notebook.

## Carregamento e capacidades

- Leia o Pre-fetch do perfil selecionado: instruções essenciais por caminhos exatos e referências condicionais somente antes da operação correspondente. Não dependa de carregamento automático de skills no IntelliJ; não leia todo o catálogo de skills ou perfis. Não leia novamente conteúdo atual integral já presente.
- Confirme em Configure Agents/Tools a disponibilidade real dos IDs, modelos e tools. O frontmatter declara a intenção, não garante isolamento/enforcement; não use wildcard ou agente genérico para compensar ausência de perfil.
- Context Mode é usado somente pelos perfis autorizados e na fase pertinente, conforme a [skill de uso](skills/context-mode-usage/SKILL.md). Preserve G05/G06; o host pode herdar ferramentas e modelo e não interceptar MCP direto.

Guias sob demanda: [papéis e roteamento](../docs/agent-orchestration.md), [suporte](../docs/copilot-notebook-support.md), [liderança técnica](../docs/technical-lead-workflow.md).
