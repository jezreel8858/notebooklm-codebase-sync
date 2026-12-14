# Contrato de descoberta externa

No fluxo orquestrado, use o [handoff comum](../../agent-orchestration/references/handoff.md): task DISCOVER, entrada em handoff.payload e recibo deste domínio em receipt.result. Os dois primeiros fragmentos descrevem o domínio. Para responder siga o [exemplo completo](#exemplo-completo-de-discover-em-liderança-técnica). Preserve id, destinatário e estado sem duplicar o conteúdo.

## Briefing do root (handoff.payload)

No fluxo durável, o serviço monta este briefing a partir da triagem. Para reservar a etapa, siga [PFduravel](../../../../docs/workflow-lifecycle.md#execução-pela-raiz) e envie em `next` apenas insumos novos.

Uma delegação quando a rota canônica contém source-discovery. Use apenas objetivo, fonte autorizada, recorte e informações humanas pertinentes. O root não carrega skills de consulta nem chama o Jira.

```yaml
workflow: SUPPORT # ou TECHNICAL_LEAD
issue_key: SQUAD-123
attachment_inventory: true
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
attachments:
  discovered: 1
  analyzed: 1
  omitted: 0
  items:
    - id: ATT01
      issue: SQUAD-123
      attachment_id: "42"
      status: ANALYZED
      materiality: REQUIRED
      image: {download: DOWNLOADED, visual: VERIFIED}
      observation: "HTTP 500 na captura"
coverage:
  - type: JIRA
    calls: 2
    items_read: [SQUAD-123]
    missing_or_omitted: []
limitations: []
```

Status COMPLETE_FOR_SCOPE significa evidência suficiente para o recorte pedido, não leitura exaustiva da fonte. PARTIAL indica lacunas/omissões com fatos utilizáveis. BLOCKED indica impedimento sem evidência suficiente para responder à lacuna; informe motivo e próximo dado necessário, preservando fatos já obtidos. Não invente contagens, nomes, datas ou referências; desconhecido é null/omitido. Registre chamadas inclusive falhas e diferencie item listado de lido, campo não pedido, ausente e vazio.

Em ambos os workflows, informe issue_key principal e attachment_inventory true no pedido e attachments no retorno. Em LT, a chave principal é a de intake.work_item. Para inventário vazio confirmado use discovered, analyzed e omitted iguais a zero e items vazio. Se o total for desconhecido use discovered null, registre a limitação e retorne PARTIAL. Cada item conhecido possui identidade única por issue e attachment_id textual. ANALYZED exige observation sanitizada. OMITTED exige reason. Classifique como REQUIRED quando a resposta depender dele ou a leitura tiver sido expressamente pedida. Uma omissão REQUIRED exige PARTIAL e suspende o avanço até resolver a lacuna. Uma omissão OPTIONAL permite seguir com o recorte sustentado. Associe achados de mídia somente a itens analisados.

### Conferência de achados e anexos

Para imagens, inclua `image` em cada item. Em `download` use DOWNLOADED ou FAILED quando a transferência individual for comprovada, NOT_REQUESTED se não houve tentativa, UNKNOWN quando o resumo não permitir atribuição. Em `visual` use VERIFIED somente para conteúdo efetivamente interpretado (ANALYZED com observation). Para OMITTED informe TRUNCATED apenas se o corte foi observado, UNREADABLE para imagem presente mas ilegível, UNAVAILABLE se faltou acesso visual, inclusive com FAILED ou NOT_REQUESTED. Registre em reason o limite observado, sem atribuir causa à IDE por inferência. Recibos anteriores sem `image` conservam a cobertura registrada.

Com uma imagem obrigatória baixada sem acesso visual, use `status: OMITTED`, `image: {download: DOWNLOADED, visual: UNAVAILABLE}` e `reason`. Conte uma omissão e zero análises para esse item. Preserve REQUIRED e devolva partial com PARTIAL. Não crie estados compostos como DOWNLOADED_NOT_VERIFIED.

Reutilize ATTxx já atribuídos no briefing. Para novos anexos, reserve IDs livres e registre origem, ID do Jira, cobertura e lacuna. Antes de devolver o recibo, confira cada `findings[].attachment_ref`. Use ATTxx somente para achado sustentado pelo conteúdo de um item ANALYZED da mesma issue. Se a descrição relata o exemplo e menciona uma ilustração, use `kind: REPORTED`, `origin_ref: "<chave>:description"` e `attachment_ref: null`. Mantenha a imagem omitida apenas no inventário e nas limitações. A raiz confere origem e ID real antes de encaminhar. Não indique envio ao notebook no recibo de descoberta.

Os únicos valores de `findings[].kind` são OBSERVED para texto ou valor efetivamente lido, inclusive mídia legível, REPORTED para relato sem confirmação independente, INFERRED para interpretação com suporte e limite e CONFLICT para afirmações incompatíveis. Preserve ambas as afirmações. Em LT, registre requisitos em `intake.requirements` e metadados em `intake.work_item` ou `intake.related_items`. Não use REQUIREMENT_CANDIDATE ou CONTEXT como tipos de achado. Se o texto repetir a mesma condição, registre uma vez. Use IDs F01... para achados, referência à chave/campo, comentário ou nome/ID de anexo e coordenada temporal quando observada. Identidade de componente não é prova de implementação. Não converta inferência em fato observado.

## Extensão TECHNICAL_LEAD

Use os mesmos campos comuns workflow, status, objective, sources e limitations. Inclua `intake` no formato do [contrato de demanda](../../lt-demand-analysis/references/work-item-contract.md), preservando work_item, requirements R/AC, constraints, target, related_items, assumptions, open_questions e jira_retrieval. Não repita requisitos/aceites como Fxx; use findings somente para fatos externos adicionais que não sejam representados no intake. A cobertura Jira fica em intake.jira_retrieval, sem duplicá-la em coverage. Para fontes futuras, use coverage por fonte e origem real em cada requisito/aceite, sem alterar o significado de JIRA, USER_TEXT e PROPOSED. O root mantém IDs e origem, complementa fatos humanos e registra conflitos, sem refazer a coleta.

## Exemplo completo de DISCOVER em liderança técnica

```yaml
handoff:
  id: T01-02-01
  from: agent-root
  to: source-discovery
  task: DISCOVER
  payload:
    workflow: TECHNICAL_LEAD
    issue_key: SQUAD-125
    attachment_inventory: true
    objective: "Investigar o desconto zerado"
    sources:
      - type: JIRA
        reference: SQUAD-125
        projects: [SQUAD]
        purpose: "Sintoma, resultado esperado e critérios conhecidos"
    known_facts: []
    constraints: []
```

```yaml
receipt:
  id: T01-02-01
  agent: source-discovery
  return_to: agent-root
  task: DISCOVER
  outcome: partial
  result:
    workflow: TECHNICAL_LEAD
    status: PARTIAL
    objective: "Investigar o desconto zerado"
    sources:
      - type: JIRA
        reference: SQUAD-125
        updated_at: null
    findings:
      - id: F01
        kind: REPORTED
        statement: "Com a regra ativa, a descrição relata desconto zero e cita um percentual esperado como exemplo."
        origin_ref: "SQUAD-125:description"
        attachment_ref: null
    attachments:
      discovered: 1
      analyzed: 0
      omitted: 1
      items:
        - id: ATT01
          issue: SQUAD-125
          attachment_id: "43"
          status: OMITTED
          materiality: OPTIONAL
          image: {download: DOWNLOADED, visual: TRUNCATED}
          reason: "Retorno visual truncado. O texto já descreve o sintoma e a expectativa."
    intake:
      workflow: TECHNICAL_LEAD
      work_item:
        key: SQUAD-125
        type: BUG
        title: "Desconto zerado"
        source: JIRA
        updated_at: null
      jira_retrieval:
        status: PARTIAL
        calls: 2
        items_read: ["SQUAD-125 (summary, description, issuetype, parent, attachment)"]
        missing_or_omitted: ["Sem aceite explícito no texto lido", "Imagem citada, conteúdo não verificado"]
      objective: "Restabelecer a aplicação do desconto do fornecedor"
      requirements:
        - id: R01
          description: "Usar o desconto do fornecedor. O percentual citado é apenas o exemplo do ticket."
          origin: JIRA
          origin_ref: "SQUAD-125:description"
      acceptance: []
      constraints: []
      out_of_scope: []
      related_items: []
      target:
        notebook_id: null
        repositories: []
        branch_or_revision: null
        environment: null
      assumptions: []
      open_questions: ["Há exceções à regra?"]
    limitations: ["Sintoma e expectativa relatados no texto, sem confirmação visual."]
```

## Orçamento e consumo

Alvo de até 4 KiB UTF-8 por recibo comum; até 8 KiB quando necessário a requisitos, aceites ou evidências decisivas. São metas instrucionais; nunca corte condição, exceção, requisito ou referência para atingir número. Se não couber, delimite e declare PARTIAL. Os limites de chamadas e mídia pertencem às skills de fonte e valem por demanda, inclusive erros e complementos, sem reinício por agente. Nenhuma garantia de economia de tokens sem medição.

## Decisão de suficiência

Compare o workflow e as fontes com o briefing. Confira chave principal, origem, revisão, cobertura do item, contagem real e lacunas. Em SUPPORT, exija achados com origem e cobertura. Em LT confira também work_item, jira_retrieval e R/AC. A chave principal deve corresponder ao pedido, mesmo se houver relações. Diferencie o tipo real do termo usado no chat. Não trate vínculo como autorização para ler outro ticket. Não repita coleta para corrigir apresentação.

- COMPLETE_FOR_SCOPE usa completed. PARTIAL usa partial e exige fatos utilizáveis e omissões identificadas. BLOCKED usa blocked com diagnostic e impede avanço. Falha sem resultado segue o handoff comum.
- Para PARTIAL, a raiz registra no tracking quais fatos sustentam o próximo passo e quais limites permanecem. Se já houver sintoma, condição e expectativa para investigar o bug e nenhuma evidência indispensável estiver pendente, siga para o prompt-engineer na rota com consulta. Ausência de aceite formal, imagem só ilustrativa ou diferença de nomenclatura sem mudança de alvo não exigem pausa por si. Preserve o exemplo como exemplo, o relato como relato e AC vazio. Sem consulta, entregue somente o recorte sustentado. Essa avaliação da raiz não concede autorização humana de envio, escrita ou aceitação de risco.
- Se a lacuna mudar o alvo, a autorização ou a conclusão solicitada, peça o dado decisivo. Exemplo típico é uma imagem que contém o único erro visível ou cuja análise foi exigida. Siga [preparação de evidências](../../evidence-preparation/SKILL.md) nos dois modos, sem ampliar o acesso a mídia no LT. Na retomada preserve a leitura e o orçamento. Se mudar o escopo, aplique nova triagem.

Encaminhe apenas fatos necessários e lacunas, mantendo F/ATT/R/AC e referências. Preserve distinção de E do NotebookLM e V do código. Sem aprovação ou conclusão arquitetural pelo especialista.
