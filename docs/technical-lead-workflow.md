# Liderança técnica — soluções Jira fundamentadas no código

Esta frente complementa o suporte. O desenvolvedor solicita a solução técnica ao agent-root e recebe uma proposta para revisão, podendo solicitar entrega documental ou publicação textual autorizada. Não há implementação ou escrita Jira automática. A investigação usa o notebook autorizado como fonte consultiva; a validação acontece nas cópias reais em repos/.

Para implementar uma correção escolhida após ler o relatório, siga o [fluxo de implementação](implementation.md). A decisão vincula o recorte, e o parecer LT permanece separado das alterações e da revisão de commits.

## Arquitetura e custo

```text
Jira / texto do LT
    → agent-root (raiz)
    → agent-router (LT_NOTEBOOK ou LT_EXTERNAL_NOTEBOOK)
    → raiz (executa a rota do catálogo)
    → source-discovery (somente LT_EXTERNAL_NOTEBOOK; intake R/AC e cobertura)
    → raiz → prompt-engineer (intake + pedido; prepared_ref READY ou esclarecimento)
    → raiz → notebooklm-consultant → Gemini Notebook (question persistida; consulta única)
    → raiz → Markdown autocontido → decisão do desenvolvedor
    → se solicitar validação → raiz → lt-code-validator (código, contraprovas, alternativas, plano)
    → raiz → docs-engineer (se modalidade documental/Jira)
    → raiz → jira-publisher (somente publicação autorizada, prévia e aplicação)
    → raiz (entrega e recibo para revisão humana)
```

