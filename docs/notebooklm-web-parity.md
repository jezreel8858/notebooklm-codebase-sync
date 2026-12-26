# Consultas NotebookLM com Chrome e Playwright

O helper de terminal usa um worker local para consultar o NotebookLM pelo Chrome. Cada pedido tem uma reserva vinculada, uma tentativa de submissão e um resultado recuperável por referência. O worker confere a identidade do notebook, a política de histórico, a seleção de fontes e a correlação entre pergunta e resposta. A captura aguarda sinais de conclusão e preserva o texto renderizado, os blocos de código e os marcadores de citação.

## Instalação para consultas

Use somente se permitido pelas políticas do Google e do ambiente. Não use perfil pessoal principal, não automatize senha/MFA, não contorne CAPTCHA, acesso ou limites. Se o navegador/conta recusar a operação, pare. Instale o Chrome por canal aprovado da organização.

O transporte está no projeto [notebooklm-browser-mcp-cli 0.1.0](https://github.com/jezreel8858/notebooklm-browser-mcp-cli/tree/5d182aa9d38199114b655ae2ce16709cbbb82535). O processamento local e a publicação de fontes continuam disponíveis sem esse pacote. Para consultar via web, use a distribuição 0.1.0 aprovada. Na primeira instalação, baixe o código em um diretório ao lado deste checkout. A partir da raiz do projeto de sincronização em PowerShell 7, execute o exemplo abaixo. Se o diretório já existir, preserve as mudanças locais e use uma cópia limpa do commit indicado para empacotar.

```powershell
git clone --branch develop https://github.com/jezreel8858/notebooklm-browser-mcp-cli.git ..\notebooklm-browser-mcp-cli
```

Prepare o pacote e valide a instalação antes do login.

```powershell
Push-Location ..\notebooklm-browser-mcp-cli
try {
    if ((git rev-parse HEAD) -ne '5d182aa9d38199114b655ae2ce16709cbbb82535' -or (git status --porcelain)) { throw 'Use um checkout limpo de 5d182aa' }
    npm ci --ignore-scripts
    if ($LASTEXITCODE -ne 0) { throw 'Instalação interrompida' }
    npm pack
    if ($LASTEXITCODE -ne 0) { throw 'Empacotamento interrompido' }
    $pacote = (Resolve-Path .\notebooklm-browser-mcp-cli-0.1.0.tgz).Path
} finally {
    Pop-Location
}
npm install --prefix .pipeline-tools/notebooklm-browser --no-save --no-package-lock --ignore-scripts --omit=optional $pacote
if ($LASTEXITCODE -ne 0) { throw 'Falha ao instalar o transporte' }
node tools/consultation-browser-worker.ts check-package
if ($LASTEXITCODE -ne 0) { throw 'Pacote incompatível' }
node tools/consultation-browser-worker.ts login
```

O comando `check-package` valida a versão, a API e os hashes dos módulos, sem abrir o Chrome. Uma instalação ausente, alterada ou incompatível bloqueia a consulta antes do envio. O arquivo `tools/consultation-browser-package.json` integra o contrato do workflow. Atualize-o somente após revisar uma nova distribuição. Instalar o pacote não migra nem apaga reservas ou o perfil anterior. A CLI independente usa outro perfil. Use o worker deste checkout para manter o histórico e as proteções das consultas preparadas.

Entre manualmente na conta correta na janela aberta; pressione Enter para fechar. O perfil persiste em `.pipeline-runtime/notebooklm-browser/profile`, ignorado pelo Git. Proteja esse diretório como credencial, não sincronize, copie ou envie seu conteúdo. O lock local por perfil rejeita operação simultânea (BROWSER_BUSY), sem fila/reenvio; o Chrome mantém seu próprio controle do perfil. Não apague locks, cookies ou reservas para contornar erro. Os procedimentos de publicação de fontes estão no [README](../README.md).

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

No diagnóstico legado sem UUID, confirme que todas as fontes estão selecionadas e que o botão de copiar aparece somente no fim de uma resposta. O [Google documenta histórico persistente e sua exclusão](https://support.google.com/gemininotebook/answer/16179559), não um controle universal de nova conversa. O padrão `fresh` exige conversa vazia antes do envio. O helper prefere abrir uma conversa nova quando há um controle reconhecido. O operador pode optar por `continue` para o primeiro teste no notebook já utilizado; ele conserva o histórico remoto, correlaciona somente o novo par de mensagens e registra que respostas anteriores podem influenciar a nova consulta. Não é isolamento semântico e não deve ser usado em benchmark de conversas novas. A consulta manual preserva o histórico e a seleção. Os seletores do compositor e das fontes ficam em `src/ui.ts` do pacote; as raízes de mensagem ficam em `src/dom.ts` do pacote.

Edite **apenas como operador** o .env local:

```dotenv
CONSULT_BROWSER_HEADLESS=true
# Teste manual sem prepared_ref e diagnóstico check sem UUID
CONSULT_BROWSER_HISTORY=continue
```

Antes de iniciar uma consulta real, faça um diagnóstico sem enviar pergunta (carrega NOTEBOOK_ID e configuração headless):

```sh
node tools/consultation-browser-worker.ts check
```

O JSON mostra estado do compositor, contagem de fontes selecionadas, turnos anteriores e controles de nova conversa/histórico. `source_selection` projeta somente contagens, estado do seletor global e motivo da validação, sem nomes/conteúdo de fontes; não prova que a geração funciona. `CONSULT_BROWSER_HEADLESS=false` abre janela somente para diagnóstico explícito; o login sempre é visível. Use o mesmo comando de consulta existente. O perfil fica sob controle do operador. Para teste manual, crie um ID independente e o pedido local conforme [guia](copilot-notebook-support.md). Variáveis antigas de seleção de provedor podem ser removidas da configuração local. O helper recupera os IDs anteriores pela reserva original.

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

### Compatibilidade da interface

O pacote externo mantém os seletores, a correlação de turnos e o teste em Chrome com HTML sintético. Consulte `docs/captura.md` e execute `npm run test:dom` no repositório do pacote. A validação offline do Mermaid permanece aqui, separada da sessão do Google.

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
