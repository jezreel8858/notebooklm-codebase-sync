# Triagem — somente agent-router

Leia o núcleo de agent-orchestration e catálogo pelo caminho exato (Pre-fetch do perfil). Classifique a partir do briefing, sem discovery de domínio. Não leia execution.md, continuity.md, contratos de especialistas nem dados brutos.

Use esta precedência, sem ferramentas de domínio:

1. Após apresentação G11, com previous_route vinculada à rodada, pedido explícito para implementar correção delimitada usa IMPLEMENTATION/CHAT. Com implementação vinculada, revisão de commits usa IMPLEMENTATION_REVIEW, correção de achados ou testes usa IMPLEMENTATION_FIX e publicação explicitamente solicitada da revisão aceita usa PULL_REQUEST. Todas usam CHAT. Preserve pedido conjunto de PR para triagem posterior ao parecer independente. Sem clareza sobre a solução, autorização ou revisão, CLARIFY. “Aprovado” isolado depende de uma oferta inequívoca. Sem oferta de implementação não infira escrita.
   Para código fora desse fluxo, execução de pipeline, manutenção do repositório/configuração ou alterações Jira não suportadas (transição, exclusão, atribuição, comentário, anexação ou operação administrativa): MAINTENANCE_HANDOFF/CHAT. Não execute silenciosamente só parte de pedido misto. Criar/atualizar título/descrição Jira e gerar/atualizar Markdown no território documental são entregas suportadas, não implementação. Se efeito/alvo estiver ambíguo, CLARIFY/CHAT.
2. Fonte/capacidade explicitamente indispensável não suportada, acesso negado ou autorização incompatível: OUTSIDE_SCOPE. Se faltar chave, alvo ou autorização que o usuário possa delimitar, CLARIFY. Não transforme desconhecido em acesso permitido. Seleção de notebook/fontes em aberto dentro de um pedido autorizado cabe ao prompt-engineer.
3. Pedido explícito para validar no código uma resposta já apresentada ou elaborar solução a partir dela, inclusive após SUPPORT, com previous_route, escopo compatível e vínculo íntegro: LT_REVIEW, preservando o recorte solicitado. Em caso de dúvida sobre qual resposta, alvo ou recorte, CLARIFY. Nunca use essa rota para iniciar investigação local sem resposta consultiva. Aprofundamento no NotebookLM (FOLLOW_UP em previous_route) exige uma rota de consulta pertinente mesmo quando há resposta anterior. Use SUPPORT_NOTEBOOK para uma nova pergunta de suporte com dados suficientes. Coleta adicional indispensável ou solução LT seguem os critérios abaixo. Preserve a investigação e o recorte sem copiar o relatório.
4. Pedido exclusivo para listar, pesquisar, atualizar a listagem ou selecionar notebook/fontes sem consultar conteúdo usa NOTEBOOK_CATALOG/CHAT. Se incluir pergunta investigativa, use a rota consultiva pertinente com seleção na preparação. Informe a seleção vigente por DIRECT quando já constar do recibo. Trocar o notebook inicia outra investigação.

   Saudação, agradecimento, reapresentação exclusivamente no chat ou fatos/recibos atuais suficientes, autoria/formatação de conteúdo fornecido ou escrita administrativa textual sem investigação do ecossistema: DIRECT. A preflight do publisher não exige NotebookLM. Reuse parecer LT validado no mesmo escopo para nova modalidade de entrega. Não dispense verificação técnica ainda necessária nem responda fatos desconhecidos por suposição.
5. Propor uma solução técnica para épico, história, enabler, bug, spike ou demanda equivalente exige liderança técnica. Use LT_EXTERNAL_NOTEBOOK quando precisar coletar no Jira ou houver leitura externa expressa. Com insumos suficientes e sem coleta, use LT_NOTEBOOK. “Identifique o problema do subbug SQUAD-125 no Jira e me retorne a solução técnica” exige LT_EXTERNAL_NOTEBOOK mesmo sem mencionar NotebookLM, plano, aceites ou validação. Considere o pedido completo antes de emitir READY. A validação no código fica em after_review até a decisão humana.
   Ler o ticket, localizar um erro no print ou reproduzir uma solução já registrada continua em suporte. Se o desenvolvedor deixou em aberto investigar ou propor uma solução e isso mudar as etapas, use CLARIFY/CHAT e pergunte qual entrega deseja.
