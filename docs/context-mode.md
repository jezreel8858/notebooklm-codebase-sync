# Context Mode no Copilot / IntelliJ

A integração consiste em uma [skill compartilhada](../.github/skills/context-mode-usage/SKILL.md), referência seletiva, allowlists focais e uma opção de saída resumida do helper consultivo. Não adiciona Context Mode às dependências Node da pipeline, não altera publicação, não cria agentes nem modifica automaticamente configurações da IDE.

## Habilitação no ambiente local

1. Use a instalação do MCP Context Mode aprovada pela organização. No IntelliJ, configure o servidor stdio com o nome `context-mode` pelo gerenciador MCP da IDE, seguindo a versão instalada e a política corporativa. Não execute setup de VS Code/Copilot CLI para configurar IntelliJ. Confirme Node e versão: a [release v2.2.12](https://github.com/mksglu/context-mode/releases/tag/v2.2.12) declara Node >=24.15.0 em seu [package.json](https://github.com/mksglu/context-mode/blob/v2.2.12/package.json); o requisito da pipeline continua separado. Não force upgrade da máquina.
2. Confirme que os comandos executam na raiz deste workspace e que cache, temporários e banco de dados do MCP são graváveis e permitidos pela política corporativa. A documentação upstream v2 descreve banco local em ~/.context-mode; não presuma que usa o volume D: ou pode ser movido por uma variável não documentada. O contexto armazenado pode conter dados sensíveis. Se a política não permitir armazenamento, não use MCP nesse recorte.
3. Em Configure Tools, verifique nome efetivo, esquema de entrada e disponibilidade por agente. Os perfis especificam `context-mode/ctx_execute` para consultor e validador, e `context-mode/ctx_search` para validador. Se o servidor usar outro alias, ajuste cadastro/seleção de modo focal. Não use wildcard. Confirme que subagentes realmente recebem ferramentas. Teste uma execução pequena com dados sintéticos, por exemplo `console.log(JSON.stringify({ok: true, cwd: process.cwd()}))` via ctx_execute JavaScript. O cwd deve corresponder ao workspace esperado.
4. Reabra a sessão após mudanças. O plugin upstream documenta hooks específicos de hosts, mas não assume o mesmo mecanismo no IntelliJ. As instruções explícitas da skill são o caminho principal aqui. Sem MCP, use alternativas limitadas dos perfis. Não afirme proteção automática ou isolamento de segurança.

## Fluxos

| Agente | Estratégia |
| --- | --- |
| agent-root / lt-root | Executam a rota, reutilizam intake e recibos; não consultam fontes externas, Context Mode ou NotebookLM diretamente. |
| agent-router | Zero discovery; lê somente catálogo/contrato, classifica intenção e retorna route_id, delivery_mode e output_requirements no recibo correlacionado. Não usa Context Mode. |
| source-discovery | Projeção Jira na origem, interpretação focal e recibo compacto. O contexto bruto fica no especialista; não executa scripts nem indexa o payload. |
| prompt-engineer | Trabalha somente no pedido e insumos normalizados; draft local e comandos allocate/prepare e inspect-prepared em recuperação do contrato; sem Context Mode ou MCP de domínio. |
| notebooklm-consultant | Consulta única em terminal com --receipt-only; lê o resultado local por projeções focais e entrega o recibo. |
| lt-code-validator | Context Mode para análise dirigida; lt:evidence para inventário, revisão e verificação, com projeção quando necessário. |
| docs-engineer | Reutiliza fatos/pareceres, edição focal nativa; sem Context Mode de execução. |
| jira-publisher | Projeção no MCP dedicado, prévia exata e read-back focal; sem scripts ou indexação de dados brutos. |

Nos exemplos, substitua agent-root por lt-root somente se handoff.from for lt-root. A opção `--receipt-only` de `consult -- prepared <id> <sha256> --root-agent agent-root --source-receipt-id <receipt-id>` conserva reserva vinculada à preparação, timeout, saída de erro e código de saída; para sucesso/parcial exibe status, truncated e comprimentos dos campos, sem answer/evidence. O resultado integral sanitizado permanece no journal (teto de 32 MiB, sem cortes de caracteres/citações). O comando sem opção retorna o resultado integral; `recover-prepared` permite somente leitura, sem submissão. O modo manual legado permanece disponível fora dos agentes. Sem Context Mode, `read-prepared` permite leitura local paginada por referência validada e offsets contínuos. A leitura pelo Context Mode não é nova submissão; o consultor nunca chama notebook_query diretamente.

Os orçamentos da skill são metas instrucionais e podem ser medidos em homologação. Não reduza qualidade da evidência apenas para atingir números. A descoberta progressiva em [AGENTS.md](../AGENTS.md) e nos Pre-fetch dos perfis reduz a carga instrucional desnecessária; Context Mode atua sobre a saída, não elimina schemas de ferramentas ou instruções da entrada. A separação em subagentes reduz o volume levado aos roots, se o host efetivamente mantiver contextos separados. Context Mode não garante interceptação de Jira/MCP direto, não substitui autenticação/escopo, não altera NotebookLM e não concede permissão adicional. Sem hooks verificados, não o use como firewall de contexto. Consulte os [cenários LT](../eval/technical-lead/README.md) e [suporte](../eval/copilot-support/README.md) para aceites.

Referências: [Context Mode v2.2.12 — ferramentas](https://github.com/mksglu/context-mode/blob/v2.2.12/docs/tools.md), [arquitetura](https://github.com/mksglu/context-mode/blob/v2.2.12/docs/how-it-works.md), [custom agents](https://docs.github.com/en/copilot/reference/custom-agents-configuration), [Agent Skills](https://agentskills.io/specification).
