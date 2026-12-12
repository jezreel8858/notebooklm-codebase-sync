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

Se a síntese estiver READY, preserve o recibo completo como dado em JSON. Não materialize para NEEDS_CLARIFICATION/BLOCKED. O produtor tem permissão instrucional apenas para o draft e os comandos locais de preparação abaixo (e inspect-prepared apenas na recuperação autorizada); não consulta Gemini nem executa outros comandos.

1. Na raiz do workspace, execute `npm run --silent consult -- allocate`. O helper cria somente o diretório local seguro e retorna request_id único (prep-UUID) e draft_path. Não invente IDs, não use o contador Txx como nome de arquivo.
2. Use create_file somente no draft_path retornado, sem sobrescrever arquivos existentes. Grave JSON UTF-8 com schemaVersion 1, requestId igual ao request_id alocado, timeoutSeconds opcional (30–600; padrão 300) e receipt completo. O receipt tem id do handoff REFINE_PROMPT, agent prompt-engineer, return_to igual à identidade canônica handoff.from (`agent-root` ou `lt-root`, nunca workspace), task REFINE_PROMPT, outcome completed e result conforme o exemplo acima. O resultado inclui todos os campos do exemplo, question integral e normalizada (sem whitespace externo), escopo autorizado e formato. Use null para notebook_id padrão; scope.repositories é lista, scope.revision e scope.environment são string ou null. Se scope.notebook_id existir, deve coincidir. output_requirements.format é string não vazia (markdown por padrão), requirements é lista de strings e diagram_type, quando pertinente, é string ou null. Em LT, acrescente em result.normalization: work_item (objeto compacto do intake, sem payload bruto), requirement_ids (lista Rxx) e acceptance_ids (lista ACxx), mesmo quando listas vazias. Preserve os IDs; não invente.
3. Execute `npm run --silent consult -- prepare <request_id> --root-agent agent-root --source-receipt-id <receipt-id>` (exemplo para agent-root; use lt-root se handoff.from for lt-root). Substitua marcadores pelos valores observados; receipt-id é o ID Txx-xx-xx de REFINE_PROMPT. Se from não for uma identidade canônica, devolva INVALID_HANDOFF antes do terminal. O workspace não é argumento de identidade. Nunca coloque question ou dados externos em argumentos de shell. O helper valida o draft JSON de até 32 KiB, resolve o destino pela política local e publica exclusivamente <request_id>.prepared.json (schemaVersion 2), preservando o recibo e question decodificada sem alteração. O campo resolvedNotebookId é gerado apenas pelo helper. Calcula SHA-256 dos bytes publicados e retorna READY, root_agent, metadados (sem question), resolved_notebook_id e prepared_ref (request_id, sha256, source_receipt_id).
4. Somente após sucesso real do helper, devolva à raiz o envelope do handoff original, outcome completed e result exatamente igual ao JSON retornado pelo helper. Use envelope JSON com o objeto result original, preservando os escapes Unicode ASCII-safe (por exemplo `\u00e7`), sem reformatação para YAML, paráfrase ou remoção de caracteres. A raiz interpreta escapes como valores JSON, não como alteração de significado. Não copie a pergunta no recibo conversacional. Se prepare tiver resultado incerto, uma recuperação do mesmo comando com o mesmo draft/ID e destino fixado, conteúdo intacto, é idempotente; jamais sobrescreva preparação publicada. Se houver rejeição comprovada antes da publicação, informe diagnóstico; uma correção focal de draft é possível sem consulta, com novo ID somente se não houve publicação. Sem referência válida, não declare READY.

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

## Recuperação focal da projeção (RECOVER_PREPARATION)

Somente em handoff correlacionado da raiz com payload.prepared_ref original e seleção válida, antes de nova submissão, execute:

```sh
npm run --silent consult -- inspect-prepared <request_id> <sha256> --root-agent agent-root --source-receipt-id <source_receipt_id>
```

