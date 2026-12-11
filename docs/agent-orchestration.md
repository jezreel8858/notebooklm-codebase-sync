# Papéis, catálogo e roteamento consultivo

## Decisão arquitetural

A raiz deve executar a sequência de uma decisão de rota, não disputar com o roteador a classificação nem realizar discovery. A análise do deep-agents-copilot na revisão ab30431b01811ccad950d9d4353a7385629ba4c9 identificou práticas aplicáveis: [Router First e execução pela raiz](https://github.com/jezreel8858/deep-agents-copilot/blob/ab30431b01811ccad950d9d4353a7385629ba4c9/.github/copilot-instructions.md), [Zero Discovery e Delegação Plana](https://github.com/jezreel8858/deep-agents-copilot/blob/ab30431b01811ccad950d9d4353a7385629ba4c9/.github/agents/agent-router.agent.md), [catálogo](https://github.com/jezreel8858/deep-agents-copilot/blob/ab30431b01811ccad950d9d4353a7385629ba4c9/.github/agents/catalog.yaml) e [contratos de entrada/saída e não-escopo](https://github.com/jezreel8858/deep-agents-copilot/blob/ab30431b01811ccad950d9d4353a7385629ba4c9/.github/skills/agent-contracts/SKILL.md).

Adotamos esses princípios, com adaptação ao domínio consultivo. Não copiamos o kernel de governança, compilador de grafo, gates de implementação, manifests de binding, controlador de lifecycle, telemetria ou agente de síntese de prompts obrigatório. O projeto não precisa de controle de mutações por agentes consultivos. O helper NotebookLM mantém sua própria reserva durável; não criamos outro journal.

## Papéis

| Perfil | Papel | Modelo solicitado |
| --- | --- | --- |
| agent-root | Entrada principal AUTO; execução da rota e síntese. | GPT-6.1 Terra |
| lt-root | Entrada compatível com preferência LT; mesmo protocolo, sem delegar a agent-root. | GPT-6.1 Terra |
| agent-router | Classificação e escolha de route_id, sem investigação. | Claude Haiku 5.5 |
| source-discovery | Coleta externa focal e intake/evidências. | Claude Haiku 5.5 |
| notebooklm-consultant | Consulta única ao notebook e recibo. | Claude Haiku 5.5 |
| lt-code-validator | Contraprovas no código, solução/plano verificáveis. | GPT-6.2 Sol |

A escolha inicial de Haiku para triagem é proporcional ao trabalho de classificar texto curto; Terra continua na raiz para síntese. Modelos/tools são definidos somente no frontmatter, não duplicados no catálogo. Não presumimos a seleção efetiva no host.

## Execução e descoberta de agentes

```text
Usuário → agent-root (ou lt-root)
         ├→ agent-router: intenção + escopo mínimo
         │← route_id + motivo + lacunas
         ├→ etapas do catálogo, em ordem:
         │    source-discovery (quando previsto)
         │    notebooklm-consultant (quando previsto)
         │    lt-code-validator (somente LT)
         │← recibo de cada etapa, antes de avançar
         └→ conclusão
```

O [catálogo](../.github/agents/catalog.yaml) é a referência canônica de slugs, papéis, caminhos, contratos e sequências. O [protocolo de orquestração](../.github/skills/agent-orchestration/SKILL.md) define briefing, precedência de seleção, recibo de rota, avanço, continuidade e falhas. O root resolve o route_id na tabela, em vez de reconstruir a sequência. Nem root nem router precisam varrer diretórios, ler todos os perfis ou buscar dados do domínio para descobrir o agente adequado. A seleção por ID exige confirmação de que o host expõe o perfil correspondente. Um slug registrado não é autorização de acesso.

Exemplos: leitura de print Jira → SUPPORT_EXTERNAL; explicação de fluxo já delimitado → SUPPORT_NOTEBOOK; investigação técnica com evidências de chamado → SUPPORT_EXTERNAL_NOTEBOOK; solução técnica com ou sem coleta externa → LT_EXTERNAL_NOTEBOOK ou LT_NOTEBOOK. Resposta direta, lacuna, trabalho mutativo e fonte não suportada têm rotas sem etapas. As sequências e os gatilhos normativos estão no catálogo e na skill, não neste resumo.

Router First vale para nova demanda técnica ou mudança material (intenção, efeito, escopo, revisão ou entregável). Saudações, reformatação do mesmo conteúdo e retomada explícita de uma consulta já identificada não exigem nova triagem. Não há retorno obrigatório ao router depois de cada especialista. Em falha, a raiz preserva estado, informa lacuna e não assume o papel. O custo extra de uma triagem é compensado quando evita coleta, reenvio ou validação indevidos; medir, não prometer economia.

## Compatibilidade e validação

O IntelliJ pode fazer subagentes herdarem modelo e ferramentas da sessão principal: consulte [subagents JetBrains](https://docs.github.com/en/copilot/how-tos/copilot-in-your-ide/use-copilot-agents/use-subagents?tool=jetbrains) e [custom agents JetBrains](https://docs.github.com/en/copilot/how-tos/copilot-in-your-ide/use-copilot-agents/use-custom-agents?tool=jetbrains). Confirme o ID efetivo, contexto separado e capacidades por etapa em Configure Agents/Tools; use os aliases realmente expostos. Não adicione wildcard, não tente ler o perfil para simular o agente e não prometa enforcement do catálogo. Se a IDE não suportar o despacho nomeado/capacidades exigidas, execute a etapa em sessão própria com o briefing/recibo, ou utilize dados fornecidos, conforme o contrato; a raiz não fará discovery em fallback.

A verificação estática `node --test test/agent-routing.test.ts` confere cobertura do catálogo, referências de perfis, fronteiras de ferramentas e sequências dos casos de referência. Não executa agentes nem prova acurácia semântica. Os [cenários de homologação](../eval/agent-routing/README.md) testam a classificação e a execução reais, com evidências sintéticas e sem consultas desnecessárias ao Jira/Gemini. O CI preserva os testes existentes. Nenhuma alteração no código da pipeline ou dependências.
