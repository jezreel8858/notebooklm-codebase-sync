# Consultas NotebookLM com Chrome e Playwright

O helper de terminal reserva o pedido antes de consultar e permite recuperar o resultado pelo mesmo identificador. Há dois caminhos que compartilham o perfil e o bloqueio local do Chrome.

| Operação | Integração | Histórico |
| --- | --- | --- |
| `check` sem UUID | MCP local, `notebook_check` em `NOTEBOOK_ID` | Somente leitura |
| `consult -- <pedido>` manual | MCP local, `notebook_query` | `continue`, preserva a conversa |
| `check <uuid>`, `list-sources ... --preflight` | Worker Playwright e inventário do projeto | Diagnóstico para `fresh`, sem envio |
| `prepared` | Worker Playwright com plano de fontes, reserva e autorização de limpeza | `fresh` |

O MCP da versão 0.1.1 não aceita `sourcePlan` e seu padrão `fresh` pode excluir o histórico. O projeto envia `continue` explicitamente nas duas chamadas MCP. O fluxo preparado mantém seleção, restauração, inspeção e recuperação pelo worker. A publicação de fontes continua usando a CLI `nlm`.

## Instalação para consultas

Use somente se permitido pelas políticas do Google e do ambiente. Não use perfil pessoal principal, não automatize senha/MFA, não contorne CAPTCHA, acesso ou limites. Se o navegador/conta recusar a operação, pare. Instale o Chrome por canal aprovado da organização.

O `npm ci` da raiz instala o servidor `notebooklm-browser-mcp-cli@0.1.1`, o SDK cliente e o Zod fixados no lockfile. O processo local usa Node.js e stdio, sem instalação global ou download durante a consulta. A instalação de Playwright no prefixo separado continua necessária para o login e o worker preparado.

```sh
npm ci
npm install --prefix .pipeline-tools/notebooklm-browser --no-save --no-package-lock --ignore-scripts playwright@1.66.0
node tools/consultation-browser-worker.ts login
```

Entre manualmente na conta correta na janela aberta; pressione Enter para fechar. O perfil persiste em `.pipeline-runtime/notebooklm-browser/profile`, ignorado pelo Git. Proteja esse diretório como credencial, não sincronize, copie ou envie seu conteúdo. O lock local por perfil rejeita operação simultânea (BROWSER_BUSY), sem fila/reenvio; o Chrome mantém seu próprio controle do perfil. Não apague locks, cookies ou reservas para contornar erro. O operador instala o Playwright localmente para habilitar a consulta. Os procedimentos de publicação de fontes estão no [README](../README.md).

### Login manual no Windows

