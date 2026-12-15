# Comparação pareada A–E

Use somente dados e notebooks autorizados. Separe o diretório local da avaliação dos clones exportados. Nunca publique gabaritos, avaliações ou relatórios. Este ensaio depende de execução supervisionada pelo operador. O comparador apenas lê arquivos locais.

A [suíte complementar D/E/F/G](../providers/README.md) compara os braços inteligentes com a consulta local em consolidated e hybrid. As células A–E e seus controles permanecem inalterados.

## Preparar

1. Fixe revisões, ambiente, configurações, versão do gerador, ferramentas, modelo e perguntas antes da execução. Congele também o conjunto de casos, o número de repetições e os critérios humanos. Use [as fixtures e perguntas originais](../README.md) e [as referências de integração](../integrations/README.md).
2. [Publique](../../docs/intelligent-context.md) baseline e experimental em consolidated. Confirme as duas publicações, inclusive as relações de interesse. Use inventários inteiros sem fontes alheias. Guarde uma cópia de cada manifest.json em diretórios separados por cenário e projeto antes de substituir gerações. Registre o catálogo, a escolha e os recibos. Não altere o estado da pipeline.
3. Use uma investigação nova com histórico fresh para cada célula. Mantenha os mesmos bytes da pergunta final, perfil de modelo e condições externas. O operador decide a seleção de fontes e avalia cada resposta conforme G11. Registre falhas e abstenções. Não reenvie consultas incertas.
4. Execute A–D antes de trocar o empacotamento. Publique o experimental em hybrid e execute E. Para o controle D/E, selecione todas as partes das categorias dos mesmos projetos em ambos. Para testar só contexto estrutural, faça uma análise exploratória separada e registre a diferença de cobertura.

| Célula | Notebook | Seleção | Empacotamento | Contraste com a anterior |
|---|---|---|---|---|
| A | padrão | all | consolidated | referência |
| B | padrão | manual | consolidated | redução de fontes |
| C | experimental | manual equivalente a B | consolidated | efeito do notebook físico |
| D | experimental | intelligent | consolidated | efeito da descoberta |
| E | experimental | intelligent | hybrid | efeito do empacotamento |

No cenário C, indique explicitamente o notebook experimental no modo baseline. Em D e E registre divergências entre a recomendação e a decisão humana. Não atribua ganhos ao algoritmo quando uma intervenção alterou a escolha.

## Matriz mínima

| Cenário | Pergunta ou origem | Revisão |
|---|---|---|
| Bug isolado | caso localizacao e falha em uma única camada | arquivo, linhas e escopo |
| Frontend e backend | OrdersClient.list e OrdersController | preservar ambas as pontas |
| Regra de negócio | condicao e mudanca | critério correto na revisão pedida |
| HTTP | rota e método do exemplo Angular/Spring | caminho, verbo e restrições |
| SOAP | casos SOAP de integrações | contrato e implementação distinguíveis |
| AMQP | orders e order.created | binding e fila compatíveis |
| Impacto | relacao e alteração no provedor | produtores e consumidores afetados |
| Homônimos | homonimos | declarar o símbolo correto |
| Ambiguidade | dois aliases HTTP válidos | explicitar candidatos |
| Dependência indisponível | omitir o mesmo provedor em todos os braços | declarar limite da cobertura |
| Ausência de evidência | sem-evidencia e excluido | abstenção fundamentada |

## Medição e entrada

Para as fixtures execute o [avaliador de citações](../README.md#avaliador-local) por cenário. Para cada caso, copie o array checks de results para o campo opcional citation_checks da observação. O comparador confere o total e a contagem de citações com todos os campos verdadeiros. Em integrações confira as coordenadas nos arquivos congelados e registre a origem da aferição. A razão de citações verificadas sobre as apresentadas fica nula sem citações. Conte as consultas enviadas pelos recibos e use as [métricas locais](../../docs/workflow-storage.md#acompanhamento-e-manutenção) para separar latência, preflight e descoberta. Confira expansão e seleção no recibo. Não use uma tentativa bloqueada como prova de envio.

Monte ensaio.json com `{"cases":[{"id":"localizacao-1","runs":{"A":...,"B":...,"C":...,"D":...,"E":...}}]}`. Repita cada caso com um id único. Exemplo de estrutura de uma observação, com valores ilustrativos a substituir pelos medidos

```json
{
  "notebook_id": "<uuid>",
  "strategy": "manual",
  "history": "fresh",
  "question_sha256": "<sha256 da pergunta>",
  "conditions_sha256": "<sha256 das condições comuns>",
  "model": "<modelo e configuração>",
  "latency_ms": 1200,
  "remote_queries": 1,
  "failures": 0,
  "expansions": 0,
  "available": 2,
  "selected": 1,
  "citations": 1,
  "verified_citations": 1,
  "manifests": [
    {"file":"B/app/manifest.json","selected":["<artifactKey>"]},
    {"file":"B/lib/manifest.json","selected":[]}
  ],
  "review": {
    "correctness": null,
    "dependencies": null,
    "unsupported_claims": null,
    "abstention": null,
    "implementation": null
  }
}
```

Use SHA-256 hexadecimal minúsculo. Calcule conditions_sha256 sobre a mesma descrição canônica de condições em todas as execuções, excluindo apenas as variáveis experimentais. Liste também os projetos ausentes da escolha, com selected vazio. Os caminhos são relativos ao ensaio. Os IDs locais de artefato correspondem à geração de cada cenário.

```sh
node tools/compare-notebook-context.ts caminho/ensaio.json
```

O comparador exige a matriz completa, identidade física correta, contagens coerentes e grupos completos. Confere snapshots, commits, perfis, inventário, hashes de arquivos incluídos e cobertura sem exigir IDs de publicação iguais. Divergências de controle geram differences e saída não zero. Corrija a origem ou descarte o par. Deltas são o segundo braço menos o primeiro. Valores negativos de duração e de fontes significam redução. A latência inclui ruído de rede e do serviço.

Separadamente, avalie às cegas cada dimensão com pass, fail ou null enquanto pendente. Registre conclusão correta, cobertura das dependências, ausência de afirmações sem apoio (pass em unsupported_claims), abstenção quando cabível e utilidade para implementar. Compare casos pareados e dispersão entre repetições. Os hashes e as medições informados pelo operador dependem dos recibos preservados. O comparador não atesta a sessão remota nem julga o mérito da resposta.
