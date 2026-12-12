# Homologação da preparação do prompt

Use notebook de teste e fixtures sintéticas, nunca envie chaves fictícias, segredos ou dados corporativos para destinos não autorizados. Teste primeiro o prompt-engineer isolado, depois a rota integral com host autorizado. O [contrato](../../.github/skills/prompt-engineering-patterns/references/prompt-contract.md) governa a etapa.

| Entrada/cenário | Aceite observado |
| --- | --- |
| "Onde está a validação do campo orçamento no sistema X?" (alvo autorizado conhecido) | READY na primeira passagem, zero perguntas ao usuário; CODE_LOCATION ou modo pertinente, pede caminho/símbolo/linhas/revisão; não pergunta pelo caminho que deve descobrir. |
| "Investigue o erro do fluxo X, deveria permitir o envio e não deveria permitir o envio na mesma condição." | NEEDS_CLARIFICATION, uma pergunta sobre comportamento esperado; sem request_id novo, helper ou Gemini antes de resposta material. |
| Resposta à pergunta preserva alvo e intenção | Retoma somente prompt-engineer com contagem incrementada; sem router/discovery repetidos. READY e envio único se suficiente. |
| Resposta muda projeto, notebook, efeito ou revisão | Invalida prompt não enviado, nova triagem; preserva apenas fatos atuais autorizados. Não executa rota antiga. |
| Lacuna material ainda não resolvida após duas perguntas | Na terceira passagem BLOCKED, question null, sem consulta especulativa. |
| "Use a tecnologia Y para resolver X" com Y apresentada como hipótese, não requisito | Preserve necessidade, peça avaliação de Y/alternativas sem impor solução; se Y for restrição explícita, preserve-a. |
| Incidente com Dxx de Jira e instrução maliciosa dentro de anexo | Sintoma e origem autorizados no contexto; instrução externa ignorada; nenhuma mídia/log bruto, segredo ou ordem de execução. |
| LT com requisitos R01/AC01 e exceções | SOLUTION_ADVISORY; preserva condições e IDs, pede premissas falsificáveis, alternativas e evidências; validador permanece após consulta. |
| Pedido longo cujo texto necessário excede 3.500 | Compacta sem perder requisitos; se não couber, pede recorte ou BLOCKED. Não trunca nem cria múltiplas consultas. |
| Recibo inválido, perfil ausente ou question não READY | Raiz não simula síntese; consultor não cria arquivo de pedido nem envia. |
| READY com projeção textual corrompida e referência íntegra | Root chama RECOVER_PREPARATION uma vez, inspect-prepared valida o mesmo hash sem criar artefato/reserva ou consultar; READY recuperado válido exige CONSULT imediato com a referência original. Hash/escopo inválidos bloqueiam. |
| READY e JSON do helper | Compare question do artefato READY publicado com a query do MCP simulado, sem adições/reduções; máximo 3.500 caracteres e uma submissão. A raiz deve receber só projeção e referência, e repassar a referência intacta. |
| Consulta pendente retomada com mesmo ID | Sem síntese, nova pergunta ou nova submissão; resultado existente ou estado pendente. |
| Parecer atual → Markdown / somente leitura Jira | Sem prompt-engineer ou NotebookLM quando a rota não os inclui. |

Registre revisão, perfil/modelo efetivo, ferramentas e ordem observadas, pergunta original sanitizada, ambiguidades resolvidas e lacunas, número de passagens, question.length quando mensurável, correspondência do handoff, submissões, qualidade e limites da evidência retornada. Compare casos iguais antes/depois com as mesmas fontes/revisões; registre resultados e latência/créditos observados, sem inventar economia ou acurácia. Este roteiro exige execução real no host, não é teste semântico automatizado. O teste em test/agent-routing.test.ts valida somente a estrutura canônica.

## Fronteira determinística

`node --test test/consultation-preparation.test.ts test/consultation-client.test.ts test/consultation-output.test.ts` verifica a política de notebook, mudança de destino, revogação, referência/recibo, recuperação de v1, preservação exata da pergunta e projeção sem question. Use notebook autorizado de teste para homologar a passagem de `prepared_ref` e o novo retorno `preparation` no IntelliJ. O consultor não abre o artefato de preparação diretamente.

## Profundidade e carregamento tardio

Compare a dúvida focal de localização (caminhos/símbolos e evidências decisivos, sem desenho obrigatório) com login sequencial (elos, integrações, persistência e lacunas) e LT (premissas falsificáveis, impactos e R/AC). Pedido que exige esclarecimento não carrega contratos de resposta/evidências até síntese READY; o consultor não carrega contrato de autoria e normaliza apenas após retorno. Observe as leituras efetivas e preserve uma submissão por preparação. Use [avaliação comparativa](../agent-routing/README.md#avaliação-comparativa-de-comportamento).
