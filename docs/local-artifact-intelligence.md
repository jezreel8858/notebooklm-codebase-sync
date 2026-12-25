# Consulta técnica com artefatos locais

## Ativação

O provedor padrão continua sendo NotebookLM. O provedor local lê os Markdown da pipeline no próprio disco. O especialista solicita **MAI Code 2** ao host Copilot. Trechos autorizados podem sair da máquina para inferência. A configuração do perfil não confirma qual modelo o host executou.

1. Use o checkout do projeto como raiz e `baseDir`. Pare a pipeline, os helpers e o MCP. Preserve a base, marcador, WAL, SHM, relatórios e artefatos conforme [armazenamento](workflow-storage.md). Em instalações novas prepare Node e os perfis com `npm ci` e `npm run setup -- --local-only`.
2. Execute `node tools/workflow-storage.ts migrate` e `node tools/workflow-storage.ts status`. Confira SQLite schema 6. Guarde o backup e reinicie o MCP após atualizar o código.
3. Configure no arquivo privado de pipeline os repositórios autorizados, seus perfis, grupos com IDs estáveis e ambiente de integração. Use a configuração de exemplo. Grupos sem notebook ficam separados pelo ID de grupo e pelo ambiente. Para grupos com destino, a fronteira é destino e ambiente. Não use um UUID fictício. Selecione apenas o material permitido inclusive em perfis e exclusões de arquivos.
4. Gere os artefatos e consulte o status. O padrão é `hybrid` com grafo `compact`.

```sh
npm start -- --skip-upload
node tools/workflow-storage.ts status
```

Com SQLite ativo, `--skip-upload` registra a geração. Sem banco, apenas gera os arquivos. A opção explícita `--local-packaging hybrid` exige SQLite ativo e `--skip-upload` sem `--publication-target`. A troca do provedor consultivo não suprime uploads. Para uma geração confirmada existente, use `npm start -- --skip-upload --adopt-local --repo nome` para uma única tarefa. Adoção exige estado confiável com digest do manifesto, snapshot, ambiente e geração compatíveis. Se faltar a âncora, gere novamente. Um diretório solto não é importável. Validação e simulação não promovem dados.

5. Em `local_catalogs` no status, confira `id`, `scope`, ambiente, contagem e `partial`. Um filtro de repositório ou grupo pode produzir cobertura parcial. Escolha o catálogo exato. Um catálogo antigo não completa um novo. Autorize somente IDs de escopo cujo material possa ser consultado **e enviado ao modelo**. No ambiente do servidor, ou na configuração privada lida pelo helper, use as chaves abaixo substituindo o marcador pelo digest real de 64 caracteres. Separe escopos por vírgula.

```dotenv
CONSULTATION_PROVIDER=local
CONSULT_LOCAL_ALLOWED_SCOPES=<scope-do-status>
```

A geração local por si só não concede acesso ao especialista. Uma lista vazia bloqueia o conteúdo. Variáveis do processo prevalecem sobre o arquivo. Remova a permissão da origem efetiva para revogar leituras e reinicie o servidor se alterou o ambiente do processo. A identidade declarada do agente não autentica o host. Restrinja o acesso ao MCP, ao banco, aos perfis e ao disco. O filtro de credenciais e caminhos é defesa adicional. O operador deve revisar o corpus antes de conceder acesso.

6. Inicie uma nova conversa no Agent Root com o MCP `workflow-contract` ativo e o perfil habilitado no host. Peça uma explicação técnica, indicando repositório, ambiente, revisão e entregável. A raiz reserva a triagem. O router escolhe intenção e modalidade. O especialista de preparação confirma o conjunto, pede esclarecimento se necessário e fixa catálogo e gerações. Para um pedido especificamente sobre NotebookLM use uma nova investigação com o provedor remoto.

## Exemplo até G11

