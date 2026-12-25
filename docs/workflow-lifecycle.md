# Ciclo durável do workflow

Este contrato define o caminho com estado no SQLite. O serviço conserva a demanda, a tentativa e os resultados sanitizados; a raiz conduz a conversa e o despacho real. O conteúdo dos especialistas continua consultivo. Use `PFduravel` do próprio perfil para carregar apenas os recortes aplicáveis.

## Identidade e limites

`workflow_id` identifica a demanda e permanece na retomada, inclusive em outro chat. `handoff_id` identifica a tentativa reservada pelo serviço. `request_id` identifica a preparação. Apenas o NotebookLM tem journal de transporte. `start_key` serve somente para repetir a criação com os mesmos argumentos quando a resposta se perder; não é outra identidade do fluxo.

Conserve objetivo, escopo, revisão, escolhas e decisões humanas necessárias. Passe resultados por referência dentro da mesma execução; referências de outra demanda não substituem o vínculo. O banco guarda contexto sanitizado suficiente para a próxima etapa, sem transcrição integral, instruções de terceiros, segredos ou cópias de anexos. Os artefatos e journals existentes preservam suas funções.

O serviço verifica correlação, revisão, ordem e conteúdo declarado. Os campos `agent` e `selected_agent` não autenticam o perfil executado nem uma aprovação humana. A seleção e os controles de acesso efetivos pertencem ao host. Só a evidência do executor pertinente comprova um efeito externo. SQLite não torna atômicos um commit local e uma chamada ao Jira, NotebookLM ou host.

O serviço fixa o provedor consultivo na criação. Mudança de configuração afeta só investigações independentes. Repetir a criação ou retomar uma etapa não permite trocar o provedor. A consulta local exige SQLite e autorização atual para recuperação e inferência. Não use o legado, outro provedor ou uma nova tentativa para contornar uma falha.

O fluxo fixa o hash das regras na criação. Se o checkout mudar com o servidor aberto, o MCP confere a revisão em disco e encaminha a chamada ainda não executada a um processo limpo. Uma demanda nova usa as regras atualizadas. Em fluxo existente, `WORKFLOW_CONTRACT_CHANGED` bloqueia alterações. A raiz confere a compatibilidade com `resume_workflow` conforme a seção de retomada. Reiniciar o servidor apenas atualiza as ferramentas disponíveis.

Em `WORKFLOW_CONTRACT_UNAVAILABLE` ou `WORKFLOW_RELOAD_FAILED`, confira a atualização do checkout confiável e reinicie o MCP. Se a criação ficou sem confirmação, repita `start` com os mesmos `start_key` e `payload`. Para as demais operações, confira o estado salvo antes de agir. Nunca repita um despacho por perda de resposta.

## Execução pela raiz

Siga `next_action`. Apenas DISPATCH com `can_dispatch=true` e nova reserva autoriza despacho. PREPARE permite solicitar a próxima reserva. RECORD pede o registro do resultado salvo. ASK_USER exige esclarecimento ou autorização. PRESENT_REPORT exige apresentação integral e decisão vinculada. RECOVER mantém a tentativa para reconciliação ou recuperação. BLOCKED pede tratamento da pendência. COMPLETE encerra a sequência autorizada. Retomada e replay nunca liberam despacho. Confira a intenção e qualquer efeito antes de prosseguir.

Use este ciclo para uma demanda nova quando as ferramentas duráveis estiverem habilitadas. Um fluxo já iniciado assim exige o mesmo caminho até sua conclusão; erro, indisponibilidade ou perda de contexto não autorizam continuar pelo modo legado.

