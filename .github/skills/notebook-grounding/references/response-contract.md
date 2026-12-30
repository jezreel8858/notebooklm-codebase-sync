# Contrato de resposta consultiva

No fluxo orquestrado, use o [handoff comum](../../agent-orchestration/references/handoff.md): task CONSULT ou RECOVER_CONSULTATION, entrada em handoff.payload e recibo deste domínio em receipt.result. Os exemplos e status abaixo descrevem o payload de domínio, não substituem o envelope. Preserve id, destinatário e estado sem duplicar o conteúdo.

A resposta sanitizada recebida gera um Markdown autocontido pelo helper. O recibo compacto referencia esse relatório, que chega ao desenvolvedor antes de qualquer parecer da raiz ou do validador. O contrato é orientação de agentes; não é schema de saída garantido pelo provedor nem validação semântica automática. O helper oferece projeção determinística separada pelo project-prepared.

## Resposta solicitada ao Gemini

Peça Markdown em português, com esta base comum:
1. **Conclusão:** resposta direta, classificação de sustentação e referências decisivas.
2. **Escopo:** projetos/revisões/ambiente encontrados e limites relevantes; desconhecidos como desconhecidos.
3. **Achados:** identificadores A01..., afirmação específica, sustentação e referências E01...; sintomas informados não devem ser confundidos com fatos encontrados.
4. **Evidências:** catálogo E01... com repo, branch/revisão (commit/snapshot conforme disponível), caminho, símbolo, linhas originais, ID real da evidência quando disponível, citação nativa e trecho curto quando necessário.
5. **Lacunas:** incerteza, ambiguidade, fontes faltantes, evidências contraditórias e como confirmar.

Acrescente somente as seções pertinentes ao modo: fluxo/relações, diagnóstico causal e hipóteses, impactos, regras de negócio, linhagem de dados, alternativas, recomendações e verificações. Use Mermaid quando solicitado (obrigatório preservar o tipo indicado, por exemplo sequenceDiagram) ou útil, com relações sustentadas e lacunas rotuladas. Solicite referências por elo, sem transformar caminho hipotético em confirmado. Não exija YAML do Gemini.

## Registros verificáveis por modo

Para permitir avaliação determinística além do Mermaid, use o formato de lista Markdown V1 nos achados materiais do modo principal. O prompt-engineer pede somente os campos base e condicionais da seção selecionada de [modos de investigação](investigation-modes.md), dentro do orçamento da pergunta. Não use tabela, JSON, YAML ou bloco de código para os registros: a captura renderizada pode perder separadores de tabela; linhas explícitas funcionam no texto e no Markdown.

Cada registro tem um ID único V01, V02 etc. em linha própria e um campo por linha, com o nome canônico ASCII seguido de dois pontos. Descreva a fonte na própria linha de cada ID do catálogo, como `E01: src/login.ts, linha 42`. Campos de evidência contêm apenas IDs E declarados no catálogo (ex.: E01, E02), ou desconhecido quando não disponíveis. Informe desconhecido ou não se aplica em vez de inventar dados. Não use prosa livre entre os campos do registro; ela encerra o registro. Campos opcionais só quando pertinentes. Exemplo estrutural breve para GENERAL_SUPPORT, sem duplicar a resposta:

- V01
- resposta: O comportamento está documentado no contrato consultado.
- evidencias: E01
- limites: execução não demonstrada.

Em outro modo, substitua os campos pelos definidos na respectiva seção. Use exatamente os nomes/valores das categorias quando especificados. Preserve o texto, os diagramas, contradições e o catálogo de evidências; o identificador V não é evidência. Uma resposta fora dessa convenção continua legível, mas a avaliação específica não é demonstrada (NOT_CHECKED). Não reconsulte por falta de registros. Para pergunta breve use apenas um registro compacto.

## Profundidade proporcional (não é rota, campo ou novo estado)