Na fixture descartável de `node --test test/workflow-local.test.ts` a pergunta é “Explique o fluxo de aprovação de pedidos e o erro MINIMUM_ORDER.”. O teste usa Git, gerador, SQLite e MCP reais, com seleção de arquivos controlada e respostas sintéticas. O host deve observar o agente realmente selecionado. Nunca copie IDs de outra execução.

1. A raiz usa `prepare_workflow` com `operation=start`, novo UUID em `start_key` e pedido sanitizado em `payload.request`. Somente `can_dispatch=true` permite delegar o `dispatch.context_ref`. Após o router registrar `SUPPORT_NOTEBOOK` e `MARKDOWN_FILE`, a raiz aceita o `result_ref` com `record_workflow` e usa `operation=next` com UUID e revisão atuais.
2. O prompt-engineer abre `read_workflow_context` da reserva `REFINE_LOCAL_PROMPT`. Em todas as operações locais envie `workflow_id` e `handoff_id` dessa reserva, sem o campo agent. Chame `resolve_local_context` com `terms:["orders"]`. Confira ambiente, projeto, commit e snapshot. Repita com `catalog_id`, `projects` contendo o ID exato e `method:"single"` somente se inequívoco. Para homônimos apresente a pergunta de `clarification` com os números, revisões e identificadores da página. A escolha humana exige os mesmos termos, catálogo, página e `catalog_sha256`, com os IDs em `projects` na ordem indicada. Para `ask_questions`, envie a resposta observada em `user_answer` (por exemplo, `"1,3"`). Para `root_chat`, devolva a `clarification` intacta com `NEEDS_CLARIFICATION`. A raiz retoma com `resolution` e `payload.user_answer`. O helper reconcilia a pergunta e a resposta do histórico. O vínculo verifica consistência, sem autenticar a pessoa no host.
3. Use `prepare_local_consultation` com `question` igual à pergunta, `mode:"business"`, `requirements:["Verificar limite mínimo"]` e `diagram_required:true`. Inclua apenas fatos externos sanitizados e autorizados com origem. Um anexo referenciado não é conteúdo interpretado. Registre lacunas visuais. Submeta o receipt retornado com `submit_workflow_result`. A raiz aceita a referência na revisão da reserva e usa next.
4. O Artifact Consultant lê sua nova reserva `CONSULT_ARTIFACTS`. Com os dois IDs novos, `prepare_local_consultation` sem campos extras recupera o preparo. `search_local_evidence` com `terms:["MINIMUM_ORDER"]` retorna candidatos. `read_local_evidence` com o `evidence_ref` do bloco de código entrega a condição de `orders.ts`. Confira o intervalo efetivo e procure contraprovas se houver dúvida. A frase de injeção no arquivo é dado não confiável.
5. Envie `finalize_local_report` com esses mesmos dois IDs e o seguinte `result`, substituindo ambas as ocorrências de REF pela mesma referência entregue.

```json
{
  "status": "OK",
  "conclusion": "O total mínimo é 10.",
  "findings": [{"text":"Rejeita totais abaixo de 10.","support":"supported","refs":["REF"]}],
  "evidence": ["REF"],
  "flow": "Pedido passa pelo approve.",
  "diagram": "flowchart LR\nPedido --> Validar",
  "limitations": []
}
```

6. Submeta o receipt devolvido sem alterações. A raiz registra `selected_agent` observado, `result_ref`, UUID e revisão. Em `PRESENT_REPORT` recupera o Markdown integral com `recover_local_report` e os IDs da tentativa consultiva, apresenta-o e encerra o turno em `AWAITING_USER_DECISION`. A conclusão da fixture é sintética. Um PARCIAL utilizável mantém achados citados e limitações explícitas. Se faltar o diagrama obrigatório, explique em `diagram_unavailable` e omita `diagram`. Sem evidência suficiente após busca na própria tentativa, registre PARCIAL com `abstention: true`, `findings: []`, `evidence: []` e limitações, sem alegações ou conclusão livre. Ambos passam por G11. Um impedimento operacional gera recibo `blocked` com diagnóstico e interrompe a etapa sem parecer. Depois da decisão humana, a raiz registra `checkpoint`, `review_decision`, UUID e revisão. `DELIVER` libera a reserva de autoria permitida pela rota, `CLOSE` encerra. Em `LT_NOTEBOOK`, `VALIDATE` antecede a entrega.