1. Antes do router, use `prepare_workflow` somente com `operation: start`, `start_key` UUID e `payload` com o pedido original sanitizado em `payload.request`. Omita `task`. Acrescente `parent_workflow_id` apenas em continuidade autorizada. Em `WORKFLOW_INTAKE`, corrija o pedido com a mesma chave.
2. Somente uma resposta com `can_dispatch: true` e `dispatch` permite o despacho correspondente. Use o perfil observado em `dispatch.agent`, a tarefa em `dispatch.task` e o `context_ref` devolvido, sem remontar o handoff. `REPLAYED`, `resume_workflow` e a repetição de um resultado não liberam novo despacho.
3. Em `RESULT_READY`, registre antes de `next`. Use `record_workflow` só com `workflow_id`, `revision`, `selected_agent` observado no host e `result_ref` original de `submit_workflow_result`. Não misture com `handoff`, `message` ou `summary_redundant` do retorno inline. Em tentativa ativa, consulte `resume_workflow` pelo mesmo UUID. Nunca reconstrua o prefixo aceito. `stage_id` cabe só em `validate_handoff`, nunca em `evaluate_transition`.
4. Preserve a revisão e a próxima ação devolvidas. Para a etapa seguinte, chame `prepare_workflow` com `operation: next`, `workflow_id` e `revision`. Acrescente apenas os dados de domínio novos em `payload` e os `input_refs` necessários. O contrato seleciona os resultados aceitos pertinentes e a última tentativa da própria etapa quando precisa recuperar. IDs adicionais não ampliam esse conjunto. `task` só pode indicar uma variante válida da etapa, como a recuperação prevista.
5. Em `AWAITING_USER_DECISION`, apresente o relatório integral conforme G11 e encerre o turno. No provedor local siga PFlocal com `presentation` e `markdown` de `recover_local_report`. Só após decisão humana vinculada, registre `review.checkpoint` exato em `checkpoint`, `review_decision`, UUID e revisão atual. Nunca use o ID da tentativa como checkpoint.

Se a triagem aceita indicar `source-discovery` com chamado principal definido e não houver dados novos, envie apenas `{"operation":"next","workflow_id":"<id recebido>","revision":2}`, usando a revisão recebida. O serviço monta o handoff de `DISCOVER` com objetivo, fontes e inventário de anexos. O exemplo de briefing do especialista descreve o handoff resultante.

Se o registro de `DISCOVER` devolver `CHECK_GAPS`, confira as lacunas em `read_workflow_context`. Somente se todas forem comprovadamente não materiais, envie `record_workflow` com `{"workflow_id":"<id recebido>","revision":4,"gaps_resolved":true}` usando a revisão atual. O serviço vincula a avaliação ao retorno já registrado, preserva as limitações e devolve `COMPLETE`. Continue com `next` na nova revisão. Não repita a descoberta nem use essa avaliação para dispensar evidência obrigatória.

Na primeira reserva de `REFINE_PROMPT`, use `next` sem payload se não houver dados novos. O serviço inclui a rodada inicial e preserva a descoberta aceita em `inputs`, inclusive em retomadas. Se todos os anexos foram omitidos, siga [a política de evidências](../.github/skills/evidence-preparation/SKILL.md). `gaps_resolved` não substitui o aceite humano da omissão nem autoriza envio.

Em bloqueio, use `history.attention.diagnostic_ref` com `read_workflow_context` para conferir `context.result.diagnostic`. Informe a pendência e preserve o vínculo. Não proponha uma solução técnica no lugar da consulta.

Em `WORKFLOW_SCOPE`, confira `field` e a triagem salva. Se apenas repetiu dados do briefing, remova a repetição e tente uma vez na mesma revisão. Pare se houver mudança de escopo ou dúvida sobre a autorização. A rejeição não reserva despacho.

Exemplo abreviado de criação com UUID ilustrativo de uso único

```json
{
  "operation": "start",
  "start_key": "00000000-0000-4000-8000-000000000001",
  "payload": { "request": "Investigue o chamado informado com as fontes autorizadas." }
}
```

Mantenha no contexto da raiz o pedido e as restrições relevantes, `workflow_id`, revisão, tentativa atual, resumo, pendência e decisão humana. Não reconstrua `accepted_stages`, IDs de tentativa ou a fila do catálogo para gravar o fluxo. Use `read_workflow_context` com o ID exato e `agent: agent-root` somente para inspeção focal de contexto ou resultado. Para G11 obtenha o relatório exato com `recover_local_report` da tentativa local ou leia o caminho verificado de `review.report` do NotebookLM. Apresente o Markdown autocontido, pois uma referência ou resumo curto não substitui a entrega humana.

