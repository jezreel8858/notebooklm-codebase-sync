# Contexto inteligente do NotebookLM

## Preparação e reversão

Use um segundo notebook comum, vazio, sob a conta autorizada. O operador obtém os UUIDs e confere a conta da CLI e o perfil do navegador. A pipeline não cria notebooks. Preserve IDs já autorizados ao preencher a lista.

```dotenv
NOTEBOOK_ID=<UUID_BASELINE>
NOTEBOOK_INTELLIGENT_ID=<UUID_EXPERIMENTAL>
CONSULT_ALLOWED_NOTEBOOK_IDS=<UUID_EXPERIMENTAL>
NOTEBOOK_QUERY_MODE=baseline
NOTEBOOK_INTELLIGENT_PACKAGING=consolidated
```

O UUID experimental precisa ser válido, distinto do padrão, permitido e ausente de `EVIDENCE_ISOLATED_NOTEBOOK_IDS`. Mantenha os projetos no mesmo pipeline.config.ts. Para confirmar a configuração e o plano local, use

```sh
npm start -- --publication-target intelligent --validate-only
npm start -- --publication-target intelligent --dry-run
```

Com autorização do operador para o conteúdo, publique no destino pretendido. Os dois comandos abaixo executam publicações reais.

```sh
npm start -- --publication-target baseline
npm start -- --publication-target intelligent
```

A opção explícita inclui apenas os projetos associados a NOTEBOOK_ID. Os filtros `--group` e `--repo` restringem a execução dentro desse escopo. Sem a opção, a pipeline conserva todos os destinos originais. `--skip-upload` permite gerar arquivos locais. Geração local e execução parcial podem deixar o catálogo de integrações sem confirmação conjunta. Confira publication.json antes de comparar. A seleção experimental reutiliza as cópias locais e perfis. Os estados, diretórios de gerações, recibos de transporte e limites de capacidade seguem o notebook de publicação.

Para testar, altere `NOTEBOOK_QUERY_MODE=intelligent` e inicie outra investigação comum. Para voltar, use `baseline` ou retire a variável. A mudança vale para demandas novas e não publica fontes. O modo convencional mantém o seletor de notebooks, inclusive com vários destinos autorizados. Uma indicação explícita aceita pela política prevalece. Fora do destino experimental ativo o modo efetivo é baseline. A retomada usa o UUID e modo fixados, com nova conferência de autorização. Consulte [continuidade](workflow-lifecycle.md) e [armazenamento](workflow-storage.md). Reinicie o servidor workflow-contract atualizado e use o upgrade oferecido para uma versão anterior compatível.

## Decisão de arquitetura

Preservamos um notebook comum por estratégia para permitir perguntas entre projetos. O resolvedor em `src/application/context/` usa publicações confirmadas, manifestos, fatos e relações do reconciliador. Dispensa novo banco, agente e chamada de IA. Só lê os caminhos das gerações do catálogo e os escopos associados em `repos/.artifacts` e `repos/.integrations` na raiz do workspace. Os manifestos incluem o índice local de símbolos quando disponível. O leitor limita cada arquivo a 64 MiB. Projetos sem dados utilizáveis permanecem disponíveis para seleção manual.

No perfil consolidated, o documento inclui todas as seções. Para experimentar hybrid, mude `NOTEBOOK_INTELLIGENT_PACKAGING=hybrid` e repita somente a publicação explícita experimental. A mesma operação com consolidated desfaz a troca. A estratégia participa da identidade da geração. Código e contexto têm chaves distintas por categoria e parte. O código preserva linhas e referências. O contexto reúne índice, módulos, cobertura, grafo e integrações disponíveis. O índice aponta para as evidências produzidas no código. Uma geração somente de grafo carece de código. Os perfis existentes podem excluir testes, documentos ou configurações.

## Descoberta e diagnóstico

No lote comum `prepare-context`, a listagem e o preflight conferem disponibilidade. Em REFINE_PROMPT use o [contrato do especialista](../.github/skills/prompt-engineering-patterns/references/prompt-contract.md#seleção-de-contexto). Para um diagnóstico local com catálogo experimental já obtido, um operador pode executar no PowerShell

```powershell
'{"intent":"http","terms":["client.ts","/api/orders"]}' | node tools/consult-notebook.ts resolve-context <hash-de-fontes>
```

Use o hash real e, em fluxo durável, acrescente as flags da tentativa. O helper lê apenas os sinais via stdin. Extraia do sistema funcional, camada, erro ou chamado nomes verificáveis de projeto, repositório, arquivo, símbolo, operação, serviço, rota ou fila. Evite mensagem bruta. `environment` filtra o escopo e `revision` restringe o projeto inicial a um prefixo hexadecimal de commit de pelo menos sete caracteres. Cada vizinho precisa corresponder à revisão própria publicada. Uma relação estática não comprova execução em produção.

A política considera um salto nos dois sentidos, até oito projetos. Erros visuais ficam nos projetos diretos. HTTP, SOAP e AMQP filtram o protocolo. Arquitetura prioriza contexto quando a publicação híbrida oferece as duas categorias. Para causa raiz inclua o código das pontas pertinentes. Confira `recommended_groups`, `coverage_gaps` e `ambiguities`. Sem correspondência confiável, examine os candidatos e escolha manualmente ou use o conjunto amplo autorizado. Para ampliar, use pergunta complementar no mesmo escopo e uma nova escolha, incluindo os grupos a manter. A falta de relação não prova independência.

- Destino indisponível exige conferir UUIDs, permissões, allowlist e conta. Não há troca automática para o padrão.
- Manifesto ou catálogo divergente exige reconciliar a publicação e obter outra seleção. Não edite journals. Com base de artefatos fora do workspace, o resolvedor sinaliza indisponibilidade.
- Em falta de capacidade, confira o limite incluindo a geração anterior e as novas partes antes de republicar. Não remova fontes para contornar uma pendência.
- Uma reserva incerta exige recuperação da mesma referência. A decisão humana G11 continua obrigatória.

Veja o [protocolo comparativo A–E](../eval/context/README.md). A homologação do Gemini real, do navegador e do host do agente cabe ao operador.

## Contexto do provedor local

A resolução local reutiliza a normalização e os sinais estruturais. A disponibilidade vem de gerações verificadas no mesmo SQLite, separada das publicações confirmadas usadas por NotebookLM. Grupos sem destino permanecem isolados por grupo e ambiente. Uma seleção humana não amplia a autorização de inferência. Consulte o [guia de operação e segurança](local-artifact-intelligence.md) e o [benchmark entre provedores](../eval/providers/README.md).
