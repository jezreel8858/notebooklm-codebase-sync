# Medições locais da projeção por tarefa

O cenário sintético de [measure-agent-context.ts](../test/measure-agent-context.ts) percorre DIRECT com MARKDOWN_FILE. Usa a mesma entrada e o mesmo recibo de triagem nas duas revisões, reserva a autoria e confirma a preservação dos fatos e da referência de triagem. A segunda entrada acrescenta uma lista `notebook_candidates` com uma string de 4.096 caracteres ASCII sem pertinência para a redação. Não há escrita do documento, consulta remota ou uso de modelo.

| Revisão | Intake em bytes | Contexto do router | Contexto de autoria | Candidatos na autoria | Chamadas | Mediana local das seis chamadas |
| --- | ---: | ---: | ---: | --- | ---: | ---: |
| `8c8cf48` | 197 | 519 | 961 | Ausentes da entrada | 6 | 1.427,44 ms |
| Épico #53 | 197 | 635 | 1.045 | Ausentes da entrada | 6 | 417,66 ms |
| `8c8cf48` | 4.320 | 8.765 | 5.084 | Sim | 6 | 2.277,37 ms |
| Épico #53 | 4.320 | 8.881 | 1.045 | Não | 6 | 727,28 ms |

O contexto de autoria ganhou 84 bytes no exemplo pequeno com as mudanças de correlação e projeção. No exemplo maior, ficou 4.039 bytes menor e preservou a informação de interesse. O router ainda recebe a entrada completa, inclusive no handoff. Os tamanhos representam bytes UTF-8 de `JSON.stringify(context)`. Não foram medidos tokens, tempo de inferência, tráfego MCP nem custo de modelo.

## Como reproduzir

1. Prepare dois diretórios independentes com o código desta entrega e de `git archive 8c8cf48`. Copie apenas a mesma versão do script de medição para `test/` na base antiga e disponibilize nos dois ambientes a dependência `yaml` fixada no lockfile.
2. Em cada raiz, execute `node test/measure-agent-context.ts`. O script inicializa novo SQLite temporário por rodada e o remove ao final. A comparação local usou Windows e Node 24.15.0, com a base antiga primeiro.
3. Em cada cenário, descarte uma rodada de aquecimento e observe a mediana de três execuções. O script chama `lifecycleAction` com `workflowResult` no processo Node. A sequência é reserva inicial, leitura do router, submissão da triagem, registro, reserva de autoria e leitura de autoria. `by_call_ms` contém as medianas individuais nessa ordem. `median_ms` mede a mediana das somas por rodada, sem inicialização do banco.

Os tempos incluem controle de versão, validação e acesso ao SQLite. São observações pontuais sob carga concorrente, com diretórios, ordem de execução e cache de arquivos diferentes. A amostra curta não permite concluir que a nova versão é mais rápida.

## Otimização do PR #60 em 14/12/2026

A base efetiva foi `ae0dfc0`. O código medido corresponde a `e4ed449`. Não havia revisão intermediária na branch. A comparação usa o mesmo Windows, volume local, Node 24.15.0, dependências do mesmo lockfile (YAML 2.9.1), arquivos rastreados e fixtures sintéticas. As cópias ficaram em diretórios temporários irmãos. Não houve tráfego de rede nos ensaios, uso da base do operador ou chamada a serviços de IA.

### Como interpretar e reproduzir

Copie o mesmo [script](../test/measure-agent-context.ts) para a base e execute na raiz de cada revisão. Inverta a ordem das duas revisões em rodadas sucessivas. As durações estão em ms. As tabelas mostram **mediana / intervalo interquartil**. O intervalo é a diferença dos valores de índices `floor(0,75n)` e `floor(0,25n)` na série ordenada, a partir de zero. O p95 usa a posição `ceil(0,95n)` a partir de um. Com 24 amostras é uma estimativa exploratória sensível a poucas observações. Carga concorrente, aquecimento do V8, cache do sistema e variação de I/O limitam a comparação.

