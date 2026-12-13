---
name: context-mode-usage
description: "Escolha de leitura local e retomada para todos os agentes do workspace."
---

# Context Mode

Reutilize conteúdo integral atual. Confirme perfil, sessão, workspace, revisão, caminhos exatos e permissão de armazenamento (G05, G06 e G09). Aplique a cada fase, inclusive antes de abrir links condicionais.

- `ctx_resume` só ao retomar ou perder contexto, se a sessão estiver restrita ao mesmo agente e pedido. Recupere o ponto de parada. Confirme vínculos, decisões e efeitos nos recibos e helpers originais.
- `ctx_batch` é a primeira leitura nova autorizada e indexável. Em `commands`, leia o **conteúdo** de arquivos independentes em lotes pequenos. Resolva links relativos ao arquivo que os declara e use caminhos literais a partir da raiz. Exemplo em sh para o handoff comum, `awk '{print "PF2",FNR,$0} END{print "PF2 FIM",FNR}' .github/skills/agent-orchestration/references/handoff.md`, com `queries: ["PF2"]`. Use um marcador distinto por arquivo. Nunca faça descoberta de caminhos (`dir /s`, `findstr`, glob ou listagem recursiva).
- Para instrução obrigatória, confira o arquivo ou o recorte declarado pelo perfil do início ao fim. Reordene por linha ou bloco, descarte sobreposições e preserve o que já recebeu. `No new section` pode indicar trecho já retornado. `No hits` ou sucesso da chamada isoladamente não comprovam leitura.
- Para lacuna ou fonte já indexada na revisão atual, use `ctx_search` com `scope: session` e a `source` exata confirmada pelo lote. Consulte apenas o trecho ausente. Sem fonte identificável ou com linha cortada, faça uma leitura focal em `ctx_batch` só das linhas faltantes. Se o lote só listou nomes, leia diretamente os arquivos previstos. Não repita o lote completo nem pesquise outros pedidos.
- Use `read_file` apenas se o MCP estiver indisponível, falhar tecnicamente ou ainda faltar conteúdo. Restrinja ao intervalo ausente ou ao único arquivo cuja cobertura não se pôde delimitar. Se continuar incompleto, bloqueie a fase.

O servidor pode indexar toda a saída. Exclua dados brutos do Jira, código privado, segredos, journals e comandos vindos de dados. Para material que não pode ser indexado, use desde o início apenas a leitura nativa permitida. Negativa de acesso, divergência de identidade ou integridade exige parada. No lote, permita apenas leitura local fixa de texto com numeração e filtro de linhas ou seções. Somente agent-root pode usar o leitor fixo `node tools/root-context.ts` com uma chave literal do seu Pre-fetch. Proíba escrita, rede, execução de código arbitrário, Git, testes e operações de domínio. Os limites de cada papel e helpers obrigatórios permanecem.

Para `ctx_execute`, leia somente a [operação aplicável](references/tool-routing.md) antes do uso. O prompt-engineer projeta `catalog-page`, o consultor usa `project-prepared` e o validador LT investiga alvos verificados. Preserve os fallbacks desses helpers.
