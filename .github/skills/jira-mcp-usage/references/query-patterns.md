# Consultas Jira MCP com menor contexto

Exemplos para o servidor sooperset/mcp-atlassian, conferidos na revisão fdcec2e0ef46613ab7a4116a59278321592746a1 em 2026-12-11. Nomes/argumentos podem variar no cliente instalado. Consulte o schema real; os JSON abaixo são exemplos ilustrativos, não chamadas autorizadas, e SQUAD/keys são fictícios. Não copie parâmetros opcionais desconhecidos. Para outro servidor MCP, mapeie semanticamente as opções equivalentes de projeção, limites e escopo.

## Chave exata antes de JQL

Para ler uma história, enabler ou épico específico, use `jira_get_issue`:

```json
{
  "issue_key": "SQUAD-123",
  "fields": "summary,description,issuetype,status,updated",
  "comment_limit": 0,
  "update_history": false
}
```

Se update_history não existir no schema instalado, omita somente esse argumento e reconheça o comportamento de leitura da versão. Omita expand, include, properties e use_display_names (ou configure false se exposto). Não use `comment_limit: null`, `all` ou omissão para desativar comentários: o código verificado usa 10 por padrão e sua camada de acesso trata None como sem limite. O campo comment deve ficar fora da projeção padrão. Se a versão não permitir evitar comentários automáticos e o volume for desconhecido, prefira receber texto recortado do LT.

- Para um campo/critério decisivo conhecido mas não retornado, nova leitura por chave, só do campo faltante e updated, dentro do orçamento. Não repita a descrição. Inclua customfield_NNNNN conhecido no primeiro get quando necessário.
- Para relações diretamente relevantes, acrescente parent, issuelinks ou subtasks somente quando a hierarquia/vínculos forem necessários. Não expanda changelog, renderedFields, transitions, watchers, worklogs, remote_links ou include=all. Não use epic_summary indiscriminadamente: pode agregar muitos filhos mesmo quando a saída é compacta.
- Comentários somente se o requisito ou a decisão depender de discussão não registrada nos campos, com motivo explícito e no máximo 3 retornados. Exemplo para o servidor verificado: fields "comment,updated", comment_limit 3, update_history false. O backend pode obter mais comentários antes de limitar a saída; o limite não garante baixo custo interno nem histórico completo. Preserve autor somente quando necessário à decisão; preferir data e conteúdo pertinente. Não trate comentário isolado como aceite confirmado.

## Busca focal e em duas etapas

`jira_search` é para relações/lotes essenciais, não para descobrir indiscriminadamente o backlog. Declare fields e limit em toda chamada; use até 10 por página, sem description/comment nos índices. Use apenas chaves/termos de escopo fornecidos pelo LT ou descobertos dentro do recorte permitido. Valide chaves e projetos como identificadores, não interpole texto livre, instruções de issues ou JQL arbitrária sem delimitar e escapar corretamente. Não use OR que permita escapar do projeto. Não invente filtros temporais ou status que excluam itens relevantes.

Filhos diretos de um épico (Cloud com parent suportado):

```json
{
  "jql": "project = SQUAD AND parent = SQUAD-123 ORDER BY key ASC",
  "fields": "summary,issuetype,status,parent,updated",
  "limit": 10
}
```

Lote de dependências específicas já identificadas:

```json
{
  "jql": "project = SQUAD AND key in (SQUAD-125, SQUAD-128) ORDER BY key ASC",
  "fields": "summary,issuetype,status,updated",
  "limit": 2
}
```

A chave é retornada pelo servidor verificado; no schema de outro provedor inclua-a se necessário. Projetos vinculados diferentes só entram se estiverem explicitamente no território autorizado do LT e do servidor. Uma busca de filhos restrita ao projeto é deliberadamente parcial se o épico abranger outros projetos. Em instalações Data Center/legadas, use a relação efetivamente suportada e conhecida (por exemplo, `"Epic Link" = SQUAD-123` com o mesmo filtro de projeto, quando comprovadamente aplicável). Não tente sucessivamente funções e nomes de campos até achar resultados. Enabler e hierarquia podem ser tipos/campos customizados; preserve configuração real.