- Focal: localização, regra ou dúvida específica. Peça resposta direta, poucos trechos/símbolos decisivos e lacunas; não exija arquitetura, diagrama, alternativas ou plano sem necessidade. Resposta direta, com extensão necessária ao objetivo.
- Investigativa: incidentes, fluxos, impacto e integrações. Peça evidência por elo/hipótese, condições relevantes, contraprovas e cobertura solicitada; sem teto arbitrário de caracteres. Preserve Mermaid quando pedido.
- Aprofundada: solução LT ou investigação de alto impacto. Peça premissas falsificáveis, contratos, riscos, alternativas materiais e critérios de validação; LT conserva validador independente e R/AC. Divida a apresentação em fatias pertinentes, não novas chamadas.

O prompt-engineer adapta a pergunta; consultor e raiz preservam essa intenção no recibo/entrega. Não use tamanho como meta de preenchimento ou teto semântico: preserve evidência, limitações e cobertura decisivas. O helper persiste answer e metadados nativos de evidência completos, sanitizados, dentro do teto de segurança de transporte/armazenamento. A projeção para contexto é separada. Truncamento legado ou indicado pelo provedor, falha de transporte e cobertura incompleta são limitações, não ausência de evidência.

## Recibo do notebooklm-consultant para agent-root

Exemplo fictício apenas de `receipt.result` dentro do bloco YAML comum. Omita campos opcionais não aplicáveis ou use null quando desconhecidos.

```yaml
status: PARCIAL
transport_status: OK
mode: INCIDENT_DIAGNOSIS
request_id: "<request_id>"
review:
  status: AWAITING_USER_DECISION
  released_stages: []
  investigation:
    id: "<request_id da primeira rodada>"
    round: 2
    parent_request_id: "<request_id anterior>"
  checkpoint: "<request_id>:<source_receipt_id>:<sha256 da preparação>:<sha256 do relatório>"
  return_to: agent-root
  request_id: "<request_id>"
  report:
    format: markdown
    path: ".pipeline-runtime/consultations/reports/<request_id>.md"
    sha256: "<sha256 do arquivo>"
    bytes: 12345
    self_contained: true
    capture_integrity: NO_DETECTED_LOSS
    truncated: false
notebook_id: null
scope:
  environment: null
  revisions: []
conclusion:
  summary: "Hipótese ainda sem evidência causal suficiente."
  grounding: HYPOTHESIS
  evidence_refs: [E01]
findings:
  - id: A01
    description: "Comportamento relatado pela fonte."
    grounding: INFERRED
    evidence_refs: [E01]
evidence:
  - id: E01
    repository: "identidade informada pela fonte"
    branch: null
    commit: null
    snapshot: null
    path: null
    symbol: null
    lines: null
    artifact_evidence_id: null
    native_citation: null
    source_id: null
    citation_mapping: NOT_CHECKED
    excerpt: null
limitations:
  - "Coordenadas e revisão não informadas; requer conferência."
recommended_actions:
  - "Verificar a implementação no snapshot correspondente."
```

Campos obrigatórios quando existe resposta utilizável: status, transport_status, mode, request_id, scope, conclusion, findings, evidence, limitations. Inclua validation com os indicadores/limitações determinísticos efetivamente observados pelo project-prepared; se indisponível, declare NOT_CHECKED e o motivo, sem inventar valores. Notebook informado apenas se conhecido.
## Conteúdo analítico por modo

Nos dois provedores, vincule a conclusão aos achados e às evidências. Registre limitações e verificações efetivamente realizadas. A representação dos campos e das referências segue o contrato do provedor. Preserve os dados pertinentes a cada modo.