## Contexto e retorno do especialista

Ao receber `context_ref`, carregue `PFduravel` e chame `read_workflow_context` com `workflow_id`, `handoff_id` e o próprio perfil em `agent`. O retorno contém `context.handoff`, identificação de etapa, contrato, revisão, campos pertinentes do intake e resultados selecionados em `inputs`. Na consulta vinculada, use a preparação por referência. Use esse handoff completo como entrada do contrato de domínio. Preserve `id`, `from`, `to`, `task` e referências; não crie IDs ou procure outros fluxos. Ler contexto não concede novo despacho nem autorização de efeito.

Execute somente a tentativa recebida. Forme o objeto `receipt` convencional, com `id`, `agent`, `return_to`, `task`, `outcome`, `result` e, quando aplicável, `diagnostic`. Submeta esse objeto em `submit_workflow_result`, junto de `workflow_id` e `handoff_id`. Envie o `summary` opcional somente ao lado de `receipt`. O serviço elimina apenas uma cópia idêntica do resumo no envelope antes de validar e calcular o hash. O retorno `result_ref` confirma o armazenamento, sem avançar o fluxo.

Retorne à raiz apenas um bloco YAML com `result_ref` e, se útil, o resumo. Não repita o receipt completo, o handoff nem os dados salvos. Exemplo ilustrativo:

```yaml
result_ref:
  workflow_id: "00000000-0000-4000-8000-000000000002"
  handoff_id: T1-1-1
  sha256: "0000000000000000000000000000000000000000000000000000000000000000"
summary: "Resultado salvo; há uma escolha de fonte pendente."
```

Em repetição da mesma gravação, preserve os mesmos vínculos e conteúdo. Resultado diferente na mesma tentativa exige tratar o conflito; não troque o ID para contorná-lo. Se `context.result` já contiver o resultado salvo, submeta esse mesmo objeto para recuperar result_ref sem repetir a tarefa. Em falha de gravação, preserve o resultado e informe a falha à raiz; ela pode registrar o receipt inline da tentativa reservada como compatibilidade, sem despachar de novo. Essa alternativa conserva o fluxo durável.

## Retomada e reconciliação

Ao continuar uma consulta encerrada, informe `parent_workflow_id` no novo `start`. A mesma chave e entrada recuperam o estado sem repetir despacho. A primeira reserva após o router em uma rota consultiva vincula o sucessor sob a transação de escrita do SQLite. Outra chave pode passar pelo router, mas recebe `ROUND_ALREADY_LINKED` ao tentar reservar essa etapa. Use o `history.workflow_id` devolvido para retomar o sucessor. Conserve o resultado salvo ou reconcilie o efeito incerto. Um novo aprofundamento parte dele. Vários sucessores históricos bloqueiam a escolha automática com `ROUND_LINK_AMBIGUOUS`. Rotas de validação e implementação têm mandatos próprios.

