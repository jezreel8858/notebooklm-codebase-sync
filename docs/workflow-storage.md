# Armazenamento local em SQLite

Use SQLite para atualizar o estado por tarefa, reservar etapas e retomar a demanda pelo identificador. O [ciclo durável](workflow-lifecycle.md) mantém contexto sanitizado e resultados por referência, sem depender do histórico integral do chat. O projeto usa o `node:sqlite` do Node compatível com o repositório. Não exige instalação de um servidor. A listagem do NotebookLM ainda depende da CLI, da rede e do serviço.

## Ativação por máquina

1. Atualize o checkout usado pela IDE, pelos agendamentos e pelo servidor MCP. Use disco local no mesmo computador. Evite pastas de rede e diretórios sincronizados. Restrinja as permissões da pasta ao operador. A base contém dados privados, incluindo perguntas preparadas e respostas, sem criptografia própria.
2. Pare a pipeline, consultas, sessões de evidência e o MCP. Preserve uma cópia privada de `.pipeline-runtime/` e `.pipeline-state.json`, se existirem. Verifique o espaço para manter os originais e a nova base. A migração é local e não envia perguntas.
3. Na raiz do projeto, execute os comandos abaixo. O comando migrate distingue ativação inicial, atualização das versões 1 a 5 e base já atualizada. status só abre a versão compatível; uma base v1 exige a migração antes dessa leitura.

```sh
node tools/workflow-storage.ts migrate
node tools/workflow-storage.ts status
```