- `relationships`: origem, destino/candidatos, protocolo, mecanismo (rota/operação/topologia), grounding, evidence_refs, static_resolution, execution (observed/not_demonstrated).
- `flow`: passos ordenados, origem/destino, ação/condição, grounding, evidence_refs.
- `diagram`: quando pedido, format (mermaid), diagram_type (por exemplo sequenceDiagram), code (texto Mermaid sem fences), evidence_refs e limitations. Preserve o diagrama utilizável retornado ou passos ordenados suficientes para a raiz formatá-lo. Se não houver evidência para um elo, não o invente; declare a lacuna. Preserve output_requirements do handoff. O diagrama não comprova execução e não substitui a rastreabilidade dos passos.
- `hypotheses`: hipótese, evidências favoráveis/contrárias, lacunas, confirmação/refutação proposta.
- `impacts`: alvo, direto/indireto/candidato, efeito, grounding, evidence_refs.
- `business_rules`: condição, resultado, exceções, grounding, evidence_refs.
- `data_lineage`: campo/dado, origem, transformação, destino, grounding, evidence_refs.
- `alternatives`, `recommended_actions`: propostas, riscos, validações e evidências de base quando disponíveis; jamais ações executadas.

## Verificações do NotebookLM

Regras de status:
- `transport_status` copia literalmente o status do helper: OK, PARCIAL, BLOQUEADO ou PENDENTE. Ele descreve transporte/retorno, não validade da análise; OK web significa captura operacional sem perda detectada, não paridade com Markdown nativo; fase/submission pertencem ao diagnostic.observed, não ao status. Se a IDE não entregou resultado, use PENDENTE; se o handoff falhou antes do terminal, omita transport_status e informe INVALID_HANDOFF. Não invente status composto ou diagnóstico do helper.
- `status: OK` indica resposta utilizável que atende ao recorte solicitado com referências suficientes para a conclusão apresentada; não certifica cobertura total, verdade semântica ou atualidade.
- `status: PARCIAL` para resposta utilizável com truncamento, ausência material de evidência/coordenadas, contradição não resolvida ou cobertura insuficiente. Nunca promova PARCIAL do helper a OK, inclusive históricos. Com transporte OK, classifique a análise independentemente. Issues estruturais materiais (Mermaid obrigatório ausente/incorreto, cerca não fechada, conflito ou evidência inconsistente) exigem registrar a lacuna e PARCIAL quando houver resposta utilizável. NOT_CHECKED não equivale a falha nem a validação; não o converta em VALID.
- `status: BLOQUEADO` ou `PENDENTE` quando não há resposta utilizável, a consulta falhou ou seu resultado é indeterminado. Informe request_id, modo, código e mensagem reais; preserve phase/submission do diagnostic do helper quando disponíveis em diagnostic.observed do recibo, com próximo passo seguro. Não invente conclusão/achados nem apresente erro como resposta do ecossistema. Para rejeição do helper antes da reserva, copie request_id, sha256 e source_receipt_id da referência conferida no result. Use `transport_status: BLOQUEADO`. Escreva `diagnostic.observed` como texto YAML literal com `phase=preparation submission=not_sent` na primeira linha e a mensagem sanitizada do helper na segunda, somente quando esses valores forem observados.

A projeção `validation.mode_validation` usa exclusivamente o modo publicado na preparação e os registros V1 reconhecidos fora de fences. Preserve contagens, issues e omitted_issues; missing/unknown/invalid/duplicate descrevem campos, não veracidade. A taxa record_structure_percent usa registros completos/observados; declared_fields_percent e known_fields_percent usam campos base/condicionais observados como denominador; evidence_slot_percent mede campos de evidência resolvidos integralmente, e evidence_reference_percent mede referências declaradas univocamente entre as listadas. Em SOLUTION_ADVISORY com intake LT, intake_coverage confronta menções de R/AC com os IDs publicados; não comprova que um requisito foi atendido. As verificações de sequência e igualdade literal de fronteiras em trilhas não provam continuidade de execução; intervalos e caminhos sintáticos não provam existência no código. NOT_CHECKED sem registros significa ausência de formato verificável, não resposta incorreta. Não use os percentuais como confiança global. Analise materialidade das lacunas na sustentação e nunca invente campos para elevar a métrica.