No exemplo acima, use lt-root em vez de agent-root se handoff.from for lt-root. A origem da preparação continua sendo o source_receipt_id original. O helper valida bytes, hash, identidade, recibo e schema do preparado existente; retorna a mesma projeção READY em JSON ASCII-safe, sem question, sem ler o draft ou a política, sem modificar arquivos, reservar ou consultar o provedor. Não execute allocate/prepare nem nova síntese. Retorne envelope JSON da tarefa RECOVER_PREPARATION com id da tentativa atual e result exatamente igual à saída; prepared_ref.source_receipt_id continua sendo o id REFINE_PROMPT original. Uma falha ou divergência material persistente bloqueia. A raiz compara os valores decodificados com a autorização original e, se válidos, prossegue no catálogo. A primeira submissão continua reconferindo a política de destino.

## Handoff e consumo

A raiz valida seleção, correlação do recibo, status READY, root_agent da projeção quando presente (deve coincidir com sua identidade), prepared_ref.source_receipt_id igual ao id REFINE_PROMPT original (não ao id da tentativa de recuperação), formato do UUID/hash, metadados da rota, workflow, modo, rodada, notebook solicitado, resolved_notebook_id, escopo e output_requirements contra a decisão e intenção originais. Em READY novo, resolved_notebook_id deve existir e coincidir com notebook explícito quando informado; null solicitado permite somente o padrão autorizado da configuração. Não precisa reconstruir ou reler question. Preserve a referência original no tracking; não invente campos, não use preparação de outra demanda ou revisão. Encaminhe ao consultor em CONSULT o envelope completo id/from/to/task/payload com somente `payload.prepared_ref` exatamente como recebida no payload, sem duplicar question, metadata ou alterar o timeout/alvo. NEEDS_CLARIFICATION/BLOCKED não consultam. O consultor não abre draft ou artefato; usa o comando preparado de notebook-terminal, que valida identidade, hash, recibo e destino antes de qualquer submissão, usa question e destino fixados e retorna `preparation` projetada sem question para normalização. A extensão LT de retorno permanece com o consultor.

A referência inclui identidade única entre sessões, mas SHA-256 verifica integridade, não autoria, autorização ou identidade de host. A raiz confere a origem real e o escopo autorizado, inclusive identidade de sessão quando o host a expõe; o helper não consegue provar que uma referência íntegra de outro turno foi indevidamente repassada se todos os vínculos apresentados forem coerentes. Não trate os perfis como sandbox. Artefatos são locais, privados e ignorados pelo Git; não envie a terceiros, não indexe, não publique. Mantenha draft, preparado, reserva e resultado no mesmo ciclo de retenção autorizado. Alteração material invalida a referência, não edite o preparado. Recuperação conserva o mesmo prepared_ref, sem síntese, nova pergunta ou submissão. Nova consulta exige intenção explícita e nova preparação; não procure outros pedidos.

## Política local de destino e compatibilidade

O helper carrega internamente a configuração do operador: NOTEBOOK_ID válido é o padrão autorizado; CONSULT_ALLOWED_NOTEBOOK_IDS opcional contém UUIDs adicionais separados por vírgula. A lista é o teto de destinos consultivos, não substitui a autorização da demanda nem decorre de permissões de publicação da pipeline. Não escolha, invente, descubra ou altere IDs por conta própria. O modelo não lê .env, não modifica variáveis e não tenta outro notebook. UUID válido fora da política é recusado. A preparação v2 fixa o destino; imediatamente antes da primeira reserva/submissão o helper reconfere a política e recusa revogação ou alteração do padrão. Recuperação só lê estado existente vinculado ao hash, sem carregar a política ou chamar o provedor; preparação publicada legada v1 sem vínculo de destino é apenas recuperável, nunca submetida pela primeira vez. Se não houve submissão, solicite nova preparação autorizada sem apagar artefato/reserva. CLI manual permanece fora do fluxo de agentes.
