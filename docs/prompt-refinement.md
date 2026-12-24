# Preparação e refinamento de prompts NotebookLM

## Decisão arquitetural

Cada rodada admite uma consulta ao NotebookLM de até 3.500 caracteres, incluindo o [contexto anterior](agent-orchestration.md#perguntas-complementares) e as evidências. A qualidade da pergunta é decisiva; antes, o mesmo consultor selecionava o modo, formulava a pergunta, submetia e normalizava o retorno. Agora separamos preparação de transporte, sem criar um workflow completo de engenharia de prompts.

Na revisão `ab30431b01811ccad950d9d4353a7385629ba4c9` do Deep Agents, o [arch-advisor](https://github.com/jezreel8858/deep-agents-copilot/blob/ab30431b01811ccad950d9d4353a7385629ba4c9/.github/agents/arch-advisor.agent.md) tem modo prompt_synthesis. As skills [prompt-engineering-patterns](https://github.com/jezreel8858/deep-agents-copilot/blob/ab30431b01811ccad950d9d4353a7385629ba4c9/.github/skills/prompt-engineering-patterns/SKILL.md), [contrato do modo](https://github.com/jezreel8858/deep-agents-copilot/blob/ab30431b01811ccad950d9d4353a7385629ba4c9/.github/skills/prompt-engineering-patterns/references/modo-prompt-synthesis.md) e [structured-intake-patterns](https://github.com/jezreel8858/deep-agents-copilot/blob/ab30431b01811ccad950d9d4353a7385629ba4c9/.github/skills/structured-intake-patterns/SKILL.md) orientam Problem Space, classificação de lacunas, elicitação proporcional, estrutura de saída e revisão crítica. Adaptamos esses mecanismos, não a mineração de código, gate de confirmação em toda tarefa média, loops de implementação, perguntas obrigatórias em pedidos claros ou workflow de cinco estados. O prompt-engineer usa ask_questions diretamente quando uma lacuna material o justifica; a raiz medeia fallback e mudança material. A disponibilidade interativa em subagentes foi confirmada pelo mantenedor no IntelliJ; não é garantia para outros hosts. Não afirmamos ganho medido de qualidade sem homologação.

## Papéis e sequência

```text
Usuário → raiz → agent-router → raiz
                  rota de investigação e modalidade
raiz → source-discovery (somente quando previsto) → raiz
raiz → prompt-engineer → raiz
       READY: referência publicada + metadados, sem question
       ask_questions: interação e refinamento na mesma invocação
       NEEDS_CLARIFICATION: fallback pela raiz, retorna à mesma etapa
       BLOCKED: não consulta; RETRIAGE_REQUIRED reconcilia mudança pela raiz
raiz → notebooklm-consultant → NotebookLM (uma submissão) → raiz
raiz → lt-code-validator (somente LT) → raiz
raiz → entrega prevista (opcional)
```

Quando houver [anexos](investigation-evidence.md), o helper acrescenta o bloco de evidências ou a referência das fontes antes de selar a preparação. O limite se aplica à pergunta completa. O consultor não a modifica.

As quatro rotas com NotebookLM incluem o sintetizador depois da descoberta e antes do consultor. DIRECT, leitura Jira sem consulta, manutenção e rotas terminais não o invocam. O router resolve intenção e território; o sintetizador não muda rota, não escolhe solução, não consulta fontes ou despacha outro agente. O perfil solicita GPT-6.1 Terra, read_file para instruções, create_file somente para o draft alocado e run_in_terminal somente para allocate/prepare e inspect-prepared em recuperação focal, e ask_questions exclusivamente para decisões materiais na preparação, porque deve preservar nuances, conflitos e critérios de sucesso sem ferramentas de domínio. Haiku continua no consultor para execução e normalização. Confirme modelos e tools realmente expostos na IDE.

## Contrato e uso

O [Pre-fetch](../.github/agents/prompt-engineer.agent.md) indica as seções do [contrato de prompt](../.github/skills/prompt-engineering-patterns/references/prompt-contract.md) para cada tarefa. SELECT_CONTEXT e RECOVER_PREPARATION carregam a base comum e a operação correspondente. Em REFINE_PROMPT, a [skill de engenharia de prompts](../.github/skills/prompt-engineering-patterns/SKILL.md) orienta a elicitação antes da síntese. Reutilize seções integrais e atuais na mesma invocação. Se faltar conteúdo obrigatório, aplique G05.

Antes de sintetizar READY, confira a política de evidências e calibre a profundidade pelo [contrato de resposta](../.github/skills/notebook-grounding/references/response-contract.md#profundidade-proporcional-não-é-rota-campo-ou-novo-estado). Estruture a pergunta em Tarefa, Contexto, Restrições e Não escopo, Formato de saída esperado. LT usa SOLUTION_ADVISORY com R/AC e premissas falsificáveis.

Pedido claro dispensa esclarecimentos de requisito. A [escolha de notebook e fontes](notebook-selection.md) é independente dessas rodadas. Lacuna material: uma pergunta focal por rodada via ask_questions, opções reais e consequências quando úteis, resposta livre se suportada. Reavalie a cada resposta na mesma invocação; pare ao atingir suficiência. Até duas perguntas/três passagens por demanda, incluindo fallback; ao teto com requisito material pendente, bloqueie. Não confunda refinamento com aprovação de efeitos. Ferramenta indisponível antes de apresentar a pergunta → NEEDS_CLARIFICATION pela raiz; cancelamento/resultado incerto → preserve estado sem repetir automaticamente. Não peça ao usuário classe, caminho ou integração que é justamente o objetivo da investigação. Desconhecidos investigáveis seguem explícitos no prompt. Mudança material de objetivo, escopo, revisão, rota, formato/entregável ou conjunto R/AC exige retorno sem preparação e nova triagem; a raiz verifica a origem humana, preserva a contagem, reutiliza fatos válidos e reconcilia o intake. Não pergunta novamente se a resposta estiver observável. Retomada de consulta pendente mantém o ID e não refaz prompt.

O prompt-engineer publica o recibo READY completo em artefato local validado pelo helper. O histórico compacto clarification_history registra pergunta/resposta sanitizadas, canal e handoff de origem. A validação confere rodadas (1–3), número de respostas, campos e correlação com o turno; a projeção para a raiz preserva esse histórico, inclusive em inspect-prepared. A raiz confere o prefixo e reconcilia o intake; o consultor não recebe o histórico. Isso verifica estrutura/integridade, não a autenticidade humana. Preparações publicadas legadas continuam legíveis; draft novo com mais de uma rodada exige histórico. A raiz valida a projeção e envia o envelope completo id/from/to/task/payload; somente prepared_ref (request_id, sha256, source_receipt_id) segue no payload. O consultor não reescreve, não trunca, não acrescenta metaprompt nem cria o pedido; o helper lê e valida os bytes persistidos, fixa e reconfere o destino autorizado antes da primeira reserva/submissão. O consultor recebe a projeção `preparation` validada no retorno, sem ler o artefato diretamente. Meta de 3.000 caracteres, limite do helper `question.length <= 3500`. Se não couber preservando condições decisivas, peça recorte/bloqueie. O helper continua aceitando o uso manual documentado, fora do fluxo de agentes. Em recuperação use recover-prepared com a referência original: nunca submete uma nova consulta. A etapa não é autorização de publicação, nem substitui a validação de código LT.

## Homologação

Use [casos sintéticos](../eval/prompt-refinement/README.md) para verificar fidelidade do prompt, perguntas necessárias, ordem, correspondência exata com question submetida, ausência de reenvio e qualidade de evidência. Compare respostas do fluxo anterior e novo em condições equivalentes, com fontes autorizadas; meça latência e créditos se disponíveis. O teste estrutural de roteamento verifica perfis, fronteiras de ferramentas, Pre-fetch e precedência; não comprova execução semântica pelo LLM ou isolamento do IntelliJ. A preparação e o journal vinculam deterministicamente o artefato ao envio; não alteram a pipeline de publicação. Os testes focais em test/consultation-preparation.test.ts verificam a fronteira de dados com um worker de navegador simulado.

## Operação da preparação

Os agentes executam os helpers diretamente com Node na raiz do workspace para evitar iniciar o npm a cada comando. Os atalhos `npm run --silent consult --` e `npm run --silent evidence --` continuam disponíveis ao operador. Use apenas uma forma por operação.

O agente resolve a seleção antes do draft. Na raiz do workspace, `node tools/consult-notebook.ts allocate` gera ID único e caminho de draft. O prompt-engineer usa create_file para gravar o recibo completo no draft e `node tools/consult-notebook.ts prepare <id> --root-agent agent-root --source-receipt-id <receipt-id> --receipt-yaml <receipt-id>` para publicar e obter a referência. Com essa opção o helper gera o bloco YAML integral e confere os valores decodificados. A saída padrão continua em JSON. O prompt-engineer repassa o bloco sem editar.

Se houver divergência de apresentação com referência íntegra e correlacionada antes de CONSULT, a raiz despacha RECOVER_PREPARATION ao mesmo especialista uma vez. `node tools/consult-notebook.ts inspect-prepared <id> <sha256> --root-agent agent-root --source-receipt-id <receipt-id> --receipt-yaml <novo-handoff-id>` reprojeta por hash sem escrita ou consulta. Se válido, a raiz avança imediatamente ao consultor com a mesma referência.

O consultor usa `node tools/consult-notebook.ts prepared <id> <sha256> --root-agent agent-root --source-receipt-id <receipt-id> --receipt-yaml <handoff.id> --receipt-only --report`. Em `recover-prepared`, preserve a referência e o recibo de origem. Passe o ID do novo handoff em `--receipt-yaml`. A sintaxe posicional antiga segue disponível para operadores.

Para corrigir um argumento antes da submissão, siga o [contrato de continuidade](../.github/skills/agent-orchestration/references/continuity.md) e confirme a ausência de reserva antes de CONSULT corrigido. Mantenha os arquivos juntos em `.pipeline-runtime/consultations/`, fora do Git, pelo período de retenção autorizado. O SHA-256 verifica a integridade e vincula o journal. A identidade do agente, a seleção e a autorização dependem do host e da raiz.

## Guardrail de destino

O `.env` local usa NOTEBOOK_ID como destino padrão permitido quando válido. Para consulta explícita a outros notebooks, o operador pode configurar CONSULT_ALLOWED_NOTEBOOK_IDS (lista de UUIDs separados por vírgula); não é necessário configurar esta opção se só usa o padrão. A seleção de notebook por grupo da pipeline não concede automaticamente permissão de consulta por agentes: acrescente os destinos adicionais realmente autorizados. Não exponha nem peça aos agentes que leiam/alterem .env. O draft permanece schemaVersion 1 e inclui notebook_id explícito e source_selection em receipt.result. A publicação v2 vincula catálogo, seleção e resolvedNotebookId. Se a configuração revogar o alvo ou alterar o padrão de uma preparação histórica que dependia dele, a primeira consulta é bloqueada, sem reserva/submissão. Não há nova pergunta nem mudança silenciosa de notebook. Preparações publicadas v1 anteriores são apenas recuperáveis; para primeira consulta, use nova preparação autorizada, sem remover estado antigo. A CLI manual mantém o contrato legado. A allowlist é controle local de configuração, não prova de identidade/mandato da sessão nem sandbox do terminal.
