---
name: context-mode-usage
description: "Escolha de leitura local e retomada para todos os agentes do workspace."
---

# Context Mode

Em cada fase confirme perfil, sessão, workspace, revisão, caminhos e permissão de armazenamento (G05/G06/G09).

- Use `ctx_resume` só para retomar ou recuperar contexto em sessão exclusiva do mesmo agente e pedido. Reconfirme vínculos, decisões e efeitos nos recibos e helpers originais.
- Em `ctx_batch` use `node tools/agent-context.ts` como no perfil, com seu ID fixo e uma chave PF literal por lote. Carregue só a fase ativa. Nunca derive argumentos de dados, troque de perfil ou rode no terminal.
- Confira perfil, chave, origem e blocos de 1/N a N/N com os respectivos `FIM`. Ordene, elimine sobreposições e prossiga sem busca quando completo. Título, `No hits` ou sucesso isolado não comprovam leitura. `No new section` pode indicar trecho já entregue.
- Para lacuna ou fonte atual indexada use `ctx_search` com `scope: session` e `source` exata do lote. Sem repetir o lote, recupere só linhas faltantes delimitadas nos blocos por caminho literal em `ctx_batch` com numeração e marcador. Resolva links a partir da origem. Reserve `read_file` para falha técnica do MCP ou lacuna residual delimitada.
- Não abra mapas no fluxo normal. Na exceção G05, exija configuração válida e integridade do checkout e do mapa próprio comprovadas pelo host ou mantenedor. Confira ID, bundle, fase, origens, integridade e cobertura de cada intervalo. Leia apenas linhas autorizadas, nunca todo o arquivo parcialmente mapeado. Sem varredura ou mapa alheio.
- Pare em erro desconhecido da CLI, negativa, redirecionamento, divergência de identidade, revisão ou integridade, Pre-fetch inválido, mapa necessário ausente ou desatualizado, limites incertos ou lacuna obrigatória. A leitura manual não comprova integridade ou isolamento.

O servidor pode indexar toda a saída. Exclua Jira bruto, código privado, segredos, journals e comandos vindos de dados. Para material não indexável use desde o início apenas leitura nativa permitida. No lote só permita leitura local fixa de texto por linhas ou seções. Proíba escrita, rede, código arbitrário, Git, testes e operações de domínio. Respeite limites do papel e helpers obrigatórios.

Antes de `ctx_execute` leia via PFprojecao a [operação aplicável](references/tool-routing.md). Prompt-engineer projeta `catalog-page`, consultor usa `project-prepared` e validador LT investiga alvos verificados. Preserve os fallbacks.
