# Consultas ao NotebookLM pelo nlm

## Instalação para consultas

A publicação, a listagem de fontes e as perguntas usam o executável `nlm` do pacote `notebooklm-mcp-cli`. O projeto usa a versão 0.16.9. Siga o [setup](../README.md) e faça o login no perfil autorizado.

```sh
npm run setup
npm run nlm:login
npm run nlm -- notebook query --help
```

O helper respeita `NLM_BIN` e `runtime.binaries.nlm`. No Windows, aponte para o executável diretamente. Para selecionar o destino e as fontes, siga o [guia do catálogo](notebook-selection.md).

A consulta preparada usa `nlm notebook query` com `--json`, `--new-conversation`, `--timeout` e `--source-ids` quando há seleção vinculada. Cada pergunta leva o contexto explícito da rodada. A conversa manual pode reutilizar o histórico do notebook. Nenhum dos caminhos apaga conversas.

A CLI recebe a pergunta como argumento de processo. Em uma máquina compartilhada, verifique quem pode observar os argumentos antes de autorizar conteúdo sensível. O helper não imprime a linha de comando. A resposta JSON contém texto, identificador da conversa e evidências quando disponíveis. O helper confere a pergunta devolvida, sanitiza o conteúdo e mantém o registro local para recuperação.

## Revisão da resposta manual

Depois de gravar a resposta manual do nlm, o helper confere as citações localmente. Ele usa os manifestos das publicações concluídas do notebook e as partes verificadas por SHA-256. A seleção e o conteúdo remoto não são certificados por esse vínculo local. O empacotamento continua `hybrid` e o grafo continua `compact`. As consultas preparadas mantêm seu fluxo e a decisão do desenvolvedor.

O uso do MAI Code 2 requer autorização para enviar a pergunta, a resposta, os diagnósticos das coordenadas e trechos de código ao GitHub Copilot. Consome créditos. Configure uma conta autenticada com acesso ao modelo `mai-code-2`. O fluxo em duas etapas pode ser autorizado para um pedido manual novo.

```sh
npm run --silent consult -- smoke-01 --with-mai
```

Para conferir um pedido já respondido, use o subcomando de revisão. A primeira linha só confere as citações. A segunda também pede a consolidação ao agente. Ambas preservam a conversa e dispensam uma nova chamada ao NotebookLM.

```sh
npm run --silent consult -- review-mcp smoke-01
npm run --silent consult -- review-mcp smoke-01 --with-mai
```

O [perfil de revisão](../tools/mcp-code-review.agent.md) é um agente customizado do SDK do Copilot. A sessão é isolada, sem instruções do workspace ou memória compartilhada. O helper confere agente, provedor, modelo e ferramentas antes do envio. O agente recebe apenas os dados da revisão e linhas lidas diretamente dos objetos Git depois de verificar origem, commit, árvore e tipo do arquivo. O processo exclui caminhos restritos e linhas mascaradas. Os Markdown gerados, o grafo, os manifestos, as credenciais e o histórico de transporte ficam fora da revisão. A ausência de evidência em um recorte pode explicar uma dúvida ou uma classificação incorreta.

A seleção inicial de evidências usa até 40 arquivos e um orçamento de 48.000 bytes, contando 12 bytes de margem por linha. O seletor prioriza as pontas dos intervalos e as ocorrências de símbolos. A cada rodada distribui uma linha por arquivo da mesma prioridade. Com orçamento suficiente, inclui também o meio dos intervalos longos e o contexto vizinho. A ordem de desempate usa repositório, commit, caminho e linha. Alterar a ordem das citações não muda os blocos selecionados.

Uma referência sem arquivo pode orientar a busca quando traz um símbolo qualificado e um intervalo curto. O seletor procura o uso nas linhas visíveis de arquivos já citados ou o membro em um único caminho compatível com o nome qualificado do arquivo. A situação da citação original permanece inalterada. O recibo registra a versão da seleção e os hashes dos trechos enviados. O contador de omissões inclui linhas filtradas ou fora do orçamento e âncoras de arquivos indisponíveis ou acima do limite. Uma omissão não demonstra ausência de código.

### Como interpretar o parecer

As três modalidades usam o mesmo perfil. O parecer começa pela resposta consolidada, com as condições demonstradas, referências ao código e limites de execução. O revisor analisa a resposta anterior por afirmação.

