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
