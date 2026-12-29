# Registro de agentes e Pre-fetch

O [catálogo v3](../.github/agents/catalog.yaml) é a fonte dos perfis, papéis, capacidades habilitadas e vínculos. Em [task-contracts.ts](../tools/task-contracts.ts), cada contrato estático identifica a tarefa de entrada e, quando aplicável, tarefas de recuperação, reconciliação ou execução autorizada. O campo `contract` de um perfil aponta ao procedimento de domínio. O de uma **etapa** aponta ao contrato executável. Nenhum caminho no YAML carrega código executável.

## Alterar um perfil ou um vínculo

1. Crie `.github/agents/<id>.agent.md`. Use o mesmo `name` no frontmatter. Defina modelo e ferramentas ali, valide os privilégios efetivos do host e atualize o teste de ferramentas e os casos de avaliação pertinentes. Somente a raiz pode delegar. Um perfil ou um recibo não autentica o executor.
2. Em `agents`, declare papel, propósito, `enabled`, perfil, contratos suportados e bundle `prefetch`. Para o especialista, indique também os workflows e a referência do procedimento. Copiar o binding compatível e trocar somente ID e perfil permite reutilizar um bundle. Declare `portable` somente para os perfis com procedimento técnico e entrada independente disponíveis.
3. Em `stages`, vincule o ID da etapa ao contrato, à tarefa primária e ao executor. Em `local_stages` declare somente as variantes da seleção, preparação e consulta, mantendo os IDs lógicos. Para substituir um especialista compatível, altere só `executor` após verificar o escopo. Não use uma tarefa de recuperação como tarefa inicial. Para duas etapas distintas com a mesma tarefa, use IDs diferentes. A retomada de uma tentativa continua vinculada à etapa original.
4. Declare a sequência de IDs em `routes` e a compatibilidade de modalidade em `deliveries`. A triagem inicial vem de `entry_stage`. Uma consulta encerra a sequência anterior à avaliação. Em liderança técnica a validação vem em `after_review`. O serviço retém a entrega até a decisão humana aplicável.
5. Para suspender o uso, defina `enabled: false`. A rota que precisar daquele binding fica indisponível, inclusive se ele for necessário só na entrega ou após avaliação. Não há escolha automática de outro executor. Uma dependência obrigatória inválida bloqueia o registro mesmo em perfis desabilitados.

Para um novo comportamento, registre um contrato TypeScript com tarefas inequívocas, declare os resultados anteriores pertinentes como `inputs`, implemente validação de entrada e resultado e teste o cenário completo. Contratos consultivos usam `review: true`. Não reutilize o transporte de outro domínio. Alterações nas regras, configuração e vínculos versionados exigem observar a [compatibilidade dos workflows](workflow-lifecycle.md).

## Perfil e manutenção

O perfil começa pelo frontmatter Copilot com `name`, `description`, `model` e `tools`. Descreva a responsabilidade e o território, os gatilhos essenciais e condicionais, a entrada, os passos específicos, a saída, as paradas e o checklist. Preserve limites que precisam ser conhecidos antes de usar uma ferramenta. Mantenha o comando com o ID literal e `PFinicio`, os dois caminhos iniciais e somente a referência ao próprio mapa. Um exemplo completo está no [router](../.github/agents/agent-router.agent.md).

- Para mudar **quando** carregar uma fase, edite seu gatilho no perfil e confira os cenários afetados. Declare cada chave em uma linha como ``- `PFcomum` — antes de validar a tarefa.`` Defina a condição em termos da operação. Recuperação e submissão não são intercambiáveis.
- Para acrescentar uma skill sob um gatilho existente, crie a fonte técnica, declare apenas os recortes necessários no YAML, regenere e teste. O perfil e o algoritmo permanecem iguais. O exemplo abaixo usa o bundle de revisão e preserva uma seção fora do recorte.

```yaml
  .github/skills/review-checks/SKILL.md:
    "": {}
    "Critérios": {reviewer: PFcomum}
    "Exemplos": {}
```