| Seção | Quando usar |
| --- | --- |
| Erros | Uma passagem literal e a evidência Git são incompatíveis nas mesmas condições. O parecer explica o conflito e a correção. |
| Informações complementares | O código acrescenta um detalhe compatível com a resposta, por exemplo uma condição que delimita o alcance de uma regra. |
| Afirmações não verificadas e lacunas | Faltam elementos para decidir. O parecer indica qual trecho, configuração ou observação resolveria a dúvida. |

O agente devolve um objeto JSON por parágrafo. O [helper local](../tools/mcp-semantic-review.ts) monta o Markdown. Ele exige passagem original para registrar um erro e confere as citações literais na resposta que o agente recebeu. Cada parágrafo técnico, correção ou complemento precisa de referências resolvidas sem ambiguidade em linhas efetivamente enviadas pelo Git. O nome de um arquivo no grafo é insuficiente. Uma referência não pode atravessar linhas omitidas.

Desde a versão 3, o helper [identifica as afirmações](../tools/mcp-claim-ids.ts) na resposta sanitizada antes do envio. Cada passagem citável tem um ID como `A1` e a linha em que aparece. Frases repetidas recebem IDs distintos. As linhas de tabelas e blocos de código ficam inteiras. A divisão usa pontuação e quebras de linha, portanto uma passagem pode conter mais de uma afirmação. O revisor recebe o texto completo em ordem, inclusive o contexto sem ID.

Nas versões de 3 a 7, o agente indica as passagens em `claims`, por exemplo `["A1","A2"]`, e as evidências Git em `refs`. O helper recupera as citações literais na ordem da resposta. Usa o mesmo procedimento para alegações não verificadas. Uma lacuna sem afirmação anterior dispensa `claims`. O validador histórico aceita grupos se todos os IDs forem válidos e exibe uma única vez cada passagem do grupo. O formato atual rejeita o campo de transcrição livre `original`, IDs desconhecidos e IDs usados no campo errado.

O recibo contém o SHA-256 da resposta sanitizada em `semantic.answerSha256` e o índice em `semantic.claims`. Cada entrada guarda ID, linha a partir de 1 e posições `start` e `end` em unidades UTF-16, com início em zero e fim exclusivo. Os intervalos excluem espaços nas extremidades. Um ID localiza a passagem, e o leitor ainda precisa avaliar se ela foi interpretada em contexto.

Desde a versão 2, cada trecho contínuo de até 12 linhas recebe um identificador local à revisão, como `E1`. Os [blocos de evidência](../tools/mcp-evidence-ids.ts) chegam em `repositories[].blocks` e nas respostas bem-sucedidas de `git_evidence`. O mesmo repositório, commit, caminho e intervalo exato reutilizam o mesmo ID. Uma omissão inicia outro bloco. Consultas recusadas e pistas do grafo não criam IDs. A numeração segue a ordem de entrega e pode mudar entre revisões.

O agente copia os IDs para `refs`, por exemplo `["E1","E3"]`. O helper resolve cada ID no índice da revisão e mostra a origem e as linhas no parecer. Um ID desconhecido ou uma coordenada livre retém o parágrafo inteiro, mesmo junto de outro ID válido. O mapa `semantic.evidence` contém as coordenadas completas, sem duplicar o código no recibo. É possível reconstruí-lo com as provas iniciais de `git` e as decisões bem-sucedidas de `lookups` em ordem. As etiquetas e o agrupamento contam para os limites de bytes.

### Verificação de contradições

A partir da versão 8, o validador avalia cada objeção antes de incluí-la em Erros. O agente indica um único ID e uma parte literal única da passagem, incluindo as qualificações relevantes. No [confronto](../tools/mcp-claim-check.ts), os dois lados devem descrever o mesmo caso, observador e efeito. Uma garantia é incompatível com uma impossibilidade ou com um contraexemplo possível. Uma proibição é incompatível com um exemplo possível. Efeitos compatíveis ou incertos ficam pendentes. Uma tentativa e um resultado persistido são efeitos distintos.

