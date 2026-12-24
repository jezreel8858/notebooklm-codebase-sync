# Ledger de validação e contestação

## Estados por afirmação

| Estado | Significado |
| --- | --- |
| CONFIRMED | Código/configuração/contrato local apropriado, na revisão-alvo, sustenta a afirmação semântica no escopo. |
| REFUTED | Evidência local pertinente contradiz a afirmação; indique exatamente como e a correção. Não use apenas por não achar. |
| STALE | Citação/afirmação pertence a outra revisão ou ambiente, sem validação suficiente para o alvo. |
| UNVERIFIED | Fonte, identidade, revisão, coordenadas, semântica ou evidência de execução insuficientes. Inclui hipótese plausível. |
| PROPOSED | Alteração futura, alternativa ou novo símbolo explicitamente proposto; não se apresenta como código existente. Valide viabilidade e premissas existentes, não existência do código novo. |

Um achado pode ser confirmado historicamente e STALE para o alvo. Se a afirmação for inferencial, marque a limitação e declare a premissa não demonstrada. Preserve a classificação original do Gemini separada do veredito local.

## Evidência e decisão

```yaml
claims:
  - id: A01
    statement: "Premissa consultiva original"
    decision_critical: true
    verdict: UNVERIFIED
    notebook_evidence_refs: [E01]
    local_evidence_refs: []
    reason: "Não houve prova no alvo."
    consequence: "Decisão D01 permanece condicionada."
local_evidence:
  - id: V01
    repository: "identidade real"
    branch: "branch do alvo"
    commit: null
    snapshot_id: null
    raw_sha256: null
    path: "caminho real"
    first: 12
    last: 18
    symbol: null
    mechanical_status: MATCHED
    semantic_observation: "O que o trecho e contexto efetivamente demonstram."
limitations: []
```

IDs V são independentes dos E consultivos. Preencha valores apenas quando observados; não use o exemplo como dado. Registre revisão, intervalo, tipo de base (git ou local_snapshot), hash do arquivo quando aplicável e observação semântica. Para fatos de execução, exija evidência de runtime pertinente; o código permite apenas inferência estática. Para uma contradição, preserve ambos os lados e faça uma recomendação ajustada.

## Critério de cobertura

Todo R/AC material deve vincular-se a uma decisão/alteração/teste proposto ou lacuna. Toda decisão que depende de comportamento atual deve ter ao menos uma premissa crítica com veredito local e evidência pertinente; todos os elos críticos precisam ser sustentados, não só um exemplo. Não transforme uma referência encontrada em validação semântica. Liste premissas não revisadas se o recorte foi limitado. Explique impacto das refutações e o que mudou em relação ao Gemini.

### Revisão crítica proporcional no mesmo ledger

Antes do parecer, confronte somente as perspectivas que afetam a decisão: (1) aderência — cada R/AC material, restrição e menor alternativa viável; (2) bordas — trace caminhos alternativos e falhas alcançáveis, dados inválidos/nulos, compatibilidade, concorrência e efeitos quando pertinentes; (3) lacunas de verificação — identifique comportamento alterado, consumidores e teste existente que o detecta; se insuficiente, proponha o menor teste que falharia na regressão. Registre achado com localização/evidência, condição, consequência e correção ou verificação. Reutilize claims/decisions/validation_plan, sem nova estrutura ou subagente. Não exija número mínimo de achados nem declare cobertura que não verificou.

`validation_status`: COMPLETE quando todas as premissas materiais do recorte foram confrontadas (mesmo se refutadas); PARTIAL quando parte ficou sem validação; BLOCKED quando nenhuma investigação útil ou falta baseline decisiva. `readiness` é independente: READY_FOR_LT_REVIEW somente se a recomendação corrigida não depender de lacuna crítica e os requisitos/contratos tiverem rastreabilidade; CONDITIONAL se exigir confirmação/escolha; BLOCKED se não houver solução fundamentável. Nunca declare aprovação, implementação ou teste executado. O LT revisa/decide; status é parecer, não gate executável.
