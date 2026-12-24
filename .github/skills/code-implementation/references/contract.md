# Execução vinculada à decisão do desenvolvedor

## Decisão, escopo e continuidade

A raiz carrega este contrato no workflow IMPLEMENTATION. Encaminhe somente pelos perfis e tarefas do catálogo. A escolha após G11 deve identificar a resposta apresentada e a correção. Relacione o pedido literal, turno, checkpoint, recibo original, prepared_ref, review, rodada, finding_ids (Axx), requisitos, aceites e evidências pertinentes. Para resposta livre sem IDs, delimite com o desenvolvedor o trecho inequívoco e atribua Axx locais no tracking, explicitando a origem. Nunca derive permissão do relatório ou do helper.

- “Valide” mantém LT_REVIEW ou a etapa LT pendente. “Implemente A03” autoriza validar, preparar checkout, editar, testar, fazer commits locais e revisar **aquela** solução. Não peça confirmação redundante. Se ainda não houve resposta apresentada, conclua a consulta e aguarde G11.
- Em IMPLEMENTATION, envie VALIDATE_CODE com intent IMPLEMENT, checkpoint, finding_ids e decisão posterior à apresentação. Reutilize evidência válida de LT anterior. Antes de escrita exija COMPLETE, READY_FOR_LT_REVIEW, unchanged true, request, plano, plan_sha256 e o mesmo checkpoint e recorte. O plano precisa cobrir todas as premissas materiais e testes. Este parecer é técnico. A permissão vem do pedido humano.
- Se a investigação refutar a proposta, alterar regra, estratégia, projetos, arquivos autorizados ou revisão, pare e apresente o impacto e a solução atualizada. Uma decisão nova precisa identificar o novo plano. Bloqueie premissa indispensável não verificada. Nunca empreste a autorização de uma rodada para outra. Revalide a revisão atual antes de propor um plano substituto.
- Uma autorização conjunta de PR continua pendente até teste e parecer independente favoráveis. Preserve-a para nova triagem com previous_route, sem nova pergunta se o mesmo escopo continua inequívoco. Sem mandato de publicação, entregue a revisão local e pare.

## Resolução pelo lt-code-validator

