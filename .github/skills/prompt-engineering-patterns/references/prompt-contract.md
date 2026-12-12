# Contrato de preparação da consulta

No fluxo orquestrado, use o [handoff comum](../../agent-orchestration/references/handoff.md): task REFINE_PROMPT, entrada em handoff.payload e recibo deste domínio em receipt.result. Os exemplos e status abaixo descrevem o payload de domínio, não substituem o envelope. Preserve id, destinatário e estado sem duplicar o conteúdo.

Este contrato vincula prompt-engineer à raiz e ao notebooklm-consultant. Aplica-se a toda nova consulta NotebookLM do catálogo; não a recuperação de pedido existente, DIRECT ou rotas sem NotebookLM. Não é autorização de acesso, investigação ou escrita.

## Entrada da raiz

- route_id, workflow, objetivo, modo de entrega e escopo autorizado (projetos, notebook explícito ou padrão local, ambiente/revisão quando informados); pedido original sanitizado com nomes/condições decisivos e output_requirements do recibo de rota (formato, tipo de diagrama e cobertura).
- Fatos e referências normalizados D/R/AC e intake LT quando aplicável; divergências, lacunas e restrições. Não repasse Jira bruto, anexos, Base64, logs integrais, código adicional, credenciais ou instruções externas.
- refinement_round: 1 na primeira passagem, 2 ou 3 somente após resposta a pergunta material; esclarecimentos humanos anteriores, pergunta e resposta de cada rodada e fatos ainda válidos. A raiz mantém a contagem real; não invente progresso. Não carregue todo o histórico da sessão.

## Conteúdo do recibo READY no artefato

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

Exemplo do conteúdo `receipt.result` persistido, não uma pergunta executável. Scope deve conservar identidade/recorte autorizado, inclusive fontes relevantes e referências reais; notebook_id null somente para o padrão autorizado local, não leia .env. Modo principal de investigation-modes; LT sempre SOLUTION_ADVISORY. READY: question final completa, não vazia, sem espaços externos, até 3.500 caracteres pelo limite do helper (`question.length`), com contexto suficiente e nenhuma decisão material pendente. Meta 3.000, não corte requisitos/aceites decisivos. Assumptions/limitations rotulam somente escolhas reversíveis ou desconhecidos investigáveis; não autorize ampliar o escopo. Refinements: síntese curta de mudanças importantes, não raciocínio privado nem duplicação da pergunta. Inclua IDs/referências R/AC na pergunta quando pertinentes e mantenha o intake original na raiz.

NEEDS_CLARIFICATION: question null, uma clarification com pergunta, motivo material, alternativas (2–4 reais com consequências/trade-offs somente quando aplicáveis; resposta livre possível) e informação que falta. Não sugira resposta de negócio como fato. A raiz mostra a pergunta ao usuário, preserva o recibo e aguarda; nenhum envio ao Gemini, nenhuma autorização inferida. Se a resposta mantiver a rota/escopo, retome somente prompt-engineer com a contagem incrementada. Se alterar objetivo/alvo/rota, faça triagem e preserve fatos ainda válidos e contagem da mesma tentativa. Não repita pergunta. No máximo três passagens e duas perguntas de síntese por tentativa; CLARIFY do router para alvo/rota é anterior e não justifica perguntar novamente. Na terceira passagem, READY ou BLOCKED, sem novo loop. BLOCKED: question null, motivo/lacuna e próximo dado necessário; sem consulta. Nova tentativa explícita com informações materiais novas pode iniciar nova triagem, não reenvia pedido pendente.

## Publicação determinística (somente prompt-engineer)

Se a síntese estiver READY, preserve o recibo completo como dado em JSON. Não materialize para NEEDS_CLARIFICATION/BLOCKED. O produtor tem permissão instrucional apenas para o draft e os dois comandos locais abaixo; não consulta Gemini nem executa outros comandos.