O validador exige ainda uma âncora inteira na linha original de um bloco Git citado. Confere os trechos iniciais e as leituras bem-sucedidas com os hashes do recibo, em memória, sem novas consultas. As decisões ficam em `semantic.claimChecks`. Cada objeção suspensa cria uma pendência por linha do parecer e discrimina as passagens afetadas. Trechos agrupados ou sem confronto, inclusive em simulações com saídas antigas, ficam sujeitos a conferência. Os vínculos de cobertura da pergunta continuam independentes. As versões históricas permanecem disponíveis para reprodução fiel.

Os campos do confronto representam a interpretação do revisor. O validador confere o vínculo ao texto, a âncora e a incompatibilidade declarada. Cabe ao revisor justificar que o trecho tem esse sentido e que o caso é possível. A seção de localização mostra pistas separadas em `semantic.locationHints` quando a citação tem um alerta e há ocorrências literais de um nome qualificado no mesmo arquivo e revisão. O recibo mostra até oito ocorrências por localização e 128 por parecer. Quando há mais, o Markdown avisa e `semantic.locationHintsTruncated` fica verdadeiro. Uma pista por si só não corrige a citação nem refuta o comportamento.

A versão 9 mantém esse confronto e exige que a correção cite entre crases uma expressão literal da linha Git decisiva, com a âncora, ao menos dois termos, incluindo um identificador. A âncora pode ser um identificador qualificado por ponto. Uma expressão que só aparece em outra linha ou arquivo mantém a objeção pendente. `PROOF` identifica a falta de vínculo entre a correção e a linha. Essa verificação é textual. A relação causal e o significado da expressão exigem revisão semântica.

Se a transcrição omitir apenas ênfase simples ou dupla em prosa, a versão 9 aceita uma ocorrência inequívoca preservando a grafia e as posições originais. `restoredEmphasis` registra a recuperação no recibo. O recurso é conservador para código, caracteres escapados, operadores, palavras incompletas e repetições. As cópias históricas continuam usando a versão que emitiu o recibo.

Na versão 10, uma objeção que agrupa passagens continua pendente em todas elas. Para até 32 IDs distintos, o relatório pode destacar uma expressão Git para conferência em uma única passagem. Exige citação literal única na resposta, sem ambiguidade de ênfase entre os alvos, confronto compatível com as regras de oposição e uma única expressão distinta que satisfaça a prova na linha informada. Uma referência explícita a outro ID de afirmação na correção também impede a associação. O campo opcional `link` indica as posições e a referência dentro da pendência. A indicação não publica a acusação, não altera a cobertura e não conta como erro.

Na versão 11, o revisor vincula cada evidência ao Git antes de atribuir cobertura. Uma divergência de arquivo, repositório ou commit com um alvo localizado de mesmo nome na afirmação, ou de origem com o chamador de uma implementação homônima, retém a linha e registra `EVIDENCE_SCOPE`. O relatório aponta os IDs para conferência. Não substitui a referência nem atribui erro ao NotebookLM. Um item independente permanece disponível. O recibo contém `scopeChecks`, sem o código-fonte.

A verificação é estática e limitada aos trechos recebidos. Só associa a citação localizada a uma passagem única na linha. Procura, entre as referências do parágrafo, chamadas qualificadas cujo receptor corresponda ao nome do arquivo, admitindo a convenção de implementação com sufixo `Impl`. Um homônimo sem origem única aparece como `UNRESOLVED` para conferência, sem invalidar automaticamente comparações entre módulos. Nomes iguais não demonstram despacho, registro de injeção, contrato remoto nem execução. As versões até 10 mantêm a reprodução original.

Na versão 12, uma linha de `resposta` trata um requisito. Pode trazer uma afirmação simples com `texto` e `refs` ou uma lista `afirmacoes` de 1 a 32 itens. Cada item tem seu texto, seus blocos Git e, opcionalmente, uma passagem original em `claims`. O revisor separa efeitos independentes e mantém as condições e ressalvas junto de cada efeito. Se uma integração for a própria afirmação, os dois lados ficam juntos. A conferência de origem usa exclusivamente os blocos daquela afirmação. Uma prova incompatível retém apenas o item afetado. O validador preserva o JSON bruto e nunca reparte automaticamente texto ou referências comuns.

