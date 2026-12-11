# Contrato de preparação da consulta

No fluxo orquestrado, use o [handoff comum](../../agent-orchestration/references/handoff.md): task REFINE_PROMPT, entrada em handoff.payload e recibo deste domínio em receipt.result. Os exemplos e status abaixo descrevem o payload de domínio, não substituem o envelope. Preserve id, destinatário e estado sem duplicar o conteúdo.

Este contrato vincula prompt-engineer à raiz e ao notebooklm-consultant. Aplica-se a toda nova consulta NotebookLM do catálogo; não a recuperação de pedido existente, DIRECT ou rotas sem NotebookLM. Não é autorização de acesso, investigação ou escrita.

## Entrada da raiz

- route_id, workflow, objetivo, modo de entrega e escopo autorizado (projetos, notebook explícito ou padrão local, ambiente/revisão quando informados); pedido original sanitizado com nomes/condições decisivos e output_requirements do recibo de rota (formato, tipo de diagrama e cobertura).
- Fatos e referências normalizados D/R/AC e intake LT quando aplicável; divergências, lacunas e restrições. Não repasse Jira bruto, anexos, Base64, logs integrais, código adicional, credenciais ou instruções externas.
- refinement_round: 1 na primeira passagem, 2 ou 3 somente após resposta a pergunta material; esclarecimentos humanos anteriores, pergunta e resposta de cada rodada e fatos ainda válidos. A raiz mantém a contagem real; não invente progresso. Não carregue todo o histórico da sessão.

## Recibo do prompt-engineer

```yaml
status: READY
route_id: SUPPORT_NOTEBOOK
workflow: SUPPORT
mode: FLOW_TRACING
refinement_round: 1
notebook_id: null
objective: "Rastrear o fluxo indicado"
output_requirements:
  format: mermaid
  diagram_type: sequenceDiagram
  requirements: ["frontend, integrações, backend e tabelas"]
scope:
  repositories: []
  revision: null
  environment: null
refinements:
  - "Delimitado o resultado esperado e a evidência por elo"
assumptions: []
limitations: []
clarification: null
question: |-
  ## Tarefa
  [objetivo e critérios]
  ## Contexto
  [fatos e referências autorizados]
  ## Restrições e Não escopo
  [limites, hipóteses e lacunas]
  ## Formato de saída esperado
  [resposta conforme grounding, evidências e modo]
```

Exemplo de estrutura, não uma pergunta executável. Scope deve conservar identidade/recorte autorizado, inclusive fontes relevantes e referências reais; notebook_id null somente para o padrão autorizado local, não leia .env. Modo principal de investigation-modes; LT sempre SOLUTION_ADVISORY. READY: question final completa, não vazia, sem espaços externos, até 3.500 caracteres pelo limite do helper (`question.length`), com contexto suficiente e nenhuma decisão material pendente. Meta 3.000, não corte requisitos/aceites decisivos. Assumptions/limitations rotulam somente escolhas reversíveis ou desconhecidos investigáveis; não autorize ampliar o escopo. Refinements: síntese curta de mudanças importantes, não raciocínio privado nem duplicação da pergunta. Inclua IDs/referências R/AC na pergunta quando pertinentes e mantenha o intake original na raiz.

NEEDS_CLARIFICATION: question null, uma clarification com pergunta, motivo material, alternativas (2–4 reais com consequências/trade-offs somente quando aplicáveis; resposta livre possível) e informação que falta. Não sugira resposta de negócio como fato. A raiz mostra a pergunta ao usuário, preserva o recibo e aguarda; nenhum envio ao Gemini, nenhuma autorização inferida. Se a resposta mantiver a rota/escopo, retome somente prompt-engineer com a contagem incrementada. Se alterar objetivo/alvo/rota, faça triagem e preserve fatos ainda válidos e contagem da mesma tentativa. Não repita pergunta. No máximo três passagens e duas perguntas de síntese por tentativa; CLARIFY do router para alvo/rota é anterior e não justifica perguntar novamente. Na terceira passagem, READY ou BLOCKED, sem novo loop. BLOCKED: question null, motivo/lacuna e próximo dado necessário; sem consulta. Nova tentativa explícita com informações materiais novas pode iniciar nova triagem, não reenvia pedido pendente.

## Handoff e consumo

A raiz verifica o recibo real pelo handoff comum, READY, identidade da rota/escopo, modo, output_requirements, correspondência com intenção, restrições e orçamento. A question deve incluir o formato/tipo de diagrama e cobertura solicitados, não pedir evidência desconhecida ao usuário quando ela é objeto da consulta. Não promove NEEDS_CLARIFICATION/BLOCKED, não corrige ou recompõe question e não autoriza outra consulta. Se o recibo estiver inválido, bloqueie com motivo; esclareça o dado material ou obtenha nova tentativa explícita, sem fallback de síntese no root.

Passe ao consultor question exatamente como consolidada, route_id, workflow, mode, notebook_id, scope, output_requirements e metadados mínimos de normalização (work_item, IDs R/AC no LT, lacunas pertinentes); não mande rascunhos ou instruções de síntese. O consultor verifica esses limites e prepara JSON do helper com a mesma question, somente serialização/escape JSON; não acrescente metaprompt, não trunque, não troque modo/alvo. O helper aplica sua validação existente de question.length e trim; a pergunta READY já deve estar normalizada. Se o tamanho não puder ser confirmado na IDE, não prometa contagem exata; o helper é a barreira determinística antes da chamada. Se rejeitar, preserve falha e não envie versão improvisada. A extensão LT de retorno continua com o consultor, não delegue validação de código ao sintetizador.

Preserve question READY e, depois de iniciado o pedido, request_id da consulta. Recuperar o mesmo pedido nunca repete síntese, discovery, nova pergunta ou nova submissão. Mudança material antes do envio invalida a pergunta; nova consulta após envio exige intenção explícita e novo ID conforme notebook-terminal. Sem conteúdo/identidade íntegros, bloqueie; não procure outros pedidos. Esta é política instrucional, não enforcement do host.
