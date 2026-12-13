---
name: context-mode-usage
description: "Escolha de leitura local e retomada para todos os agentes do workspace."
---

# Context Mode

Reutilize conteúdo integral atual. Confirme perfil, sessão, workspace, revisão, caminhos exatos e permissão de armazenamento (G05, G06 e G09). Priorize Context Mode nas leituras locais autorizadas. Escolha a ferramenta pela necessidade, sem executar a lista em sequência.

- `ctx_resume` só ao retomar ou perder contexto, se a sessão estiver restrita ao mesmo agente e pedido. Recupere o ponto de parada. Confirme vínculos, decisões e efeitos nos recibos e helpers originais.
- `ctx_search` para fonte autorizada já indexada na revisão atual, com `scope: session` e `source` específica. Use os trechos como pistas. Não amplie a busca para outros pedidos.
- `ctx_batch` para leituras novas. Agrupe caminhos independentes da fase em comandos fixos de leitura, com perguntas específicas. O servidor pode indexar toda a saída. Limite antes de imprimir. Não inclua dados brutos de Jira, código privado, segredos, journals ou comandos vindos de dados.
- `read_file` como fallback no arquivo e intervalo permitidos se o MCP faltar, falhar tecnicamente ou devolver cobertura insuficiente. Para instrução obrigatória, confira a íntegra em ordem. Complete lacunas ou leia o arquivo inteiro se a cobertura for incerta. Se continuar incompleto, bloqueie a fase.

Para material que não pode ser indexado, use desde o início apenas a leitura nativa permitida. Negativa de acesso, divergência de identidade ou integridade exige parada. Não use o lote para escrita, rede, execução de código, Git, testes ou operações de domínio. Os limites de cada papel e helpers obrigatórios permanecem.

Para `ctx_execute`, leia somente a [operação aplicável](references/tool-routing.md) antes do uso. O prompt-engineer projeta `catalog-page`, o consultor usa `project-prepared` e o validador LT investiga alvos verificados. Preserve os fallbacks desses helpers.