Em `coverage[].units`, `row` indica a linha e `part` a posição dentro da lista, ambas a partir de 1. `ANSWER` identifica afirmações aceitas, `GAP` as lacunas declaradas e `WITHHELD` os itens retidos com requisito reconhecível. Uma resposta aceita junto com uma retenção resulta em `PARTIAL`. Só retenções deixam o requisito em `MISSING`. Uma rejeição mantém `complete=false`. Uma lacuna explícita pode satisfazer o contrato formal sem resolver a dúvida técnica. A contagem de respostas mede afirmações aceitas. A separação depende do revisor, e a validação estrutural não garante que ele tenha encontrado todas as decisões. As versões anteriores mantêm a reprodução original.

A versão 13 preserva uma conclusão que faça referência a várias passagens originais, até 32 por afirmação. Uma passagem pode dar a condição e outra o efeito da mesma decisão. A referência a cada passagem precisa existir. Quando há alvos localizados de mesmo nome, a origem é conferida separadamente em cada passagem. Um acerto em uma delas não compensa uma divergência em outra. O recibo indica em `witnesses` os IDs incompatíveis. Uma passagem sem alvo localizável não fornece prova adicional. Continuam obrigatórios os blocos Git próprios e o vínculo com o fluxo. A regra se aplica somente às afirmações da resposta. Objeções continuam exigindo uma proposição única para publicação. O texto do perfil, as consultas permitidas e o formato enviado ao modelo permanecem iguais aos da versão 12.

O revisor investiga os requisitos e confere a resposta anterior antes de redigir a síntese. As conclusões e ressalvas necessárias para a decisão devem constar na síntese mesmo se uma objeção for suspensa. Apenas respostas e lacunas cobrem requisitos. O contexto fica separado e os vínculos servem para localizar os trechos que ainda exigem conferência. A instrução orienta o agente a citar símbolos e usar os blocos de evidência para gerar as referências de arquivo e revisão. A seleção de blocos continua sendo responsabilidade do revisor.

A consulta por linha começa até 15 linhas antes do centro indicado. Para continuar sem sobreposição, o agente pode pedir a última linha recebida mais 16. Se o centro ultrapassar o fim do arquivo, só se aceita a continuação adjacente a um trecho já entregue do mesmo repositório, revisão e caminho. A leitura devolve apenas as linhas restantes permitidas. A consulta consome o orçamento habitual.

### Cobertura da pergunta

A versão 5 usa o formato de erros da versão 3. Para cada erro, o revisor indica as afirmações em `claims`, as evidências em `refs` e explica em `texto` o conflito e a correção. A versão 4 permanece disponível para reproduzir recibos antigos com os campos adicionais `condicao` e `contradicao`.

O helper divide a pergunta sanitizada em trechos numerados `R1`, `R2` e assim por diante. A divisão segue frases e linhas, inclusive títulos. Blocos de código cercados ficam disponíveis como contexto sem receber um ID por linha. O perfil pede ao revisor que confira todos os pedidos de cada trecho, inclusive os que a resposta anterior omitiu. Uma frase pode conter vários pedidos. Cada ID se refere ao trecho inteiro.

Em `resposta`, o campo `requisitos` lista os IDs atendidos pelo parágrafo. Em `nao_verificada`, ele associa uma lacuna ao pedido correspondente. A mesma passagem pode receber vários parágrafos. O revisor separa em `contexto` as passagens que fornecem apenas cenário, formato ou instruções. O parecer mostra essa decisão e o texto sanitizado de cada trecho para permitir conferência. O helper vincula somente itens aceitos. Erros e complementos não contam como resposta.

A versão 6 mantém o perfil e a entrada usados na versão 5. Se o modelo também indicar `requisitos` em um erro ou complemento, o helper verifica todos os IDs e identifica a relação no parecer. Esses itens continuam fora da contagem de respostas e lacunas. Comentários em texto numa linha de contexto ficam apenas em `semantic.raw`. O helper verifica os IDs e sinaliza qualquer conflito com uma resposta ou lacuna. A versão 5 retinha esses itens por inteiro. Os recibos originais permanecem vinculados à versão que os gerou.