- Para uma fase realmente nova, escolha uma chave PF válida, associe as seções no mesmo YAML e descreva seu gatilho em cada consumidor, inclusive os que herdam o bundle. Valide condições negativas, como a ausência de APPLY ao preparar uma prévia.
- Para um executor compatível, siga o registro acima. A [fixture](../test/agent-context.test.ts) cria `alternate-consultant`, reutiliza CONSULT e o bundle herdado, confere a mesma saída de consulta e acrescenta um recorte exclusivo. O gerador descobre a nova identidade pelo registro. A fixture nunca entra no catálogo de produção.

## Adicionar um recorte ou fase

O [plano declarativo](../.github/agents/prefetch.yaml) ordena arquivos e seções. Um bundle pode herdar outros, como `reviewer → delegated → common`. A mesma seção não pode ter dois destinatários na cadeia de um bundle.

Uma única chave vazia seleciona o arquivo inteiro. Quando houver títulos, a chave vazia representa o início do arquivo. Enumere todos os títulos de níveis 2 e 3 na ordem original. Um mapa vazio omite aquela seção. O carregador rejeita seção ausente ou ambígua, ciclo entre bundles, caminho fora do território, links, conteúdo inválido e lotes acima de 20 blocos ou 15 KiB. A leitura divide blocos pelo orçamento de 3.500 bytes e rejeita linhas maiores que o limite. A CLI aceita somente perfil e fase declarados. Só há saída utilizável após validação integral do lote.

```sh
node tools/agent-context.ts code-reviewer PFinicio
node --test test/agent-context.test.ts test/agent-routing.test.ts
```

Se ocorrer `REGISTRY_INVALID_DEPENDENCY`, confira arquivo, tamanho e links locais. Para `REGISTRY_INCOMPATIBLE_EXECUTOR`, confira os contratos do perfil e a etapa. Em erro de fase, confira título literal, ordem e atribuição no bundle. Os testes exercitam perfis, rotas, arquivos, recortes e falha fechada. Uma troca de modelo ou ferramenta ainda requer validação de disponibilidade e limites no ambiente consumidor.

## Mapas derivados

No checkout confiável sem gravações concorrentes, rode a partir da raiz

```sh
npm run agent:prefetch:generate
npm run agent:prefetch:check
```

Versione o resultado em [docs/agent-prefetch](agent-prefetch/) junto das fontes. O gerador só produz mapas dos perfis habilitados. Ao remover ou desabilitar um perfil, retire também o artefato daquele ID. Arquivo estranho exige inspeção e não é apagado automaticamente. Não edite o conteúdo dos mapas. Em alteração de caminho, bundle, fase, ordem, título, conteúdo ou posição de linhas, regenere e confira o diff. A etapa `quality` recalcula tudo sem escrever e falha em ausência, excesso ou divergência.

[agent-prefetch.ts](../tools/agent-prefetch.ts) usa `prefetchPlan` e `resolvePhase`, o mesmo recorte da CLI. Cada mapa identifica perfil e bundle, contém o SHA-256 da serialização JSON do plano resolvido em ordem e lista só origens, seções, intervalos e hashes dos corpos autorizados. Os hashes usam UTF-8 LF com o tratamento de linhas vazias da CLI. Não entram hora, caminho de máquina ou conteúdos de execução. O plano exclui o próprio mapa. O carregador normal não lê nem escreve esses artefatos.

O [teste de referência](../test/agent-context.test.ts) fixa por digest o frontmatter e os vínculos ordenados dos onze perfis. Sobre os 134 pares do PR #61, o provedor local acrescenta dois gatilhos PFlocal (raiz e preparação) e sete fases do bundle `artifact`. São 143 pares em 72 chaves e 46 fontes. A raiz recupera o relatório. O prompt-engineer resolve e fixa o contexto. Somente o especialista consultivo local pesquisa e lê evidências e finaliza o relatório. A [skill](../.github/skills/artifact-grounding/SKILL.md) reaproveita a política de evidências e o recorte analítico da resposta. O [perfil](../.github/agents/artifact-consultant.agent.md) solicita MAI Code 2 e depende do workflow durável, sem exportação. Para alterar intencionalmente essa cobertura, compare os pares e seções com a base, justifique as diferenças e atualize a expectativa no teste. O digest do teste não alimenta o runtime. Teste também [exportação](agent-export.md) e a [contingência](context-mode.md#leitura-alternativa).

