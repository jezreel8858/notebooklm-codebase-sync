# Benchmark de paridade consultiva

O comparador é offline; não envia nenhuma consulta nem dados ao Google. O ensaio real é responsabilidade do operador autorizado. Não confunda este protocolo com resultados de avaliação. MCP e CLI compartilham o cliente upstream e são comparados para isolar diferença do helper, não como modelos necessariamente distintos.

## Preparação

1. Use os [12 casos com gabarito](../notebook-cases.json) e manifestos da [fixture canônica](../README.md). Para o notebook real, adicione casos de integração, fluxo com Mermaid, incidente/contradições, pergunta longa, abstenção e limite de evidência. Pré-declare o corpus, o gabarito verificado no código e pelo menos três repetições independentes por caso antes de consultar. Não publique código ou dados novos sem autorização.
2. Congele conta/plano, notebook e revisão, inventário de fontes selecionadas (IDs, conteúdo/revisões), configuração de chat, texto exato da pergunta e prazo. Registre versões dos clientes e o momento do ensaio separadamente. Não use conversas anteriores. Mantenha os mesmos controles em todos os caminhos, exceto o provedor. Se não puder comprovar paridade das condições, não compare aquela rodada como pareada.
3. Execute em ordem alternada: web-manual (interface original), mcp (helper existente), cli (nlm notebook query com opções de conversa nova verificadas na versão instalada), browser (helper com CONSULT_PROVIDER=browser). Consulte `npm run nlm -- notebook query --help` para verificar opções antes de iniciar; não adivinhe parâmetros. Cada tentativa é um pedido independente; nunca reutilize ID reservado, repita falha dentro da tentativa, apague histórico ou fontes, nem altere configuração para compensar diferenças. Registre também timeout, bloqueio e parcial.
4. Guarde respostas originais integrais, evidências, latência de ponta a ponta e logs sanitizados em diretório ignorado, por exemplo .pipeline-runtime/parity. Identifique condições com SHA-256 dos bytes de um manifesto local canônico por caso, incluindo hash do prompt, snapshot/inventário, notebook e configurações reais; calcule o hash de cada resposta original. Não inclua cookies, credenciais, e-mail ou dados corporativos desnecessários no relatório.
5. Faça revisão cega da resposta em relação ao gabarito/código: 0 = inadequado, 1 = parcialmente adequado, 2 = atende. Registre notas de sustentação à parte. Use o avaliador existente para coordenadas de citações e evidências quando aplicável; não invente coordenadas. Integridade `pass` exige que a resposta coletada preserve as unidades materiais (texto, código/diagramas e evidências disponíveis) da saída observada; `fail` quando houver corte, perda material ou resposta intermediária; `null` quando não verificável. Verifique as limitações declaradas pelo navegador. A nota de qualidade inclui correção (30%), cobertura (25%), rastreabilidade (20%), relações (15%) e profundidade adequada ao caso (10%); abstenção correta conta a favor, verbosidade não.

## Entrada do comparador

Arquivo JSON em diretório local ignorado, exemplo de uma tentativa (valores e hashes ilustrativos, não resultado real):

```json
{
    "schema_version": 1,
    "repetitions": 3,
    "cases": [
        {
            "case_id": "relacao",
            "conditions_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        }
    ],
    "observations": [
        {
            "provider": "browser",
            "case_id": "relacao",
            "repetition": 1,
            "conditions_sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "status": "PARCIAL",
            "latency_ms": 20000,
            "answer_sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            "integrity": null,
            "review": {
                "correctness": null,
                "coverage": null,
                "traceability": null,
                "relationships": null,
                "depth": null
            }
        }
    ]
}
```

Provedores: web-manual, mcp, cli, browser. Preencha todas as combinações caso × repetição × provedor. Para BLOQUEADO/PENDENTE, use answer_sha256, integrity e todas as notas como null; a tentativa vale zero. Para resposta OK/PARCIAL, hash obrigatório e revisão pendente permanece null. Use o mesmo hash de condições da matriz somente quando a equivalência foi conferida; o comparador valida igualdade, não inspeciona o Google.

```sh
node tools/compare-notebook-providers.ts .pipeline-runtime/parity/ensaio.json
```

A saída identifica ausências, revisões pendentes, tentativas utilizáveis/parciais, falhas de integridade, latência média/p95 e nota ponderada. Não emite nota comparativa enquanto houver lacunas na matriz/revisão; falhas observadas contam como zero, evitando viés de sobrevivência. O critério proposto exige browser a até cinco pontos da web manual, pelo menos cinco pontos acima do MCP, não menos respostas utilizáveis que o MCP e nenhuma falha de integridade. Isso é apenas uma sinalização para revisão: a decisão de promoção exige ainda homologação real da UI, citações, segurança e análise da latência. Um ensaio incompleto retorna código 1. Os limiares não são resultados ou garantias.

## Casos cujo entregável principal é Mermaid

Declare `diagram_required: true` no caso antes do ensaio. Em cada resposta utilizável registre `diagram_integrity: pass|fail|null` e `review.diagram: 0|1|2|null`. `pass` exige validar sintaxe em um renderizador Mermaid autorizado, preservar integralmente o código e conferir todos os elos materiais no gabarito; `fail` para Mermaid ausente, quebrado, cortado ou com perda material. A revisão é humana/externa ao comparador, que não executa conteúdo das respostas. Para esses casos a nota pondera correção 30%, cobertura do fluxo/relações 25%, Mermaid 25%, rastreabilidade 15%, profundidade 5%; mantenha as demais notas do schema. Ausência de avaliação impede comparação. Qualquer tentativa browser com Mermaid requerido não comprovado ou falho impede promoção, independentemente da média. Casos sem Mermaid mantêm os pesos anteriores. O benchmark não usa a precisão informada de um caso individual como resultado global.

A interface documenta histórico persistente, não um botão universal de nova conversa. O modo `continue` é útil para smoke local, mas não comprova paridade com MCP/CLI em conversa nova; registre a diferença como condição não equivalente e não use esse resultado para o gate de promoção.
