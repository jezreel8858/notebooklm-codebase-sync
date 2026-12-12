# Suporte ao ecossistema com GitHub Copilot

## Arquitetura

```text
Usuário → agent-root
          │ agent-router → route_id + delivery_mode (sem discovery)
          │ rota selecionada: source-discovery → Jira / anexos
          │                    ← recibo compacto
          │ se houver consulta: prompt-engineer → preparação READY / esclarecimento
          │                    ← recibo à raiz
          │ raiz → notebooklm-consultant (prepared_ref original)
          │                     → npm run consult -- prepared <id> <sha> --root-agent agent-root --source-receipt-id <recibo>
          │                     → MCP notebook_query (1 chamada)
          │                     ← recibo compacto
          └→ conclusão ao usuário
```

A raiz executa a rota emitida pelo agent-router, sem coletar dados externos, classificar por conta própria ou carregar o corpus. O roteador usa apenas o pedido, o catálogo e o contrato. Cada especialista carrega somente suas skills pertinentes. Uma dúvida técnica sem fonte externa usa SUPPORT_NOTEBOOK; uma leitura de evidência externa sem investigação do ecossistema usa SUPPORT_EXTERNAL. O catálogo define investigação e modalidade de entrega; as delegações são planas e não há agente de polling. Para solicitar arquivo Markdown, prévia de card ou escrita Jira autorizada, veja [entregáveis técnicos](technical-deliverables.md). Consulte [papéis e roteamento](agent-orchestration.md). O helper determinístico reaproveita a resolução de executável, ambiente, armazenamento e cancelamento da pipeline. Não usa uma nova dependência de produção. O transporte mínimo é específico da ferramenta notebook_query e negocia a família de versões MCP com handshake utilizada pelo pacote testado 0.18.2; não é um cliente MCP genérico.

## Frente de liderança técnica

O agent-root também é a entrada padrão para soluções de demandas Jira com validação independente em repos/. O perfil [lt-root](../.github/agents/lt-root.agent.md) permanece como entrada compatível com preferência LT, usando a mesma orquestração. Consulte o [guia de liderança técnica](technical-lead-workflow.md). Os fluxos compartilham source-discovery, prompt-engineer e notebooklm-consultant; o LT inclui a validação independente.

## IntelliJ / JetBrains