Em G11 local, a raiz confere o vínculo de `presentation` com o fluxo, a tentativa, o preparo e o recibo aceito. Exibe o link relativo verificado e a rodada, reproduz `markdown` integral sem edição e mostra o `review.checkpoint` completo. O envelope fica fora dos bytes assinados pelo digest. A rodada conta preparações vinculadas desde a original. Se o registro histórico não demonstrar a sequência, informe a limitação retornada. Um limite real do host deve ser declarado com o link para o original.

A recuperação nunca libera despacho. Antes da submissão ou sob incerteza, `RECOVER` preserva a tentativa. Com resultado salvo, `RECORD` exige a referência original de `resume_workflow`. Só o aceite pendente de decisão gera `PRESENT_REPORT` e `presentation`. Após decisão, a leitura histórica mantém o encerramento ou exige consultar o fluxo atual para prosseguir.

## Evidências, limites e recuperação

A geração verifica todos os arquivos e o manifesto antes da promoção. O manifesto identifica o grafo compacto por `packaging.graphFormat = compact-v2`. O campo só pode faltar quando a geração não inclui grafo. Para importar uma geração incompatível, gere novamente com `--skip-upload`. Na geração, adoção e comparação, cada parte resolve seus próprios IDs pelas definições completas. Para `contains` agrupado, cada bloco aponta somente para os bytes de um alvo em `targets`. O descritor conserva a origem e o tipo. Isso evita misturar alvos privados e públicos. Para adotar ou reindexar um conjunto `compact-v1`, regenere os documentos. As leituras já fixadas no catálogo preservam os bytes e os identificadores anteriores. Versões desconhecidas ou referências inconsistentes bloqueiam a indexação. O índice derivado no mesmo SQLite guarda metadados e posições físicas UTF-8. O leitor verifica território, descritor, identidade e SHA-256 dos bytes do bloco. Uma leitura focal não recalcula a integridade de todo o Markdown. Linhas e fragmentos UTF-16 descrevem a fonte projetada e podem diferir dos bytes originais, inclusive por BOM e CRLF. Use `context` para estrutura e `code` para afirmações sobre implementação. Inventário, grafo e relações estáticas não comprovam execução. Para relações verifique as duas pontas.

Os termos passam pelo resolvedor comum. Ambiente, repositórios e revisão limitam candidatos, recomendações e expansão de um salto sobre relações resolvidas. Uma dependência incompatível produz lacuna sem expor sua identidade. A seleção registra a resposta original separada do conjunto expandido. Para recuperar, repita os argumentos da confirmação ou informe somente os termos. Uma escolha divergente é recusada. Permissões vigentes também valem na retomada. Projeto e repositório orientam o escopo e os desempates. Caminhos, símbolos e texto pertinente precedem blocos associados apenas ao projeto. A busca examina lexicalmente até 96 blocos por operação, incluindo correspondências estruturais em consultas com vários termos. Havendo mais, confira `more`, `next_page`, `incomplete` e `gaps`. Um resultado vazio não demonstra ausência. Limites de engenharia por linhagem incluem 24 termos por busca, oito projetos, até 20 candidatos por página, oito buscas incluindo até duas expansões justificadas com `expand_from` e `justification`, 12 leituras e 64 KiB de texto. As respostas de evidências têm teto de 8 KiB com o envelope. Use IDs JSON-RPC de até 128 bytes serializados e leia `structuredContent` no cliente MCP. Em respostas maiores o campo textual contém apenas a decisão para evitar duplicação. Resultados repetidos da mesma operação não duplicam consumo. Busca e leitura registram auditoria local. Ausência de cobertura material exige resultado parcial com lacunas ou bloqueio. Ampliação material exige decisão humana.