A versão 7 conserva as regras de evidência e o perfil. Para uma lacuna (`nao_verificada`), a ausência de `refs` equivale a `[]`. Em `contexto` admite-se o campo adicional `refs` apenas como lista vazia. Os demais campos e identificadores continuam sujeitos à validação. Só as linhas aceitas registram esses ajustes em `semantic.normalizations`, com linha e código. O texto original permanece em `semantic.raw`. Uma ressalva aceita pode tornar parcial um trecho antes classificado como respondido.

Em `semantic.rejections`, cada rejeição registra a linha, o código específico e os IDs reconhecidos em `mentioned`. O parecer destaca quais desses trechos ficaram sem vínculo aceito. Essa associação serve para investigar a falta de cobertura. Uma menção rejeitada nunca conta como resposta, contexto ou lacuna. Se o JSON for inválido, o validador isola a linha, sem tentar repará-la ou atribuir IDs ao conteúdo. Conte rejeições e pendências de cobertura separadamente.

| Estado em `semantic.coverage` | O que foi registrado |
| --- | --- |
| `ANSWERED` | Pelo menos um parágrafo de resposta com evidência identificada. |
| `PARTIAL` | Resposta e lacuna para o mesmo trecho. |
| `GAP` | Apenas uma lacuna explícita. |
| `CONTEXT` | O modelo classificou o trecho como contexto. |
| `MISSING` | Nenhum vínculo aceito para o trecho. |
| `CONFLICT` | O modelo classificou o trecho como contexto e também como pedido. |

O recibo registra em `semantic.questionSha256` o hash da pergunta sanitizada. Cada entrada de `semantic.coverage` contém o ID, a linha, os mesmos tipos de posição UTF-16 usados em `semantic.claims` e os números das linhas em `semantic.raw` associados a cada decisão. O modelo recebe os mesmos limites de leitura, sem uma segunda chamada automática.

O recibo conserva a saída sanitizada do modelo em `semantic.raw`, seu hash, as contagens por seção e a lista `semantic.pending`. Os motivos `FORMAT`, `QUOTE` e `EVIDENCE` indicam formato inválido, passagem ausente ou divergente e evidência insuficiente, respectivamente. `REQUIREMENT` identifica a linha do modelo com um vínculo ausente ou inválido. `COVERAGE` indica o ID do trecho sem vínculo ou com classificações conflitantes. `CONTRADICTION` é específico da versão 4 e indica demonstração ausente ou repetida. O reprocessamento local das versões 1 a 6 preserva suas regras originais.

Sem conclusão aceita ou com pendências, o parecer informa que é parcial. `semantic.complete` indica uma resposta estruturalmente válida e pode coexistir com lacunas declaradas. Os vínculos permitem verificar omissões e a classificação de contexto. A avaliação da correção e da cobertura de cada pedido dentro da frase continua sendo semântica.

O mesmo pedido e modalidade reutilizam a revisão anterior, inclusive as geradas com o perfil antigo. Uma mudança de perfil não desencadeia cobrança automática.

### Revisão com consultas ao Git

O modo `--with-mai` mantém a sessão sem ferramentas. Se a autorização incluir leituras adicionais pelo modelo, escolha `--with-mai-git` no lugar dele. Para uma resposta arquivada, execute apenas a primeira linha. A segunda é um exemplo para uma consulta manual nova.

```sh
npm run --silent consult -- review-mcp smoke-01 --with-mai-git
npm run --silent consult -- smoke-02 --with-mai-git
```

O modelo dispõe somente de [git_evidence](../tools/mcp-git-lookup.ts). Ele pode indicar um arquivo pelo caminho relativo ou nome, uma linha ou trecho literal e o repositório para distinguir homônimos. Só são elegíveis os caminhos de código e configuração autorizados no lote. O helper resolve as coordenadas, lê os objetos dos commits congelados e conserva os números de linha originais. Não há terminal, busca remota, leitura da árvore de trabalho nem escolha de revisão pelo modelo. Os clones locais podem estar offline.

Cada revisão admite até oito consultas adicionais, com até 40 linhas por consulta e 24 KiB de resultados com código no conjunto. Tentativas inválidas, ambíguas ou repetidas também gastam uma consulta. A sessão limita os turnos do modelo a nove, incluindo a resposta. O consumo de créditos varia com os turnos e o volume processado. A primeira submissão em cada modo é independente e paga. Repetir o mesmo modo recupera a revisão gravada ou indica a reserva pendente. Trocar de modo autoriza uma nova submissão.