Os fluxos compartilham source-discovery, prompt-engineer e notebooklm-consultant. O agent-router classifica a intenção e lt-code-validator verifica o código. Nenhum agente por tipo de Jira ou fonte. Siga o Pre-fetch de cada perfil e carregue referências somente por fase e risco, conforme [descoberta progressiva](agent-orchestration.md#instruções-globais-e-descoberta-progressiva); dados brutos de Jira, Gemini e código permanecem nos especialistas competentes. O router seleciona LT_NOTEBOOK quando o intake já for suficiente e não houver pedido de coleta externa.

| Perfil | Modelo solicitado no frontmatter | Responsabilidade |
| --- | --- | --- |
| agent-root | GPT-6.1 Terra | Executa a rota e consolida os recibos. Não classifica nem coleta. |
| agent-router | Claude Haiku 5.5 | Triagem sem discovery de domínio; seleciona route_id. |
| source-discovery | Claude Haiku 5.5 | Coleta focal, normalização de requisitos, aceites e evidências. |
| prompt-engineer | GPT-6.1 Terra | Elicitação proporcional, preservação de R/AC, prompt SOLUTION_ADVISORY revisado. |
| notebooklm-consultant | Claude Haiku 5.5 | Submissão exata e recibo; investigação pesada no Gemini. |
| lt-code-validator | GPT-6.2 Sol | Raciocínio sobre código, contraprovas, decisão e plano. |
| docs-engineer | Claude Haiku 5.5 | Redação e materialização Markdown; texto Jira. |
| jira-publisher | Claude Haiku 5.5 | Preflight, escrita textual autorizada e verificação. |

A escolha considera o [catálogo](https://docs.github.com/en/copilot/reference/ai-models/supported-models), a [comparação](https://docs.github.com/en/copilot/reference/ai-models/model-comparison) e [preços](https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing) consultados em 2026-12-11: na faixa padrão, Terra US$1/5, Haiku 5.5 US$0,10/0,50, Sol 6.2 US$2/10 por milhão de tokens de entrada/saída (cache e contexto longo têm regras próprias). Astra 6.2 custa US$8/40 na faixa padrão. Preços/entitlements podem mudar; custo total depende de contexto e chamadas, não apenas taxa. Escolhemos Sol para validação profunda com custo proporcional e outro provedor que o Gemini. Para casos excepcionalmente complexos ou de alto risco, o LT pode escolher GPT-6.2 Astra no perfil de validação; alternativa de qualidade/custo: Claude Sonnet 5.5. Se um modelo econômico estiver indisponível, escolha outro equivalente autorizado; não reduza silenciosamente o validador.

Os modelos são solicitados no frontmatter, não uma garantia da execução efetiva. [Custom agents](https://docs.github.com/en/copilot/how-tos/copilot-in-your-ide/use-copilot-agents/use-custom-agents?tool=jetbrains) e [subagents](https://docs.github.com/en/copilot/how-tos/copilot-in-your-ide/use-copilot-agents/use-subagents?tool=jetbrains) no JetBrains estão em preview; a documentação também descreve subagents que herdam modelo/ferramentas da sessão. Confira os modelos no autocomplete e o modelo efetivo na UI/telemetria disponível. Se o host herdar seu modelo na delegação e não for possível aplicar o modelo de validação, selecione um modelo adequado para toda a sessão ou execute lt-code-validator em sessão própria com o mesmo briefing/recibo; não simule uma validação independente. Não fixe parâmetro de esforço não suportado pelo host. Para source-discovery, homologue se o subagente realmente recebe as ferramentas Jira e o root apenas o recibo; se não, execute a coleta em sessão própria com o mesmo briefing ou use texto fornecido, sem chamadas diretas do root. A seleção de Haiku para coleta/normalização é inicial; o mantenedor pode optar por Terra para evidência visual ou contraditória de maior complexidade.

## Configuração

1. Abra o checkout desta pipeline no IntelliJ, habilite subagents e confira os agentes e ferramentas da IDE. Confirme agent-router e os IDs do [catálogo](../.github/agents/catalog.yaml). As ferramentas Jira de investigação pertencem ao source-discovery, não à raiz; configure esse MCP Jira **somente leitura**, com projetos e ferramentas restritos, conforme a [skill jira-mcp-usage](../.github/skills/jira-mcp-usage/SKILL.md) e seus [padrões de consulta](../.github/skills/jira-mcp-usage/references/query-patterns.md). Confira os argumentos/aliases pelo Configure Tools; a descoberta focal de campo customizado é opcional. Sem MCP Jira, cole título, descrição, critérios, tipo e dependências pertinentes; não precisa instalar integração para usar a feature.
2. Mantenha .env e pipeline.config.ts locais com NOTEBOOK_ID autorizado, configuração dos clones e autenticação NLM. Verifique `npm run doctor`; se necessário, `npm run nlm -- login`. Não envie credenciais nem conteúdo corporativo fora do notebook autorizado.
3. Use clones previamente sincronizados pela pipeline. Não execute a pipeline simultaneamente à investigação. O helper só lê repositórios configurados e não faz fetch/reset/checkout. Crie pelo editor as pastas ignoradas .pipeline-runtime/consultations e .pipeline-runtime/lt se necessário.
4. Selecione agent-root e envie a chave Jira ou descrição. Exemplos: "Elabore a solução técnica de SQUAD-123, validando a proposta no código e indicando histórias e critérios de aceite."; "Avalie este enabler de resiliência, considerando integrações existentes e impacto de compatibilidade."; "Proponha um spike para confirmar a causa de uma falha entre serviços."
5. Em toda solicitação nova, a raiz invoca efetivamente agent-router após Pre-fetch, usando o [handoff comum](../.github/skills/agent-orchestration/references/handoff.md). Em LT_EXTERNAL_NOTEBOOK, recebe intake da descoberta; em LT_NOTEBOOK, normaliza o texto humano. A raiz envia intake e pedido ao prompt-engineer, que resolve lacunas materiais por ask_questions (fallback pela raiz) e publica preparação READY conforme [preparação do prompt](prompt-refinement.md). A raiz confere o histórico, reconcilia respostas humanas no intake sem perder R/AC e encaminha somente a referência original ao consultor; com resposta, apresenta o Markdown autocontido e aguarda a escolha do desenvolvedor. Ao receber decisão explícita de validação, despacha o validador na sequência canônica. Não pule a validação. Sem resultado não inventa proposta do Gemini; se houver bloqueio de autenticação, corrija a sessão e faça uma nova solicitação explícita. A recomendação técnica não executa código. Caso a modalidade peça arquivo ou publicação, as etapas posteriores seguem [entregáveis técnicos](technical-deliverables.md), sem repetir investigação válida.

## Produção documental e Jira

Com um parecer atual, solicite "Gere um .md dessa solução", "Formate como história Jira" ou "Atualize a descrição de PROJ-123 com esta solução". O router pode selecionar DIRECT com a modalidade correspondente. O docs-engineer preserva evidências/readiness e adapta seções ao tipo; o jira-publisher prepara a prévia e só aplica campos autorizados, após verificação de versão. A escrita exige integração dedicada; sem ela, devolve prévia e lacuna. Veja [configuração, formatos e homologação](technical-deliverables.md).

## Context Mode e orçamento de investigação

Configure o MCP conforme [guia Context Mode](context-mode.md). O lt-code-validator usa processamento local focal e a skill compartilhada, sem alterar o papel do lt:evidence; o consultor reduz a saída inicial sem mudar o journal. O source-discovery faz projeção Jira na origem; a raiz recebe intake compacto, sem scripts nem respostas brutas. O router usa Context Mode somente no Pre-fetch e na retomada de seu próprio contexto de triagem. Não dependa de hooks automáticos no IntelliJ.

## Controle de contexto do Jira

Anexos de sub-bugs podem acompanhar o intake por [pacote de evidências](investigation-evidence.md) do operador. Preserve IDs ATTxx e origem separadamente de R/AC. A leitura de anexos no MCP segue restrita a SUPPORT. O fluxo LT aceita material já disponibilizado pelo host ou autorizado pelo operador.

A coleta Jira pelos agentes pertence exclusivamente ao source-discovery, compartilhado com agent-root e restrito ao modo TECHNICAL_LEAD neste fluxo. A raiz não executa descoberta direta, e os especialistas NotebookLM/código não recebem ferramentas Jira. A skill jira-mcp-usage exige seleção de campos na própria chamada MCP, comentários desativados por padrão, JQL delimitada por projeto/relação, busca inicial de metadados sem descrições e detalhes apenas dos itens decisivos. Ela também proíbe sobrescrever o filtro de projetos do servidor e buscar catálogos completos de campos.

Uma demanda simples tem como alvo uma chamada e teto de três. Épicos/relações complexas têm teto de oito chamadas por recorte, até duas buscas de dez registros cada, três complementos de detalhes e uma descoberta focal de campo. São limites instrucionais, não enforcement do runtime. O agente interrompe a coleta antes se os requisitos bastarem; limites esgotados, filtros indisponíveis, falha ou cobertura parcial são explicitados. Não repete páginas e não reabre tickets já lidos para repassar informações.

O [recibo de descoberta](../.github/skills/source-discovery/references/receipt.md) inclui o contrato canônico de intake, preservando chaves, campos, atualização, requisitos R/AC e lacunas de coleta. A raiz reutiliza esse intake e incorpora fatos humanos adicionais ou conflitos sem refazer a coleta. Somente esse recorte é repassado às fases seguintes. O Gemini não recebe respostas brutas do Jira; o validador recebe os requisitos normalizados e confronta a proposta com o código. Isso reduz o contexto sem transformar informação ausente em fato.

## Evidência local

O comando `npm run --silent lt:evidence -- inventory` mostra o escopo configurado do notebook. `npm run --silent lt:evidence -- verify <pedido>` confere um lote de coordenadas, lendo blob Git na revisão indicada ou bytes locais comparados com manifesto de snapshot local. O [protocolo](../.github/skills/lt-code-validation/references/local-inspection.md) descreve entrada e limites. A conferência mecânica não valida significado, completude, hash de todas as evidências nem execução real; o agente validador precisa ler e confrontar o contexto.

O ledger diferencia confirmação, refutação, revisão antiga, não verificável e proposta futura. Requisitos têm IDs R/AC; decisões e tarefas ligam esses IDs às evidências V e aos testes. Se um arquivo proposto não existe, isso não é erro de alucinação quando explicitamente novo. Se o Gemini apresenta um arquivo como existente e o código o contradiz, a recomendação é corrigida. Quando a ausência não pode ser comprovada, marque lacuna.

## Skills e referências

- [agent-orchestration](../.github/skills/agent-orchestration/SKILL.md): catálogo, roteamento e execução plana compartilhada.
- [source-discovery](../.github/skills/source-discovery/SKILL.md): descoberta externa e contrato compartilhado de briefing/recibo.
- [jira-mcp-usage](../.github/skills/jira-mcp-usage/SKILL.md): filtros de origem, uso seguro do Jira, paginação e orçamento de contexto.
- [lt-demand-analysis](../.github/skills/lt-demand-analysis/SKILL.md): intake, tipos Jira e extensão do prompt.
- [prompt-engineering-patterns](../.github/skills/prompt-engineering-patterns/SKILL.md): refinamento pré-consulta, ambiguidades, contrato e handoff.
- [lt-code-validation](../.github/skills/lt-code-validation/SKILL.md): conferência local, semântica, contraprovas e ledger.
- [lt-solution-design](../.github/skills/lt-solution-design/SKILL.md): alternativas, arquitetura, contratos, riscos, plano e aceite.
- [notebook-grounding](../.github/skills/notebook-grounding/SKILL.md) e [notebook-terminal](../.github/skills/notebook-terminal/SKILL.md): reutilizadas para consulta única e evidências.

Inspiração, sem importar toda a governança ou código de terceiros: [Superpowers](https://github.com/obra/superpowers) (explorar antes de propor, buscar causa antes de corrigir, plano verificável, revisão independente, verificação antes de afirmar conclusão), [Agent Skills](https://agentskills.io/specification) (divulgação progressiva), [Atlassian: épicos e histórias](https://www.atlassian.com/agile/project-management/epics-stories-themes) e as skills de requisitos, intake e decomposição do [deep-agents-copilot na revisão ab30431](https://github.com/jezreel8858/deep-agents-copilot/tree/ab30431b01811ccad950d9d4353a7385629ba4c9/.github/skills). Adaptamos os princípios a um fluxo consultivo, sem importar seus gates de execução.

## Homologação e limites

Use [roteiro LT](../eval/technical-lead/README.md) antes de adotar como apoio decisório. Testes automatizados validam apenas comportamento determinístico (inventário, coordenadas, revisão, isolamento); a IDE, Jira real, resposta Gemini e capacidade semântica do modelo exigem ensaio no ambiente do LT. As instruções de ferramentas não constituem sandbox. Não há aprovação automática, nem garantia de ausência de alucinação. A proposta precisa ser revisada por quem conhece a demanda e os sistemas.
