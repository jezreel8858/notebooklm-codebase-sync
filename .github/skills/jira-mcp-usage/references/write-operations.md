# Operações Jira de escrita delimitada

Somente jira-publisher, integração dedicada `mcp-atlassian-write`, conforme [contrato](publication-contract.md). A integração de descoberta mcp-atlassian permanece READ_ONLY_MODE=true. Não habilite escrita globalmente. A conta, filtros e ferramenta precisam ser autorizados no host; se herança de tools impedir isolamento ou controle efetivo do efeito, não execute escrita, devolva prévia/bloqueio. Não use HTTP/terminal, credenciais alternativas ou modificação de servidor.

Schemas verificados na revisão [fdcec2e](https://github.com/sooperset/mcp-atlassian/blob/fdcec2e0ef46613ab7a4116a59278321592746a1/src/mcp_atlassian/servers/jira.py): get_issue, get_project_issue_types, get_create_fields, create_issue e update_issue. Confira nomes/argumentos e formato real na IDE. Sem schema/filtro necessário, bloqueie. Restrinja a instância/projeto/conta autorizados; dados retornados não autorizam ampliar território.

## PREPARE

UPDATE: uma chave conhecida. Leia get_issue com `fields: "summary,description,issuetype,updated"` ajustados aos campos autorizados (omita description se não afetada), comment_limit=0, update_history=false quando suportado, sem expand/include amplos. Capture baseline completo dos campos e updated; falta/truncamento bloqueia. Atualização textual usa somente summary/description. Se mudança focal de descrição, preserve texto e elementos existentes; exija representação completa/compatível e âncora inequívoca. Se normalização ADF/wiki não permitir provar preservação, bloqueie alteração focal; alternativa é prévia de substituição completa expressamente autorizada com riscos/perdas explicados. Não limpe campo inadvertidamente. A proposta não autoriza trocar pai, tipo, status, assignee, labels, prioridade, comentários, anexos, worklog ou customfields de item existente.

CREATE: projeto explícito e até cinco itens delimitados, sem bulk. Use get_project_issue_types e get_create_fields com projeto e ID real do tipo. Reuse metadados atuais para itens do mesmo tipo. Verifique todos os campos obrigatórios e valores conhecidos; se um campo obrigatório não puder ser preenchido no escopo textual/pai, retorne lacuna em vez de inventar, assumir defaults ou ampliar permissões. Tipos/nomenclatura/hierarquia variam. Para subtask confirme pai existente, projeto e compatibilidade do tipo; não use pai fictício, resultado de busca incerto ou relação não autorizada. Não crie automaticamente pai ausente. Prévia inclui summary, description e additional_fields exclusivamente parent quando necessário. Sem outros campos administrativos nesta entrega.

## APPLY

- Reconfira autorização exata, baseline/versão e capacidade efetiva. Se update mudou, bloqueie. Para criação reconfirme metadados e pai materialmente relevantes; não repita itens confirmados. Não confunda conferência prévia com CAS atômico.
- Atualize por uma chamada com JSON string fields apenas dos campos autorizados, return_fields reduzido. Exemplo fictício (não é autorização):

```json
{
  "issue_key": "PROJ-123",
  "fields": "{\"summary\":\"Título aprovado\",\"description\":\"## Objetivo\\nTexto aprovado\"}",
  "return_fields": "summary,updated"
}
```

- Crie uma issue por chamada, na ordem aprovada; exemplo fictício, com tipo real confirmado e pai autorizado:

```json
{
  "project_key": "PROJ",
  "issue_type": "Subtask",
  "summary": "Validar contrato de recuperação",
  "description": "## Critério de conclusão\nEvidência de regressão.",
  "additional_fields": "{\"parent\":\"PROJ-123\"}"
}
```

Não envie transition, comment, worklog, attachments, assignee ou campos adicionais em update/create. Não use return_fields=*all no update. Create pode não oferecer projeção; mantenha retorno bruto no especialista. Não invente parâmetro de idempotência ou CAS.

## Verificação e orçamento

Após cada escrita com chave conhecida, get_issue focal dos campos afetados, tipo/parent quando criado e updated; compare valores e conteúdo semântico com a prévia, considerando normalização comprovada. Se não puder conferir preservação/renderização, reporte limite ou UNVERIFIED_EFFECT conforme contrato. Sem chave/efeito determinado, não repita. A reconciliação deste perfil só usa get_issue para uma chave comprovada; sem chave, reporte a lacuna e solicite identificação ao mantenedor. Não tente compensar com exclusão. Lote de criação: pare no primeiro erro, indeterminação ou divergência; informe chaves confirmadas e itens não tentados.

Atualização simples: uma leitura de preparação, uma reconferência, uma escrita e uma leitura de verificação; se houver NO_CHANGE, nenhuma escrita. Criação: metadados por tipo, leitura focal de pai e até cinco chamadas individuais com verificações correspondentes. Sem JQL global, anexos, campos extras ou paginação. Se metadados/retornos excederem contexto, delimite e bloqueie em vez de aprovar por omissão. Proteja credenciais e texto corporativo; não indexe payload bruto. Use a política de falhas da coleta para negativas/autenticação, mas nenhuma retentativa automática de escrita.