No Windows, a homologação usou o Chrome instalado, aberto diretamente pela pessoa para o login no perfil dedicado. O Google pode recusar o login em navegadores controlados por software. [Orientação do Google](https://support.google.com/accounts/answer/7675428?hl=pt-BR)

Na raiz do checkout, com os helpers fechados, use o PowerShell:

```powershell
$perfilNotebook = Join-Path (Get-Location) '.pipeline-runtime\notebooklm-browser\profile'
if (Test-Path (Join-Path (Split-Path $perfilNotebook) 'profile.lock')) { throw 'Perfil ocupado pelo helper' }
$chromeNotebook = Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'
& $chromeNotebook "--user-data-dir=$perfilNotebook" --new-window 'https://notebook.google.com/'
```

Entre na conta autorizada, abra o notebook de destino e use o menu **Sair** do Chrome dedicado. O fechamento da última janela pode deixar o processo ativo em segundo plano. Depois da saída, execute o `check` em headless para confirmar o acesso e o destino antes da consulta.

## Revisão da resposta manual

Depois de gravar a resposta manual do MCP, o helper confere as citações localmente. Ele usa os manifestos das publicações concluídas do notebook e as partes verificadas por SHA-256. A seleção e o conteúdo remoto não são certificados por esse vínculo local. O empacotamento continua `hybrid` e o grafo continua `compact`. As consultas preparadas mantêm seu fluxo e a decisão do desenvolvedor.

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

Na primeira busca por repositório, o helper cria uma projeção temporária dos objetos Git autorizados. Ele verifica origem e árvore, aplica as máscaras antes de indexar e preserva a numeração original. O índice local é independente do grafo compacto enviado ao notebook. Ele fica disponível durante a revisão e é descartado ao encerrar a sessão. A ferramenta só retorna coordenadas do escopo permitido. A construção do índice sob demanda pode aumentar a duração da revisão.

Chamadas indiretas, injeção de dependências, fronteiras HTTP e mensageria podem deixar relações incompletas. Ausência de uma aresta não exclui um chamador. Confirme as pistas no código e confira as duas pontas das integrações. Se o servidor estiver indisponível, confira a instalação antes de iniciar uma revisão. Uma falha durante a busca deixa uma lacuna na evidência.

Os arquivos permanecem em `.pipeline-runtime/consultations/`.

| Arquivo do pedido | Conteúdo |
| --- | --- |
| `<id>.question.json` | Vínculo da pergunta antes de consultar o MCP |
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

## Diagnóstico e consulta manual por MCP

Use o `NOTEBOOK_ID` configurado pelo operador. Para permitir outros destinos manuais, acrescente os UUIDs em `CONSULT_ALLOWED_NOTEBOOK_IDS`. O servidor recebe apenas o UUID autorizado da operação. O helper mantém o perfil dedicado, mesmo que existam variáveis globais `NOTEBOOKLM_BROWSER_HOME` ou `NOTEBOOKLM_BROWSER_IDS`. Destinos isolados ou reservados para evidências ficam fora do envio manual.

Antes de consultar, faça o diagnóstico somente leitura do notebook padrão.

```sh
node tools/consultation-browser-worker.ts check
```

Confira `provider: "mcp"`, `query_submitted: false`, `selected_sources`, `source_selection.reason`, `history_stable` e `composer_idle`. A consulta manual precisa de todas as fontes selecionadas. O diagnóstico verifica a prontidão e não comprova a qualidade da resposta.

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

O campo opcional `notebookId` escolhe outro UUID permitido. O histórico pode influenciar a resposta. Configurações antigas de `CONSULT_BROWSER_HISTORY` são ignoradas. O MCP usa Chrome sem janela, desativa pesquisa na Web e Google Drive e mantém o tamanho de resposta salvo. `CONSULT_BROWSER_HEADLESS` continua valendo para o worker preparado.

Reutilizar o mesmo nome recupera o registro local, inclusive se a tentativa terminou com efeito incerto. Em `MCP_TRANSPORT` ou `MCP_PROTOCOL`, preserve a reserva e confira a conversa antes de decidir como prosseguir. Em `MCP_START` ou `MCP_VERSION`, verifique a instalação com `npm ci`. Não há reenvio automático nem troca de provedor. O resultado manual indica `provider: "mcp"` e conserva as referências sanitizadas. A captura pode ser parcial se a cópia nativa divergir do conteúdo visível.

## Limpeza automática do chat

Para dispensar a limpeza manual, o operador pode autorizar uma vez cada notebook no `.env` local. Use o UUID do destino escolhido e separe vários UUIDs por vírgula. Exemplo com um ID fictício

```dotenv
CONSULT_BROWSER_CLEAR_HISTORY_IDS=11111111-2222-3333-4444-555555555555
```

**Essa permissão autoriza excluir todo o histórico privado da conta conectada naquele notebook**, inclusive conversas manuais. Use apenas destinos cujo histórico seja descartável. O perfil dedicado isola a sessão local, mas a conversa pertence à conta. A lista vazia, inválida ou ausente desativa a exclusão. A autorização de consulta continua independente.

`check <uuid>` e `list-sources ... --preflight` apenas diagnosticam a possibilidade de limpeza. Consultas manuais, inspeção e recuperação preservam o histórico. Uma consulta preparada com fontes vinculadas prefere o chat já vazio ou o controle de nova conversa. Na ausência deles, o worker confere destino, inventário, reserva, histórico e compositor antes de usar **Configuração do notebook → Excluir histórico de conversa**. Só confirma uma caixa identificada como exclusão de histórico. Não altera as fontes permanentes nem apaga o registro local.

O envio aguarda três leituras estáveis de chat vazio e a seleção verificada. Uma limpeza observada fica em `browser_capture.history.cleared`. Em `BROWSER_HISTORY_PROTECTED`, preserve a conversa e reconcilie o resultado anterior. Em `BROWSER_FRESH_CHAT`, confira o perfil, abra um chat vazio manualmente se necessário e valide com `check <uuid>`. Retome a mesma investigação. A retomada de uma consulta reservada segue o diagnóstico e o limite de tentativas do helper, sem repetir a exclusão.

## Diagnóstico e limites

BROWSER_START: Playwright/Chrome/perfil indisponível; BROWSER_BUSY: perfil ocupado ou lock não recuperável; BROWSER_AUTH_REQUIRED: sessão redirecionada para login; BROWSER_TARGET: destino diferente; BROWSER_FRESH_CHAT: política fresh sem conversa vazia/nova comprovada antes do envio; BROWSER_HISTORY_UNSTABLE, BROWSER_DRAFT_PRESENT, BROWSER_HISTORY_CHANGED e BROWSER_PROMPT_CHANGED: bloqueios anteriores ao clique; BROWSER_TURN_CORRELATION: falha de correlação após tentativa de envio; BROWSER_SOURCES: seleção não comprovada; BROWSER_UI: interface incompatível/efeito incerto; BROWSER_TIMEOUT: não houve conclusão comprovada. A observação query/reply_received é do adaptador local, não prova de envio/efeito no Google. TIMEOUT, CANCELLED e erros do transporte existente mantêm seus significados. Nunca faça fallback ou retry após reserva, nem trate texto estável como conclusão técnica.

O browser retorna OK em captura operacional concluída sem perda detectada, ou PARCIAL por limitação material (por exemplo, blocos sem posição verificável), truncamento ou término não confirmado; resultados antigos mantêm seu status; o texto renderizado, os blocos de código e os fences reconstruídos ficam integralmente no resultado sanitizado dentro dos limites. Blocos cujo local não puder ser comprovado são anexados e a limitação é registrada. Não usa clipboard do sistema nem alega exportação Markdown nativa; a captura do botão Copiar e o mapa de citações precisam de homologação adicional. O formato nativo Markdown, os IDs de citação e a quantidade total de fontes em UI virtualizada não estão comprovados. Se o botão de copiar aparecer antes da conclusão ou os seletores mudarem, o ensaio autenticado deverá rejeitar o adaptador até correção. O estado da interface web não prova nível de raciocínio, modelo ou identidade da conta. Operador verifica conta, plano, notebook, fontes e configuração.

## Validação de mudanças na consulta

Compare a consulta Playwright com o cenário manual na mesma conta e com as mesmas fontes. Inclua perguntas longas, diagramas, contradições e abstenção. Confira a integridade da resposta, a sintaxe dos diagramas e as coordenadas citadas. Registre os tempos e as falhas. Para medir conversas novas, use chat vazio ou registre a diferença de histórico como condição divergente. Veja o [procedimento de avaliação](../eval/notebook-web-parity/README.md).

### BROWSER_SOURCES durante a homologação

**Preparação com [seleção vinculada](notebook-selection.md).** O operador pode comparar os IDs da CLI com os IDs observados no navegador por `node tools/consultation-browser-worker.ts check <uuid>`. O diagnóstico com UUID exige destino autorizado e usa a mesma política `fresh` das consultas preparadas. Em `fresh_chat`, `empty` indica conversa vazia, `new_chat` indica o controle visível e `menu` indica somente a possibilidade de acesso pelo histórico. O valor `clear_history` indica que a limpeza foi autorizada e o controle de configuração foi localizado. O envio sempre exige comprovação de conversa vazia.

O diagnóstico e o `--preflight` aguardam duas leituras consecutivas com os mesmos IDs do catálogo, com orçamento de 12 s. A seleção inicial pode ser parcial. Confira `source_identity.matched` e, em caso de falha, `source_identity.reason`. O valor null em `observed_count` indica leitura inconclusiva. O diagnóstico omite nomes e IDs.

Quando faltam linhas individuais, o adaptador procura o seletor global único e expande os grupos recolhidos reconhecidos por controle de expansão e checkbox de grupo. Não marca fontes durante o diagnóstico. Lê as linhas após a renderização, inclusive linhas com ID explícito e checkbox próprio em layouts alternativos. Ao terminar, recolhe somente os grupos que abriu. Na consulta, restaura a seleção individual antes de recolhê-los. Se a interface substituir os controles e impedir a restauração, confira o painel dedicado antes de repetir a operação.

- Em `rows_missing`, confira `source_identity.groups_opened` no `check <uuid>`. Zero indica que o adaptador não abriu grupos. Com o painel visível, expanda manualmente os grupos pelas setas durante o diagnóstico e compare `observed_count` com `inventory_count`. O total em `master_and_total` não identifica as fontes individuais.
- `group_restore_failed` bloqueia a preparação se o adaptador não confirmar a restauração do painel. Na consulta, confira a indicação `CHECK_REQUIRED` sem reenviar perguntas.
- Em `scroll_stalled` ou `scan_timeout`, confira se o painel terminou de carregar e permite rolagem.
- Em `id_missing`, compare `missing_ids` com `frame_rows`. Esses números indicam quantas linhas da leitura atual estão sem identificador reconhecido. Em listas virtuais, essa leitura pode cobrir apenas parte do painel. O inventário permanece indeterminado. Confira também o botão “Mais” da fonte. O adaptador lê o UUID do atributo `id="source-item-more-button-<uuid>"` em `button[data-testid="source-item-more-button"]` sem abrir o menu e compara o conjunto com os IDs da CLI.
- `id_ambiguous`, `id_duplicate` ou `checkbox_*` indicam conflito de IDs, repetição ou falha na verificação do controle individual.
- `count_mismatch` indica totais diferentes. Em `inventory_mismatch` as quantidades coincidem e os IDs divergem. Confira o perfil dedicado e o inventário atual. Em `inventory_unstable` faltou confirmar a segunda leitura.

Na consulta, o adaptador observa o estado inicial, aplica os checkboxes individuais e verifica os IDs do conjunto antes de preencher e novamente antes do clique. Reconhece identificadores de fonte em atributos data-source-id, source-id ou data-source-uuid e parâmetros sourceId/source_id de links da mesma origem. Aceita esses atributos no componente externo quando há uma única linha e nenhum checkbox fora dela. Também reconhece UUID completo, opcionalmente prefixado por `source-`, em `id`, `data-id` ou `value` da linha ou do checkbox. Em listas virtuais CDK percorre a área rolável e repõe a posição. Não deduz IDs por título, ordem ou quantidade. Divergência impede envio, inclusive quando só um ID muda e a quantidade continua igual.

O worker tenta restaurar a seleção anterior quando o conjunto observado ainda corresponde ao aplicado. Em CHECK_REQUIRED ou término incerto confira manualmente a interface dedicada. Interrupções abruptas podem impedir a restauração. O teste de DOM usa Chrome com HTML sintético. A compatibilidade de cada layout autenticado e a comparação de latência e precisão exigem avaliação separada.

**Consultas manuais e preparações antigas.** O adaptador verifica fontes antes de preencher a pergunta e novamente antes do clique. Aguarda até 12 s por duas observações estáveis em cada verificação, sem alterar checkboxes. Usa os controles e contagens efetivamente observados: seletor global, linhas de fonte, contagem selecionada no compositor e total independente do notebook quando disponível. Um número sozinho não prova seleção total; estado desmarcado/misto ou divergência bloqueia. Painel recolhido ou virtualizado não é rejeitado apenas por falta de linhas se houver outra evidência suficiente. Execute `node tools/consultation-browser-worker.ts check` como operador e confira `source_selection.reason` e `selected_sources`; se necessário, abra o painel de fontes do perfil dedicado e confira a seleção manualmente. O diagnóstico nunca envia pergunta. BROWSER_SOURCES é bloqueio pré-clique no browser, ainda que a observação do transporte stdio seja reply_received. A reserva anterior permanece imutável e recuperar não executa nova consulta; após corrigir o ambiente/código, faça uma nova demanda autorizada com novo ID. Os seletores alternativos ainda precisam de homologação no DOM real.

### Diagnóstico do compositor e teste sem Copilot

O estado `master_and_total` aceita o seletor global marcado e o total independente positivo do notebook, na ausência de evidência contraditória. Isso cobre o painel recolhido observado na homologação com 43 fontes. O campo `composer` do check mostra somente estados, candidatos e flags dos controles, sem texto da conversa, credenciais, títulos de fonte ou conteúdo do notebook. `composer_idle: true` e `selected_sources` positivo são pré-condições de teste, não prova de funcionamento de envio/captura. O envio exige um controle único e identificado no compositor, habilitado após preencher a pergunta, e preserva o veto de interrupção. Não envia se houver ambiguidade.

Para validar o transporte sem gastar créditos do Copilot, use o fluxo manual do helper com um novo ID e pergunta curta. No Bash:

```bash
id="web-smoke-$(date +%s)"
mkdir -p .pipeline-runtime/consultations
printf '%s\n' '{"question":"Identifique em poucas linhas os principais projetos representados nas fontes e cite suas evidências.","timeoutSeconds":300}' > ".pipeline-runtime/consultations/$id.json"
npm run --silent consult -- "$id" --receipt-only
```

O notebook padrão e o provedor vêm da configuração local. O recibo deve identificar provider browser e answerChars/evidenceChars positivos para um resultado utilizável (OK ou PARCIAL); o resultado integral fica no arquivo local do ID. Não repita o mesmo ID para forçar outra submissão. Só volte ao Copilot após validar esse caminho.

### Histórico e captura: diagnóstico sem nova pergunta

`check` verifica três observações estáveis do histórico (até 12 s) e informa `history_stable`, `draft_present` e `previous_answer` quando existe resposta anterior. Este último projeta apenas presença do corpo, controle de copiar, sinal de conclusão e contagem de blocos/citações, sem ler/exportar seu texto. Se não houver resposta anterior, a captura permanece não verificável. O check não envia, não apaga histórico nem modifica o prompt. Em `continue`, um histórico não vazio não é bloqueio: a âncora é registrada após estabilizar as fontes e o histórico, antes de preencher a pergunta. A âncora e a pergunta são reconferidas antes do clique; a resposta deve pertencer ao único novo par de mensagens. Uma mudança transitória após o clique não é tratada como falha imediata, mas divergência estável ou pergunta diferente bloqueia sem reenvio. Os erros de histórico e correlação são separados; `reply_received` continua descrevendo o transporte local. O check não garante envio/captura novos. Faça o smoke manual documentado antes de usar Copilot. A correção de seletores adicionais depende da interface autenticada real.

### Correlação pós-envio e inspeção de tentativa anterior

O adaptador compara a pergunta integral normalizada (NFC/whitespace) com variantes de texto do DOM; não usa substring ou aproximação. Registra a sequência ordenada de turnos imediatamente antes do único clique. Aceita a resposta quando há exatamente uma nova ocorrência da pergunta, ela é a última mensagem do usuário e há uma única resposta subsequente. Se a hidratação reorganizar/carregar mais histórico, exige ainda observação positiva de geração da pergunta correspondente antes da conclusão. Não aceita automaticamente uma resposta antiga, igual ou não correlacionada. Códigos BROWSER_TURN_QUESTION, BROWSER_TURN_ORDER e BROWSER_TURN_NEWNESS distinguem a falha de comparação, ordem ou novidade, sem expor conteúdo. Não equivalem a garantia de identidade do lado do servidor.

Para diagnosticar uma tentativa browser BLOQUEADO por correlação pós-envio ou BROWSER_TIMEOUT já reservada, o operador pode executar `node tools/consultation-browser-worker.ts inspect-turn <request_id> <sha256> --root-agent agent-root --source-receipt-id <receipt>` na raiz. Valida referência, journal e notebook autorizado/fixado antes de abrir a página. Não escreve resultado, não apaga histórico e não envia pergunta. `inspected_turn` informa quantidade de perguntas correspondentes, se a última corresponde, quantidade de respostas subsequentes e metadados da resposta encontrada. Não imprime o prompt nem a resposta. Uma correspondência no histórico é evidência de conteúdo visível, não atribuição comprovada à tentativa falha; `request_attribution: NOT_VERIFIED` é deliberado. Preserve o journal e não reenvie automaticamente.

### Recuperar uma conversa após falha de correlação

Após [atualizar o vínculo do workflow](workflow-lifecycle.md#retomada-e-reconciliação), confirme `RECOVER_ONLY` e a falha de correlação `BROWSER_TURN_*` na fase `query` com `submission=reply_received`. O operador pode executar `node tools/consultation-browser-worker.ts recover-turn <request_id>` no terminal interativo do checkout atualizado. Use o mesmo banco SQLite e perfil da consulta. O comando confere a preparação e o destino permitido, abre o Chrome e aguarda que você localize a conversa original. Não envie mensagens nem altere fontes.

Confira se o último par visível corresponde à tentativa original. O helper exige uma única ocorrência da pergunta integral, uma única resposta subsequente completa e conteúdo estável antes e depois da confirmação. Se tiver dúvida, pressione Enter para cancelar. A confirmação vincula a observação do operador à preparação. O histórico isolado não prova a origem no provedor, a novidade do turno ou a seleção usada no envio.

O helper mantém o bloqueio original e grava a observação sanitizada separadamente em `consultation_recoveries`. A próxima recuperação da mesma referência gera o relatório `PARCIAL` com as limitações e exige avaliação pelo desenvolvedor. O comando não dispara consulta nem substitui a decisão humana sobre a solução. Timeout, efeito pendente, alvo divergente ou histórico ambíguo não habilitam esse caminho.

### Diagnóstico de diferença entre pergunta preparada e renderizada

Quando a pergunta inclui evidências em linha, o NotebookLM pode transformar os blocos delimitados por tils ou crases em `pre > code`. O adaptador confere quantidade, ordem, linguagem e conteúdo de cada bloco, inclusive a indentação. Aceita a normalização de fim de linha e a ausência da quebra final antes do delimitador. Só então reconstrói os delimitadores em uma cópia local do cartão e compara a pergunta inteira. `inspect-turn` informa `question_structure.code_blocks` e, quando houver correspondência por esse caminho, `body_fenced_markdown` ou `container_fenced_markdown` em `question_comparison.matching_variants`.

O diagnóstico por ID usa a preparação publicada no SQLite ou o armazenamento legado do projeto e confere a reserva. Um resultado anterior com `BROWSER_TURN_QUESTION` continua bloqueado mesmo se a comparação corrigida encontrar o texto no histórico. Preserve a referência e não repita o envio.

O comparador verifica a pergunta integral em variantes de apresentação: texto visível/original, texto sem controles conhecidos da interface e reconstrução estrutural de parágrafos, cabeçalhos e marcação Markdown básica do DOM. Nenhum prefixo, substring ou similaridade aproximada autoriza correlação. `inspect-turn` também aceita somente o request_id como argumento do operador: resolve o artefato local exato, calcula o digest, valida referência e reserva original e reconfere o notebook autorizado. Exemplo: `node tools/consultation-browser-worker.ts inspect-turn prep-UUID`. `inspected_turn.question_comparison` apresenta somente tamanhos, correspondências e comprimentos de prefixo/sufixo comuns; `question_structure` indica presença do corpo, quantidade de controles e possível expansão da mensagem. Os metadados da resposta subsequente são informados mesmo quando a pergunta não corresponde, sem atribuir aquela resposta à tentativa. Na observação normal, somente os papéis e os booleanos de correspondência saem do renderer; as variantes textuais da última mensagem são comparadas em memória no worker apenas no diagnóstico explícito, sem persistência ou impressão. Não imprime o conteúdo, não escreve resultado e não submete. A homologação exige verificar esses dados antes de nova consulta paga; as variantes são candidatos, não prova de compatibilidade com o DOM autenticado.

### Compatibilidade com cartões de mensagem (DevTools)

A camada DOM utiliza uma raiz por turno (wrapper legado ou cartão/inner-content Material) e prioriza o corpo `data-testid="chat-message-text"` observado na interface. Na homologação local foram observados os cartões `.from-user-message-card-content` e `.to-user-message-card-content`, com um corpo por turno. `chat_layout` informa contagens por seletor, corpos sem classificação (com hints limitados de tags/classes ancestrais, sem conteúdo) e turnos ambíguos; `chat_layout_known` impede tratar esses casos como chat vazio. Em `inspect-turn`, a ausência de mensagens é observada por até 12 s antes de retornar; não prova que a pergunta não chegou ao servidor nem que o histórico foi apagado. O corpo final exclui `thinking-chain-view`, inclusive seus controles, código e citações. O texto de `pre > code` preserva as quebras e a indentação do Mermaid. O controle de copiar deve pertencer à resposta, não ao bloco de código ou pensamentos. A correlação integral, a autorização, o envio único, a reserva e a política de histórico não mudam. `previous_answer` e `inspected_turn` incluem contagem de Mermaid; nenhum resultado anterior é adotado automaticamente.

Na resposta, o adaptador separa marcadores numéricos do texto adjacente, por exemplo `TEST-123 [2]`, e preserva o rótulo acessível da citação. O botão de mostrar mais citações não conta como referência. Esses marcadores podem se repetir e não comprovam a identidade de cada fonte.

O teste `node --test tools/test-browser-dom-smoke.ts` usa Chrome local e Playwright opcional já instalado. Carrega apenas HTML sintético, sem login, fontes corporativas ou rede do Google. O CI o executa uma vez em Ubuntu/Node 24. O teste verifica a correlação de uma pergunta com evidências, a recusa de divergências e a preservação de código e citações nos layouts representados. A homologação no DOM autenticado continua necessária.

## Homologação local do transporte no Windows

Em 12 de dezembro de 2026, com o Chrome autenticado no perfil dedicado e a política de histórico `continue`, o helper de terminal concluiu três pedidos com IDs distintos. O seletor global marcado e o total de 100 fontes confirmaram a seleção com o painel parcialmente renderizado. O diagnóstico inicial observou zero turnos. Os históricos anteriores aos pedidos seguintes continham um e dois pares, respectivamente. A inspeção visível e a headless reconheceram o mesmo primeiro par após recarga.

| Pedido                                      | Tempo do helper | Caracteres da resposta | Linhas do Mermaid | Marcadores de citação |
| ------------------------------------------- | --------------: | ---------------------: | ----------------: | --------------------: |
| Pergunta curta                              |          40,8 s |                  4.591 |                 8 |                    47 |
| Rastreamento arquitetural                   |          81,7 s |                 10.679 |                44 |                    63 |
| Recuperação de resultado, pergunta com CRLF |          50,5 s |                  5.190 |                23 |                    30 |

Os três resultados foram `PARCIAL` na versão homologada então (que classificava toda captura web como parcial), com `truncated: false`. O status histórico não é reescrito. Após recarga, cada pergunta correspondeu integralmente a um único cartão. O corpo final renderizado e sanitizado, os blocos de código e os marcadores coincidiram com o journal. A pergunta arquitetural com cabeçalhos correspondeu nas variantes de Markdown reconstruído. O campo de composição do Chrome representa CRLF e CR como LF. A verificação imediatamente anterior ao clique aceita essa representação e preserva os demais caracteres, inclusive indentação e linhas em branco.

Os tempos abrangem o processo inteiro, com preparação da interface, espera e captura. O diagnóstico encontrou um componente de pensamento por resposta e nenhum botão identificado como exportação Markdown nos cartões inspecionados. A homologação cobre o transporte e a integridade da captura renderizada. A equivalência com Markdown nativo, o vínculo dos marcadores a IDs de fontes e a qualidade semântica das respostas continuam sem medição.

## Validação determinística e projeção

O status do helper é operacional. OK não afirma acurácia semântica nem equivalência byte a byte ao Markdown nativo. A captura registra versão, conclusão observada, perda detectada na reconstrução, quantidade de blocos sem posição, sanitização da resposta e política de histórico. Citações nativas sem mapa continuam NOT_CHECKED. Não reclassifique resultados históricos.

Após retorno utilizável, o consultor usa project-prepared para obter um índice de seções e diagramas, indicadores de consistência de rótulos E, mapa nativo quando comparável e validação de sintaxe Mermaid quando disponível. O helper trabalha sobre a referência validada (hash, raiz, reserva, destino); não carrega política de destino, consulta o Google ou modifica o journal. A precisão semântica permanece NOT_MEASURED; o percentual de referências estruturais não comprova coordenadas. Em LT, lt:evidence verify acrescenta coordinate_checks: matched / total, incluindo checks conflitantes e indisponíveis. Não amplia a autorização do consultor para acessar clones.

### Instalação opcional do parser Mermaid (operador)

Com Playwright e Chrome já instalados para o provedor browser, instale o bundle oficial fixado, conforme política local:

```sh
npm install --prefix .pipeline-tools/notebooklm-validation --no-save --no-package-lock --ignore-scripts mermaid@12.4.1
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
