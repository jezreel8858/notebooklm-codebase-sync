# Suporte ao ecossistema com GitHub Copilot

## Arquitetura

```text
Usuário → agent-root
          │ quando necessário: source-discovery → Jira / anexos
          │                    ← recibo compacto
          │ quando necessário: notebooklm-consultant
          │                     → npm run consult -- <pedido>
          │                     → MCP notebook_query (1 chamada)
          │                     ← recibo compacto
          └→ conclusão ao usuário
```

O host não coleta dados externos nem carrega o corpus. Cada especialista carrega somente suas skills e referências pertinentes. Uma dúvida técnica sem fonte externa dispensa a descoberta; uma pergunta respondida pelos fatos externos dispensa o NotebookLM. As delegações são planas e sequenciais. Não há agente de polling nem roteador adicional. O helper determinístico reaproveita a resolução de executável, ambiente, armazenamento e cancelamento da pipeline. Não usa uma nova dependência de produção. O transporte mínimo é específico da ferramenta notebook_query e negocia a família de versões MCP com handshake utilizada pelo pacote testado 0.18.2; não é um cliente MCP genérico.

## Frente de liderança técnica

Para elaborar soluções de demandas Jira com validação independente em repos/, use o perfil [lt-root](../.github/agents/lt-root.agent.md) e o [guia de liderança técnica](technical-lead-workflow.md). Os fluxos compartilham source-discovery e notebooklm-consultant; o LT inclui a validação independente.

## IntelliJ / JetBrains

1. Abra este repositório como workspace, com Copilot atualizado. No chat, selecione Configure Agents / Workspace e confirme os perfis agent-root, source-discovery e notebooklm-consultant em .github/agents.
2. Nas configurações avançadas do chat, habilite subagents. Confirme no Configure Tools que os roots solicitam apenas run_subagent/read_file, source-discovery recebe read_file e as ferramentas Jira da sua allowlist, e notebooklm-consultant recebe read_file, create_file e run_in_terminal (além do Context Mode quando disponível). Verifique a disponibilidade efetiva no contexto dos subagentes; os nomes podem variar por versão.
3. Selecione agent-root. O agent-root de suporte solicita GPT-6.1 Terra no frontmatter: modelo generalista para delimitar demandas, orquestrar a consulta e consolidar evidências com qualidade proporcional ao papel. source-discovery e notebooklm-consultant solicitam Claude Haiku 5.5 para coleta/normalização e formulação/recibo da consulta, respectivamente. Se a interpretação de mídia ou evidências complexas for insuficiente, o mantenedor pode selecionar GPT-6.1 Terra para source-discovery. Confira a disponibilidade e o modelo efetivamente aplicado pelo IntelliJ; o frontmatter não garante a execução com esse modelo. Se Terra não estiver disponível, escolha um modelo generalista equivalente autorizado, conforme a complexidade da demanda. As skills são lidas explicitamente para não depender de descoberta automática.
4. Configure NOTEBOOK_ID no .env local com o UUID autorizado do notebook que contém os projetos, ou informe outro UUID no pedido. Não publique IDs reais ou dados corporativos.
5. Autentique previamente pelo wrapper `npm run nlm -- login`, no mesmo diretório de dados NLM usado pelo servidor. A consulta usa o perfil ativo/default do MCP; não troca perfil automaticamente. Confira a conta pelo comando documentado `npm run nlm -- auth storage status`. Sessão expirada é bloqueio, não falha transitória.
6. Crie a pasta .pipeline-runtime/consultations na raiz, se ainda não existir (por exemplo, pelo IntelliJ). Solicite: "Investigue o fluxo de autenticação entre frontend e backend e cite as evidências das duas pontas." O agente escreve um pedido JSON novo nessa pasta e executa o helper.

Para manter o contexto do Copilot pequeno, configure o MCP opcional [Context Mode](context-mode.md). Não é o servidor NotebookLM; a consulta continua passando pelo helper de terminal. Com Context Mode disponível, o consultor usa --receipt-only e lê seletivamente o resultado persistido. O MCP NotebookLM é iniciado localmente via seu executável gerenciado; não é necessário expor uma porta HTTP ou configurar um segundo servidor na IDE. Para outros usos diretos do MCP, mantenha a configuração existente.

## Descoberta externa e evidências Jira (opcional)

O [source-discovery](../.github/agents/source-discovery.agent.md) é o único especialista que solicita ferramentas Jira. Configure o MCP em somente leitura, com projetos autorizados, e confirme os aliases da allowlist. No suporte, usa jira_get_issue (inventário focal), jira_get_issue_images e jira_download_attachments; as ferramentas de busca e campos ficam reservadas ao modo TECHNICAL_LEAD. Os roots não chamam o MCP diretamente. A [skill de descoberta](../.github/skills/source-discovery/SKILL.md) define o fluxo comum; [jira-mcp-usage](../.github/skills/jira-mcp-usage/SKILL.md) define projeção, orçamento e restrições da fonte. Novas fontes exigem ferramentas/skills explicitamente autorizadas, sem criar automaticamente outro agente.

