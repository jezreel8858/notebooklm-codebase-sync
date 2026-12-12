# NotebookLM Web Parity — plano e operação experimental

Baseline: develop `487b46c546203692eaf00f10b92198c8f9b75cc5`.

## Diagnóstico e decisões

O helper existente já envia uma consulta nova, todas as fontes por padrão, timeout de 300 s (30–600), recebe uma única resposta JSON-RPC, preserva answer/evidence, reserva atomicamente e recupera sem nova submissão. O [upstream 0.18.2](https://github.com/jacob-bd/gemini-notebook-mcp-cli/blob/v0.18.2/src/notebooklm_tools/mcp/tools/chat.py) não expõe modelo/nível de pensamento no notebook_query; [o serviço](https://github.com/jacob-bd/gemini-notebook-mcp-cli/blob/v0.18.2/src/notebooklm_tools/services/chat.py) resolve as fontes e chama o cliente com orçamento de tempo. Isto não comprova modelo inferior, truncamento no servidor ou paridade com a interface web. A estabilidade de texto isolada é insuficiente: [a integração web arquivada](https://github.com/PleasePrompto/notebooklm-mcp/releases/tag/v2.0.0) registra mudanças de seletores e respostas intermediárias. Não reutilizamos técnicas de evasão dessa integração.

- T01: preservar MCP e revisar contrato upstream, distinguir captura de qualidade semântica.
- T02: seleção explícita pelo operador via CONSULT_PROVIDER; MCP permanece default; sem auto/fallback.
- T03: Playwright opcional, Chrome instalado, perfil exclusivo local, login manual visível; consultas headless por padrão. Lock local impede uso simultâneo do perfil. Sem exportar/importar cookies.
- T04: adaptador interno stdio reutiliza timeout, cancelamento e limite do helper. Confirma notebook, política de histórico, todas as fontes selecionadas, pergunta e uma tentativa de submissão. O modo continue exige autorização local explícita.
- T05: exige novo par de mensagens, marcador de conclusão fora de blocos de código, input ocioso, botão de envio (não stop), ausência de estado Respondendo e três observações estáveis; timeout bloqueia. Não considere isso homologação do DOM atual.
- T06: preserva texto renderizado, restaura fences Mermaid a partir de pre/code sem clipboard do sistema, conserva blocos e marcadores de citação; não declara Markdown original ou mapa número → source_id. Resultado web OK quando a captura termina e a reconstrução não detecta perda; PARCIAL quando há limitação material. A equivalência nativa continua não verificada; nunca fabrica evidência.
- T07: erros categorizados e sem retry automático. Cancelamento do processo usa o mecanismo já existente. Estado incerto mantém a reserva. O provedor é registrado no journal e na projeção.
- T08: benchmark pareado offline (ver eval/notebook-web-parity). Comparar qualidade, integridade e latência contra código da mesma revisão.
- T09: documentação de setup, operação, rollback e limitações.
- T10: testes focais simulados e CI; homologação autenticada em ambiente autorizado é obrigatória antes de promoção.

## Instalação opcional (operador)

Use somente se permitido pelas políticas do Google e do ambiente. Não use perfil pessoal principal, não automatize senha/MFA, não contorne CAPTCHA, acesso ou limites. Se o navegador/conta recusar a operação, pare. Instale o Chrome por canal aprovado da organização.

```sh
npm install --prefix .pipeline-tools/notebooklm-browser --no-save --no-package-lock --ignore-scripts playwright@1.66.0
node tools/consultation-browser-worker.ts login
```

Entre manualmente na conta correta na janela aberta; pressione Enter para fechar. O perfil persiste em `.pipeline-runtime/notebooklm-browser/profile`, ignorado pelo Git. Proteja esse diretório como credencial, não sincronize, copie ou envie seu conteúdo. O lock local por perfil rejeita operação simultânea (BROWSER_BUSY), sem fila/reenvio; o Chrome mantém seu próprio controle do perfil. Não apague locks, cookies ou reservas para contornar erro. Não há dependência adicional obrigatória, instalação automática, navegador remoto, serviço HTTP ou alteração na publicação de fontes.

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

No notebook de teste, confirme que todas as fontes estão selecionadas e que o botão de copiar aparece somente no fim de uma resposta. O [Google documenta histórico persistente e sua exclusão](https://support.google.com/gemininotebook/answer/16179559), não um controle universal de nova conversa. O padrão `fresh` exige chat observado vazio ou controle de nova conversa reconhecido; com histórico existente e sem esse controle, bloqueia. O operador pode optar por `continue` para o primeiro teste no notebook já utilizado; ele conserva o histórico remoto, correlaciona somente o novo par de mensagens e registra que respostas anteriores podem influenciar a nova consulta. Não é isolamento semântico e não deve ser usado em benchmark de conversas novas. O adaptador não apaga conversas, não altera a configuração do chat e não marca fontes automaticamente. Os seletores do compositor e das fontes ficam em `consultation-browser-ui.ts`; as raízes de mensagem ficam em `consultation-browser-dom.ts`.

Edite **apenas como operador** o .env local:

```dotenv
CONSULT_PROVIDER=browser
CONSULT_BROWSER_HEADLESS=true
# Para teste no notebook já usado, aceite explicitamente o histórico existente:
CONSULT_BROWSER_HISTORY=continue
```

Antes de iniciar uma consulta real, faça um diagnóstico sem enviar pergunta (carrega NOTEBOOK_ID e configuração headless):

```sh
node tools/consultation-browser-worker.ts check
```

O JSON mostra estado do compositor, contagem de fontes selecionadas, turnos anteriores e controles de nova conversa/histórico. `source_selection` projeta somente contagens, estado do seletor global e motivo da validação, sem nomes/conteúdo de fontes; não prova que a geração funciona. `CONSULT_BROWSER_HEADLESS=false` abre janela somente para diagnóstico explícito; o login sempre é visível. Use o mesmo comando de consulta existente. O consultor não ganha ferramentas, não lê o perfil e não escolhe o provedor. Para teste manual, crie um ID independente e o pedido local conforme [guia](copilot-notebook-support.md). Não reexecute o ID já reservado para trocar de provedor. Para reverter, remova CONSULT_PROVIDER ou configure mcp. A recuperação de IDs anteriores é independente da configuração atual.

## Diagnóstico e limites

BROWSER_START: Playwright/Chrome/perfil indisponível; BROWSER_BUSY: perfil ocupado ou lock não recuperável; BROWSER_AUTH_REQUIRED: sessão redirecionada para login; BROWSER_TARGET: destino diferente; BROWSER_FRESH_CHAT: política fresh sem conversa vazia/nova comprovada antes do envio; BROWSER_HISTORY_UNSTABLE, BROWSER_DRAFT_PRESENT, BROWSER_HISTORY_CHANGED e BROWSER_PROMPT_CHANGED: bloqueios anteriores ao clique; BROWSER_TURN_CORRELATION: falha de correlação após tentativa de envio; BROWSER_SOURCES: seleção não comprovada; BROWSER_UI: interface incompatível/efeito incerto; BROWSER_TIMEOUT: não houve conclusão comprovada. A observação query/reply_received é do adaptador local, não prova de envio/efeito no Google. TIMEOUT, CANCELLED e erros do transporte existente mantêm seus significados. Nunca faça fallback ou retry após reserva, nem trate texto estável como conclusão técnica.

O browser retorna OK em captura operacional concluída sem perda detectada, ou PARCIAL por limitação material (por exemplo, blocos sem posição verificável), truncamento ou término não confirmado; resultados antigos mantêm seu status; o texto renderizado, os blocos de código e os fences reconstruídos ficam integralmente no resultado sanitizado dentro dos limites. Blocos cujo local não puder ser comprovado são anexados e a limitação é registrada. Não usa clipboard do sistema nem alega exportação Markdown nativa; a captura do botão Copiar e o mapa de citações precisam de homologação adicional. O formato nativo Markdown, os IDs de citação e a quantidade total de fontes em UI virtualizada não estão comprovados. Se o botão de copiar aparecer antes da conclusão ou os seletores mudarem, o ensaio autenticado deverá rejeitar o adaptador até correção. O estado da interface web não prova nível de raciocínio, modelo ou identidade da conta. Operador verifica conta, plano, notebook, fontes e configuração.

## Aceite para promoção

Rodar os casos pareados do benchmark na mesma conta e snapshot, incluindo perguntas longas, diagrama, múltiplas fontes, contradições, limites e abstenção. Conferir retorno integral, validade sintática e correção de cada elo Mermaid quando for o entregável, e cada citação no código/manifesto; registrar todas as falhas e latências. Não habilitar browser como padrão ou roteamento automático sem ganho verificável e extração homologada. Testes simulados verificam contratos locais, não qualidade do Gemini ou funcionamento da interface atual. Compare headless com a web manual e confirme a equivalência antes de promover. Em particular, não confunda `continue` com conversa nova; registre o histórico nas condições do ensaio ou utilize notebooks de teste com chat vazio por tentativa. O default MCP não muda.

### BROWSER_SOURCES durante a homologação

O adaptador verifica fontes antes de preencher a pergunta e novamente antes do clique. Aguarda até 12 s por duas observações estáveis em cada verificação, sem alterar checkboxes. Usa os controles e contagens efetivamente observados: seletor global, linhas de fonte, contagem selecionada no compositor e total independente do notebook quando disponível. Um número sozinho não prova seleção total; estado desmarcado/misto ou divergência bloqueia. Painel recolhido ou virtualizado não é rejeitado apenas por falta de linhas se houver outra evidência suficiente. Execute `node tools/consultation-browser-worker.ts check` como operador e confira `source_selection.reason` e `selected_sources`; se necessário, abra o painel de fontes do perfil dedicado e confira a seleção manualmente. O diagnóstico nunca envia pergunta. BROWSER_SOURCES é bloqueio pré-clique no browser, ainda que a observação do transporte stdio seja reply_received. A reserva anterior permanece imutável e recuperar não executa nova consulta; após corrigir o ambiente/código, faça uma nova demanda autorizada com novo ID. Os seletores alternativos ainda precisam de homologação no DOM real.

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

Para diagnosticar uma tentativa browser BLOQUEADO por correlação pós-envio ou BROWSER_TIMEOUT já reservada, o operador pode executar `node tools/consultation-browser-worker.ts inspect-turn <request_id> <sha256> --root-agent <agent-root|lt-root> --source-receipt-id <receipt>` na raiz. Valida referência, journal e notebook autorizado/fixado antes de abrir a página. Não escreve resultado, não apaga histórico e não envia pergunta. `inspected_turn` informa quantidade de perguntas correspondentes, se a última corresponde, quantidade de respostas subsequentes e metadados da resposta encontrada. Não imprime o prompt nem a resposta. Uma correspondência no histórico é evidência de conteúdo visível, não atribuição comprovada à tentativa falha; `request_attribution: NOT_VERIFIED` é deliberado. Preserve o journal e não reenvie automaticamente.

### Diagnóstico de diferença entre pergunta preparada e renderizada

O comparador verifica a pergunta integral em variantes de apresentação: texto visível/original, texto sem controles conhecidos da interface e reconstrução estrutural de parágrafos, cabeçalhos e marcação Markdown básica do DOM. Nenhum prefixo, substring ou similaridade aproximada autoriza correlação. `inspect-turn` também aceita somente o request_id como argumento do operador: resolve o artefato local exato, calcula o digest, valida referência e reserva original e reconfere o notebook autorizado. Exemplo: `node tools/consultation-browser-worker.ts inspect-turn prep-UUID`. `inspected_turn.question_comparison` apresenta somente tamanhos, correspondências e comprimentos de prefixo/sufixo comuns; `question_structure` indica presença do corpo, quantidade de controles e possível expansão da mensagem. Os metadados da resposta subsequente são informados mesmo quando a pergunta não corresponde, sem atribuir aquela resposta à tentativa. Na observação normal, somente os papéis e os booleanos de correspondência saem do renderer; as variantes textuais da última mensagem são comparadas em memória no worker apenas no diagnóstico explícito, sem persistência ou impressão. Não imprime o conteúdo, não escreve resultado e não submete. A homologação exige verificar esses dados antes de nova consulta paga; as variantes são candidatos, não prova de compatibilidade com o DOM autenticado.

### Compatibilidade com cartões de mensagem (DevTools)

A camada DOM utiliza uma raiz por turno (wrapper legado ou cartão/inner-content Material) e prioriza o corpo `data-testid="chat-message-text"` observado na interface. Na homologação local foram observados os cartões `.from-user-message-card-content` e `.to-user-message-card-content`, com um corpo por turno. `chat_layout` informa contagens por seletor, corpos sem classificação (com hints limitados de tags/classes ancestrais, sem conteúdo) e turnos ambíguos; `chat_layout_known` impede tratar esses casos como chat vazio. Em `inspect-turn`, a ausência de mensagens é observada por até 12 s antes de retornar; não prova que a pergunta não chegou ao servidor nem que o histórico foi apagado. O corpo final exclui `thinking-chain-view`, inclusive seus controles, código e citações. O texto de `pre > code` preserva as quebras e a indentação do Mermaid. O controle de copiar deve pertencer à resposta, não ao bloco de código ou pensamentos. A correlação integral, a autorização, o envio único, a reserva e a política de histórico não mudam. `previous_answer` e `inspected_turn` incluem contagem de Mermaid; nenhum resultado anterior é adotado automaticamente.

O smoke `node --test tools/test-browser-dom-smoke.ts` usa Chrome local e Playwright opcional já instalado; carrega apenas HTML sintético, sem login, fontes corporativas ou rede do Google. O CI o executa uma vez em Ubuntu/Node 24. O teste prova os seletores para os layouts representados e a preservação de código final, não confirma o DOM autenticado nem a paridade de raciocínio.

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
