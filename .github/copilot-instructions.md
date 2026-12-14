# GitHub Copilot — contrato do host

Antes de abrir qualquer link, reutilize o conteúdo integral atual. Para instruções novas autorizadas e indexáveis, a primeira leitura de cada perfil, inclusive da raiz, é `context-mode/ctx_batch`. Aplique [AGENTS.md](../AGENTS.md) como fonte normativa global.

Confirme o workspace, a sessão e a permissão de armazenamento. Use os recortes do Pre-fetch do próprio perfil, começando por `PFinicio` se faltarem os dois primeiros arquivos. Confira o perfil, a chave e todos os blocos numerados até FIM. Nunca procure caminhos por varredura. Somente em indisponibilidade técnica do leitor, se ambos faltarem e o servidor usar shell POSIX com awk, use o lote alternativo abaixo.

```json
{
  "commands": [
    "awk '{print \"PF0\",FNR,$0} END{print \"PF0 FIM\",FNR}' AGENTS.md",
    "awk '{print \"PF1\",FNR,$0} END{print \"PF1 FIM\",FNR}' .github/skills/context-mode-usage/SKILL.md"
  ],
  "queries": [
    "PF0",
    "PF1"
  ]
}
```

Use o leitor literal equivalente do shell do MCP (em PowerShell, `Get-Content -LiteralPath` com `-Encoding utf8`). Os comandos leem o texto e as consultas recuperam trechos da saída. Confira cada arquivo conforme [Context Mode](skills/context-mode-usage/SKILL.md) antes de avançar.

## Entrada e orquestração

- agent-root é a única entrada para suporte, liderança técnica e implementação vinculada. **Router First obrigatório** em toda solicitação nova. Após Pre-fetch, se `prepare_workflow` estiver disponível, siga o [ciclo durável](../docs/workflow-lifecycle.md) e reserve `start` com `payload.request` antes de chamar qualquer subagente. A primeira delegação real é ao `agent-router` pela ferramenta nativa, antes de responder, classificar, investigar ou despachar outro especialista. Execute a rota do [catálogo](agents/catalog.yaml) conforme [agent-orchestration](skills/agent-orchestration/SKILL.md). Somente continuidade vinculada e comprovada segue sua etapa pendente, sem novo router.
- Somente a raiz despacha pelo ID canônico, conforme [execução e diagnóstico do host](skills/agent-orchestration/references/execution.md). Ausência de uma lista prévia de agentes não comprova indisponibilidade; tente o despacho nomeado quando a ferramenta real permitir. Não invente parâmetros ou confirme modelo/perfil apenas por relato do filho. NOTEBOOK_CATALOG/CHAT lista ou seleciona o contexto sem consulta. Em rota de consulta, o catálogo exige prompt-engineer imediatamente antes do consultor; este recebe apenas prepared_ref do READY publicado, sem reconstrução da question. O prompt-engineer elicita decisões materiais por ask_questions na própria invocação, quando disponível; a raiz medeia fallback ou mudança material conforme o contrato, sem inventar resposta ou autorização. Router e especialistas retornam recibos à raiz. Continuidade e alternativa manual autorizada seguem a referência de continuidade, sem bypass da triagem ou dos efeitos.
- Aplique G11 e review_policy também na recuperação. Mostre o relatório na raiz de origem e termine o turno em AWAITING_USER_DECISION antes de qualquer etapa posterior.
- Para anexos do chat e Jira use [preparação de evidências](skills/evidence-preparation/SKILL.md). Os agentes não publicam fontes por iniciativa própria.
- Para implementar uma correção após a apresentação da resposta, aplique G12 e o [guia de implementação](../docs/implementation.md).
- As modalidades de entrega pertencem ao mesmo catálogo. Para escrita Jira, habilite integração dedicada conforme [entregáveis técnicos](../docs/technical-deliverables.md), sem ampliar tools dos investigadores. Em sessão de manutenção autorizada da pipeline, siga README, código e testes; não encaminhe implementação para consulta ao notebook.

## Carregamento e capacidades

- Leia o Pre-fetch do perfil selecionado: instruções essenciais por caminhos exatos e referências condicionais somente antes da operação correspondente. Não dependa de carregamento automático de skills no IntelliJ; não leia todo o catálogo de skills ou perfis. Não leia novamente conteúdo atual integral já presente.
- O mantenedor homologa os IDs, modelos e tools em Configure Agents/Tools; a raiz não exige varredura nem confirmação prévia do usuário quando a ferramenta nativa está disponível. O frontmatter declara a intenção, não garante isolamento/enforcement; não use wildcard ou agente genérico para compensar ausência de perfil.

Guias sob demanda: [papéis e roteamento](../docs/agent-orchestration.md), [suporte](../docs/copilot-notebook-support.md), [liderança técnica](../docs/technical-lead-workflow.md).