## Validação por carga e por leitura

O processo carrega uma única representação validada do catálogo, dos perfis e dos bundles. Cada chamada explícita de `loadRegistry` reconstrói o registro. A verificação estrutural reaproveita somente diretórios e referências já conferidos nessa carga. As fases continuam progressivas. Ao abrir uma instrução, o helper percorre o território de novo, recusa links e arquivos fora dos limites, compara a identidade com o descritor aberto e reconfere o caminho e os metadados após a leitura. No Windows, caminhos temporários com grafia curta conservam a resolução anterior. A contagem incremental dos bytes de cada bloco mantém a posição das quebras, inclusive para linhas vazias e caracteres multibyte.

Uma fase nova ainda exige o carregamento da CLI se o host iniciar outro processo. Não há cache de conteúdo entre leituras. O MCP confere o fingerprint por chamada e faz reload em caso de mudança. Uma versão atualizada pode permitir a inspeção pela raiz de um handoff histórico de perfil desabilitado, desde que a tarefa ainda corresponda aos contratos cadastrados e a integridade esteja preservada. Isso não habilita execução, recuperação com efeitos ou novo despacho. A leitura de artefatos preparados continua sujeita aos validadores próprios.

Veja as [medições do PR #60](agent-measurements.md#otimização-do-pr-60-em-14122026) para o custo das duas formas de uso, a equivalência das 134 combinações de perfil e fase e os limites dos ensaios.

## Cobertura e custo local no início do épico

Em 14/12/2026 comparei `8c8cf48` com a worktree do épico em Windows com Node 24.15.0. Executei o carregador original em uma cópia temporária de arquivos rastreados obtida por `git archive` e o atual na worktree. Para os dez perfis, enumerei as fases PF declaradas e examinei os cabeçalhos de bloco e os títulos Markdown de níveis 2 e 3. As duas execuções cobriram os mesmos 44 arquivos, 71 chaves e 480 associações distintas de perfil, fase e arquivo ou título. A comparação verifica cobertura. O texto mudou, e o catálogo da raiz agora omite os metadados detalhados dos perfis.

| Projeção UTF-8 | `8c8cf48` | Épico |
| --- | ---: | ---: |
| Raiz, PFrota | 15.105 B | 13.214 B |
| Roteador, PFtriagem | 8.784 B | 8.813 B |
| Roteador, PFcatalogo | 8.456 B | 10.397 B |

Para as medianas, descartei uma execução de aquecimento por caso e alternei a ordem de execução. O prazo da CLI inclui a inicialização de um novo processo Node a cada chamada. O sistema de arquivos podia estar em cache e havia outros processos concorrentes.

| Operação local | Amostras por revisão | `8c8cf48` | Épico |
| --- | ---: | ---: | ---: |
| PFrota no mesmo processo | 21 | 45,55 ms | 19,08 ms |
| PFrota via CLI | 5 | 622,66 ms | 1.765,93 ms |
| Carregar configuração sem cache do registro | 11 | 47,88 ms | 353,21 ms |

O tempo de configuração antigo cobre leitura e análise do YAML. O atual cobre `loadRegistry`, incluindo esquema, contratos, perfis, dependências e bundles. Esse trabalho adicional aumenta o custo de iniciar cada CLI. O processo persistente reutiliza o registro e o servidor mantém a verificação do fingerprint. Os tempos variam com a máquina e a carga. Eles não medem tokens, rede, latência de modelo ou experiência na IDE.

O teste de substituição de CONSULT usa um novo perfil e uma edição de catálogo para registrar e selecionar o executor. O acréscimo de uma fase exclusiva no mesmo cenário usa ainda um arquivo Markdown e uma edição do plano declarativo. Nenhum dos dois passos muda o algoritmo de leitura.