- Execute `node test/measure-agent-context.ts --phases --samples=6` em quatro rodadas por revisão. Cada série persistente descarta um aquecimento. A medição de registro chama `loadRegistry` novamente, com o parser já importado. A da fase usa o registro do processo. O digest percorre **todas** as fases, concatenando cada saída seguida de NUL na ordem do plano. As 134 combinações de perfil e fase coincidiram byte a byte, com SHA-256 `a900b04827466492b3d507d0827c9e26463ace8d6bc830df3dba1ab746ad0a39`. A suíte também confere origem, linhas, ordem, marcadores e limites.
- Para CLI, cronometre `spawnSync(process.execPath, ['tools/agent-context.ts', agente, fase], {cwd, encoding: 'utf8', windowsHide: true})` até a saída do filho. Compare status e SHA-256 do stdout entre revisões. Foram 24 pares de PFrota, intercalando os outros seis pares a cada quatro rodadas e alternando quem inicia. Cada medição cria um processo novo. O sistema de arquivos pode estar aquecido.
- Execute `node test/measure-agent-context.ts --server --samples=2` em quatro rodadas por revisão. Cada série descarta um aquecimento. Cada fluxo usa um SQLite temporário novo, com ativação e criação do handler fora do relógio. O script chama `workflowServer` em memória com frames JSON-RPC. Mantém as seis operações de DIRECT e mede uma sétima chamada de retomada sem despacho. Sem `--server` continua disponível a comparação histórica via `lifecycleAction`.
- Execute `node test/measure-agent-context.ts --opinion` para comparar os campos efetivamente preservados na projeção técnica. Para o ciclo consultivo, use `node --test --test-name-pattern="MCP and real prepared helpers" test/workflow-lifecycle-consultation.test.ts`. Foram quatro execuções alternadas por revisão, medindo a duração do caso de teste. Ele recria o servidor, executa os helpers com provedor simulado, tenta uma decisão inválida, confirma G11, fecha com checkpoint e retoma em outro processo. O callback retorna um resultado sintético exatamente uma vez.

### Pre-fetch e inicialização

| Perfil e fase | Bytes | CLI antes | CLI depois | Mesmo processo antes | Mesmo processo depois |
| --- | ---: | ---: | ---: | ---: | ---: |
| agent-root PFinicio | 7.657 | 544,43 / 24,11 | 516,73 / 71,30 | 6,38 / 5,07 | 4,48 / 1,21 |
| agent-router PFcatalogo | 10.397 | 553,01 / 7,68 | 567,45 / 115,10 | 4,53 / 2,07 | 2,31 / 0,75 |
| prompt-engineer PFpublicar | 10.298 | 539,44 / 260,85 | 535,44 / 225,24 | 4,85 / 2,51 | 3,05 / 3,96 |
| notebooklm-consultant PFconsulta | 1.027 | 552,06 / 182,52 | 494,47 / 486,41 | 3,43 / 2,28 | 2,63 / 0,84 |
| code-reviewer PFcomum | 14.469 | 600,71 / 198,68 | 573,72 / 331,42 | 10,35 / 6,67 | 7,61 / 1,30 |
| docs-engineer PFarquivo | 2.270 | 606,37 / 126,80 | 533,52 / 95,89 | 3,77 / 2,42 | 3,74 / 1,75 |
| agent-root PFrota | 13.214 | 579,97 / 178,39 | 568,69 / 280,23 | 8,92 / 5,97 | 5,45 / 2,07 |

| Operação | n por revisão | Antes | Depois | p95 antes → depois |
| --- | ---: | ---: | ---: | ---: |
| CLI, conjunto com a frequência acima | 60 | 558,53 / 156,99 | 543,91 / 146,12 | 1.040,53 → 962,88 |
| CLI PFrota | 24 | 579,97 / 178,39 | 568,69 / 280,23 | 1.060,22 → 1.023,00 |
| PFrota no processo | 24 | 8,92 / 5,97 | 5,45 / 2,07 | 14,53 → 9,13 |
| Registro validado | 24 | 138,02 / 41,64 | 93,38 / 18,75 | 217,18 → 157,36 |
| Um fingerprint completo | 24 | 61,55 / 8,72 | 61,45 / 26,51 | 85,15 → 142,95 |

A meta de 30% na CLI ficou distante. A mediana do conjunto caiu 2,6%, dentro da dispersão. PFcatalogo subiu 14,44 ms em seis processos. Há ganho observável no registro e na fase persistente, mas estes tempos não demonstram aceleração relevante no IntelliJ. Os 1.765,93 ms históricos de PFrota foram obtidos sob outra carga e não servem como controle desta rodada.