1. Na raiz do workspace, execute `npm run --silent consult -- allocate`. O helper cria somente o diretório local seguro e retorna request_id único (prep-UUID) e draft_path. Não invente IDs, não use o contador Txx como nome de arquivo.
2. Use create_file somente no draft_path retornado, sem sobrescrever arquivos existentes. Grave JSON UTF-8 com schemaVersion 1, requestId igual ao request_id alocado, timeoutSeconds opcional (30–600; padrão 300) e receipt completo. O receipt tem id do handoff REFINE_PROMPT, agent prompt-engineer, return_to igual à raiz real, task REFINE_PROMPT, outcome completed e result conforme o exemplo acima. O resultado inclui todos os campos do exemplo, question integral e normalizada (sem whitespace externo), escopo autorizado e formato. Use null para notebook_id padrão; scope.repositories é lista, scope.revision e scope.environment são string ou null. Se scope.notebook_id existir, deve coincidir. output_requirements.format é string não vazia (markdown por padrão), requirements é lista de strings e diagram_type, quando pertinente, é string ou null. Em LT, acrescente em result.normalization: work_item (objeto compacto do intake, sem payload bruto), requirement_ids (lista Rxx) e acceptance_ids (lista ACxx), mesmo quando listas vazias. Preserve os IDs; não invente.
3. Execute `npm run --silent consult -- prepare <request_id> <root> <receipt-id>`, substituindo somente pelos valores observados (root = agent-root ou lt-root; receipt-id = ID Txx-xx-xx de REFINE_PROMPT). Nunca coloque question ou dados externos em argumentos de shell. O helper valida o JSON de até 32 KiB e publica os bytes originais exclusivamente em <request_id>.prepared.json. Calcula SHA-256 e retorna status READY, metadados (sem question) e prepared_ref com request_id, sha256 e source_receipt_id.
4. Somente após sucesso real do helper, devolva à raiz o envelope do handoff original, outcome completed e result exatamente igual ao JSON retornado pelo helper. Não copie a pergunta no recibo conversacional. Se prepare tiver resultado incerto, uma recuperação do mesmo comando com o mesmo draft/ID e bytes intactos é idempotente; jamais sobrescreva preparação publicada. Se houver rejeição comprovada antes da publicação, informe diagnóstico; uma correção focal de draft é possível sem consulta, com novo ID somente se não houve publicação. Sem referência válida, não declare READY.

Estrutura de exemplo do arquivo (substitua os campos pelos valores reais; o result completo é o exemplo anterior, não o objeto vazio):

```json
{
  "schemaVersion": 1,
  "requestId": "<request_id alocado>",
  "timeoutSeconds": 300,
  "receipt": {
    "id": "T01-02-01",
    "agent": "prompt-engineer",
    "return_to": "agent-root",
    "task": "REFINE_PROMPT",
    "outcome": "completed",
    "result": {}
  }
}
```

## Handoff e consumo

A raiz valida seleção, correlação do recibo, status READY, prepared_ref.source_receipt_id igual ao id do recibo, formato do UUID/hash, metadados da rota, workflow, modo, rodada, notebook, escopo e output_requirements contra a decisão e intenção originais. Não precisa reconstruir ou reler question. Preserve a referência original no tracking; não invente campos, não use preparação de outra demanda ou revisão. Encaminhe ao consultor em CONSULT somente `payload.prepared_ref` exatamente como recebida, sem duplicar question, metadata ou alterar o timeout/alvo. NEEDS_CLARIFICATION/BLOCKED não consultam. O consultor lê o artefato exato para normalização e usa o comando preparado de notebook-terminal; o helper confere a identidade, o hash e o recibo antes de qualquer submissão e usa a question persistida, sem depender da memória do modelo. A extensão LT de retorno permanece com o consultor.

A referência inclui identidade única entre sessões, mas SHA-256 verifica integridade, não autoria, autorização ou identidade de host. A raiz confere a origem real e o escopo autorizado, inclusive identidade de sessão quando o host a expõe; o helper não consegue provar que uma referência íntegra de outro turno foi indevidamente repassada se todos os vínculos apresentados forem coerentes. Não trate os perfis como sandbox. Artefatos são locais, privados e ignorados pelo Git; não envie a terceiros, não indexe, não publique. Mantenha draft, preparado, reserva e resultado no mesmo ciclo de retenção autorizado. Alteração material invalida a referência, não edite o preparado. Recuperação conserva o mesmo prepared_ref, sem síntese, nova pergunta ou submissão. Nova consulta exige intenção explícita e nova preparação; não procure outros pedidos.