4. Confira `storage` igual a `sqlite` e schema 6. Em uma ativação inicial, compare as contagens com `imported`; em atualização, preserve o caminho `backup` retornado e confira `counts`. Reinicie o [servidor do fluxo](agent-orchestration.md#verificador-local-do-fluxo) e confira as ferramentas por perfil. Os comandos preparados conservam suas funções e passam a receber os IDs da tentativa quando vinculados ao ciclo durável, conforme o contrato central.

A ativação inicial importa em uma transação e verifica a base antes de publicá-la. migrate também atualiza bases de versões 1 a 5 para a versão 6 com backup anterior à alteração. Os registros legados permanecem identificados, sem inventar tentativas ou resultados ausentes. Versão incompatível, caminhos redirecionados e registros críticos inconsistentes bloqueiam a migração. Os arquivos legados ficam no lugar como histórico congelado. Depois da ativação, a gravação dos registros migrados é exclusiva do SQLite. **Não execute uma revisão antiga sobre a base ativa.** Ela poderia ignorar reservas novas ou usar IDs de publicação desatualizados.

A base padrão está em `.pipeline-runtime/workflow.db`, vinculada a `workflow.active` no mesmo diretório. Se o estado padrão da pipeline estiver em outra pasta, ative também essa pasta com `node tools/workflow-storage.ts --root "<base>" migrate`. Para o catálogo ler esse estado, aponte `CONSULT_STATE_FILE` para `<base>/.pipeline-state.json`. O nome determina o diretório onde buscar o banco. Um `stateFile` com nome personalizado continua em JSON.

## O que muda

| Registro | Com SQLite ativo |
| --- | --- |
| Publicação | `pipeline_state` recebe apenas a tarefa alterada. A pipeline mantém seu lock e a leitura em memória. |
| Agentes | `investigations`, `workflow_steps`, `agent_receipts` e `user_decisions` preservam rota, sequência, referências e decisões. O ciclo durável acrescenta criação idempotente, tentativas reservadas e contexto/resultado recuperáveis. O histórico anterior continua legado. |
| Fontes | `catalogs` deduplica por SHA-256. `source_selections` vincula grupos e hash da seleção à preparação. A identidade das fontes continua verificada antes do envio. |
| Consultas | `preparations` mantém a identidade exata dos bytes. `consultation_rounds` limita o sucessor por rodada. `consultations` reserva uma linha por pedido e tentativa antes de chamar o provedor. |
| Evidências | `evidence_metadata`, `source_sessions`, `source_owners` e `source_proofs` preservam manifesto, recuperação de imagens, intenções, propriedade e recibos. |
| Disco | Continuam os drafts, pedidos manuais, inventários, inbox, anexos, conteúdo Markdown, relatórios, artefatos de publicação, locks de processo, repositórios e perfis. |

As transações terminam antes do despacho ou acesso à rede. Em WAL há um escritor por vez. Se o processo parar após reservar, a tentativa permanece pendente: retome pelo workflow_id e registre um resultado já salvo ou reconcilie a execução incerta. A leitura de estado não libera um novo despacho. O journal da consulta continua comprovando a reserva e o resultado do provedor; o estado do workflow não comprova envio nem concede autorização. A raiz conserva workflow_id e revisão. A retomada antes do draft ainda exige validar o pacote com prepare-context --resume. O UUID do fluxo é distinto do request_id da consulta e da sessão de context-mode. Não faça fallback para arquivos ou memória do chat em um fluxo já durável.

## Acompanhamento e manutenção

Desde o schema v2, a base conserva a referência imutável do destino em `consultation_rounds` com chave `context:<workflow_id>`, distinta dos pais `prep-*`. O valor aponta para um registro de `catalogs` com workflow, modo e notebook. O catálogo de fontes incorpora o modo efetivo, os grupos e as referências de publicação. Catálogos anteriores continuam legíveis. O estado de novas publicações inclui o hash do manifesto validado.

Use `node tools/workflow-storage.ts status`. As amostras de `discovery`, `dependencies`, `preparation`, `preflight` e `query` separam as durações. `context_expansion` conta preparações novas que acrescentam fontes à seleção anterior. As durações se sobrepõem às das operações externas. Cada amostra de query mede uma execução do adaptador, que pode falhar antes do envio. Confira os recibos para contar perguntas efetivamente enviadas. As contagens de fontes ficam no resumo da seleção e em `source_selections`.

`status` mostra contagens e, por operação e resultado, amostras, média e máximo de duração em milissegundos. A medição do catálogo inclui a leitura e eventual preflight. A de `consult` começa depois da reserva. São medições locais de execução, sem tokens, perguntas ou títulos. Confira sessões abertas, reservas e pendências pelos respectivos helpers antes de qualquer ação de recuperação.

```sh
node tools/workflow-storage.ts backup
node tools/workflow-storage.ts gc 90
node tools/workflow-storage.ts gc 90 --apply
```

O backup cria uma cópia consistente e verificada em `.pipeline-runtime/backups/`, incluindo os commits ainda presentes no WAL. Guarde também o marcador e os arquivos externos correspondentes. A cópia sozinha não contém os anexos nem os relatórios. Proteja o backup com as mesmas permissões da base.

`gc 90` apenas calcula quantas métricas e prévias de notebook têm mais de 90 dias. `--apply` exclui esses registros locais. O espaço liberado pode ser reaproveitado internamente. O comando preserva históricos, catálogos vinculáveis, decisões, consultas, provas, anexos e arquivos antigos. Não executa limpeza remota.

Se faltar a base ou o marcador, houver divergência ou a migração for interrompida, pare os processos e preserve o diretório completo, inclusive `-wal` e `-shm`. Não remova o marcador para voltar a JSON. Antes de restaurar uma cópia em ambiente isolado, identifique as operações posteriores ao backup e reconcilie seus efeitos. Restaurar uma cópia antiga sem essa conferência pode perder uma reserva e duplicar uma operação. O comando `status` permite conferir a cópia junto de seu marcador sem disparar a pipeline.

## Composição e rollback do schema 3

A migração explícita acrescenta `investigations.composition`, `workflow_attempts.stage_id`, `reserved_revision` e `projection_sha256` na mesma transação. A revisão da reserva e o digest vinculam o contexto original, mesmo após reconciliação. As colunas de registros anteriores começam nulas. Sem esse digest histórico, a inspeção retorna o handoff com `legacy: true`, sem reconstruir a projeção. Antes de migrar, pare todos os processos da base e execute `node tools/workflow-storage.ts migrate`. Guarde o caminho retornado do backup verificado. Confirme a versão com `node tools/workflow-storage.ts status`. O banco de cada máquina requer sua própria migração.

A migração física conserva reservas, IDs, decisões, recibos e journals. Uma atualização de contrato é uma operação separada, restrita ao par revisado em `workflow-upgrades.json`. O controlador só vincula tentativas antigas se posição, executor e tarefa forem inequívocos. Em conflito, a transação volta ao estado anterior. Use `resume_workflow` para inspecionar e preserve a reserva. Um resultado já salvo aguarda registro. Uma reserva anterior ao upgrade exige reconciliação.

Se a migração falhar, confira a versão antes de reiniciar. Para reverter uma atualização concluída, pare o MCP, a pipeline e os helpers, preserve a base atual e seus arquivos WAL e SHM em conjunto. Reconcilie quaisquer efeitos posteriores ao backup antes de restaurar. Restaure em diretório isolado a cópia verificada com a identidade correspondente e os artefatos correlacionados, usando a revisão de software compatível. Não misture arquivos WAL ou SHM de outra cópia. Confira integridade, identidade, contagens e pendências antes de reativar. A restauração de um backup antigo não desfaz efeitos externos.

## Schema 6 e interrupções

A versão 6 acrescenta `local_interruptions` ao mesmo banco. Cada evento identifica investigação, tentativa, linhagem, operação e motivo. A resolução pode ocorrer antes do preparo, por isso a referência à solicitação só existe quando já foi emitida. O evento não contém termos ou trechos. O registro após o rollback da operação recusada preserva o débito e evita duplicar o mesmo evento. Os registros anteriores conservam o saldo medido e seus relatórios originais. A migração não infere interrupções passadas. Aplique os mesmos cuidados de backup, exclusão de processos concorrentes e rollback das versões anteriores.

A recuperação de lacunas históricas ocorre na leitura e mantém o schema 6. Uma base já nessa versão dispensa nova migração física. Para uma investigação ativa vinculada ao contrato anterior, use `resume_workflow` e aplique explicitamente a oferta `contract_upgrade` em `prepare_workflow`. Uma reserva antiga passa a `UNCERTAIN`. Só reserve novamente após comprovar a ausência de execução e reconciliar como `not_run`. Para `RESULT_READY`, registre o resultado salvo pela referência original.

Após conferir o escopo e o digest da escolha, o controlador usa [as lacunas da seleção original](local-artifact-intelligence.md) nas novas reservas e nos novos pareceres. A preparação mantém corpo, digest e referência originais. Handoffs já emitidos permanecem intactos. A recuperação preserva os bytes, o hash, o recibo e o checkpoint de cada parecer finalizado, sem reclassificá-lo.

## Schema 5 e continuidade

A mesma transação de migração adiciona a escolha original em `local_selection.choice`, um índice dos filhos por pai e rota, autorizações em `local_validations`, consumo em `local_time_budget` e projeções limitadas em `local_search_pages`. A instalação preserva as linhas antigas e não concede autorização retroativa. Na versão 4 só havia duração registrada das operações. O saldo inicial desconta a soma dessas durações por linhagem. Não é possível atribuir uma duração às resoluções antigas sem medição.

Se a escolha original não foi registrada, recupere pelos termos o conjunto já fixado. `LOCAL_SELECTION_LEGACY` impede confirmar por suposição os projetos que iniciaram a expansão. Resultados existentes mantêm as chaves anteriores. Páginas ainda não calculadas podem exigir uma busca inicial. `ROUND_LINK_AMBIGUOUS` exige comparar o histórico das tentativas e reconciliar seus efeitos com o operador. Preserve os dois ramos. Não repita consultas para resolver a ambiguidade.

A migração estrutural mantém o contrato de cada investigação. Para a troca de versão use somente a oferta explícita de `resume_workflow` conforme o [ciclo durável](workflow-lifecycle.md#ativação-e-compatibilidade). Os resultados salvos continuam recuperáveis. Reservas antigas ainda abertas passam a incertas até reconciliação. A proteção por backup e o procedimento de rollback do schema 3 também se aplicam à versão 5.

## Schema 4 e catálogo local

A atualização aditiva conserva os registros do schema 3 e os mecanismos de backup, marcador, WAL, synchronous FULL, chaves estrangeiras e rollback descritos acima. As novas colunas nulas de investigações anteriores preservam sua interpretação NotebookLM. Uma migração de banco não aceita automaticamente uma mudança de contrato. Use somente a oferta explícita de upgrade devolvida por resume_workflow.

O mesmo banco registra gerações, artefatos verificados, metadados de blocos, catálogos e membros, seleções e pins, linhagem das preparações, consumo e referências entregues e resultados locais. `status` apresenta `local_catalogs` para autorização. O registro local não cria fontes remotas. Uma geração em indexação não oferece cobertura, e reconstruir exige as mesmas âncoras verificadas. Preserve também os Markdown de `repos/.artifacts/` e os relatórios em `.pipeline-runtime/local-reports/`. Consulte [retenção e recuperação](local-artifact-intelligence.md#evidências-limites-e-recuperação).
