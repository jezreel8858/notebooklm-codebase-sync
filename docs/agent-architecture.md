# ADR 01 — Composição por etapas e contratos estáticos

Decisão adotada para #53 e #54–#57 a partir de `8c8cf48`. O host seleciona um perfil e controla o acesso às ferramentas. A aplicação decide se pode reservar e registrar a etapa. Um nome em um recibo é uma correlação declarada. A autenticação do executor, do usuário e do modelo depende do host.

## Fronteiras

- O [catálogo](../.github/agents/catalog.yaml) liga a identidade de cada etapa à tarefa inicial, contrato e executor. Um contrato pode oferecer tarefas adicionais para recuperação ou aplicação. Uma tentativa tem `handoff_id` próprio e permanece na mesma etapa até aceitação. A composição de uma modalidade inclui as etapas posteriores à decisão humana.
- [Registro e Pre-fetch](agent-registry.md) resolvem perfis, capacidades e recortes. Modelo e ferramentas ficam no frontmatter. A composição é declarativa e não carrega código por nome fornecido em YAML. Mantenha as dependências do perfil no catálogo e os procedimentos técnicos nas skills.
- [Contratos estáticos](../tools/task-contracts.ts) definem tarefas, evidências admitidas, recuperação e avaliação humana. [Preparação de domínio](../tools/workflow-domain.ts) vincula escopo, preparação, plano, revisão e efeitos. [Validação compartilhada](../tools/workflow-check.ts) e [recibos](../tools/agent-communication.ts) servem ao MCP e à API legada. O adaptador MCP trata protocolo, limites e reload.
- O [controlador](../tools/workflow-lifecycle.ts) mantém reserva, idempotência e transações. [Histórico](../tools/workflow-history.ts) conserva a ordem, decisões e checkpoints. [Composição](../tools/workflow-composition.ts) confere o plano fixado antes de avançar. [Pacotes](../tools/workflow-packet.ts) projetam contexto e correlacionam referências com o proprietário. O SQLite continua sendo a única autoridade transacional. Um segundo runtime ou sistema de plugins separaria as decisões dos controles de concorrência já existentes.

## Alterar com segurança

1. Para um executor compatível, siga o [guia de registro](agent-registry.md). Mude somente o binding `executor` das etapas desejadas. A revisão de implementação deve continuar independente. Trocar o perfil preserva o contrato e seus gates. Use `enabled: false` para indisponibilidade intencional. Uma rota dependente será recusada e nenhuma substituição será inferida.
2. Para uma nova capacidade, registre um contrato em TypeScript com tarefas exclusivas, tarefa inicial na primeira posição e inputs permitidos por contrato. Defina validação da entrada e do resultado. Reutilize os validadores de domínio quando existirem. Vincule o contrato a um perfil e a uma nova etapa. Ao introduzir efeito externo, prove autorização, reserva, idempotência e reconciliação antes de habilitar a rota. Não delegue esses controles a texto de perfil.
3. Para uma nova rota, declare workflow, etapas ordenadas e modalidades compatíveis em `allowed_routes`. Declare `after_review` para a validação técnica posterior quando aplicável. Atualize a política semântica e os casos em [eval](../eval/agent-routing/). Preserve a precedência de manutenção, esclarecimento e ações com efeito. Teste classificação, par rota/modalidade, despacho, retentativa e rejeições. Uma nova capacidade de escrita exige uma política de autorização explícita.
4. Valide com `npm run typecheck`, `npm run lint`, `npm run format:check` e `npm run test:workflow-coverage`. Inclua módulos novos que influenciam o comportamento em `tools/workflow-contract-version.ts`. Confira o [armazenamento](workflow-storage.md) e reinicie o MCP para usar a nova revisão.

## Limites de compatibilidade

O fingerprint global cobre a composição e os módulos que regem transições, correlação, preparação e efeitos. É deliberadamente conservador. Uma alteração incompatível pode bloquear uma investigação de outra rota. Evitamos versões granulares com resolução transitiva nesta revisão. A alteração de modelo ou de permissões no host exige conferência própria, sem ampliar a autorização do workflow. Não autorize upgrade de um par de hashes sem revisar as diferenças.

Na criação, o serviço fixa a etapa de triagem e o fingerprint. Ao aceitar a rota, grava a sequência efetiva, incluindo a parte sujeita a decisão. As etapas aceitas são recuperadas pelos IDs de tentativa ligados à respectiva etapa. Chamadas legadas continuam a usar `accepted_stages` com nomes de agentes para sequências inequívocas. O durável fornece `accepted_stage_ids` e confere o `stage_id` da reserva. Em divergência, conserve o histórico e use uma versão compatível. Nunca retome por memória do chat ou por nova demanda para refazer efeito incerto.

## Extensão consultiva e portabilidade

Os testes de [consulta e recuperação](../test/workflow-lifecycle-consultation.test.ts) exercitam outro executor de CONSULT com a mesma reserva de transporte. A [fixture de domínio](../test/workflow-lifecycle.test.ts) usa duas etapas com a mesma tarefa e um contrato consultivo de teste com preparação própria, relatório e checkpoint. O contrato sinaliza `review: true`. A avaliação G11 continua obrigatória mesmo sem notebook ou journal de transporte. Esses contratos existem somente nos testes. Para #59 ainda será necessário projetar o contrato real de preparação, autorização de evidências, recuperação e integridade do relatório. Nenhum provedor adicional foi habilitado.

Veja [exportação e integração](agent-export.md) para os dois perfis reutilizáveis e [medições locais](agent-measurements.md) para os cenários sintéticos. A aprovação do pacote não demonstra execução no Copilot IntelliJ.