Em dez lançamentos por caso no destino, Node vazio levou 91,58 / 15,03, um processo importando `src/shared/validation.ts` levou 137,86 / 14,58 e outro importando exclusivamente `yaml` via ESM levou 173,70 / 12,27. Os custos se sobrepõem. A troca experimental do import normal por `createRequire` para o mesmo parser não melhorou a CLI (483,19 / 62,46 contra 505,28 / 159,96). Foi descartada. Um processo novo precisa inicializar o grafo TypeScript e o parser e validar o registro. Adiar a importação até a primeira fase ainda faria esse trabalho na mesma chamada.

Um ensaio separado em cópias temporárias cronometrou as funções do registro com nove recargas por versão após a inicialização. As séries abaixo são inclusivas e têm sobreposição. O agrupamento de bundles inclui as fontes e respectivas verificações, descontado o parse de prefetch.

| Trecho | Antes | Depois |
| --- | ---: | ---: |
| Parse do catálogo | 19,25 / 11,66 | 17,03 / 4,39 |
| Parse do prefetch | 29,11 / 25,06 | 30,76 / 17,88 |
| Bundles, fontes e seções | 69,23 / 42,61 | 21,01 / 3,43 |
| Dez perfis com leitura e frontmatter | 26,81 / 11,85 | 28,38 / 1,35 |
| Validação de caminhos, somada por carga | 101,85 / 46,12 | 33,25 / 7,61 |
| Etapas e vínculos de contrato | 0,13 / 0,08 | 0,06 / 0,03 |
| Rotas e modalidades | 0,24 / 0,32 | 0,26 / 0,38 |

As chamadas explícitas por carga passaram de 296 para 150 em `lstatSync` e de 70 para zero em `statSync`. Há 12 verificações por descritor e continuam 12 leituras de conteúdo. As 70 resoluções canônicas incluem agora a reconferência posterior das 12 leituras. O caminho nativo reduziu o custo de resolução no Windows. O carregador continua validando todos os perfis e referências estruturais. Só lê os conteúdos da fase solicitada durante a extração.

### Fluxo, contexto e SQLite

| Operação via handler | n por revisão | Antes | Depois |
| --- | ---: | ---: | ---: |
| Reserva inicial | 16 | 154,99 / 22,29 | 148,74 / 16,04 |
| Leitura da triagem | 16 | 71,93 / 22,27 | 75,60 / 7,84 |
| Submissão | 16 | 148,84 / 23,91 | 154,37 / 15,27 |
| Registro do recibo | 16 | 162,64 / 19,49 | 152,45 / 7,63 |
| Reserva da autoria | 16 | 156,31 / 50,42 | 148,41 / 7,67 |
| Leitura da autoria | 16 | 75,67 / 14,23 | 74,24 / 6,58 |
| Retomada comum | 16 | 147,26 / 26,30 | 74,89 / 3,71 |
| DIRECT, seis chamadas, entrada curta | 8 | 759,40 / 61,79 | 765,04 / 32,58 |
| DIRECT, seis chamadas, candidatos extras | 8 | 803,07 / 105,47 | 749,56 / 32,77 |
| DIRECT, seis chamadas, duas entradas | 16 | 779,83 / 62,13 | 755,65 / 34,97 |
| DIRECT com retomada, sete chamadas | 16 | 940,39 / 118,82 | 830,62 / 37,81 |
| Teste de ciclo consultivo simulado | 4 | 8.279,46 / 2.675,84 | 6.778,56 / 1.745,65 |

O router manteve 635 e 8.881 bytes. A autoria manteve 1.045 bytes, a referência, o pedido, os fatos e os limites nas duas entradas. O caso separado de parecer passou de 3/9 campos e 92 bytes para 9/9 e 317 bytes. Voltaram conclusão, premissas, decisões, diagramas, requisitos e rastreabilidade de aceite. O diff alheio de 4.096 caracteres e o journal ficaram fora. A suíte testa ainda o parecer completo na reserva e o digest da projeção antiga após upgrade.

Em outro ensaio, contadores temporários em `readFileSync`, `DatabaseSync.prepare`, `exec` e `close` acompanharam uma operação por vez, em quatro fluxos por versão após aquecimento. Cada fingerprint leu os 57 arquivos. O total de leituras abaixo inclui também marker e manifesto quando aplicável. As consultas são SELECTs preparados, incluindo a identidade. As conexões contam fechamentos efetivos no caminho válido. A ativação do banco e a negociação inicial ficam fora dos frames.

