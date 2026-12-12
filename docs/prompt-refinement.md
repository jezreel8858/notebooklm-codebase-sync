# Preparação e refinamento de prompts NotebookLM

## Decisão arquitetural

A consulta ao NotebookLM já é única e possui limite determinístico de 3.500 caracteres. A qualidade da pergunta é decisiva; antes, o mesmo consultor selecionava o modo, formulava a pergunta, submetia e normalizava o retorno. Agora separamos preparação de transporte, sem criar um workflow completo de engenharia de prompts.

Na revisão `ab30431b01811ccad950d9d4353a7385629ba4c9` do Deep Agents, o [arch-advisor](https://github.com/jezreel8858/deep-agents-copilot/blob/ab30431b01811ccad950d9d4353a7385629ba4c9/.github/agents/arch-advisor.agent.md) tem modo prompt_synthesis. As skills [prompt-engineering-patterns](https://github.com/jezreel8858/deep-agents-copilot/blob/ab30431b01811ccad950d9d4353a7385629ba4c9/.github/skills/prompt-engineering-patterns/SKILL.md), [contrato do modo](https://github.com/jezreel8858/deep-agents-copilot/blob/ab30431b01811ccad950d9d4353a7385629ba4c9/.github/skills/prompt-engineering-patterns/references/modo-prompt-synthesis.md) e [structured-intake-patterns](https://github.com/jezreel8858/deep-agents-copilot/blob/ab30431b01811ccad950d9d4353a7385629ba4c9/.github/skills/structured-intake-patterns/SKILL.md) orientam Problem Space, classificação de lacunas, elicitação proporcional, estrutura de saída e revisão crítica. Adaptamos esses mecanismos, não a mineração de código, gate de confirmação em toda tarefa média, loops de implementação, ask_questions obrigatório ou workflow de cinco estados. A raiz medeia interação pela conversa. Não afirmamos ganho medido de qualidade sem homologação.

## Papéis e sequência

```text
Usuário → raiz → agent-router → raiz
                  rota de investigação e modalidade
raiz → source-discovery (somente quando previsto) → raiz
raiz → prompt-engineer → raiz
       READY: referência publicada + metadados, sem question
       NEEDS_CLARIFICATION: raiz pergunta ao usuário, retorna à mesma etapa
       BLOCKED: não consulta
raiz → notebooklm-consultant → NotebookLM (uma submissão) → raiz
raiz → lt-code-validator (somente LT) → raiz
raiz → entrega prevista (opcional)
```

As quatro rotas com NotebookLM incluem o sintetizador depois da descoberta e antes do consultor. DIRECT, leitura Jira sem consulta, manutenção e rotas terminais não o invocam. O router resolve intenção e território; o sintetizador não muda rota, não escolhe solução, não consulta fontes ou despacha outro agente. O perfil solicita GPT-6.1 Terra, read_file para instruções, create_file somente para o draft alocado e run_in_terminal somente para allocate/prepare e inspect-prepared em recuperação focal, porque deve preservar nuances, conflitos e critérios de sucesso, sem precisar de ferramentas de domínio. Haiku continua no consultor para execução e normalização. Confirme modelos e tools realmente expostos na IDE.

## Contrato e uso

O [Pre-fetch](../.github/agents/prompt-engineer.agent.md) e a [skill](../.github/skills/prompt-engineering-patterns/SKILL.md) preservam a descoberta progressiva. O [contrato de prompt](../.github/skills/prompt-engineering-patterns/references/prompt-contract.md) define briefing, status e handoff. O grounding existente permanece fonte de verdade dos modos, evidências e formato do Gemini. Contrato de resposta e política de evidências são carregados antes da síntese READY, não antes do esclarecimento. Calibre a profundidade pelo [contrato de resposta](../.github/skills/notebook-grounding/references/response-contract.md#profundidade-proporcional-não-é-rota-campo-ou-novo-estado), sem novos estados, rotas ou submissões. A pergunta consolidada usa quatro seções: Tarefa, Contexto, Restrições e Não escopo, Formato de saída esperado. LT usa SOLUTION_ADVISORY com R/AC e premissas falsificáveis.

Pedido claro: uma passagem, sem aprovação extra. Lacuna material: uma pergunta focal por rodada, alternativas reais e consequências quando úteis, resposta livre. Até duas perguntas e três passagens por tentativa; ao teto com requisito material pendente, bloqueie. Não peça ao usuário classe, caminho ou integração que é justamente o objetivo da investigação. Desconhecidos investigáveis seguem explícitos no prompt. Mudança material de escopo/rota exige nova triagem; reutilize fatos válidos sem repetir coleta. Retomada de consulta pendente mantém o ID e não refaz prompt.

O prompt-engineer publica o recibo READY completo em artefato local validado pelo helper. A raiz valida a projeção e envia o envelope completo id/from/to/task/payload; somente prepared_ref (request_id, sha256, source_receipt_id) segue no payload. O consultor não reescreve, não trunca, não acrescenta metaprompt nem cria o pedido; o helper lê e valida os bytes persistidos, fixa e reconfere o destino autorizado antes da primeira reserva/submissão. O consultor recebe a projeção `preparation` validada no retorno, sem ler o artefato diretamente. Meta de 3.000 caracteres, limite do helper `question.length <= 3500`. Se não couber preservando condições decisivas, peça recorte/bloqueie. O helper continua aceitando o uso manual documentado, fora do fluxo de agentes. Em recuperação use recover-prepared com a referência original: nunca submete uma nova consulta. A etapa não é autorização de publicação, nem substitui a validação de código LT.

## Homologação

Use [casos sintéticos](../eval/prompt-refinement/README.md) para verificar fidelidade do prompt, perguntas necessárias, ordem, correspondência exata com question submetida, ausência de reenvio e qualidade de evidência. Compare respostas do fluxo anterior e novo em condições equivalentes, com fontes autorizadas; meça latência e créditos se disponíveis. O teste estrutural de roteamento verifica perfis, fronteiras de ferramentas, Pre-fetch e precedência; não comprova execução semântica pelo LLM ou isolamento do IntelliJ. A preparação e o journal vinculam deterministicamente o artefato ao envio; não alteram a pipeline de publicação. Os testes focais em test/consultation-preparation.test.ts verificam a fronteira de dados com MCP sintético.

## Operação da preparação

Na raiz do workspace, `npm run --silent consult -- allocate` gera ID único e caminho de draft. O prompt-engineer usa create_file para gravar o recibo completo no draft e `npm run --silent consult -- prepare <id> --root-agent agent-root --source-receipt-id <receipt-id>` para publicar e obter a referência. A raiz recebe somente a projeção em JSON ASCII-safe; se texto aparente divergir mas a referência original íntegra estiver correlacionada e ainda não houver CONSULT, despacha RECOVER_PREPARATION ao mesmo especialista uma vez. `consult -- inspect-prepared <id> <sha256> --root-agent agent-root --source-receipt-id <receipt-id>` reprojeta por hash sem escrita ou consulta. Se válido, a raiz avança imediatamente ao consultor com a mesma referência. O consultor usa `npm run --silent consult -- prepared <id> <sha256> --root-agent agent-root --source-receipt-id <receipt-id> --receipt-only`. A recuperação usa recover-prepared com os mesmos argumentos. Os exemplos usam agent-root; em handoff.from = lt-root, use lt-root. A identidade não é o caminho do workspace. A sintaxe posicional antiga segue disponível para operadores. A correção de argumento comprovadamente pré-submissão segue continuity.md, com confirmação de ausência de reserva antes de CONSULT corrigido. Consulte o contrato para o schema exato, limites e permissões. Todos os arquivos ficam localmente em .pipeline-runtime/consultations/, fora do Git; mantenha-os juntos no ciclo de retenção autorizado. SHA-256 verifica integridade e vincula o journal, não autentica o agente. A seleção real e a autorização continuam dependendo do host e da raiz.

## Guardrail de destino

O `.env` local usa NOTEBOOK_ID como destino padrão permitido quando válido. Para consulta explícita a outros notebooks, o operador pode configurar CONSULT_ALLOWED_NOTEBOOK_IDS (lista de UUIDs separados por vírgula); não é necessário configurar esta opção se só usa o padrão. A seleção de notebook por grupo da pipeline não concede automaticamente permissão de consulta por agentes: acrescente os destinos adicionais realmente autorizados. Não exponha nem peça aos agentes que leiam/alterem .env. O draft permanece schemaVersion 1; a publicação v2 inclui resolvedNotebookId produzido pelo helper. Se a configuração revogar o alvo ou alterar o padrão após preparar, a primeira consulta é bloqueada, sem reserva/submissão. Não há nova pergunta nem mudança silenciosa de notebook. Preparações publicadas v1 anteriores são apenas recuperáveis; para primeira consulta, use nova preparação autorizada, sem remover estado antigo. A CLI manual mantém o contrato legado. A allowlist é controle local de configuração, não prova de identidade/mandato da sessão nem sandbox do terminal.
