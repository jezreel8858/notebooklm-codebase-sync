# ADR 01 — Composição por etapas e contratos estáticos

Decisão adotada para #53 e #54–#57 a partir de `8c8cf48`. O host seleciona um perfil e controla o acesso às ferramentas. A aplicação decide se pode reservar e registrar a etapa. Um nome em um recibo é uma correlação declarada. A autenticação do executor, do usuário e do modelo depende do host.

## Fronteiras

- O [catálogo](../.github/agents/catalog.yaml) liga a identidade de cada etapa à tarefa inicial, contrato e executor. Um contrato pode oferecer tarefas adicionais para recuperação ou aplicação. Uma tentativa tem `handoff_id` próprio e permanece na mesma etapa até aceitação. A composição de uma modalidade inclui as etapas posteriores à decisão humana.
- [Registro e Pre-fetch](agent-registry.md) resolvem perfis, capacidades e recortes. Modelo e ferramentas ficam no frontmatter. A composição é declarativa e não carrega código por nome fornecido em YAML. Mantenha as dependências do perfil no catálogo e os procedimentos técnicos nas skills.
- [Contratos estáticos](../tools/task-contracts.ts) definem tarefas, evidências admitidas, recuperação e avaliação humana. [Preparação de domínio](../tools/workflow-domain.ts) vincula escopo, preparação, plano, revisão e efeitos. [Validação compartilhada](../tools/workflow-check.ts) e [recibos](../tools/agent-communication.ts) servem ao MCP e à API legada. O adaptador MCP trata protocolo, limites e reload.
- O [controlador](../tools/workflow-lifecycle.ts) mantém reserva, idempotência e transações. [Histórico](../tools/workflow-history.ts) conserva a ordem, decisões e checkpoints. [Composição](../tools/workflow-composition.ts) confere o plano fixado antes de avançar. [Pacotes](../tools/workflow-packet.ts) projetam contexto e correlacionam referências com o proprietário. O SQLite continua sendo a única autoridade transacional. Um segundo runtime ou sistema de plugins separaria as decisões dos controles de concorrência já existentes.

## Decisão sobre as instruções

A partir da base `0a09e19` do PR #60, o perfil indica **quando** agir, o [plano por bundle](../.github/agents/prefetch.yaml) seleciona **o que** ler e o [carregador](../tools/agent-context.ts) resolve **como** ler. Um mapa gerado conserva as origens para contingência. A seleção explícita das fases funciona sem pressupor descoberta de skills pelo IntelliJ.

| Decisão | Fonte editável e momento de uso | Motivo para manter a obrigação visível |
| --- | --- | --- |
| Autoridade, escopo, G11 e G12 | [AGENTS.md](../AGENTS.md) na ativação, integração em [Copilot](../.github/copilot-instructions.md) | O host controla acesso e observa a seleção real. Texto e flags não autenticam o operador. |
| Inicialização e leitura | Cada perfil conserva o próprio comando e os dois caminhos iniciais. [Context Mode](../.github/skills/context-mode-usage/SKILL.md) governa blocos, lacunas e parada | Se o helper estiver indisponível, a primeira leitura não pode depender dele. |
| Triagem e delegação | Router usa catálogo e routing. Raiz confronta a entrega com o pedido. [Handoff](../.github/skills/agent-orchestration/references/handoff.md) define correlação e retorno inline | No [ciclo durável](workflow-lifecycle.md), a reserva seleciona a etapa e o contexto. Mesmo em COMPLETE, só o confronto semântico detecta certos desvios de intenção. |
| Descoberta, pergunta e consulta | Skills de descoberta, evidências, prompt e consulta na fase correspondente | Escopo, autorização, seleção humana e envio único permanecem explícitos antes da ação. A recuperação usa a referência original. |
| Validação e execução | Contratos LT, implementação e revisão quando autorizadas | O perfil exige contraprovas, delimita o checkout e separa implementação, revisão e publicação. O helper vincula plano, baseline e revisão. |
| Autoria e publicação | Contrato de entrega e apenas o modelo escolhido. Jira aplica as regras da operação | A projeção preserva fatos, parecer e lacunas. Rascunho, arquivo e prévia têm efeitos diferentes. Só APPLY pode escrever no Jira. |

A mudança retira dos perfis o inventário manual das skills, a especificação completa do transporte e a repetição de rotinas. Não desloca os procedimentos de domínio para a ativação de todos. O [guia de manutenção](agent-registry.md) detalha extensão, verificação e leitura alternativa. O caso sintético de um segundo executor demonstra reúso de contrato.

## Alterar com segurança

1. Para um executor compatível, siga o [guia de registro](agent-registry.md). Mude somente o binding `executor` das etapas desejadas. A revisão de implementação deve continuar independente. Trocar o perfil preserva o contrato e seus gates. Use `enabled: false` para indisponibilidade intencional. Uma rota dependente será recusada e nenhuma substituição será inferida.
2. Para uma nova capacidade, registre um contrato em TypeScript com tarefas exclusivas, tarefa inicial na primeira posição e inputs permitidos por contrato. Defina validação da entrada e do resultado. Reutilize os validadores de domínio quando existirem. Vincule o contrato a um perfil e a uma nova etapa. Ao introduzir efeito externo, prove autorização, reserva, idempotência e reconciliação antes de habilitar a rota. Não delegue esses controles a texto de perfil.
3. Para uma nova rota, declare workflow, etapas ordenadas e modalidades compatíveis em `allowed_routes`. Declare `after_review` para a validação técnica posterior quando aplicável. Atualize a política semântica e os casos em [eval](../eval/agent-routing/). Preserve a precedência de manutenção, esclarecimento e ações com efeito. Teste classificação, par rota/modalidade, despacho, retentativa e rejeições. Uma nova capacidade de escrita exige uma política de autorização explícita.
4. Valide com `npm run typecheck`, `npm run lint`, `npm run format:check` e `npm run test:workflow-coverage`. Inclua módulos novos que influenciam o comportamento em `tools/workflow-contract-version.ts`. Confira o [armazenamento](workflow-storage.md) e reinicie o MCP para usar a nova revisão.