Para validar ou implementar após suporte local siga o [contrato de continuidade](local-artifact-intelligence.md#validação-implantação-e-retorno). A retomada administrativa local omite resumos livres. Para inspecionar o conteúdo use a referência exata em `read_workflow_context`. Uma tentativa incerta ou encerrada mantém o controle de acesso e não volta a autorizar execução.

Na perda de contexto, a raiz chama `resume_workflow` com o `workflow_id` exato. A projeção contém a etapa, a revisão, a tentativa pendente, referências, resumo e `attention` quando há pergunta, diagnóstico ou revisão humana. Com retorno salvo ainda não aceito, registre o `result_ref`; não repita o especialista. Sem ID confiável, solicite a referência da demanda. Não selecione o fluxo mais recente por suposição.

Ao pedir nova tentativa após atualização, use `resume_workflow` antes de delegar. Se vier `contract_upgrade`, passe esse objeto intacto a `prepare_workflow` (operação `upgrade`). O serviço confere revisão e os dois hashes autorizados. `UPGRADED` preserva etapa, revisão, resultados e decisões. Não despache nessa resposta. Confira `pending_attempt` antes de usar `next`. Registre `RESULT_READY` pela referência já salva. Uma reserva aberta passa a `UNCERTAIN` e requer reconciliação. Se a resposta se perder, confira `resume_workflow` novamente. Se o conflito persistir sem oferta, preserve o fluxo e solicite uma versão compatível.

“Tente novamente” retoma a etapa pendente da mesma demanda. Use a tarefa que o serviço indicar. Não volte a uma etapa aceita, não refaça a triagem e não crie outra demanda para repetir um efeito. Em `AWAITING_USER_DECISION`, preserve a pausa de avaliação.

Uma tentativa pendente sem resultado não comprova que o host deixou de executar. Use `prepare_workflow` com `operation: reconcile`, revisão, `handoff_id` e `disposition: unknown` para preservar a incerteza. `disposition: not_run` exige `evidence` da não execução; timeout, ausência de resposta ou silêncio não bastam. A reconciliação não apaga nem repete efeitos externos. Preserve a referência e siga o diagnóstico retornado pelo serviço e pelo executor vinculado.

Após `STOP`, `CHECK_GAPS`, `WAIT_FOR_ANSWER` ou `WAIT_FOR_AUTHORIZATION`, `next` exige `resolution` não vazia com a correção ou decisão observada. Em `WAIT_FOR_ANSWER`, envie a resposta humana em `payload.user_answer`. Para `NEEDS_SELECTION`, inclua o mesmo `payload.catalog_sha256` do recibo pendente. Para `NEEDS_CLARIFICATION`, o serviço acrescenta a resposta à pergunta de origem no histórico e incrementa a rodada. Se fornecer o histórico completo, preserve o prefixo e a correlação com o handoff. A justificativa não autentica aprovação nem substitui a validação.

Para o provedor local siga PFlocal. Preserve a tentativa com os IDs originais. Se houver relatório materializado, recupere o mesmo recibo. Não tente os comandos de recuperação do NotebookLM descritos a seguir.

Se `REFINE_PROMPT` publicou a preparação e o retorno se perdeu, confira a `prepared_ref` em `resume_workflow` e reconcilie a tentativa sem resultado com `unknown`. O vínculo local impede `not_run` e permite apenas recuperar a projeção. Em `RECOVER_ONLY` nessa etapa, `next` reserva `RECOVER_PREPARATION` com a referência original. Aceite o READY conferido contra a preparação antes de consultar.

Em `RECOVER_ONLY` na etapa de consulta, reserve primeiro `RECOVER_CONSULTATION` com a mesma `prepared_ref`. Somente depois de aceitar esse retorno, corrigir a causa e confirmar pelo estado local que não houve envio, solicite `next` com `task: CONSULT`, a mesma referência e `resolution`. O serviço verifica essa exceção. O relato do agente ou a reserva da etapa não comprovam ausência de submissão.

Se o executor confirma que o journal original registra `BLOQUEADO` com `submission: not_sent` elegível, essa retomada exige `payload.retry_not_sent: true` e nenhuma segunda tentativa já reservada. Ela permite apenas a tentativa adicional prevista pelo helper. Se a recuperação comprova `PREPARATION_NOT_SUBMITTED`, use a mesma referência sem a flag. PENDENTE, efeito incerto ou recuperação não aceita não liberam envio. Pedido exclusivo de recuperação termina na leitura; cancelamento exige nova solicitação humana antes de consultar.

Se a própria recuperação devolveu `BROWSER_TURN_*` após envio, reler o mesmo erro não aplica o novo comparador à conversa. Oriente o operador a conferir a [conversa original](notebooklm-web-parity.md#recuperar-uma-conversa-após-falha-de-correlação) com `node tools/consultation-browser-worker.ts recover-turn <request_id>`, usando o ID da `prepared_ref`. Só o operador pode reconhecer o par no Chrome. Após a confirmação e gravação local, use `next` sem payload para reservar outra `RECOVER_CONSULTATION`. Registre o retorno parcial e pare em G11. Sem confirmação ou com ambiguidade, preserve a reserva e informe o impedimento.

Em `APPLY` ou `PUBLISH_PR`, falha ou retorno parcial não provam ausência de efeito. `RECONCILE_ONLY` permite somente `RECONCILE_PUBLICATION` ou `RECONCILE_PR`, com o alvo e os dados originais, para leitura e conferência. `resolution` não libera outro envio nem transforma timeout em não execução.

No Jira, preserve a prévia integral, a instância e a estratégia de publicação. As chaves observadas permanecem vinculadas aos itens na ordem original. Se faltar a identificação após `CREATE`, informe a chave confirmada em `payload.key` ou a lista ordenada em `payload.keys` e registre em `resolution` como a identificou. Na revisão de uma implementação aceita, o serviço recupera o plano, a revisão, os repositórios e os testes daquele recibo.

## Vínculo nos helpers de consulta

Para tarefas de seleção e preparo locais, siga PFlocal sem usar os comandos de NotebookLM abaixo.

Em REFINE_PROMPT durável, use o mesmo par de IDs em `prepare-context`, `list-sources` e `resolve-context`. O destino comum inteligente fica fixado antes da listagem. No seletor com vários notebooks, a escolha explícita fixa o destino antes da listagem de fontes. Outra tentativa do mesmo fluxo recupera esse vínculo e verifica a autorização atual. A recomendação é consultiva. O workflow continua recebendo o recibo de seleção original e a referência da preparação.

Em `prepare`, `inspect-prepared`, `prepared` e `recover-prepared`, acrescente `--workflow-id <workflow_id> --handoff-id <handoff_id>` da tentativa recebida. O helper confere o vínculo antes de operar; os parâmetros são obrigatórios para referências já ligadas a um fluxo. Não retire essas flags para tratar um bloqueio como consulta manual.

Os IDs do workflow ficam fora do payload de `CONSULT` e `RECOVER_CONSULTATION`: esse payload continua usando a `prepared_ref` original. `--root-agent` deriva de `handoff.from`, e `--receipt-yaml` usa `handoff.id` conforme o contrato do helper. Pergunta, seleção, evidências e relatório conservam suas referências e validações próprias.

Acrescente `--retry-not-sent` somente quando o handoff reservado de CONSULT contiver `payload.retry_not_sent: true`. O helper confere a correspondência entre a flag e o handoff; não adicione nem retire a flag para contornar uma rejeição. RECOVER_CONSULTATION nunca usa essa opção.

## Ativação e compatibilidade

Consulte a [decisão arquitetural](agent-architecture.md) e a [migração do schema 6](workflow-storage.md).

Na manutenção, confira as mudanças de regras, armazenamento, vínculos e efeitos antes de declarar compatibilidade em `tools/workflow-upgrades.json`. O campo `to` é o hash exato devolvido por `workflowContractHash()` no checkout de destino. Inclua em `from` apenas versões revisadas que preservam a interpretação dos dados existentes. Para uma versão incompatível, remova a origem da lista. A transição registra os dois hashes e a revisão em `workflow_upgrades` na mesma transação.

Atualize o checkout, migre o armazenamento e reinicie o MCP conforme [armazenamento local](workflow-storage.md). Habilite `prepare_workflow`, `record_workflow`, `resume_workflow`, `check_workflow`, `read_workflow_context` e `recover_local_report` para a raiz. Especialistas recebem somente `read_workflow_context` e `submit_workflow_result` do serviço, além das ferramentas de domínio já autorizadas.

Fluxos anteriores conservam o protocolo legado e o índice existente; a migração não inventa tentativas, resultados ou autorizações ausentes. `check_workflow` continua uma operação de leitura para diagnóstico e modo legado. Ele não substitui uma reserva durável. Sem SQLite, uma demanda nova com NotebookLM pode usar o protocolo legado explicitamente; um fluxo durável nunca muda para esse modo após falha.