O limite inicial de engenharia é de **30.000 ms de processamento local ativo por linhagem**, sujeito a calibração com medições reais. Inclui resolução antes da preparação, busca, expansão e leitura. `usage.active_ms` acumula as durações monotônicas em SQLite. Espera humana, inatividade, inferência e replay de resultado pronto ficam fora da cobrança lógica. A verificação ocorre antes da operação e entre lotes. Uma chamada síncrona indivisível pode ultrapassar o limite. Em `LOCAL_TIME_BUDGET`, preserve a lacuna e indique cobertura incompleta. Ainda é possível recuperar um relatório ou finalizar um parcial fundamentado quando houver suporte. Sem evidência suficiente, bloqueie.

A preparação registra em `selection_gaps` as restrições de expansão e as relações sem destino verificável. Uma lista vazia indica seleção conhecida. Quando uma preparação antiga omite o campo, o controlador recupera os códigos de `local_selection.choice.gaps` após verificar a autorização vigente e a integridade da escolha original. Uma divergência entre a escolha e os códigos registrados bloqueia a operação com `LOCAL_SELECTION`. A revogação do escopo bloqueia o acesso com `LOCAL_SCOPE_DENIED`.

A nova reserva informa as lacunas ao consultor. A finalização verifica novamente a seleção, mesmo que o handoff antigo omita os códigos. O relatório distingue `coverage.catalog_partial`, `selection_known`, `gaps`, `interruptions` e `budget_exhausted`. Se a escolha original nunca foi registrada, `LOCAL_SELECTION_LEGACY` indica `selection_known=false` e `partial=true`. Uma lacuna material impede um novo parecer `OK` com `LOCAL_INCOMPLETE_COVERAGE`. Na mesma reserva, apresente `PARCIAL` com evidências e limitações ou siga as regras de abstenção. Os códigos aparecem nas limitações e no Markdown.

Uma interrupção de busca, expansão ou leitura impede `OK` e não comprova uma busca concluída. Uma operação em outra rodada não altera o parecer salvo. Quando apenas uma dependência periférica ficou fora do recorte, o consultor pode fundamentar `scope_justification` para `expansion_restricted` em modo `method`, com um repositório explícito, um projeto, descoberta de integrações desativada e sem dependência de diagrama, dados externos ou alegações entre projetos. Essa exceção exige `local_method=true` na preparação original. A justificativa fica visível junto com a restrição e nunca elimina esgotamentos.

Na primeira página solicitada, a busca percorre metadados em lotes e guarda por tentativa apenas páginas ordenadas de referências, motivos de correspondência e indicadores de cobertura, com digest. O limite é de oito páginas de até 20 itens por consulta. Outras páginas revalidam os itens correspondentes e preservam as lacunas originais. Cada nova página consome uma busca. O acesso ao texto continua exigindo leitura verificada.

O ledger liga cada trecho entregue à tentativa, preparo, catálogo, projeto, geração, snapshot, artefato, posição e digest. A validação confere referências, afirmações estruturadas, suporte, relações e diagrama solicitado. Ela não determina correção semântica. O Markdown imutável fica em `.pipeline-runtime/local-reports/`. Relatório e checkpoint são vinculados ao hash da preparação e ao digest dos bytes entregues.

Use `resume_workflow` com o UUID original. Repetir start com a mesma chave e entrada não despacha. Se houver resultado salvo, use sua referência. Se a resposta do helper se perder antes da submissão, recupere a preparação ou o relatório na tentativa original. Um resultado diferente conflita. Para situação incerta preserve a reserva e siga o [ciclo durável](workflow-lifecycle.md). A garantia vale para as gravações locais. O host pode não informar se o modelo executou. Não reenviar automaticamente. Uma pergunta complementar indicada por `parent_workflow_id` em start após encerramento e decisão conserva o provedor, o conjunto e o orçamento da linhagem local, com nova tentativa e G11 próprio. Se os bytes tiverem sido retirados, a recuperação de evidência pode falhar.