### Revisão com o MCP nativo do CodeGraph

O modo `--with-mai-graph` acrescenta consultas estruturais às leituras do Git. Requer o pacote `@optave/codegraph` 3.17.0 instalado pelo setup ou disponível no PATH via npm, além de autorização para enviar ao Copilot os nomes e as posições dos símbolos encontrados. O primeiro uso deste modo para o pedido gera uma revisão paga independente. Para um par arquivado, use o comando abaixo.

```sh
npm run --silent consult -- review-mcp smoke-01 --with-mai-graph
```

O helper inicia `codegraph mcp` por stdio com um registro temporário restrito aos repositórios autorizados. Confere o servidor, a versão e as operações antes de enviar a pergunta ao MAI. A sessão do modelo recebe apenas `git_evidence` e quatro ferramentas que encaminham solicitações específicas ao servidor local.

| Ferramenta do MAI | Operação nativa | Resultado |
| --- | --- | --- |
| `graph_find_symbol` | `where` | Definições do símbolo |
| `graph_callers` | `query` | Chamadores diretos |
| `graph_callees` | `query` | Chamadas diretas |
| `graph_impact` | `fn_impact` | Dependentes em até dois níveis |

As quatro ferramentas compartilham oito consultas e 16 KiB de respostas com coordenadas. Cada consulta seleciona até cinco definições e seis vizinhos por lista ou nível. O orçamento do Git continua separado, com oito consultas e 24 KiB. Há até 17 turnos do modelo. Recusas e buscas sem resultado também gastam tentativas. O recibo permite verificar quais operações retornaram coordenadas e o tempo de construção de cada índice utilizado.

Nos três modos de revisão pelo MAI, os trechos iniciais, as buscas Git e o índice do CodeGraph usam a codificação de cada arquivo no manifesto verificado do lote. O helper confere o `raw_sha256` dos bytes originais antes de convertê-los para UTF-8, mesmo se `sourceEncoding` mudou desde a publicação. Em lotes antigos sem esse campo de codificação, exige UTF-8 válido. Uma divergência de hash, codificação ou número de linhas impede o uso do arquivo como evidência. Linhas sanitizadas no envio permanecem ocultas.

Na primeira busca por repositório, o helper cria uma projeção temporária dos objetos Git autorizados. Ele verifica origem e árvore, aplica as máscaras antes de indexar e preserva a numeração original. O índice local é independente do grafo compacto enviado ao notebook. Ele fica disponível durante a revisão e é descartado ao encerrar a sessão. A ferramenta só retorna coordenadas do escopo permitido. A construção do índice sob demanda pode aumentar a duração da revisão.

Chamadas indiretas, injeção de dependências, fronteiras HTTP e mensageria podem deixar relações incompletas. Ausência de uma aresta não exclui um chamador. Confirme as pistas no código e confira as duas pontas das integrações. Se o servidor estiver indisponível, confira a instalação antes de iniciar uma revisão. Uma falha durante a busca deixa uma lacuna na evidência.

Os arquivos permanecem em `.pipeline-runtime/consultations/`.

| Arquivo do pedido | Conteúdo |
| --- | --- |
| `<id>.question.json` | Vínculo da pergunta antes de consultar o nlm |
| `<id>.citations.json` | Coordenadas por linha da resposta, motivos, contagens e hashes. Uma nova análise com resultados diferentes mantém a primeira e acrescenta o hash ao nome |
| `<id>.review.started` | Reserva exclusiva da revisão com trechos iniciais, com hashes e intervalos Git |
| `<id>.review.json` e `<id>.review.md` | Recibo, uso informado pelo SDK e consolidação separada da resposta original |
| `<id>.git.review.started`, `<id>.git.review.json` e `<id>.git.review.md` | Reserva, recibo e parecer do modo com consultas. O recibo inclui limites, decisões, bytes, coordenadas e hashes das leituras adicionais |
| `<id>.graph.review.started`, `<id>.graph.review.json` e `<id>.graph.review.md` | Reserva, recibo e parecer da revisão com Git e CodeGraph. O recibo separa as operações nativas e as leituras de código |

