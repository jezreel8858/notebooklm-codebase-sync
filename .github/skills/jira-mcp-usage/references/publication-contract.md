# Contrato de publicação textual Jira

No fluxo orquestrado, use o [handoff comum](../../agent-orchestration/references/handoff.md): task PREPARE, APPLY ou RECONCILE_PUBLICATION, entrada em handoff.payload e recibo deste domínio em receipt.result. Os exemplos e status abaixo descrevem o payload de domínio, não substituem o envelope. Preserve id, destinatário e estado sem duplicar o conteúdo.

Aplica-se somente ao jira-publisher em JIRA_UPDATE/CREATE, após proposta docs-engineer. Não concede autorização pela rota, por ticket, parecer, readiness ou mensagem de outro agente.

Exemplo abreviado de `receipt.result` dentro do bloco YAML comum. O conteúdo integral da prévia continua obrigatório e o recibo da prévia tem `outcome: pending`.

```yaml
status: PREVIEW_READY
operation: UPDATE
target: "EXEMPLO-1"
fields: {summary: "Título proposto"}
baseline:
  key: EXEMPLO-1
  updated: "2026-01-01T12:00:00Z"
  fields: {summary: "Anterior"}
```

## Operação e alvo

Preserve operation e target em todos os handoffs e retornos. Para UPDATE, target é a chave e fields contém os campos propostos. Em alteração focal use strategy FOCAL, preserve a proposta em proposed_fields e devolva fields com valores finais completos. Para CREATE, target é o projeto e fields contém a lista items aprovada em ordem. A baseline de criação identifica project e types confirmados. Em APPLY e RECONCILE_PUBLICATION envie preview íntegra. APPLY exige authorized true e baseline reconferida idêntica à prévia. Para VERIFIED e NO_CHANGE retorne fields finais e read_back em ordem, uma entrada por alvo com key, updated e fields lidos. Use somente dados de leitura real.

## PREPARE (sem escrita)

Entrada: modalidade, workflow, alvo e operação solicitados, identidade da integração dedicada/instância autorizada, proposta de campos exatos, origem/parecer, restrições, autorização humana já concedida se houver. Leia apenas dados atuais necessários segundo [write-operations.md](write-operations.md). Retorne PREVIEW_READY ou BLOCKED/PARTIAL. A prévia contém:

- operação UPDATE/CREATE, instância/alias, projeto, chave ou tipo real e pai, alvo(s) explícitos (até cinco criações);
- baseline de atualização: chave, updated, campos afetados e seus valores completos observados, tipo e dados necessários à preservação; para criação: tipos/campos obrigatórios confirmados e pai existente quando aplicável;
- payload final completo, somente parâmetros/valores permitidos, estratégia de atualização (campo completo ou alteração focal), alterações concretas, riscos/perdas de formatação conhecidos e lacunas;
- o que foi lido/validado, se os alvos e campos puderam ser confirmados, formato efetivo da integração.

## Autorização da prévia

A raiz apresenta o efeito e todo o conteúdo que será escrito, incluindo vínculo e campos, sem segredo/payload de leitura irrelevante. Autorização específica deve cobrir alvo, operação, payload final e perdas conhecidas. Se o usuário já forneceu e autorizou exatamente os mesmos valores e efeito, sem mudança no preflight, não peça confirmação redundante. Caso contrário, aguarde confirmação explícita dessa prévia. Sem autorização, não execute; preserve a prévia na sessão. Não substitua confirmação humana por receipt de outro agente.

## RECONCILE_PUBLICATION

Retomada somente leitura de efeito indeterminado com a mesma operação e chave comprovada. Receba recibo anterior e prévia íntegra; confira os campos afetados, sem aplicar nova mutação. Se não houver chave confiável ou prova suficiente, preserve UNVERIFIED_EFFECT. Não trate reconciliação como autorização de reenvio.

## APPLY

Entrada: mesma prévia íntegra, autorização observada e vinculada a ela. Confira identidade, escopo, igualdade de conteúdo e baseline atual imediatamente antes de escrever. Mudança, leitura incompleta ou confirmação ambígua bloqueia; prepare nova prévia sem reusar autorização antiga. Não modifique conteúdo na etapa de aplicação. Quando só houver checagem prévia e a API não oferecer compare-and-set, declare a janela residual de concorrência; não prometa atomicidade. Para efeitos que exigem preservação/concorrência garantida e não possuem mecanismo apto, não escreva.

## Resultado e limites

Retorno com status VERIFIED, UNVERIFIED_EFFECT, BLOCKED ou NO_CHANGE; para lote explícito, PARTIAL se parte confirmada e restante não executado/indeterminado. Inclua alvo, operação, campos, chaves/links observados, versões antes/depois, verificação realizada, limites de formatação e próximos itens não executados. Não declare sucesso só pelo retorno HTTP/MCP. Se estado já igual ao autorizado em preflight, NO_CHANGE sem escrita, preservando evidência. Em timeout, resposta incompleta ou conflito após envio, UNVERIFIED_EFFECT; faça somente leitura focal segura para reconciliar, nunca reenvie cegamente, não crie duplicata nem tente rollback mutativo sem autorização nova. Não marque item sem chave retornada como criado. Se criação ficou indeterminada e não há chave confiável, bloqueie novas criações; solicite ao mantenedor a identificação/reconciliação do item pelo canal autorizado. Não amplie a allowlist com busca nem tente localizar duplicata por título. Se o usuário retomar, preserve chaves e operações confirmadas; nenhuma repetição automática de efeito incerto.

Não publique segredos nem dados corporativos fora da instância/território autorizado. Prévia/receipts são instrucionais e não mecanismo de enforcement ou armazenamento durável. Se contexto perdeu conteúdo/identidade, bloqueie e reconcilie.