Métricas: evidence_labels.reference_coverage_percent = IDs distintos reconhecidos, referenciados e declarados uma única vez com descrição reconhecida na mesma linha / IDs distintos reconhecidos e referenciados × 100 (null sem denominador); não é cobertura de integrações nem verificação de código. native_citations distingue mapeamento explícito de marcador e conflito; semantic_quality.accuracy_percent permanece null sem avaliação independente. No LT, preserve coordinate_checks dos lotes realmente verificados; não combine lotes repetidos como evidência nova. O nlm não confirma a completude do texto. Preserve NO_DETECTED_LOSS somente nos registros históricos em que a captura o indicar. Não atribua percentual de confiança ao LLM. Use grounding da política de evidências em cada afirmação material. Todos os evidence_refs devem apontar a IDs declarados, sem inventar entradas. Em citation_mapping, use MATCHED somente quando o mapa nativo disponível confirma a associação número → source_id, CONFLICTING quando divergir e NOT_CHECKED quando indisponível. MATCHED não é validação semântica.

Sempre devolva `review` original com o relatório disponível, inclusive se houver lacunas na normalização. Para exibição integral no chat quando couber, devolva também `answer_markdown` literal em campo separado, preservando tabelas, código, Mermaid, citações e ressalvas. Se o campo não couber, entregue a referência completa e indique a limitação. Nunca resuma o texto nesse campo. A meta a seguir vale somente para a projeção analítica.

Meta do recibo: até 6.000 caracteres quando suficiente, não um teto. Priorize conclusão e evidências decisivas e não repita a resposta bruta. Exceda a meta quando necessário para preservar a unidade completa solicitada, especialmente Mermaid, passos e evidências por elo. Se o host impedir a entrega integral, declare a lacuna e preserve a referência ao resultado local; não corte sintaxe nem alegue completude. Se precisar omitir informação material, indique PARCIAL e o que ficou de fora. Preserve nomes e coordenadas exatos. Formato imperfeito não autoriza reenvio; extraia os dados úteis e registre a limitação.

## Primeira entrega de agent-root

Mostre os indicadores do Markdown com suas lacunas e denominadores. Não recalcule nem agregue rodadas. Um esclarecimento em texto livre sem registros V1 fica `NOT_CHECKED` quanto aos registros. Isso por si só não exige PARCIAL ou nova consulta. Preserve limitações independentes, inclusive estrutura explicitamente exigida, conflitos e referências vazias ou ausentes.

Preserve a projeção review integral, inclusive investigation, issue_key e source_selection quando presentes. Em rodadas com seleção informe o UUID resolvido em notebook_id. Distinga grupos selecionados de fontes citadas. Falta de cobertura pode motivar nova rodada com fontes adicionais por decisão do desenvolvedor. Siga G11 e review_policy. Apresente o Markdown do helper e, quando disponível, answer_markdown fiel. Indique limitações e aguarde decisão. Mesmo em LT, a resposta original antecede a análise e a validação.

## Síntese posterior solicitada à raiz

Não refaça a investigação do especialista. Use o recibo como evidência consultiva, conferindo escopo, estado, classificação e consistência dos IDs. Não atribua à leitura direta do código um achado vindo do Gemini. Não promova hipóteses a fatos nem corrija coordenadas por suposição.

Se Mermaid foi solicitado, entregue o bloco de código Mermaid com o tipo solicitado, preferindo o diagrama recebido; se ausente mas flow/relações forem suficientes, apenas formate os passos sustentados, sem nova investigação. Identifique elos incertos e cobertura parcial; se não houver base para um diagrama confiável, explicite a limitação em vez de inventar participantes, endpoints ou tabelas. Inclua referências decisivas junto ao diagrama. Não reenvie consulta só para obter o formato.

Comece pela conclusão e pelo grau de sustentação; quando material, informe métricas reais com denominador e significado (ex.: 49 de 50 referências estruturais), nunca um percentual genérico de confiabilidade; apresente achados/fluxo/impacto conforme a pergunta, referências decisivas e lacunas. Em incidentes, deixe claro o que se sabe, o que pode explicar o sintoma e o próximo teste discriminante. Recomendações são propostas. Use os rótulos E01... para evitar repetir caminhos; preserve as referências que fundamentam a resposta. Não despeje YAML ou metadados de execução ao usuário salvo se solicitados ou necessários para explicar uma falha.
