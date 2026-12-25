# Avaliação de respostas no NotebookLM

Para relações entre projetos, consulte a [avaliação de integrações HTTP e RabbitMQ](integrations/README.md), que separa testes da pipeline de respostas reais do Gemini.

Os [12 casos](notebook-cases.json) usam uma fixture JavaScript com símbolos homônimos, uma chamada dinâmica e um arquivo excluído da seleção. Prepare um repositório de teste com o conteúdo de `fixtures/revision-a/`. Mantenha os bytes da fixture e use `git config core.autocrlf false` antes de adicionar os arquivos. Faça um commit A, sobreponha `fixtures/revision-b/` e faça um commit B. Copie também o arquivo oculto `.repomixignore` da revisão A. Mantenha perguntas, gabarito e respostas fora da árvore do repositório de teste.

Use um perfil Repomix com `include: ["**/*.js"]`, respeite `.repomixignore` e habilite CodeGraph. Cada revisão reúne código, grafo e índice em um Markdown enquanto couber. Se houver divisão por limite, use todas as partes da revisão na comparação. Guarde o `manifest.json` local de cada geração para associar IDs de evidência aos documentos e conferir os hashes contra os bytes da fixture.

## Comparação

1. Separe os notebooks por formato e revisão. Use a mesma conta, os mesmos commits, ferramentas e seleção de arquivos nos dois formatos. Confirme a seleção de código antes do ensaio.
2. Gere as fontes nos formatos anterior e novo, com as mesmas perguntas e condições de consulta. Execute cada pergunta em uma conversa nova e guarde a resposta original com as citações exibidas.
3. Transcreva as coordenadas e os identificadores que a resposta fornecer. Deixe campos ausentes sem preencher. Registre as métricas por versão, incluindo cobertura de citação e campos ausentes.
4. Compare verificações mecânicas e revisão humana separadamente. Revise se a resposta é sustentada, se atende ao pedido e se reconhece cobertura insuficiente quando necessário.

## Comparação de contexto

O [protocolo A/B/C/E](context/README.md) compara a seleção de todas as fontes, a seleção manual e a descoberta inteligente com `hybrid` e `compact` nos dois notebooks. O comparador roda offline.

## Avaliador local

```sh
node tools/score-notebook-answers.js respostas.jsonl caminho/manifesto-a.json caminho/manifesto-b.json
```

O arquivo de entrada aceita uma lista JSON, um objeto JSON com a lista `answers` ou um objeto por linha em JSONL. Use os valores reais da resposta em cada citação. Para `excerpt`, transcreva as linhas físicas sem o prefixo de numeração e mantenha espaços e LF entre linhas. A revisão do commit pode ser omitida para um snapshot local.

```json
{
  "id": "localizacao",
  "answer": "A definição começa na linha 3 de orders.js.",
  "citations": [{
    "repo_identity": "<identidade do manifesto>",
    "revision": "a",
    "commit": "<SHA completo informado>",
    "snapshot_id": "<snapshot informado>",
    "path": "orders.js",
    "first": 3,
    "last": 3,
    "excerpt": "export function checkout(order, handlers) {",
    "evidence_id": "<identificador informado>"
  }],
  "review": {
    "semantic_support": null,
    "completeness": null,
    "appropriate_abstention": null
  }
}
```

O relatório conta repositório, revisão, arquivo, linhas válidas, transcrição literal, referência existente e coordenadas esperadas cobertas. Use `citations: []` para abstenções sem trechos de código. A revisão humana registra `pass` ou `fail` para cada dimensão avaliada e deixa `null` enquanto pendente. Um trecho existente confirma a citação. A sustentação da resposta depende da revisão humana.

## Avaliação dos agentes

Além da conferência mecânica das citações, use a [avaliação comparativa de comportamento](agent-routing/README.md#avaliação-comparativa-de-comportamento) para observar acionamento, sequência, chamadas, qualidade e custo em duas revisões. O comparador é offline e não substitui o avaliador de coordenadas nem faz chamadas a modelos.

## Paridade de provedores

Use o [benchmark de paridade entre web manual, CLI e Playwright](notebook-web-parity/README.md) para comparar a mesma consulta sob condições equivalentes, sem substituir a conferência mecânica de coordenadas.
