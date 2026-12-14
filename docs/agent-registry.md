# Registro de agentes e Pre-fetch

O [catálogo v3](../.github/agents/catalog.yaml) é a fonte dos perfis, papéis, capacidades habilitadas e vínculos. Em [task-contracts.ts](../tools/task-contracts.ts), cada contrato estático identifica a tarefa de entrada e, quando aplicável, tarefas de recuperação, reconciliação ou execução autorizada. O campo `contract` de um perfil aponta ao procedimento de domínio. O de uma **etapa** aponta ao contrato executável. Nenhum caminho no YAML carrega código executável.

## Alterar um perfil ou um vínculo

1. Crie `.github/agents/<id>.agent.md`. Use o mesmo `name` no frontmatter. Defina modelo e ferramentas ali, valide os privilégios efetivos do host e atualize o teste de ferramentas e os casos de avaliação pertinentes. Somente a raiz pode delegar. Um perfil ou um recibo não autentica o executor.
2. Em `agents`, declare papel, propósito, `enabled`, perfil, contratos suportados e bundle `prefetch`. Para o especialista, indique também os workflows e a referência do procedimento. Copiar o binding compatível e trocar somente ID e perfil permite reutilizar um bundle. Declare `portable` somente para os perfis com procedimento técnico e entrada independente disponíveis.
3. Em `stages`, vincule o ID da etapa ao contrato, à tarefa primária e ao executor. Para substituir um especialista compatível, altere só `executor` após verificar o escopo. Não use uma tarefa de recuperação como tarefa inicial. Para duas etapas distintas com a mesma tarefa, use IDs diferentes. A retomada de uma tentativa continua vinculada à etapa original.
4. Declare a sequência de IDs em `routes` e a compatibilidade de modalidade em `deliveries`. A triagem inicial vem de `entry_stage`. Uma consulta encerra a sequência anterior à avaliação. Em liderança técnica a validação vem em `after_review`. O serviço retém a entrega até a decisão humana aplicável.
5. Para suspender o uso, defina `enabled: false`. A rota que precisar daquele binding fica indisponível, inclusive se ele for necessário só na entrega ou após avaliação. Não há escolha automática de outro executor. Uma dependência obrigatória inválida bloqueia o registro mesmo em perfis desabilitados.

Para um novo comportamento, registre um contrato TypeScript com tarefas inequívocas, declare os resultados anteriores pertinentes como `inputs`, implemente validação de entrada e resultado e teste o cenário completo. Contratos consultivos usam `review: true`. Não reutilize o transporte de outro domínio. Alterações nas regras, configuração e vínculos versionados exigem observar a [compatibilidade dos workflows](workflow-lifecycle.md).

## Adicionar um recorte ou fase

O [plano declarativo](../.github/agents/prefetch.yaml) ordena arquivos e seções. Um bundle pode herdar outros, como `reviewer → delegated → common`. A mesma seção não pode ter dois destinatários na cadeia de um bundle. Para uma nova skill usada por quem revisa, declare seu arquivo em `sources`, selecione o bundle e indique a chave PF também no perfil.

```yaml
  .github/skills/code-review/references/criteria.md:
    "": {}
    "Critérios": {reviewer: PFcriterios}
    "Exemplos": {}
```

Uma única chave vazia seleciona o arquivo inteiro. Quando houver títulos, a chave vazia representa o início do arquivo. Enumere todos os títulos de níveis 2 e 3 na ordem original. Um mapa vazio omite aquela seção. O carregador rejeita seção ausente ou ambígua, ciclo entre bundles, caminho fora do território, links, conteúdo inválido e lotes acima de 20 blocos ou 15 KiB. A leitura divide blocos pelo orçamento de 3.500 bytes e rejeita linhas maiores que o limite. A CLI aceita somente perfil e fase declarados. Só há saída utilizável após validação integral do lote.

```sh
node tools/agent-context.ts code-reviewer PFinicio
node --test test/agent-context.test.ts test/agent-routing.test.ts
```

Se ocorrer `REGISTRY_INVALID_DEPENDENCY`, confira arquivo, tamanho e links locais. Para `REGISTRY_INCOMPATIBLE_EXECUTOR`, confira os contratos do perfil e a etapa. Em erro de fase, confira título literal, ordem e atribuição no bundle. Os testes exercitam perfis, rotas, arquivos, recortes e falha fechada. Uma troca de modelo ou ferramenta ainda requer validação de disponibilidade e limites no ambiente consumidor.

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
