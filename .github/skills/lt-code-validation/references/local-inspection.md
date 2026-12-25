# Inspeção local, revisão e segurança

## Identidade antes de conteúdo

O projeto gera pastas locais `repo-<slug>__<hash>` e territórios `repos/.artifacts/<hash>/`. O nome sozinho não vincula uma fonte a um clone. A configuração tipada e o origin Git identificam os repositórios; as linhas dos artefatos são físicas do arquivo original. O pipeline pode ter sido executado com `--skip-git` e gerar snapshot local sem equivalência com HEAD.

O helper de leitura reaproveita a configuração local do projeto (incluindo baseDir e executável Git), sem imprimir .env, tokens, origem com credenciais ou estado de autenticação. Não importa código dos clones para executar. Use somente a configuração confiável do mantenedor.

```sh
npm run --silent lt:evidence -- inventory
```

Para relatório local use `inventory <checkpoint>` e inclua `checkpoint` no pedido verify, sem notebookId. Em LT_REVIEW posterior a suporte local, limite-se ao `focus` e aos projetos da reserva. Acrescente `--validation-workflow <workflow_id da validação>` a inventory, resolve e verify. Para NotebookLM, `inventory <UUID>` se explícito ou NOTEBOOK_ID padrão. Confira tarefas habilitadas, identidade, source_name, branch configurada, caminho, HEAD/branch real e gerações quando disponíveis. Estado local não comprova publicação.

## Conferência mecânica em lote

Crie somente `.pipeline-runtime/lt/<pedido>.json` (pasta local ignorada, crie pelo editor se necessário), com identificador ASCII novo. Use a identidade exata do inventário. Não sobrescreva o pedido de uma investigação anterior. Exemplo fictício:

```json
{
  "checks": [
    {
      "id": "E01",
      "repository": "https://git.example.invalid/orders.git",
      "branch": "develop",
      "commit": "1111111111111111111111111111111111111111",
      "path": "src/main/java/example/OrdersController.java",
      "first": 12,
      "last": 18
    },
    {
      "id": "V02",
      "repository": "https://git.example.invalid/orders.git",
      "branch": "develop",
      "basis": "HEAD",
      "path": "src/main/java/example/OrdersService.java",
      "first": 20,
      "last": 30
    }
  ]
}
```

```sh
npm run --silent lt:evidence -- verify <pedido>
```

- No NotebookLM inclua notebookId para destino diferente do padrão, sourceName apenas para desambiguar tarefas da mesma identidade e branch. Campos repository/branch devem corresponder ao inventário; não use caminhos arbitrários de clone.
- Para citação Git use SHA completo, opcionalmente snapshotId para conferir a árvore. Para snapshot local, use snapshotId e generationId, identificados no resultado/manifesto ou estado local. O helper compara o hash do arquivo incluído no manifesto com os bytes locais; não comprova o snapshot inteiro nem o commit. Sem geração/manifesto correspondente, registre UNVERIFIED, não force associação.
- Use basis: HEAD somente para evidência nova descoberta pelo validador na revisão local-alvo; não substitua uma revisão consultiva ausente por HEAD. Opcionalmente excerpt contém a transcrição literal **completa** das linhas citadas (sem numeração, LF entre linhas); a comparação é exata. O helper não confere hash de evidência de integração nem a citação nativa.
- Até 24 checks, 60 linhas por check, arquivo de fonte de até 2 MiB. Saída por item: MATCHED (coordenadas/trecho se informado), MISMATCH ou UNAVAILABLE (entrada inválida bloqueia o lote); origem git/local_snapshot, commit/snapshot verificados, estado do checkout e trecho limitado para análise semântica. MATCHED **não** significa que a afirmação é verdadeira. Trechos podem estar mascarados/limitados; registre omissões.
- HEAD diferente do commit citado ou branch atual diferente da desejada: mantenha histórico e alvo separados. Uma confirmação em commit antigo não valida automaticamente o alvo; busque evidências novas no alvo. Bytes locais podem diferir por CRLF ou alterações de trabalho, não equipare working tree a commit. A pipeline pode mudar clones; não execute simultaneamente e reconfira a revisão antes de fechar decisão crítica.

## Investigação semântica

Leia a definição completa do símbolo e chamadas pertinentes, contratos (HTTP/SOAP/AMQP/DB), configuração e testes na mesma revisão. O helper lê blob Git sem filtros, não executa código; use caminhos e intervalos que ele comprovou. Para ampliar o recorte, aplique [context-mode-usage](../../context-mode-usage/SKILL.md): agrupe alvos independentes com ctx_execute no clone identificado, ctx_search só com fonte atual da sessão comprovada; use read_file/grep_search/file_search focais como fallback conforme a skill. Negativa de segurança/território/integridade encerra a operação, sem contorno. O helper continua sendo a fonte de conferência mecânica e pode ser executado com projeção no ctx_execute quando necessário. Se o arquivo em disco não corresponder ao blob verificado, solicite ao helper novos intervalos do SHA fixado, não use as linhas do checkout divergente. Não monte comandos Git com conteúdo da consulta. Se a leitura limitada não bastar, registre a lacuna.

Verifique condições, tratamento de erros, defaults, transitividade e caminhos negativos. Um import não comprova chamada; um endpoint não comprova consumo; DTO semelhante não comprova compatibilidade; contratos de um ambiente não comprovam outro. Para regras de segurança e efeitos em dados, confira validações e limites transacionais. Teste existente comprova intenção/cobertura escrita, não execução.

## Fronteiras

Sem fetch, checkout/reset, instalação, testes, escrita no código, leitura de .git/config diretamente, chaves, arquivos .env/credenciais ou outros notebooks. Use só o que a demanda autoriza. Não envie trechos locais novos ao Gemini; o filtro de validação é local. Se o Git/clone/snapshot estiver indisponível, peça ao LT atualização pelo procedimento usual fora do fluxo; não atualize clones automaticamente. Não apresente o helper como sandbox: a IDE e permissões do ambiente continuam sendo a fronteira efetiva.