1. Abra este repositório como workspace, com Copilot atualizado. No chat, selecione Configure Agents / Workspace e confirme os perfis registrados no [catálogo](../.github/agents/catalog.yaml), incluindo agent-router, em .github/agents.
2. Em Tools → GitHub Copilot → Edit Settings → Chat, habilite Enable Subagent (ou configuração equivalente da versão instalada). Confirme no Configure Tools que os roots solicitam apenas run_subagent/read_file, agent-router solicita apenas read_file; prompt-engineer solicita read_file, create_file e run_in_terminal (draft alocado e allocate/prepare, sem consulta); source-discovery recebe read_file e as ferramentas Jira da sua allowlist, e notebooklm-consultant recebe read_file e run_in_terminal (prepared/recover-prepared, sem criar pedido) (além do Context Mode quando disponível). Verifique a disponibilidade efetiva no contexto dos subagentes; os nomes podem variar por versão.
3. Selecione agent-root. O agent-root solicita GPT-6.1 Terra para execução da rota e síntese. agent-router solicita Claude Haiku 5.5 para triagem de baixo contexto. prompt-engineer solicita GPT-6.1 Terra para análise de intenção, ambiguidades e síntese crítica da pergunta. source-discovery e notebooklm-consultant solicitam Claude Haiku 5.5 para coleta/normalização e submissão/recibo da consulta, respectivamente. Se a interpretação de mídia ou evidências complexas for insuficiente, o mantenedor pode selecionar GPT-6.1 Terra para source-discovery. Confira a disponibilidade e o modelo efetivamente aplicado pelo IntelliJ; o frontmatter não garante a execução com esse modelo. Se Terra não estiver disponível, escolha um modelo generalista equivalente autorizado, conforme a complexidade da demanda. O Pre-fetch de cada perfil define leituras essenciais e condicionais por fase; a raiz e o router não carregam skills de domínio dos especialistas. Consulte [descoberta progressiva](agent-orchestration.md#instruções-globais-e-descoberta-progressiva).
4. Configure NOTEBOOK_ID no .env local com o UUID autorizado do notebook que contém os projetos, ou informe outro UUID no pedido. Não publique IDs reais ou dados corporativos.
5. Autentique previamente pelo wrapper `npm run nlm -- login`, no mesmo diretório de dados NLM usado pelo servidor. A consulta usa o perfil ativo/default do MCP; não troca perfil automaticamente. Confira a conta pelo comando documentado `npm run nlm -- auth storage status`. Sessão expirada é bloqueio, não falha transitória.
6. Solicite: "Investigue o fluxo de autenticação entre frontend e backend e cite as evidências das duas pontas." O prompt-engineer aloca o caminho local, grava o draft READY e publica pelo helper com destino fixado; a raiz repassa o envelope completo, com from = identidade canônica e somente a referência no payload; o consultor executa a preparação validada e usa metadados projetados, sem ler o artefato diretamente. Configure NOTEBOOK_ID e, somente para notebooks adicionais autorizados, CONSULT_ALLOWED_NOTEBOOK_IDS conforme [política de destino](prompt-refinement.md#guardrail-de-destino).

Para manter o contexto do Copilot pequeno, configure o MCP opcional [Context Mode](context-mode.md). Não é o servidor NotebookLM; a consulta continua passando pelo helper de terminal. O consultor usa --receipt-only e seleciona leitura antes de carregar o resultado: ctx_execute prioritário para volume/incerteza/correlação, via project-prepared, ou o mesmo helper por referência no terminal para unidade curta/fallback técnico autorizado. Não abre journal diretamente. O MCP NotebookLM é iniciado localmente via seu executável gerenciado; não é necessário expor uma porta HTTP ou configurar um segundo servidor na IDE. Para outros usos diretos do MCP, mantenha a configuração existente.

## Descoberta externa e evidências Jira (opcional)

O [source-discovery](../.github/agents/source-discovery.agent.md) é o único especialista que solicita ferramentas Jira de investigação. Configure o MCP em somente leitura, com projetos autorizados, e confirme os aliases da allowlist. No suporte, usa jira_get_issue (inventário focal), jira_get_issue_images e jira_download_attachments; as ferramentas de busca e campos ficam reservadas ao modo TECHNICAL_LEAD. Os roots não chamam o MCP diretamente. A [skill de descoberta](../.github/skills/source-discovery/SKILL.md) define o fluxo comum; [jira-mcp-usage](../.github/skills/jira-mcp-usage/SKILL.md) define projeção, orçamento e restrições da fonte. Novas fontes exigem ferramentas/skills explicitamente autorizadas, sem criar automaticamente outro agente.

Exemplo: "Analise os prints do chamado SQUAD-123, identifique o erro exibido e investigue o fluxo afetado no notebook." O root despacha agent-router, que seleciona SUPPORT_EXTERNAL_NOTEBOOK; depois fornece objetivo e chave ao source-discovery. O especialista verifica metadados, lê a mídia elegível e devolve [recibo compacto](../.github/skills/source-discovery/references/receipt.md) com fatos D, referências, cobertura e lacunas. Se o pedido for apenas ler o print, o router seleciona SUPPORT_EXTERNAL e não há consulta ao notebook. Na rota SUPPORT_EXTERNAL_NOTEBOOK, a raiz envia o pedido original sanitizado e fatos normalizados ao prompt-engineer após a descoberta. Somente a referência READY publicada segue ao consultor, sem reescrita. Não envia anexos brutos, imagens, Base64 ou logs integrais ao Gemini. Print/log não comprova causa no código. Quando o volume, schema ou visão não permitirem leitura segura, solicita-se o recorte via root.

**Homologação do IntelliJ:** custom agents/subagents em JetBrains podem depender das ferramentas e do modelo da sessão principal. O frontmatter expressa a configuração pretendida; não garante isolamento real de permissões. Verifique a invocação real de agent-router pelo ID canônico, a seleção das etapas previstas, se source-discovery pode chamar Jira sem o root chamar Jira, e se o root recebe apenas os recibos. O arquivo no catálogo não prova que a IDE reconheceu o perfil; a ausência de inventário na sessão também não comprova indisponibilidade. O root deve tentar run_subagent com destino nomeado se a ferramenta estiver disponível e usar o schema real. Somente rejeição explícita de destino permite AGENT_NOT_FOUND. Consulte o [diagnóstico do host](../.github/skills/agent-orchestration/references/execution.md#diagnóstico-do-host). Se a versão não suportar essa seleção, não adicione wildcard nem devolva a coleta direta ao root. Siga [continuidade manual autorizada](../.github/skills/agent-orchestration/references/continuity.md#continuidade-manual-autorizada): a raiz preserva a etapa e a correlação, o usuário seleciona o perfil na sessão própria e devolve o recibo original e a proveniência. A raiz registra origem manual, valida antes de avançar e não repete efeito incerto. Registre a limitação, sem simular delegação. A filtragem do Context Mode não é garantia de interceptação de respostas diretas Jira.

## Sem tool-calling loop

Por padrão o helper usa o MCP gerenciado. O operador pode homologar e selecionar o [provedor web experimental](notebooklm-web-parity.md), sem mudar a autorização, a reserva ou os agentes. A seleção nunca é feita pelo modelo e não há fallback automático.

O helper faz uma única chamada síncrona a notebook_query com timeout padrão de 300 segundos (30–600 configuráveis por pedido) e prazo adicional de inicialização de 30 segundos. Não faz retries ou polling. Uma reserva exclusiva local evita reenvio do mesmo ID e vincula o hash da preparação. O resultado integral sanitizado (answer e metadados nativos de evidência, sem envelope bruto) é persistido atomicamente em <pedido>.result.json. No fluxo preparado, recover-prepared recupera o resultado existente sem iniciar consulta, mesmo se a reserva não existir; se a reserva existir sem resultado, retorna PENDING_OR_UNKNOWN. Isso inclui uma interrupção antes de confirmar a resposta: não é prova de que o Gemini não recebeu a consulta. Não apague a reserva para repetir automaticamente. Uma nova consulta independente requer um novo identificador e intenção explícita.

Não há corte de resposta por quantidade de caracteres ou citações. O teto de transporte é 8 MiB e o de armazenamento é 32 MiB; exceder não produz sucesso parcial. Resultados legados truncados continuam legíveis, sem recuperar dados que já foram descartados. O provedor ou o host ainda podem impor limites próprios. O JSON da CLI é ASCII-safe e restaura Unicode por JSON.parse; a leitura paginada local preserva a continuidade.

A IDE pode impor prazo próprio ou devolver o terminal em execução. Nesse caso use a espera da mesma sessão, se disponível; se não, retome pelo resultado local depois de concluir. Nenhum arquivo de instruções consegue garantir que o host nunca fará tool calls adicionais. Os controles efetivos são a reserva, a chamada única e a restrição de operação do helper.

## Modos de investigação e contrato de resposta

O prompt-engineer escolhe o modo principal sem exigir que o usuário informe códigos internos: incidente, fluxo, impacto, regras de negócio, dados, integração, arquitetura, localização de código, proposta de solução ou suporte geral. A [skill notebook-grounding](../.github/skills/notebook-grounding/SKILL.md) carrega as referências de [modos](../.github/skills/notebook-grounding/references/investigation-modes.md), [contrato de resposta](../.github/skills/notebook-grounding/references/response-contract.md) e [política de evidências](../.github/skills/notebook-grounding/references/evidence-policy.md) conforme a necessidade. O especialista refina o Problem Space, resolve ambiguidade material por ask_questions no próprio subagente (até duas perguntas/três passagens; mediação pela raiz se indisponível antes da apresentação), escolhe profundidade focal, investigativa ou aprofundada e publica a preparação READY. A raiz recebe apenas a referência e metadados projetados. A consulta só ocorre com READY; pedidos claros não exigem confirmação extra. Veja [preparação do prompt](prompt-refinement.md). O notebooklm-consultant não reescreve a pergunta nem repete a síntese.

O Gemini recebe uma pergunta de até 3.500 caracteres e uma orientação de resposta Markdown: conclusão, escopo, achados, evidências numeradas e lacunas, mais seções específicas do modo. O helper envia question exatamente como persistida no artefato validado e retorna JSON limitado; o consultor normaliza em recibo YAML conciso, com referências locais E01... distintas dos hashes e citações nativas. O formato e a profundidade da entrega seguem o pedido, não a quantidade de seções do modelo. O root apresenta uma resposta adequada à pergunta, não o recibo bruto.

O sucesso do transporte não certifica a resposta: cada afirmação distingue SUPPORTED, INFERRED, HYPOTHESIS, UNDETERMINED e CONTRADICTORY. Uma relação estática resolvida não comprova execução. Evidência citada pelo Gemini não equivale a verificação independente do código. Campos ausentes, referências incoerentes, truncamento e cobertura incompleta devem permanecer explícitos. A consulta não é repetida para preencher seções.

Para homologar a qualidade das respostas reais, use o [roteiro consultivo](../eval/copilot-support/README.md) e o [avaliador de coordenadas já existente](../eval/README.md). Checks automatizados verificam o helper, não a adesão do modelo às instruções.

## Teste operacional

Para testar a CLI manual legada, crie um pedido .pipeline-runtime/consultations/smoke-01.json com a pergunta "Quais projetos e revisões estão disponíveis nas fontes? Cite evidências e indique limitações." e execute:

```sh
npm run --silent consult -- smoke-01
```

Repita com o mesmo nome: deve recuperar a resposta, sem nova chamada ao Gemini. Teste também uma sessão expirada, sem permitir login automático, e um notebook vazio: ambos devem retornar um erro, nunca uma resposta inventada. A resposta pode criar uma conversa no notebook; não adiciona, exclui, altera nem publica fontes.

Os testes automatizados usam um servidor MCP simulado para validar protocolo, chamada única, limites e erros. A homologação da delegação e da espera no IntelliJ, bem como uma consulta autenticada real, depende do ambiente local. A consulta ao notebook não altera o estado da pipeline. Garanta que a publicação esteja completa antes de depender do mapa do ecossistema.

Os resultados não são prova de leitura direta do checkout atual. Verifique as citações decisivas contra o snapshot/commit quando a decisão exigir. Restrinja acesso aos pedidos locais e remova os arquivos conforme a política de retenção, apenas quando não houver processo em andamento. Não envie segredos ao Gemini e use somente notebooks autorizados para o código corporativo.

## Referências

- [Custom agents — JetBrains](https://docs.github.com/en/copilot/how-tos/copilot-in-your-ide/use-copilot-agents/use-custom-agents?tool=jetbrains)
- [Subagents — JetBrains](https://docs.github.com/en/copilot/how-tos/copilot-in-your-ide/use-copilot-agents/use-subagents?tool=jetbrains)
- [Contrato notebook_query (NLM 0.18.2)](https://github.com/jacob-bd/gemini-notebook-mcp-cli/blob/v0.18.2/src/notebooklm_tools/mcp/tools/chat.py)

## Diagnóstico focal de uma consulta

Em falha, use os códigos e `diagnostic` opcionais da saída/resultado existente. `phase` identifica preparação, initialize, query, normalization, journal ou local; `submission` indica `not_sent` (não houve envio nesta execução observada), `unknown` (efeito não demonstrado) ou `reply_received` (resposta do protocolo observada, não prova de execução do provedor). Resultados antigos podem não conter diagnóstico; não invente valores. Nenhuma classificação libera reenvio da reserva. Em particular, `MCP_EXIT` identifica encerramento sem retorno, `MCP_INVALID_PARAMS`/`MCP_METHOD_UNAVAILABLE` erros JSON-RPC, `QUERY_INVALID_ARGUMENT`, `NOTEBOOK_NOT_FOUND`, `NOTEBOOK_ACCESS_DENIED`, `QUERY_RATE_LIMIT`, `QUERY_PROVIDER_INTERNAL`/`QUERY_PROVIDER_UNAVAILABLE` categorias reconhecidas do serviço, `TLS_CERTIFICATE` falha de certificado e `QUERY_FAILED` categoria não reconhecida. AUTH_REQUIRED, EMPTY_NOTEBOOK, TIMEOUT e outros códigos existentes continuam válidos. O helper não propaga logs brutos nem sugestões de retry do provedor. Compare ambiente, versão, certificado e caso funcional somente pela evidência necessária; se precisar diagnosticar a própria pipeline/host, use manutenção autorizada separada, sem dar ferramentas extras aos agentes consultivos. Preserve a referência, reserva e resultado; não altere fontes nem repita consultas para testar hipóteses.