## Limites de compatibilidade

O fingerprint global cobre a composição e os módulos que regem transições, correlação, preparação e efeitos. É deliberadamente conservador. Uma alteração incompatível pode bloquear uma investigação de outra rota. Evitamos versões granulares com resolução transitiva nesta revisão. A alteração de modelo ou de permissões no host exige conferência própria, sem ampliar a autorização do workflow. Não autorize upgrade de um par de hashes sem revisar as diferenças.

Na criação, o serviço fixa a etapa de triagem e o fingerprint. Ao aceitar a rota, grava a sequência efetiva, incluindo a parte sujeita a decisão. As etapas aceitas são recuperadas pelos IDs de tentativa ligados à respectiva etapa. Chamadas legadas continuam a usar `accepted_stages` com nomes de agentes para sequências inequívocas. O durável fornece `accepted_stage_ids` e confere o `stage_id` da reserva. Em divergência, conserve o histórico e use uma versão compatível. Nunca retome por memória do chat ou por nova demanda para refazer efeito incerto.

### Compatibilidade instrucional e reversão no PR #61

Ao extrair a resolução compartilhada de blocos em `agent-context.ts` e reutilizar a leitura verificada de `agent-registry.ts`, o fingerprint passou de `e91daa2648e55d9653b89731a10d34210a47dbf223d9200cb5d9dfd03efa5f5a` para `0683841fe8c81ca84c6e7d6e54ed4af3ba8dbe084571f9126029a421e39b651f`. A única restrição nova da CLI de fases exclui a chave vazia, marcador interno de seções não atribuídas. As 134 combinações válidas conservam os vínculos anteriores. O plano também entrega ao validador em PFdesenho a lista de riscos que a skill de solução já exigia. A raiz recebe o parecer estruturado e os especialistas consultam seus próprios contratos de autoria e publicação. O manifesto mantém as sete origens históricas revisadas e acrescenta a revisão do PR #60. O conjunto de módulos cobertos pelo hash não mudou.

O PR #61 preservou schema, etapas, decisões, projeções e autoridade de despacho. A [regressão durável](../test/workflow-lifecycle-consultation.test.ts) confere a projeção de autoria, checkpoint G11, autorização e referências antes e depois de upgrade explícito. Reserva anterior não concede novo despacho. Em ensaio local com SQLite temporário, o código de `0a09e19` criou duas reservas após G11 DELIVER com respostas sintéticas, uma MARKDOWN_FILE e outra JIRA_DRAFT. O runtime novo manteve o mesmo contexto no transporte JSON, digest de projeção, decisão e prepared_ref antes e depois do upgrade. A reserva aberta passou a UNCERTAIN e a próxima tentativa permaneceu bloqueada. O [procedimento de retomada](workflow-lifecycle.md#retomada-e-reconciliação) continua obrigatório.

Para reverter, pare os despachos, preserve banco, artefatos e journals e restaure código, instruções, mapas e dependências da mesma revisão. Revalide o host e reinicie os servidores pertinentes. Não reescreva hashes nem presuma downgrade de workflows já atualizados. Se a revisão anterior não reconhecer o vínculo, mantenha a execução suspensa e use a versão compatível para reconciliar.

## Extensão consultiva e portabilidade

Os testes de [consulta e recuperação](../test/workflow-lifecycle-consultation.test.ts) exercitam outro executor de CONSULT com a mesma reserva de transporte. A [fixture de domínio](../test/workflow-lifecycle.test.ts) usa duas etapas com a mesma tarefa e um contrato consultivo de teste com preparação própria, relatório e checkpoint. O contrato sinaliza `review: true`. A avaliação G11 continua obrigatória mesmo sem notebook ou journal de transporte. Essas substituições continuam exclusivas dos testes.

A partir de `d0c9c2d`, o [provedor local](local-artifact-intelligence.md) exige o [armazenamento durável](workflow-storage.md). A triagem identifica a intenção, e o serviço aplica `local_stages` à mesma sequência da rota quando o provedor fixado é local. Preserva os gates, a identidade da tentativa e a revisão concorrente. Uma nova configuração só vale em investigação independente. Os fluxos anteriores mantêm a interpretação NotebookLM.

O especialista interpreta trechos obtidos no catálogo aprovado e declara seu grau de sustentação. O helper verifica referências entregues à tentativa, preserva o relatório e fornece sua recuperação. A referência válida não comprova a conclusão. A validação posterior confronta o clone com o escopo de revisão. A efetivação de uma mudança ainda exige G12. O contrato de transporte do NotebookLM permanece próprio, sem exigir IDs remotos no caminho local.

Veja [exportação e integração](agent-export.md) para os dois perfis reutilizáveis e [medições locais](agent-measurements.md) para os cenários sintéticos. A aprovação do pacote não demonstra execução no Copilot IntelliJ.