`LOCATED` exige repositório, commit compatível, caminho, intervalo original coberto e símbolo indexado presente. `PARTIAL` indica uma localização com ressalvas. `AMBIGUOUS` conserva candidatos. `UNRESOLVED` indica dados insuficientes, caminho indisponível ou restrito. `INVALID` aponta conflito verificável como intervalo invertido. O detector reconhece referências textuais com linhas, como `lib/file.ts L10–L15`, `file.py:7` ou `linhas 4 a 8`. Ignora blocos de código e índices de citações da interface. Contagens de coordenadas não medem a correção de uma resposta.

Sem publicação compatível, confira o escopo antes de prosseguir. Uma ausência de escopo, evidência Git insuficiente, resposta parcial, entrada excessiva ou configuração de modelo incompatível impede a submissão paga. O resultado original fica preservado. `REVIEW_REUSED` indica recuperação. Em `REVIEW_RESERVED`, preserve a reserva e confira o efeito da tentativa. `PRIOR_AUDIT_ONLY` identifica uma revisão anterior a uma mudança no diagnóstico local.

### Lote congelado

Para pedidos antigos sem vínculo prévio da pergunta, confira os hashes do pedido e da resposta no arquivo de controle do ensaio. Use `review-mcp <id> --scope <lote>` e acrescente `--with-mai`, `--with-mai-git` ou `--with-mai-graph` conforme o envio autorizado. O operador fornece `<lote>.scope.json` no mesmo diretório das consultas. Ele deve vir do controle local confiável do ensaio. A resposta nunca seleciona o escopo.

- `notebookId` é o UUID do pedido. `root` é a raiz absoluta da geração que contém `repos/`.
- `projects` contém um registro por projeto. Use `territory` e `generation` de `repos/.artifacts/<territory>/<generation>/`, `manifest` igual ao SHA-256 de `JSON.stringify(JSON.parse(conteudoManifesto))`, `clone` igual ao nome da pasta do clone gerenciado e `source` e `identity` iguais a `source` e `repo_identity` do manifesto.
- Se houve cópias sanitizadas, informe `upload.directory` com o caminho absoluto e `upload.digests` com o mapa de nome de arquivo para SHA-256 de todas as partes enviadas. Diferenças são aceitas apenas no conteúdo de linhas de código numeradas. Essas linhas também são retiradas dos trechos Git.

## Diagnóstico e consulta manual

Use `NOTEBOOK_ID` ou autorize UUIDs adicionais em `CONSULT_ALLOWED_NOTEBOOK_IDS`. Destinos isolados ou reservados para evidências ficam fora do envio manual. Confirme a conta e o catálogo sem submeter uma pergunta.

```sh
npm run doctor
npm run --silent consult -- list-notebooks
```

Para um teste autorizado, salve um pedido com nome inédito, por exemplo `.pipeline-runtime/consultations/smoke-01.json`.

```json
{
    "question": "Quais projetos e revisões estão disponíveis nas fontes? Cite evidências e indique limitações.",
    "timeoutSeconds": 300
}
```

```sh
npm run --silent consult -- smoke-01
```

O campo opcional `notebookId` escolhe outro UUID permitido. A consulta manual usa as fontes padrão do notebook. Use uma preparação para restringir o conjunto. O resultado indica `provider: "nlm"`. O comando local `review-mcp` mantém o nome por compatibilidade e aceita respostas manuais novas e arquivadas.

## Diagnóstico e limites

Reutilizar o mesmo nome recupera o registro existente. Em `NLM_START`, confira a instalação e o armazenamento do perfil. Em `NLM_ARGUMENTS`, confira o executável e o limite de argumentos do Windows. O helper recusa uma seleção que não caiba integralmente, sem dividir a pergunta. Para falhas de autenticação, confirme o perfil com `npm run nlm:login`.

`NLM_EXIT`, `NLM_IO`, `NLM_PROTOCOL`, `NLM_ENCODING`, `OUTPUT_LIMIT` e `TIMEOUT` podem ocorrer após o envio. Preserve a reserva e o diagnóstico. Para pedidos preparados, `recover-prepared` lê o registro sem repetir a consulta. Uma tentativa incerta continua bloqueada. Veja o [fluxo de recuperação](workflow-lifecycle.md).

