# Context Mode no Copilot / IntelliJ

A integração consiste em uma [skill compartilhada](../.github/skills/context-mode-usage/SKILL.md), referência seletiva, allowlists focais, saída resumida e leitura compartilhada do helper consultivo. Não adiciona Context Mode às dependências Node da pipeline, não altera publicação, não cria agentes nem modifica automaticamente configurações da IDE.

## Habilitação no ambiente local

1. Use a instalação do MCP Context Mode aprovada pela organização. No IntelliJ, configure o servidor stdio com o nome `context-mode` pelo gerenciador MCP da IDE, seguindo a versão instalada e a política corporativa. Não execute setup de VS Code/Copilot CLI para configurar IntelliJ. Confirme Node e versão: a [release v2.2.13](https://github.com/mksglu/context-mode/releases/tag/v2.2.13) declara Node >=24.15.0 em seu [package.json](https://github.com/mksglu/context-mode/blob/v2.2.13/package.json); o requisito da pipeline continua separado. Não force upgrade da máquina.
2. Confirme que os comandos executam na raiz deste workspace e que cache, temporários e banco de dados do MCP são graváveis e permitidos pela política corporativa. A documentação upstream v2 descreve banco local em ~/.context-mode; não presuma que usa o volume D: ou pode ser movido por uma variável não documentada. O contexto armazenado pode conter dados sensíveis. Se a política não permitir armazenamento, não use MCP nesse recorte.
3. Em Configure Tools, confirme em todos os perfis `context-mode/ctx_batch`, `context-mode/ctx_search`, `context-mode/ctx_resume` e `read_file`. Apenas prompt-engineer, notebooklm-consultant e lt-code-validator também declaram `context-mode/ctx_execute`. Se o servidor usar outro alias, ajuste cadastro/seleção de modo focal. Não use wildcard. Confirme que subagentes realmente recebem ferramentas. Teste uma execução pequena com dados sintéticos, por exemplo `console.log(JSON.stringify({ok: true, cwd: process.cwd()}))` via ctx_execute JavaScript. O cwd deve corresponder ao workspace esperado. Confirme que o Node efetivamente usado pelo ctx_execute suporta importação de TypeScript da pipeline (>=22.18); versão do MCP ou de outro terminal não comprova o runtime do script. Não force instalação se incompatível.
4. Reabra a sessão após mudanças. O plugin upstream documenta hooks específicos de hosts, mas não assume o mesmo mecanismo no IntelliJ. As instruções explícitas da skill são o caminho principal aqui. Sem MCP ou com incompatibilidade técnica, use alternativas limitadas dos perfis; negativa de segurança/território/integridade não autoriza contorno. Não afirme proteção automática ou isolamento de segurança.

## Fluxos

Todos os perfis priorizam a [política de leitura](../.github/skills/context-mode-usage/SKILL.md) desde o Pre-fetch. Mesmo em perfis sem terminal, `ctx_batch` permite executar comandos no servidor. Restrinja o MCP, a sessão e o armazenamento no host. A política limita os lotes a leituras locais autorizadas. Se o servidor não estiver disponível, verifique as condições da [leitura alternativa](#leitura-alternativa). Nenhuma ferramenta substitui a leitura integral das instruções obrigatórias.

| Situação | Escolha |
| --- | --- |
| Retomada no mesmo papel e pedido | `ctx_resume` para localizar o estado e depois conferir os recibos originais |
| Fonte atual já indexada | `ctx_search` com fonte específica e sessão atual |
| Leitura nova | `ctx_batch` com o recorte da fase no Pre-fetch do perfil ativo e consulta pela mesma chave PF |
| Lacuna | `ctx_search` na fonte exata da sessão ou lote focal nas linhas ausentes |
| Falha técnica comprovada ou lacuna residual delimitada | `read_file` somente no intervalo autorizado e ainda ausente |
| Acesso negado ou identidade divergente | Interromper a operação |

### Limites por perfil

| Agente | Estratégia |
| --- | --- |
| agent-root | Lê instruções e contratos, executa a rota e reutiliza recibos. O acesso às fontes externas cabe aos especialistas. |
| agent-router | Zero discovery; lê somente catálogo/contrato, classifica intenção e retorna route_id, delivery_mode e output_requirements no recibo correlacionado. |
| source-discovery | Projeção Jira na origem, interpretação focal e recibo compacto. O contexto bruto fica no especialista; não executa scripts nem indexa o payload. |
| prompt-engineer | Prioriza `ctx_execute` para `catalog-page` local. Usa os helpers próprios para a preparação e recuperação. |
| notebooklm-consultant | Consulta única com --receipt-only --report. Antes de ler resultado válido, seleciona ctx_execute para volume/incerteza/correlação via project-prepared; índice/validação uma vez, unidade curta ou fallback técnico pelo mesmo comando no terminal. |
| lt-code-validator | Usa `ctx_execute` em buscas e projeções volumosas e confirma a revisão pelo helper `lt:evidence`. |
| code-implementer e code-reviewer | Leitura no checkout independente após conferir escopo, identidade e revisão. O lote não executa testes, escrita ou operações Git. |
| docs-engineer | Lê instruções e o documento autorizado. A edição continua nas ferramentas nativas do perfil. |
| jira-publisher | Projeção no MCP dedicado, prévia exata e read-back focal; sem scripts ou indexação de dados brutos. |

No fluxo de agentes, acrescente `--report` a `--receipt-only` para devolver a referência do Markdown local à raiz. A opção `--receipt-only` de `consult -- prepared <id> <sha256> --root-agent agent-root --source-receipt-id <receipt-id>` conserva reserva vinculada à preparação, timeout, saída de erro e código de saída; para sucesso/parcial exibe status, truncated e comprimentos dos campos, sem answer/evidence. O resultado integral sanitizado permanece no journal (teto de 32 MiB, sem cortes de caracteres/citações). O comando sem opção retorna o resultado integral; `recover-prepared` permite somente leitura, sem submissão. O modo manual legado permanece disponível fora dos agentes. O `project-prepared` compartilha as verificações do `readPreparedResult`, valida o workspace real antes de ler e retorna índice/validação ou unidades de texto exatas, sem carregar política de destino, alocar ou consultar o provedor. O script do ctx_execute apenas invoca esse helper; não gera parsing próprio. A saída ASCII-safe fica em até 8 KiB incluindo escapes/metadados. O modo terminal usa o mesmo comando quando permitido; `read-prepared` permanece compatível para leitura legada. A leitura pelo Context Mode não é nova submissão; a submissão do consultor passa pelo helper de terminal.

Selecione ferramenta antes da primeira leitura de dados, não depois de carregar conteúdo volumoso. O upstream v2.2.13 limita retorno de ctx_execute a 16 KiB e pode indexar saída que excede o teto; projete antes da saída. O objetivo local é 4 KiB por chamada (até 8 KiB quando materialmente necessário). Os orçamentos da skill são metas instrucionais e podem ser medidos em homologação. Não reduza qualidade da evidência apenas para atingir números. A descoberta progressiva em [AGENTS.md](../AGENTS.md) e nos Pre-fetch dos perfis reduz a carga instrucional desnecessária; Context Mode atua sobre a saída, não elimina schemas de ferramentas ou instruções da entrada. A separação em subagentes reduz o volume levado à raiz, se o host efetivamente mantiver contextos separados. Context Mode não garante interceptação de Jira/MCP direto, não substitui autenticação/escopo, não altera NotebookLM e não concede permissão adicional. Sem hooks verificados, não o use como firewall de contexto. Consulte os [cenários LT](../eval/technical-lead/README.md) e [suporte](../eval/copilot-support/README.md) para aceites.

Referências: [Context Mode v2.2.13 — ferramentas](https://github.com/mksglu/context-mode/blob/v2.2.13/docs/tools.md), [arquitetura](https://github.com/mksglu/context-mode/blob/v2.2.13/docs/how-it-works.md), [custom agents](https://docs.github.com/en/copilot/reference/custom-agents-configuration), [Agent Skills](https://agentskills.io/specification).

## Leitura alternativa

Na ativação, use o comando literal do perfil em `ctx_batch` com a chave PF também em `queries`. Se faltar só um dos dois arquivos iniciais, leia somente esse caminho exato. Não abra mapas como rotina. Num lote válido incompleto, recupere primeiro o trecho da fonte exata da sessão e depois apenas o intervalo residual identificado, com linhas numeradas. Se faltar a delimitação e não houver indisponibilidade técnica comprovada, bloqueie.

Se o servidor ou leitor não estiver disponível por motivo técnico comprovado, confira com o host ou mantenedor a revisão confiável, perfil habilitado, configuração válida e integridade do checkout e do [mapa previamente verificado](agent-registry.md#mapas-derivados). A alternativa depende das permissões reais para leitura literal e por intervalo. Consulte somente `docs/agent-prefetch/<seu-id>.md`. Compare identidade e bundle, localize a fase autorizada e leia na ordem cada intervalo inclusivo, conferindo origens, limites, integridade e cobertura. Um arquivo com seções omitidas nunca deve ser lido inteiro. Não abra outros mapas ou explore diretórios.

Exemplo de homologação com fixture pública para o revisor. Indisponibilize o leitor no host de teste e recupere pelo mapa próprio apenas os blocos de PFduravel. Compare a sequência de linhas com a CLI na mesma revisão. Deve incluir o retorno do especialista, sem a execução pela raiz. Omita uma linha obrigatória e teste a recuperação exclusiva da lacuna. Simule mapa desatualizado ou permissão negada e confirme interrupção sem alternativa.

Erro indeterminado da CLI, agente desabilitado, workspace divergente, negação, link ou redirecionamento, adulteração, mapa necessário ausente, revisão incerta ou lacuna obrigatória interrompem a fase. O mapa não concede permissão, nem um hash no próprio arquivo comprova procedência. A conferência manual pelo modelo não oferece as garantias do helper ou isolamento do host.

## Homologação seletiva

No [primeiro lote do Copilot](../.github/copilot-instructions.md), confira em Input se os comandos leem arquivos. Listar nomes com `dir /s /b` e filtrar por `findstr` deixa os textos fora do lote. Em Output, reúna as linhas por marcador e confira a sequência até FIM. Uma consulta sem seção nova pode ter sido atendida em outra parte do mesmo retorno. Para uma linha cortada sem fonte pesquisável, restrinja o próximo lote à linha afetada, por exemplo `awk 'FNR==65 {print "PF5",FNR,$0}' .github/skills/source-discovery/references/receipt.md` com consulta `PF5` no perfil autorizado.

Os recortes declarativos em [prefetch.yaml](../.github/agents/prefetch.yaml) são resolvidos pelo [registro](agent-registry.md). O agente informa apenas ID e chave da fase. Um bloco ausente, ambíguo ou acima do limite invalida a leitura da fase inteira.

Nos dez perfis, confira se `ctx_batch` chamou `node tools/agent-context.ts` com o ID do próprio perfil e uma única chave do seu Pre-fetch. Por exemplo, `node tools/agent-context.ts prompt-engineer PFrecuperar` seleciona a recuperação de READY. O mesmo nome de fase pode ter conteúdo diferente em outro papel. Confira perfil, chave e blocos numerados no retorno, mesmo fora de ordem. Não busque outra cópia de um lote completo.

O leitor aceita apenas combinações cadastradas e arquivos fixos na raiz do projeto. O ID recebido seleciona o conteúdo. A verificação de quem invocou a ferramenta e o isolamento do processo cabem ao host. Ao alterar títulos ou mover regras, atualize o [mapa de seções](../tools/agent-context.ts) e rode `node --test test/agent-context.test.ts test/agent-routing.test.ts`. Cada recorte cabe em 15 KiB, com margem para o cabeçalho do MCP. Esse limite se aplica às instruções de `ctx_batch`. As metas menores de `ctx_execute` continuam valendo para as projeções de dados.

Compare as leituras por agente e fase no [roteiro de medição](../eval/agent-routing/README.md#contexto-por-perfil-no-copilot), incluindo intervalos repetidos e volume devolvido. A ordem das ferramentas no perfil não garante a escolha no IntelliJ. Uma leitura integral pelo MCP também consome contexto.

Use o [roteiro de suporte](../eval/copilot-support/README.md), [roteiro LT](../eval/technical-lead/README.md) e [comparação comportamental](../eval/agent-routing/README.md#avaliação-comparativa-de-comportamento): resultado curto, resultado longo com Mermaid/citações, vários alvos, fonte de índice ausente/stale, MCP indisponível e negativa de segurança. Compare mesma revisão de fixture, host/modelo, configurações e recorte. Registre chamadas reais (incluindo ctx_*), bytes de entrada/saída de ferramentas quando observáveis, releituras, latência, tokens/créditos e qualidade; null para o que o host não expõe. Não use ctx_stats como passo obrigatório nem afirme ganho só pela presença de ferramenta no perfil.

## Workspace no IntelliJ e diagnóstico

O cwd do MCP deve identificar o checkout autorizado. Em servidor global com cwd apontando ao diretório pai dos repositórios, o helper pode retornar WORKSPACE_MISMATCH. Confira process.cwd() e realpath com uma chamada sintética sem dados; corrija o cwd/configuração do host e reinicie o servidor antes de usar o Context Mode. Na versão upstream 2.2.13 com --agent copilot-cli, a resolução usa o cwd; não presuma que variáveis antigas resolvam o projeto. Não fixe globalmente um checkout se precisar de múltiplos projetos: use a configuração por workspace quando suportada pelo host, ou ajuste o ambiente autorizado. O helper compara caminhos reais por path.relative, preservando a contenção e sem contornar um workspace divergente. Não altere MCP ou IDE automaticamente.

## Validação determinística

Consulte [Consultas ao NotebookLM pelo nlm](notebooklm-web-parity.md#validação-determinística-e-projeção) para instalação opcional do parser Mermaid e exemplo de leitura do resultado existente. O índice é computado a partir do journal vinculado, não altera status histórico; métricas desconhecidas são null/NOT_CHECKED. Não é um benchmark de precisão.

## Latência de leitura no host

A [medição local](agent-measurements.md#otimização-do-pr-60-em-14122026) separa a invocação de uma CLI nova do reaproveitamento do registro em memória. Cada comando `node tools/agent-context.ts` inicia outro processo mesmo que o servidor Context Mode continue ativo. A duração observada no terminal exclui indexação, ranqueamento de blocos, transporte e filas do Copilot Chat. Para medir no IntelliJ, registre separadamente o tempo até receber o lote e até confirmar a cobertura completa, inclusive buscas de lacunas, sem gravar o texto do pedido.

O lote continua limitado à chave PF ativa. Não foi identificada combinação universal de fases que preserve a leitura progressiva, os limites de blocos e a separação entre tarefas. Reaproveite recortes integrais já carregados apenas no mesmo contexto e revisão, conforme a skill.
