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
          │                     → npm run consult -- prepared <id> <sha> --root-agent agent-root --source-receipt-id <recibo> --receipt-only --report
          │                     → Chrome com Playwright (1 submissão)
          │                     ← recibo compacto
          └→ com resposta, Markdown autocontido e pausa para decisão do usuário
```

A raiz executa a rota emitida pelo agent-router, sem coletar dados externos, classificar por conta própria ou carregar o corpus. O roteador usa apenas o pedido, o catálogo e o contrato. Cada especialista carrega somente suas skills pertinentes. Uma dúvida técnica sem fonte externa usa SUPPORT_NOTEBOOK; uma leitura de evidência externa sem investigação do ecossistema usa SUPPORT_EXTERNAL. O catálogo define investigação e modalidade de entrega; as delegações são planas e não há agente de polling. Para solicitar arquivo Markdown, prévia de card ou escrita Jira autorizada, veja [entregáveis técnicos](technical-deliverables.md). Consulte [papéis e roteamento](agent-orchestration.md).

## Frente de liderança técnica

O agent-root também coordena soluções de demandas Jira com validação independente em repos/. Consulte o [guia de liderança técnica](technical-lead-workflow.md). Os fluxos compartilham source-discovery, prompt-engineer e notebooklm-consultant; o LT inclui a validação independente.

## IntelliJ / JetBrains

1. Abra este repositório como workspace, com Copilot atualizado. No chat, selecione Configure Agents / Workspace e confirme os perfis registrados no [catálogo](../.github/agents/catalog.yaml), incluindo agent-router, em .github/agents.
2. Em Tools → GitHub Copilot → Edit Settings → Chat, habilite Enable Subagent (ou configuração equivalente da versão instalada). Confirme no Configure Tools que agent-root solicita apenas run_subagent/read_file, agent-router solicita apenas read_file; prompt-engineer solicita read_file, create_file e run_in_terminal (draft alocado e allocate/prepare, sem consulta); source-discovery recebe read_file e as ferramentas Jira da sua allowlist, e notebooklm-consultant recebe read_file e run_in_terminal (prepared/recover-prepared, sem criar pedido) (além do Context Mode quando disponível). Verifique a disponibilidade efetiva no contexto dos subagentes; os nomes podem variar por versão.
3. Selecione agent-root. O agent-root solicita GPT-6.1 Terra para execução da rota e síntese. agent-router solicita Claude Haiku 5.5 para triagem de baixo contexto. prompt-engineer solicita GPT-6.1 Terra para análise de intenção, ambiguidades e síntese crítica da pergunta. source-discovery e notebooklm-consultant solicitam Claude Haiku 5.5 para coleta/normalização e submissão/recibo da consulta, respectivamente. Se a interpretação de mídia ou evidências complexas for insuficiente, o mantenedor pode selecionar GPT-6.1 Terra para source-discovery. Confira a disponibilidade e o modelo efetivamente aplicado pelo IntelliJ; o frontmatter não garante a execução com esse modelo. Se Terra não estiver disponível, escolha um modelo generalista equivalente autorizado, conforme a complexidade da demanda. O Pre-fetch de cada perfil define leituras essenciais e condicionais por fase; a raiz e o router não carregam skills de domínio dos especialistas. Consulte [descoberta progressiva](agent-orchestration.md#instruções-globais-e-descoberta-progressiva).
4. Configure os [notebooks autorizados](notebook-selection.md#configuração-pelo-operador) e autentique a CLI nlm. Os agentes mostram somente a interseção entre a política local e a conta. Não publique IDs reais ou dados corporativos.
5. Prepare o Chrome e o Playwright e autentique a conta autorizada no perfil dedicado conforme o [guia do navegador](notebooklm-web-parity.md). A sessão web é necessária para consultar.
6. Solicite: "Investigue o fluxo de autenticação entre frontend e backend e cite as evidências das duas pontas." Escolha o notebook e marque os projetos no seletor de fontes. O prompt-engineer aloca o caminho local, grava o draft READY e publica pelo helper com destino fixado; a raiz repassa o envelope completo, com from = identidade canônica e somente a referência no payload; o consultor executa a preparação validada e usa metadados projetados, sem ler o artefato diretamente. Configure NOTEBOOK_ID e, somente para notebooks adicionais autorizados, CONSULT_ALLOWED_NOTEBOOK_IDS conforme [política de destino](prompt-refinement.md#guardrail-de-destino).

Para manter o contexto do Copilot pequeno, configure o MCP opcional [Context Mode](context-mode.md). A consulta passa pelo helper de terminal. O consultor usa --receipt-only --report e seleciona leitura antes de carregar o resultado: ctx_execute prioritário para volume/incerteza/correlação, via project-prepared, ou o mesmo helper por referência no terminal para unidade curta/fallback técnico autorizado. Não abre journal diretamente.

## Descoberta externa e evidências Jira (opcional)

O [source-discovery](../.github/agents/source-discovery.agent.md) é o único especialista que solicita ferramentas Jira de investigação. Configure o MCP em somente leitura, com projetos autorizados, e confirme os aliases da allowlist. No suporte, usa jira_get_issue (inventário focal), jira_get_issue_images e jira_download_attachments; as ferramentas de busca e campos ficam reservadas ao modo TECHNICAL_LEAD. A raiz não chama o MCP diretamente. A [skill de descoberta](../.github/skills/source-discovery/SKILL.md) define o fluxo comum; [jira-mcp-usage](../.github/skills/jira-mcp-usage/SKILL.md) define projeção, orçamento e restrições da fonte. Novas fontes exigem ferramentas/skills explicitamente autorizadas, sem criar automaticamente outro agente.

Exemplo: "Analise os prints do chamado SQUAD-123, identifique o erro exibido e investigue o fluxo afetado no notebook." O root despacha agent-router, que seleciona SUPPORT_EXTERNAL_NOTEBOOK; depois fornece objetivo e chave ao source-discovery. O especialista verifica metadados, lê a mídia elegível e devolve [recibo compacto](../.github/skills/source-discovery/references/receipt.md) com fatos D, referências, cobertura e lacunas. Se o pedido for apenas ler o print, o router seleciona SUPPORT_EXTERNAL e não há consulta ao notebook. Na rota SUPPORT_EXTERNAL_NOTEBOOK, a raiz envia o pedido original sanitizado e fatos normalizados ao prompt-engineer após a descoberta. Somente a referência READY publicada segue ao consultor, sem reescrita. O fluxo MCP envia fatos normalizados. Para processar arquivos do chat ou Jira, consulte o [fluxo de evidências](investigation-evidence.md), incluindo publicação explícita de cópias revisadas em notebook dedicado. Print/log não comprova causa no código. Quando o volume, schema ou visão não permitirem leitura segura, solicita-se o recorte via root.

**Homologação do IntelliJ:** custom agents/subagents em JetBrains podem depender das ferramentas e do modelo da sessão principal. O frontmatter expressa a configuração pretendida; não garante isolamento real de permissões. Verifique a invocação real de agent-router pelo ID canônico, a seleção das etapas previstas, se source-discovery pode chamar Jira sem o root chamar Jira, e se o root recebe apenas os recibos. O arquivo no catálogo não prova que a IDE reconheceu o perfil; a ausência de inventário na sessão também não comprova indisponibilidade. O root deve tentar run_subagent com destino nomeado se a ferramenta estiver disponível e usar o schema real. Somente rejeição explícita de destino permite AGENT_NOT_FOUND. Consulte o [diagnóstico do host](../.github/skills/agent-orchestration/references/execution.md#diagnóstico-do-host). Se a versão não suportar essa seleção, não adicione wildcard nem devolva a coleta direta ao root. Siga [continuidade manual autorizada](../.github/skills/agent-orchestration/references/continuity.md#continuidade-manual-autorizada): a raiz preserva a etapa e a correlação, o usuário seleciona o perfil na sessão própria e devolve o recibo original e a proveniência. A raiz registra origem manual, valida antes de avançar e não repete efeito incerto. Registre a limitação, sem simular delegação. A filtragem do Context Mode não é garantia de interceptação de respostas diretas Jira.

## Execução da consulta

O operador define o modo headless e a política de histórico do navegador.

O helper inicia um worker local para uma única submissão pelo navegador, com prazo padrão de 300 segundos (30–600 configuráveis por pedido) e margem de 30 segundos para inicialização. Não faz retries ou polling. Uma reserva exclusiva local evita reenvio do mesmo ID e vincula o hash da preparação. O resultado integral sanitizado (answer e metadados de captura e evidência) é persistido atomicamente em <pedido>.result.json. No fluxo preparado, recover-prepared recupera o resultado existente sem iniciar consulta, mesmo se a reserva não existir; se a reserva existir sem resultado, retorna PENDING_OR_UNKNOWN. Isso inclui uma interrupção antes de confirmar a resposta: não é prova de que o Gemini não recebeu a consulta. Não apague a reserva para repetir automaticamente. Uma nova consulta independente requer um novo identificador e intenção explícita.

Se a consulta preparada falhar antes da reserva, preserve a referência, as fontes e as evidências. `PREPARATION_REPORT_REQUIRED` indica ausência de `--receipt-only --report`. `INVALID_BROWSER_MODE` exige conferir o modo do navegador. A [correção focal](../.github/skills/agent-orchestration/references/continuity.md#correção-focal-de-handoff-da-consulta) distingue uma leitura que devolve `PREPARATION_NOT_SUBMITTED` de uma tentativa já persistida. O primeiro caso dispensa `--retry-not-sent`. Pendência ou efeito incerto impedem reenvio.

Não há corte de resposta por quantidade de caracteres ou citações. O teto de transporte é 8 MiB e o de armazenamento é 32 MiB; exceder não produz sucesso parcial. Resultados legados truncados continuam legíveis, sem recuperar dados que já foram descartados. O provedor ou o host ainda podem impor limites próprios. O JSON da CLI é ASCII-safe e restaura Unicode por JSON.parse; a leitura paginada local preserva a continuidade.

A IDE pode impor prazo próprio ou devolver o terminal em execução. Nesse caso use a espera da mesma sessão, se disponível; se não, retome pelo resultado local depois de concluir. Nenhum arquivo de instruções consegue garantir que o host nunca fará tool calls adicionais. Os controles efetivos são a reserva, a chamada única e a restrição de operação do helper.

## Ler e decidir

O consultor usa `--receipt-only --report` em `prepared` e `recover-prepared`. O relatório em `.pipeline-runtime/consultations/reports/<request_id>.md` contém a pergunta sanitizada, a resposta recebida, as evidências nativas e os indicadores de captura. O recibo identifica raiz, consulta, tamanho e hash SHA-256 do arquivo. A recuperação pode criar o relatório ausente ou conferir o existente. Divergência bloqueia a entrega e preserva ambas as fontes. Um retorno parcial contém apenas o que foi possível capturar.

A raiz apresenta o relatório e aguarda a decisão. Você pode [fazer perguntas complementares](agent-orchestration.md#perguntas-complementares) sobre a mesma investigação e depois escolher quais rodadas validar. Consulte o [fluxo de avaliação](agent-orchestration.md#avaliação-da-resposta-pelo-desenvolvedor) para validar, aprofundar ou encerrar.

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

Os testes automatizados usam um worker de navegador simulado e um smoke de DOM em Chrome para validar transporte, submissão única, limites e erros. A homologação da delegação e da espera no IntelliJ, bem como uma consulta autenticada real, depende do ambiente local. A consulta ao notebook não altera o estado da pipeline. Garanta que a publicação esteja completa antes de depender do mapa do ecossistema.

Os resultados não são prova de leitura direta do checkout atual. Verifique as citações decisivas contra o snapshot/commit quando a decisão exigir. Restrinja acesso aos pedidos locais e remova os arquivos conforme a política de retenção, apenas quando não houver processo em andamento. Não envie segredos ao Gemini e use somente notebooks autorizados para o código corporativo.

## Referências

- [Custom agents — JetBrains](https://docs.github.com/en/copilot/how-tos/copilot-in-your-ide/use-copilot-agents/use-custom-agents?tool=jetbrains)
- [Subagents — JetBrains](https://docs.github.com/en/copilot/how-tos/copilot-in-your-ide/use-copilot-agents/use-subagents?tool=jetbrains)

## Diagnóstico focal de uma consulta

Em falha, preserve os códigos e o diagnóstico da saída ou do resultado já gravado. A fase identifica preparação, inicialização, consulta, normalização, journal ou falha local. O campo submission registra not_sent (sem despacho ao worker), unknown (efeito incerto) ou reply_received (resposta do worker recebida). BROWSER_WORKER_EXIT indica término sem resposta utilizável. BROWSER_WORKER_PROTOCOL, BROWSER_WORKER_ENCODING e BROWSER_WORKER_IO indicam falhas no transporte local. Os diagnósticos da interface estão no [guia do navegador](notebooklm-web-parity.md). Preserve a referência e a reserva após falha.