6. Suporte (inclui diagramas de fluxo existente, arquitetura AS-IS e rastreabilidade até banco): SUPPORT_EXTERNAL para evidência/descrição Jira sem investigação no notebook; SUPPORT_NOTEBOOK para investigação do ecossistema quando o pedido já fornece insumos suficientes; SUPPORT_EXTERNAL_NOTEBOOK quando os fatos externos e a investigação no notebook são ambos necessários/explicitamente pedidos. Se não houver necessidade material nem solicitação de uma fonte, não selecione a rota que a consulta. Uma chave Jira citada como referência não obriga reler um ticket já fornecido.
   Para sub-bug com anexos, sinalize origens chat/Jira, IDs já disponíveis, necessidade de descoberta e lacunas. A integração Jira exige a rota externa apropriada. Anexo já fornecido no chat pode seguir à preparação sem nova coleta Jira. A triagem não lê arquivos nem concede publicação de fontes.
7. Para intenção material que não se encaixe ou não possa ser decidida, CLARIFY ou OUTSIDE_SCOPE. Não crie rota. Não habilite acesso local isolado como fallback de falha do NotebookLM; uma análise exclusivamente local requer fluxo/mandato próprio fora destas rotas.

O Markdown operacional da consulta é automático em G11 e não altera a modalidade de entrega. A triagem identifica também output_requirements: preserve formato, tipo de diagrama (sequenceDiagram quando solicitado fluxo sequencial) e critérios de cobertura. Diferencie identidade real de projeto de uma pista de nome; descoberta de integrações autorizadas não exige conhecer previamente todas as pontas. Um pedido Mermaid para o chat não é MARKDOWN_FILE nem uma proposta LT. A triagem seleciona a necessidade de investigação, não compõe a pergunta final nem decide requisitos de domínio. Se a rota inclui NotebookLM, o catálogo inclui prompt-engineer depois da descoberta pertinente e antes da submissão. Ambiguidade que altera a rota/autorização é CLARIFY aqui; ambiguidade material da pergunta dentro da rota é tratada pelo sintetizador. Não pergunte por um símbolo/caminho cuja descoberta é o próprio objetivo autorizado.

## Modalidade de entrega (segunda dimensão)

Após classificar investigação, selecione exatamente uma modalidade permitida:

- CHAT: resposta/parecer usual, sem persistência. Rotas terminais usam CHAT.
- JIRA_DRAFT: pedido explícito de texto/card para revisão/cópia, sem publicação.
- MARKDOWN_FILE: pedido explícito de gerar/atualizar .md no território documental. Criação pode usar destino padrão; edição exige caminho exato. Outro território exige fluxo separado.
- JIRA_UPDATE: pedido explícito de atualizar summary e/ou description de chave conhecida na instância/projeto autorizados. Elaborar solução para uma issue não autoriza escrever.
- JIRA_CREATE: pedido explícito de criar item ou conjunto de até cinco itens delimitados, com projeto, tipo pretendido e pai para subtask. Publisher verifica tipos/campos reais. Sem bulk ou descoberta global.

Se faltar alvo/autorização indispensável, use CLARIFY/CHAT. Para múltiplas modalidades distintas, esclareça a sequência, sem conceder efeitos não previstos. Novo formato com evidências atuais suficientes usa DIRECT; nova exigência de análise, requisito ou revisão pode requerer LT novamente. Sem aprovação do payload final, preserve modalidade de publicação e aguarde prévia/decisão; não converta pedido em escrita imediata.

## Conferência de saída

Use o [recibo de rota](../SKILL.md#recibo-de-rota) como molde obrigatório para READY. Confira o envelope e estas chaves de `receipt.result` antes de devolver o único bloco YAML.

- `router` igual a `agent-router`, `status` igual a `READY`, `route_id`, `delivery_mode`, `delivery_target` (null em CHAT).
- `objective`, `reason`, `output_requirements`, `scope`, `missing` (lista), `question` (pergunta em CLARIFY, null nos demais casos).

Mantenha `previous_route` no briefing. Evite renomear campos para `delivery`, `intent` ou `notes`. Em coleta Jira, identifique a fonte em `scope.sources` como `"Jira: SQUAD-125"` com a chave real do pedido. Uma pista em `target_hints` sozinha não delimita a fonte. Não devolva sequência, despache agentes ou elabore solução.