O limite de transporte é 8 MiB em UTF-8. O prazo padrão é de 300 segundos, configurável entre 30 e 600, com 30 segundos adicionais para o processo. A pergunta admite até 3.500 caracteres. O helper não corta a resposta para adequá-la ao contexto do agente.

## Validação determinística e projeção

O status OK indica que o helper recebeu uma resposta utilizável. A CLI não confirma a completude da resposta do serviço. Citações sem mapa nativo permanecem NOT_CHECKED. Registros históricos conservam o status e o Markdown originais.

Após retorno utilizável, o consultor usa project-prepared para obter um índice de seções e diagramas, indicadores de consistência de rótulos E, mapa nativo quando comparável e validação de sintaxe Mermaid quando disponível. O helper trabalha sobre a referência validada (hash, raiz, reserva, destino); não carrega política de destino, consulta o Google ou modifica o journal. A precisão semântica permanece NOT_MEASURED; o percentual de referências estruturais não comprova coordenadas. Em LT, lt:evidence verify acrescenta coordinate_checks: matched / total, incluindo checks conflitantes e indisponíveis. Não amplia a autorização do consultor para acessar clones.

### Instalação opcional do parser Mermaid (operador)

O parser usa uma instalação separada de Playwright e Mermaid. Com Chrome instalado, execute os comandos abaixo conforme a política local.

```sh
npm install --prefix .pipeline-tools/notebooklm-validation --no-save --no-package-lock --ignore-scripts playwright@1.66.0 mermaid@12.4.1
```

O parser roda em Chrome headless efêmero, sem perfil Google, sem renderizar o diagrama, com página offline e requisições bloqueadas. Não é iniciado quando não há diagramas. Limites: até 12 diagramas de 64 KiB por índice, prazo limitado; diretivas/configurações de diagrama não são executadas. Sem parser ou runtime compatível, ou se o limite for excedido, o resultado é NOT_CHECKED; o texto permanece disponível integralmente. Não instale automaticamente em uma demanda. O CI inclui um smoke com sintaxe válida/inválida, sem Google.

### Leitura e validação de consulta já armazenada

Na raiz do checkout, usando a referência exata original:

```sh
npm run --silent consult -- project-prepared <request_id> <sha256> --root-agent agent-root --source-receipt-id <source_receipt_id> --unit index
```

Troque apenas a unidade por mermaid-N/section-N observado, answer ou evidence e siga --offset com next_offset até null. O teto de 8 KiB inclui o JSON ASCII-safe, sem truncamento silencioso; inline_mermaid só contém um diagrama inteiro. A lista units pode omitir entradas (omitted_units explícito). O parser é chamado apenas na projeção index; leia o índice uma vez e reutilize. O retorno de transporte é preservado mesmo quando a avaliação estrutural identifica problemas. O consultor avalia a sustentação conforme o pedido e não pode declarar confiabilidade percentual genérica. As métricas estruturais reconhecem convenções Markdown/rótulos E e são limitadas a elas; não identificam relações sem evidência.

### Validação por modo de investigação

O índice inclui `validation.mode_validation` a partir do modo vinculado à preparação, para todos os dez modos de investigação. Os achados são solicitados como registros Markdown V1 (V01, V02, campos nomeados por linha) conforme [modos de investigação](../.github/skills/notebook-grounding/references/investigation-modes.md), sem duplicar a resposta. O mesmo leitor funciona para browser e MCP, sem consulta adicional ou dependência nova. A validação comum e o parser Mermaid continuam independentes.

As métricas medem registros observados com estrutura completa, campos base/condicionais declarados e conhecidos, campos de evidência com IDs E declarados univocamente e referências individuais resolvidas. Há checks de ordem/igualdade literal de fronteiras por trilha, enumerações, campos específicos de protocolo HTTP/SOAP/AMQP, coordenadas sintáticas de código e menções a R/AC vinculados ao intake LT. Nenhuma dessas medidas demonstra cobertura real de integrações, existência de um caminho no código, execução ou correção de uma conclusão. O leitor nunca executa dados do modelo. A ausência de registros retorna NOT_CHECKED e percentuais de registros null; respostas antigas não são reclassificadas e seu transporte permanece intacto. Lacunas de campos/referências produzem PARTIAL estrutural e amostra limitada de issues (omitted_issues preserva a contagem restante). O percentual de acurácia semântica continua null.
