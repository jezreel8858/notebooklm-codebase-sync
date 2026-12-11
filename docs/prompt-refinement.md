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
       READY: pergunta exata
       NEEDS_CLARIFICATION: raiz pergunta ao usuário, retorna à mesma etapa
       BLOCKED: não consulta
raiz → notebooklm-consultant → NotebookLM (uma submissão) → raiz
raiz → lt-code-validator (somente LT) → raiz
raiz → entrega prevista (opcional)
```

As quatro rotas com NotebookLM incluem o sintetizador depois da descoberta e antes do consultor. DIRECT, leitura Jira sem consulta, manutenção e rotas terminais não o invocam. O router resolve intenção e território; o sintetizador não muda rota, não escolhe solução, não consulta fontes ou despacha outro agente. O perfil solicita GPT-6.1 Terra, somente read_file para instruções, porque deve preservar nuances, conflitos e critérios de sucesso, sem precisar de ferramentas de domínio. Haiku continua no consultor para execução e normalização. Confirme modelos e tools realmente expostos na IDE.

## Contrato e uso

O [Pre-fetch](../.github/agents/prompt-engineer.agent.md) e a [skill](../.github/skills/prompt-engineering-patterns/SKILL.md) preservam a descoberta progressiva. O [contrato de prompt](../.github/skills/prompt-engineering-patterns/references/prompt-contract.md) define briefing, status e handoff. O grounding existente permanece fonte de verdade dos modos, evidências e formato do Gemini. A pergunta consolidada usa quatro seções: Tarefa, Contexto, Restrições e Não escopo, Formato de saída esperado. LT usa SOLUTION_ADVISORY com R/AC e premissas falsificáveis.

Pedido claro: uma passagem, sem aprovação extra. Lacuna material: uma pergunta focal por rodada, alternativas reais e consequências quando úteis, resposta livre. Até duas perguntas e três passagens por tentativa; ao teto com requisito material pendente, bloqueie. Não peça ao usuário classe, caminho ou integração que é justamente o objetivo da investigação. Desconhecidos investigáveis seguem explícitos no prompt. Mudança material de escopo/rota exige nova triagem; reutilize fatos válidos sem repetir coleta. Retomada de consulta pendente mantém o ID e não refaz prompt.

A raiz valida o recibo READY e repassa question integral ao consultor. O consultor não reescreve, não trunca, não acrescenta um metaprompt; somente serializa no JSON do helper. Meta de 3.000 caracteres, limite do helper `question.length <= 3500`. Se não couber preservando condições decisivas, peça recorte/bloqueie. O helper continua aceitando o uso manual documentado, sem depender de agente. A etapa não é autorização de publicação, nem substitui a validação de código LT.

## Homologação

Use [casos sintéticos](../eval/prompt-refinement/README.md) para verificar fidelidade do prompt, perguntas necessárias, ordem, correspondência exata com question submetida, ausência de reenvio e qualidade de evidência. Compare respostas do fluxo anterior e novo em condições equivalentes, com fontes autorizadas; meça latência e créditos se disponíveis. O teste estrutural de roteamento verifica perfis, fronteiras de ferramentas, Pre-fetch e precedência; não comprova execução semântica pelo LLM ou isolamento do IntelliJ. Nenhuma alteração no helper ou pipeline é necessária.