| Operação | Hashes | Conexões | Leituras | SELECTs |
| --- | ---: | ---: | ---: | ---: |
| start | 2 → 2 | 1 → 1 | 115 → 115 | 23 → 22 |
| leitura da triagem | 1 → 1 | 1 → 1 | 58 → 58 | 6 → 5 |
| submit | 2 → 2 | 1 → 1 | 115 → 115 | 14 → 13 |
| record por referência | 2 → 2 | 2 → 1 | 116 → 115 | 50 → 29 |
| next | 2 → 2 | 1 → 1 | 115 → 115 | 36 → 29 |
| leitura da autoria | 1 → 1 | 1 → 1 | 58 → 58 | 8 → 7 |
| resume na versão corrente | 2 → 1 | 2 → 1 | 116 → 58 | 16 → 13 |
| resume com oferta de upgrade | 2 → 2 | 2 → 1 | 117 → 116 | 16 → 13 |
| reconcile | 2 → 2 | 1 → 1 | 115 → 115 | 21 → 20 |
| upgrade | 2 → 2 | 1 → 1 | 116 → 116 | 30 → 23 |
| helper independente de vínculo | 1 → 1 | 1 → 1 | 58 → 58 | 4 → 3 |

Uma abertura com verificação e fechamento custou 11,00 / 0,27 e 11,30 / 6,11, incluindo 1,05 / 0,38 e 0,87 / 0,27 de fechamento. A identidade passou de dois SELECTs por abertura para um que exige exatamente uma linha com o ID do marker. A transação de retomada caiu de 90,04 / 76,33 para 1,03 / 0,82. A transação de registro variou de 98,90 / 50,37 para 147,92 / 102,73. O ensaio instrumentado curto teve carga concorrente variável. Não se conclui melhora geral das transações nem da consulta remota.

As chamadas têm efeitos distintos. Reserva, leitura, submissão, aceitação pela raiz e nova reserva continuam separadas. Somente a retomada sem escrita na mesma versão usa a verificação já feita pelo servidor no frame. Nas mutações, a entrada verifica reload e a segunda leitura ocorre após a aquisição do lock. Helpers de execução independentes mantêm suas verificações próprias. O tempo unitário do fingerprint segue relevante. Não usamos cache por tempo ou metadados, nem alteramos WAL, sincronização FULL, locks ou o schema.

### Compatibilidade verificada

Recalculamos os digests diretamente dos arquivos versionados. Para cada origem, o código histórico criou dois fluxos sintéticos, um com reserva aberta e um com resultado salvo. Após a migração local da fixture quando necessária, a retomada e o upgrade explícito conservaram revisão e contexto inspecionável. A primeira reserva passou a UNCERTAIN sem despacho e o resultado salvo permaneceu RESULT_READY até a aceitação pela referência original.

| Revisão | Início do digest | Compatibilidade |
| --- | --- | --- |
| `99b8639` | `fd9ffc3a23` | Composição legada |
| `9ea5711` | `65d618ea24` | Composição legada |
| `c0b6ef7` | `20108d82f1` | Composição legada |
| `ea65e30` | `e4496607ab` | Composição legada |
| `95c31ec` | `256280dee4` | Composição legada |
| `ae0dfc0` | `c430b48793` | Composição fixada e projeção de autoria anterior |
| `b632685` | `3bbad617c6` | Parecer LT ampliado e projeção consultiva anterior |

A [lista de upgrades](../tools/workflow-upgrades.json) exige hashes integrais. O destino é `e91daa2648e55d9653b89731a10d34210a47dbf223d9200cb5d9dfd03efa5f5a`. Os cinco primeiros vínculos continuam condicionados à reconstrução inequívoca das etapas no upgrade.

Na correção P1-02B, reservas novas de autoria e validação recebem os campos analíticos disponíveis de `CONSULT` e `RECOVER_CONSULTATION`, incluindo o fluxo, o diagrama e as referências. A resposta bruta fica fora dessa projeção. Para `ae0dfc0` e `b632685`, a leitura reproduz a seleção de campos da reserva e confere o digest original, inclusive após upgrades consecutivos. Em bases sintéticas das duas versões, a reserva de autoria Markdown passou a `UNCERTAIN` e o rascunho Jira salvo pôde ser registrado com o mesmo `result_ref`. Não houve migração da base do operador. Estes testes não homologam o host corporativo, não exercitam serviços externos e não medem tokens ou créditos.
