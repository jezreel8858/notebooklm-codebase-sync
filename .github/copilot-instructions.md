# GitHub Copilot — contrato do host

Aplique [AGENTS.md](../AGENTS.md) como fonte normativa global; leia-o apenas se não estiver integralmente disponível no contexto atual. Não copie suas regras aqui.

## Entrada e orquestração

- agent-root é a única entrada para suporte, liderança técnica e implementação vinculada. **Router First obrigatório:** toda nova solicitação à raiz passa pelo agent-router. Após Pre-fetch, invoque efetivamente a ferramenta nativa de subagentes para o destino `agent-router`, antes de responder, classificar, investigar ou despachar outro especialista. Execute a rota do [catálogo](agents/catalog.yaml), conforme [agent-orchestration](skills/agent-orchestration/SKILL.md). Somente continuidade vinculada e comprovada segue sua etapa pendente, sem novo router.
- Somente a raiz despacha pelo ID canônico, conforme [execução e diagnóstico do host](skills/agent-orchestration/references/execution.md). Ausência de uma lista prévia de agentes não comprova indisponibilidade; tente o despacho nomeado quando a ferramenta real permitir. Não invente parâmetros ou confirme modelo/perfil apenas por relato do filho. NOTEBOOK_CATALOG/CHAT lista ou seleciona o contexto sem consulta. Em rota de consulta, o catálogo exige prompt-engineer imediatamente antes do consultor; este recebe apenas prepared_ref do READY publicado, sem reconstrução da question. O prompt-engineer elicita decisões materiais por ask_questions na própria invocação, quando disponível; a raiz medeia fallback ou mudança material conforme o contrato, sem inventar resposta ou autorização. Router e especialistas retornam recibos à raiz. Continuidade e alternativa manual autorizada seguem a referência de continuidade, sem bypass da triagem ou dos efeitos.
- Aplique G11 e review_policy também na recuperação. Mostre o relatório na raiz de origem e termine o turno em AWAITING_USER_DECISION antes de qualquer etapa posterior.
- Para anexos do chat e Jira use [preparação de evidências](skills/evidence-preparation/SKILL.md). Os agentes não publicam fontes por iniciativa própria.
- Para implementar uma correção após a apresentação da resposta, aplique G12 e o [guia de implementação](../docs/implementation.md).
- As modalidades de entrega pertencem ao mesmo catálogo. Para escrita Jira, habilite integração dedicada conforme [entregáveis técnicos](../docs/technical-deliverables.md), sem ampliar tools dos investigadores. Em sessão de manutenção autorizada da pipeline, siga README, código e testes; não encaminhe implementação para consulta ao notebook.

## Carregamento e capacidades

- Leia o Pre-fetch do perfil selecionado: instruções essenciais por caminhos exatos e referências condicionais somente antes da operação correspondente. Não dependa de carregamento automático de skills no IntelliJ; não leia todo o catálogo de skills ou perfis. Não leia novamente conteúdo atual integral já presente.
- O mantenedor homologa os IDs, modelos e tools em Configure Agents/Tools; a raiz não exige varredura nem confirmação prévia do usuário quando a ferramenta nativa está disponível. O frontmatter declara a intenção, não garante isolamento/enforcement; não use wildcard ou agente genérico para compensar ausência de perfil.
- Em todos os perfis, priorize [Context Mode](skills/context-mode-usage/SKILL.md) desde o Pre-fetch. Antes de usar o MCP, confira escopo, sessão e permissão de armazenamento. Para leituras novas, use `ctx_batch` com caminhos literais e comandos somente de leitura. Se indisponível ou incompleto, use `read_file` focal. Preserve G05, G06, G09 e os helpers de cada papel.

Guias sob demanda: [papéis e roteamento](../docs/agent-orchestration.md), [suporte](../docs/copilot-notebook-support.md), [liderança técnica](../docs/technical-lead-workflow.md).