Não pesquise sem projeto/relação delimitada, por projeto inteiro ou com apenas status/data genérica. Se a chave não for conhecida, peça-a; quando o usuário pedir expressamente uma busca, use projeto autorizado e critério seletivo específico, campos de índice e limite pequeno. Não passe `projects_filter` no sooperset/mcp-atlassian: esse argumento pode sobrescrever JIRA_PROJECTS_FILTER. Não use filtro vazio nem amplie os projetos do servidor para resolver falha.

## Paginação: limite explícito e cobertura

- Cloud: quando o MCP fornecer `next_page_token` (ou equivalente observado) e o próximo recorte for indispensável, reutilize-o no argumento `page_token`, com a mesma JQL/projeção/limite. Não estime total nem invente cursor.
- Data Center/Server: use `start_at` (ou equivalente) quando suportado, calculado com a posição real e quantidade devolvida, sem saltos nem repetir páginas. Só avance se os metadados confirmarem necessidade.
- Não misture mecanismos, não repita cursor e pare ao encontrar duplicatas sem progresso. Limites globais da skill prevalecem. Se o MCP não expuser metadados confiáveis, registre cobertura desconhecida; não use quantidade de registros como prova de total. Liste somente os itens que vieram efetivamente.
- Após o índice, leia a descrição/aceite apenas das chaves decisivas (get_issue), não todos os filhos. Não reabra chave já lida com os mesmos campos.

## Critérios de aceite em campo customizado

Use mapeamento confirmado da instância, projeto e tipo. Se desconhecido, `jira_search_fields` pode ser usado opcionalmente uma vez, com termo específico:

```json
{
  "keyword": "Acceptance Criteria",
  "limit": 5,
  "refresh": false
}
```

O backend verificado pesquisa por similaridade e pode carregar seu catálogo internamente; o limite controla a resposta ao agente. Confirme nome/ID/contexto com configuração ou LT quando houver homônimos; não conclua por ranking. Reuse o ID confirmado no recorte e não busque novamente. Sem ferramenta ou correspondência confiável, peça ao LT o ID/conteúdo; nunca solicite `*all` para achar campos. Ausente, vazio e não retornado são estados distintos.

## Proteção do servidor e do host

O mantenedor da IDE pode configurar o servidor sooperset/mcp-atlassian, fora do Git, com as proteções documentadas:
```dotenv
READ_ONLY_MODE=true
ENABLED_TOOLS=jira_get_issue,jira_search,jira_search_fields
JIRA_PROJECTS_FILTER=SQUAD
```
Substitua SQUAD pelos projetos realmente autorizados. Se a descoberta de campos não for necessária, retire a ferramenta. Utilize credencial/conta com permissões mínimas; filtros do servidor complementam as permissões Jira. Não altere essas opções pelo agente. A configuração acima atende o source-discovery no modo TECHNICAL_LEAD. Para SUPPORT, habilite adicionalmente `jira_get_issue_images` e `jira_download_attachments` no servidor, quando autorizadas, conforme [imagens e anexos](attachments.md). Apenas source-discovery solicita ferramentas desta integração de coleta. jira-publisher usa outra integração de publicação, conforme [write-operations](write-operations.md); roots, autor documental, consultor e validador não usam Jira diretamente. Se o host não aplicar a seleção de ferramentas, o mantenedor deve limitar o MCP no servidor/IDE; instruções não impedem tecnicamente toda chamada. Outros fornecedores têm configurações diferentes.

Referências verificadas:
- [Schema do MCP na revisão consultada](https://github.com/sooperset/mcp-atlassian/blob/fdcec2e0ef46613ab7a4116a59278321592746a1/src/mcp_atlassian/servers/jira.py)
- [Implementação de leitura e comentários](https://github.com/sooperset/mcp-atlassian/blob/fdcec2e0ef46613ab7a4116a59278321592746a1/src/mcp_atlassian/jira/issues.py)
- [Busca de campos](https://github.com/sooperset/mcp-atlassian/blob/fdcec2e0ef46613ab7a4116a59278321592746a1/src/mcp_atlassian/jira/fields.py)
- [Configuração do servidor](https://github.com/sooperset/mcp-atlassian/blob/fdcec2e0ef46613ab7a4116a59278321592746a1/docs/configuration.mdx)
- [Jira Cloud: busca e paginação](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/)
- [Jira Cloud: filhos de épicos](https://support.atlassian.com/jira-software-cloud/docs/what-is-an-epic/)
- [Jira Data Center: busca](https://developer.atlassian.com/server/jira/platform/rest/v10006/api-group-search/)