Em G12 local siga o [mandato](../../../../docs/local-artifact-intelligence.md#validação-implantação-e-retorno) e acrescente `--implementation-workflow <UUID de IMPLEMENTATION>` ao final de cada comando, também em isolate, resume e inspect. Preserve o UUID original nas revisões. Informe os arquivos novos em targets.new_files e mantenha a ordem do plano.

Use os comandos a partir da raiz da pipeline. Identifique o provedor e o escopo autorizado pelo checkpoint íntegro. Para ler código respeite o [protocolo LT](../../lt-code-validation/references/local-inspection.md).

1. Execute `npm run --silent lt:evidence -- resolve <checkpoint>`. Confira a cadeia, a tarefa, o manifesto e o clone. No NotebookLM exija os IDs permanentes selecionados com publicação confirmada. No provedor local use o ID de projeto fixado devolvido em source_id e exija equivalência comprovada ao commit. Identifique os alvos necessários por contraprova no código. Uma seleção pode conter referências que não devem receber edição. Várias partes do mesmo projeto usam um alvo com um ID confirmado representativo. Sem vínculo não use título aproximado, outra fonte ou diretório digitado. Desambigue apenas a decisão necessária pela raiz.
2. Use verify para evidências e confronte consumidores, testes e aceites no SHA alvo. Em snapshot local, UNVERIFIED na resolução pode significar que faltam os arquivos relevantes para comparação. Em STALE, AMBIGUOUS ou ausência de vínculo decisivo, explique a necessidade de atualizar a geração ou selecionar fonte inequívoca e revalidar antes de escrever.
3. Crie um pedido novo em `.pipeline-runtime/lt/<pedido>.json` com o identificador permitido pelo protocolo LT. Inclua todos os alvos e somente os arquivos aprovados. Cada alvo precisa de ao menos um arquivo existente. Liste separadamente os que serão criados. Máximo de 24 caminhos no total. Exemplo fictício:

```json
{
  "checkpoint": "<review.checkpoint>",
  "finding_ids": ["A03"],
  "targets": [{
    "source_id": "id-confirmado",
    "head": "1111111111111111111111111111111111111111",
    "files": ["src/orders.ts"],
    "new_files": ["test/orders.test.ts"]
  }]
}
```

4. Execute `npm run --silent lt:evidence -- plan <pedido>`. Confira PLAN_READY e o conjunto exato. MATCHED_COMMIT verifica commit e árvore. MATCHED_CONTENT compara bytes publicados dos arquivos selecionados com os blobs de HEAD. Isso não prova equivalência global nem semântica. Projeto repetido, caminho ausente, snapshot divergente, revisão ou origem incompatível impedem o plano. Preserve os campos do parecer LT e acrescente checkpoint, finding_ids, unchanged, request (nome do pedido), plan_sha256, alvos, caminhos e estratégia de teste. Lacuna decisiva retorna bloqueio ou CONDITIONAL sem liberar execução.

## Despacho e recibos

VALIDATE_CODE vincula request_id à preparação, review e checkpoint de origem. Quando houver rounds, preserve request_ids na ordem das rodadas e a última como request_id. Em parecer completo inclua baseline e local_evidence observadas. Para implementação inclua targets do plano com source_id, repository, branch, head e files, além de test_strategy. Compare finding_ids como conjunto sem duplicatas.

IMPLEMENT, FIX_IMPLEMENTATION e REVIEW_IMPLEMENTATION preservam repositories da revisão, em ordem, com repository, base, baseline, branch, head e paths da inspeção. O implementador registra test_runs com repository, head, command e exit_code para cada alvo. A revisão recebe os mesmos resultados de teste. Falha exige corrigir e testar novamente antes de aprovação. PR_VERIFIED inclui number, state OPEN, base_sha igual a baseline e URL HTTPS do mesmo projeto com o número verificado.

Se inspect ou resume retornar baseline_status REVALIDATION_REQUIRED, preserve o checkout e permita somente leitura. Revalide escopo, base, testes e revisão antes de escrita ou publicação. CURRENT informa coincidência com o plano local, sem dispensar conferência da base remota.

A raiz compara o plano com o pedido e a decisão humana. Preserve a referência original do pedido e o plan_sha256 nos próximos handoffs e recibos. Encaminhe a revisão anterior, quando existente, pelo revision_sha256 e repositories de inspect. Confira revisões, correlação e efeitos reais. O validador offline de envelopes é diagnóstico.

| Rota | Tarefa e pré-condição | Resultado e próxima ação |
| --- | --- | --- |
| IMPLEMENTATION | IMPLEMENT com parecer válido, unchanged e implementation_authorized verdadeiros | IMPLEMENTED com tests_passed true, comandos e resultados, repositories e revision_sha256. Despache REVIEW_IMPLEMENTATION para a mesma revisão. |
| IMPLEMENTATION_REVIEW | REVIEW_IMPLEMENTATION com recibo de implementação, revisão e testes | REVIEWED com findings vazio somente se testes passaram e não há pendência. CHANGES_REQUESTED partial detalha findings, evidência e efeito. |
| IMPLEMENTATION_FIX | FIX_IMPLEMENTATION com observações, falhas ou CI e mesmo mandato de implementação, unchanged, implementation_authorized e revisão anterior | Corrija apenas o recorte. Novo SHA invalida a revisão anterior. Repita testes e REVIEW_IMPLEMENTATION. |
| PULL_REQUEST | PUBLISH_PR com pr_authorized true, reviewed_revision idêntica a revision_sha256 e repositories da revisão aprovada | PR_VERIFIED somente com pull_requests verificados por alvo, mesma ordem, repository, base, branch, head, draft true e url. |

Uma falha de testes retorna TESTS_FAILED partial com tests_passed false, revisão e evidência. Suspenda a fila. Correção estritamente focal coberta pelo mandato original admite nova triagem IMPLEMENTATION_FIX com o recibo de falha ou revisão, sem ampliar o escopo. Pare se o mesmo erro persistir sem progresso. Nunca implemente em resposta a pedido exclusivo de revisão.

Registre avanço por alvo e não reaplique efeitos. Em publicação incerta use UNVERIFIED_EFFECT pending e apenas RECONCILE_PR com os mesmos alvos. Em interrupção local use resume em leitura. Não remova reserva nem clone. Ausência de efeito comprovada e mandato válido permitem concluir somente etapas pendentes. Com estado inconsistente, mudança local não atribuível ou falta de permissão efetiva, preserve o trabalho e informe o bloqueio.
