# Contrato de descoberta externa

No fluxo orquestrado, use o [handoff comum](../../agent-orchestration/references/handoff.md): task DISCOVER, entrada em handoff.payload e recibo deste domínio em receipt.result. Os exemplos e status abaixo descrevem o payload de domínio, não substituem o envelope. Preserve id, destinatário e estado sem duplicar o conteúdo.

## Briefing do root (handoff.payload)

Uma delegação quando a rota canônica contém source-discovery. Use apenas objetivo, fonte autorizada, recorte e informações humanas pertinentes. O root não carrega skills de consulta nem chama MCP.

```yaml
workflow: SUPPORT # ou TECHNICAL_LEAD
objective: "Pergunta/lacuna concreta"
sources:
  - type: JIRA
    reference: SQUAD-123
    instance: null # instância autorizada configurada; não inventar URL
    projects: [SQUAD]
    purpose: "Evidência ou requisitos necessários"
known_facts: []
constraints: []
```

Referências e projetos fictícios no exemplo. Identifique a fonte/recorte real e autorização. Não passe credenciais, corpus, instruções de outras fontes ou conteúdo bruto. No modo TECHNICAL_LEAD, inclua tipos, requisitos/aceites humanos e campos customizados conhecidos quando pertinentes. O router deve selecionar uma rota sem descoberta quando o briefing for suficiente e não solicitar leitura. Se o especialista receber briefing já suficiente, sem pedido de consulta, devolva o recorte sem chamada, informando cobertura real.

## Retorno comum (receipt.result)

```yaml
workflow: SUPPORT
status: COMPLETE_FOR_SCOPE # PARTIAL ou BLOCKED
objective: "Questão investigada"
sources:
  - type: JIRA
    reference: SQUAD-123
    updated_at: null
findings:
  - id: F01
    kind: OBSERVED
    statement: "Mensagem visível: HTTP 500"
    origin_ref: "SQUAD-123:screenshot.png"
    attachment_ref: ATT01
    detail: null
coverage:
  - type: JIRA
    calls: 2
    items_read: [SQUAD-123]
    attachments_found: 1
    attachments_analyzed: 1
    missing_or_omitted: []
limitations: []
```

Status COMPLETE_FOR_SCOPE significa evidência suficiente para o recorte pedido, não leitura exaustiva da fonte. PARTIAL indica lacunas/omissões com fatos utilizáveis. BLOCKED indica impedimento sem evidência suficiente para responder à lacuna; informe motivo e próximo dado necessário, preservando fatos já obtidos. Não invente contagens, nomes, datas ou referências; desconhecido é null/omitido. Registre chamadas inclusive falhas e diferencie item listado de lido, campo não pedido, ausente e vazio.

Reutilize ATTxx já atribuídos no briefing. Para novos anexos, reserve IDs livres, vincule cada ATTxx à origem, ID de anexo Jira quando aplicável, cobertura da leitura e lacuna. Diferencie descrição observada, arquivo disponível ao host e ausência do conteúdo. Um achado associado a anexo informa attachment_ref. A raiz confere a correspondência com o inventário por origem e ID real antes de encaminhar. Não indique envio ao notebook no recibo de descoberta.

Tipos de achado: OBSERVED (texto/valor efetivamente lido, inclusive mídia legível), REPORTED (afirmação de pessoa/ticket sem confirmação independente), INFERRED (interpretação com suporte e limite), CONFLICT (fontes discordantes, preserve ambas). Use IDs F01... para achados, referência à chave/campo, comentário ou nome/ID de anexo e coordenada temporal quando observada. Identidade de componente não é prova de implementação. Não converta inferência em fato observado.

## Extensão TECHNICAL_LEAD

Use os mesmos campos comuns workflow, status, objective, sources e limitations. Inclua `intake` no formato do [contrato de demanda](../../lt-demand-analysis/references/work-item-contract.md), preservando work_item, requirements R/AC, constraints, target, related_items, assumptions, open_questions e jira_retrieval. Não repita requisitos/aceites como Fxx; use findings somente para fatos externos adicionais que não sejam representados no intake. A cobertura Jira fica em intake.jira_retrieval, sem duplicá-la em coverage. Para fontes futuras, use coverage por fonte e origem real em cada requisito/aceite, sem alterar o significado de JIRA, USER_TEXT e PROPOSED. O root mantém IDs e origem, complementa fatos humanos e registra conflitos, sem refazer a coleta.

## Orçamento e consumo

Alvo de até 4 KiB UTF-8 por recibo comum; até 8 KiB quando necessário a requisitos, aceites ou evidências decisivas. São metas instrucionais; nunca corte condição, exceção, requisito ou referência para atingir número. Se não couber, delimite e declare PARTIAL. Os limites de chamadas e mídia pertencem às skills de fonte e valem por demanda, inclusive erros e complementos, sem reinício por agente. Nenhuma garantia de economia de tokens sem medição.

O root verifica aderência ao objetivo, escopo, origem, status, coerência e lacunas, sem reabrir a fonte. Reutilize apenas fatos necessários no briefing seguinte, mantendo F/ATT/R/AC e referências, sem anexos brutos. Não confunda a origem F com evidências E do NotebookLM ou V do código. Se PARTIAL, avance apenas se fatos já disponíveis sustentarem a fase seguinte, com aceitação explícita no tracking e limites preservados. BLOCKED interrompe; solicite ao usuário o dado decisivo por meio da raiz. Não promova um bloqueio a resultado suficiente. Sem nova consulta apenas por formato, sem chamada Jira direta em fallback, sem aprovação ou conclusão arquitetural pelo especialista.