Exemplo: "Analise os prints do chamado SQUAD-123, identifique o erro exibido e investigue o fluxo afetado no notebook." O root fornece objetivo e chave. O especialista verifica metadados, lê a mídia elegível e devolve [recibo compacto](../.github/skills/source-discovery/references/receipt.md) com fatos D, referências, cobertura e lacunas. Se a pergunta já estiver respondida, o root entrega a conclusão sem nova consulta. Se for necessário investigar o ecossistema, delega somente fatos relevantes autorizados ao consultor. Não envia anexos brutos, imagens, Base64 ou logs integrais ao Gemini. Print/log não comprova causa no código. Quando o volume, schema ou visão não permitirem leitura segura, solicita-se o recorte via root.

**Homologação do IntelliJ:** custom agents/subagents em JetBrains podem depender das ferramentas e do modelo da sessão principal. O frontmatter expressa a configuração pretendida; não garante isolamento real de permissões. Verifique se source-discovery pode chamar Jira sem o root chamar Jira, e se o root recebe apenas o recibo. Se a versão não suportar essa seleção, não adicione wildcard nem devolva a coleta direta ao root. Use source-discovery em sessão própria com o mesmo briefing e entregue o recibo ao root, ou utilize evidências textuais fornecidas pelo usuário. Registre a limitação, sem simular delegação. A filtragem do Context Mode não é garantia de interceptação de respostas diretas Jira.

## Sem tool-calling loop

O helper faz uma única chamada síncrona a notebook_query com timeout padrão de 300 segundos (30–600 configuráveis por pedido) e prazo adicional de inicialização de 30 segundos. Não faz retries ou polling. Uma reserva exclusiva local evita reenvio do mesmo nome. O resultado limitado é persistido atomicamente em <pedido>.result.json. Executar o mesmo comando recupera o resultado existente; se a reserva existir sem resultado, retorna PENDING_OR_UNKNOWN. Isso inclui uma interrupção antes de confirmar a resposta: não é prova de que o Gemini não recebeu a consulta. Não apague a reserva para repetir automaticamente. Uma nova consulta independente requer um novo identificador e intenção explícita.

A IDE pode impor prazo próprio ou devolver o terminal em execução. Nesse caso use a espera da mesma sessão, se disponível; se não, retome pelo resultado local depois de concluir. Nenhum arquivo de instruções consegue garantir que o host nunca fará tool calls adicionais. Os controles efetivos são a reserva, a chamada única e a restrição de operação do helper.

## Modos de investigação e contrato de resposta

O notebooklm-consultant escolhe o modo principal sem exigir que o usuário informe códigos internos: incidente, fluxo, impacto, regras de negócio, dados, integração, arquitetura, localização de código, proposta de solução ou suporte geral. A [skill notebook-grounding](../.github/skills/notebook-grounding/SKILL.md) carrega as referências de [modos](../.github/skills/notebook-grounding/references/investigation-modes.md), [contrato de resposta](../.github/skills/notebook-grounding/references/response-contract.md) e [política de evidências](../.github/skills/notebook-grounding/references/evidence-policy.md) conforme a necessidade. Não há agente adicional.

O Gemini recebe uma pergunta de até 3.500 caracteres e uma orientação de resposta Markdown: conclusão, escopo, achados, evidências numeradas e lacunas, mais seções específicas do modo. O especialista converte o resultado em recibo YAML conciso, com referências locais E01... distintas dos hashes dos artefatos e citações nativas. O root apresenta uma resposta adequada à pergunta, não o recibo bruto.

O sucesso do transporte não certifica a resposta: cada afirmação distingue SUPPORTED, INFERRED, HYPOTHESIS, UNDETERMINED e CONTRADICTORY. Uma relação estática resolvida não comprova execução. Evidência citada pelo Gemini não equivale a verificação independente do código. Campos ausentes, referências incoerentes, truncamento e cobertura incompleta devem permanecer explícitos. A consulta não é repetida para preencher seções.

Para homologar a qualidade das respostas reais, use o [roteiro consultivo](../eval/copilot-support/README.md) e o [avaliador de coordenadas já existente](../eval/README.md). Checks automatizados verificam o helper, não a adesão do modelo às instruções.

## Teste operacional

Crie um pedido .pipeline-runtime/consultations/smoke-01.json com a pergunta "Quais projetos e revisões estão disponíveis nas fontes? Cite evidências e indique limitações." e execute:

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