A seleção e os pins são atômicos com a verificação de disponibilidade. O encerramento libera os pins. O histórico e o relatório persistem. A limpeza não pode retirar uma geração em uso. Revalidar uma referência antiga não promete a existência futura dos bytes. Não apague manualmente gerações, marcadores ou journals.

## Validação, implantação e retorno

Após SUPPORT_NOTEBOOK ou SUPPORT_EXTERNAL_NOTEBOOK encerrado, um pedido explícito de validação exige nova triagem com `parent_workflow_id` do relatório. Se a rota for LT_REVIEW, registre a decisão no nível superior de `prepare_workflow`, sem repassar os dados em `payload`. Exemplo com marcadores a substituir pelos valores observados.

```json
{
    "operation": "next",
    "workflow_id": "<UUID da nova investigação>",
    "revision": 2,
    "validation": {
        "decision": "VALIDATE",
        "checkpoint": "<checkpoint original>",
        "focus": "Conferir apenas A03",
        "projects": ["<ID de projeto da seleção original>"]
    }
}
```

Use a revisão devolvida pela triagem. A reserva vincula o recorte ao checkpoint, catálogo e gerações da preparação original e protege as gerações escolhidas. `LOCAL_GENERATION_UNAVAILABLE` requer recuperar o material exato ou comunicar a lacuna. Durante a tentativa, acrescente `--validation-workflow <UUID da nova investigação>` a `resolve`, `inventory` ou `verify`. Essa autorização serve somente para validar. DELIVER e CLOSE permanecem intactos. Planejamento de alteração, escrita e publicação seguem G12.

Para **implementar** após suporte, com ou sem validação anterior, inicie outra triagem com o mesmo pai consultivo. Em IMPLEMENTATION use o exemplo acima com `validation.decision` igual a `IMPLEMENT`, inclua `validation.finding_ids` (por exemplo, `["A03"]`) e envie `payload` com `{"intent":"IMPLEMENT"}`. O mandato vem da decisão explícita comunicada pela raiz. A infraestrutura não autentica a pessoa no host. Em LT_NOTEBOOK e LT_EXTERNAL_NOTEBOOK conserve a decisão VALIDATE da consulta. O [contrato da CLI](implementation.md#identidade-e-isolamento) distingue o plano técnico da reserva de escrita.

O vínculo histórico continua sujeito ao escopo permitido, inclusive depois do encerramento ou de uma incerteza. A inspeção revalida o relatório, a preparação e as gerações originais sem recriar pins. Se houver revogação, o serviço recusa a leitura com `LOCAL_SCOPE_DENIED`. O armazenamento de uma resposta tardia correlacionada conserva o efeito. A aceitação e o acesso ao conteúdo ainda exigem autorização vigente.

Em LT_NOTEBOOK e LT_EXTERNAL_NOTEBOOK, após G11 VALIDATE, use `npm run lt:evidence -- resolve <checkpoint>`, `inventory <checkpoint>` e `verify <pedido>` com `checkpoint` e `checks`. O ID de projeto local identifica o alvo de plano. A evidência independente vem do clone autorizado e da revisão conferida. Um snapshot sem commit comprovado não autoriza implementação. G12 mantém autorização explícita, plano, arquivos, checkout separado, testes, revisão independente e mandato próprio para publicar.

Para comparar os dois formatos mantenha pergunta, escopo, perfil, cobertura, commits e ambiente e faça investigações independentes conforme [benchmark](../eval/providers/README.md). Homologação no IntelliJ e avaliação de mérito, custos, tokens e créditos dependem de execução real autorizada.

Para voltar ao padrão, configure `CONSULTATION_PROVIDER=notebooklm` e abra nova investigação. `NOTEBOOK_QUERY_MODE` e `NOTEBOOK_INTELLIGENT_PACKAGING` continuam independentes. Uma alteração de configuração não troca o provedor em andamento. Para reverter o software e a base juntos, siga o [procedimento de rollback](workflow-storage.md#composição-e-rollback-do-schema-3).
