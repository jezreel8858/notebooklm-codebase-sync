# Parecer técnico e entrega

No fluxo orquestrado, use o [handoff comum](../../agent-orchestration/references/handoff.md): task VALIDATE_CODE, entrada em handoff.payload e recibo deste domínio em receipt.result. Os exemplos e status abaixo descrevem o payload de domínio, não substituem o envelope. Preserve id, destinatário e estado sem duplicar o conteúdo.

## Recibo interno do validador

Para validação focal solicitada após a consulta, entregue os vereditos e as evidências do recorte, as exclusões e as lacunas. Desenho, plano e texto para Jira aplicam-se apenas quando solicitados. Um recorte validado não confere prontidão à solução inteira.

Exemplo abreviado de `receipt.result` dentro do bloco YAML comum.

```yaml
validation_status: PARTIAL
readiness: CONDITIONAL
limitations:
  - "Revisão do serviço externo indisponível."
```

Inclua os campos pertinentes abaixo. Não repita o resultado inteiro do Gemini; preserve informação decisiva e referencie IDs locais Vxx. O alvo é aproximadamente 10.000 caracteres em demanda complexa, menor em história simples; se precisar omitir conteúdo material, declare cobertura parcial em vez de ocultar. Este é contrato instrucional, não schema executável.

- `work_item`, `consultation_status`, `request_id`, `validation_status`, `readiness`, `baseline`: projetos, identidades e revisões efetivamente verificados, ambiente e lacunas.
- `claims` e `local_evidence`: ledger conforme lt-code-validation; veredito de cada premissa decisiva, contraevidência e efeito na solução. Indique diferenças entre recomendação original do Gemini e correção.
- `as_is`, `decisions`: comportamento existente sustentado e decisões propostas com ID Dxx, rationale, alternativas materiais, R/AC e premissas V/A. Marque decisões de negócio ainda abertas.
- `to_be`, `contracts`, `impacts`: responsabilidades, fluxo, interfaces, dados, efeitos em outros projetos, riscos e compatibilidade pertinentes. Diagramas opcionais com elos previstos diferenciados dos confirmados.
- `delivery`: fatias/etapas Txx com objetivo, dependências, arquivos/símbolos atuais com Vxx ou propostos NEW, alteração concreta, critérios de aceite e verificação. Para épico, entregas verticais com dependências; para spike, investigação/experimento, critério de decisão e limites.
- `acceptance_trace`: R/AC → D/T → verificações planejadas; lacunas explícitas.
- `validation_plan`, `not_executed`, `risks`, `open_questions`, `recommended_next_step`: para cada teste focal relevante, comportamento/condição e resultado esperado, regressão que detectaria e R/AC ou risco correspondente; reutilize testes existentes quando suficientes. Migração/reversão/operação e decisões necessárias conforme risco.

Use readiness conforme ledger. Não promova PARTIAL a COMPLETE por conveniência; premissa crítica não validada mantém CONDITIONAL/BLOCKED. Refutação corrigida com nova evidência pode habilitar READY_FOR_LT_REVIEW, sem apagar a refutação. Readiness não é autorização de implementação ou aceite humano.

## Entrega ao LT — Markdown pronto para copiar ao Jira

1. **Resumo e parecer**: solução recomendada, tipo de demanda, readiness, objetivo e principais limitações; diferencie consulta de código verificado.
2. **Requisitos e aceites**: IDs e origem, premissas e não escopo. Marque aceites sugeridos como proposta.
3. **Contexto técnico atual e validação**: baseline de repos/commit/snapshot, achados decisivos e divergências do Gemini. Referencie ledger de evidências com caminhos/símbolos/linhas; não diga "todas as fontes foram verificadas" quando apenas um recorte foi lido.
4. **Solução técnica proposta**: decisões, desenho, alternativas relevantes, responsabilidades e fluxos; use diagrama apenas quando ajudar. Diferencie existente de novo. Inclua contrato/dados/integração quando afetados.
5. **Plano de entrega**: poucas tarefas completas, ordem, arquivos/símbolos afetados e critérios/testes. Para épico, fatias verticais e dependências entre projetos; para história, mudança focal; para enabler, capacidade/adoção; para spike, plano de investigação.
6. **Aceite e validação**: rastreabilidade R/AC → T/validação, testes focais a executar e CI; não diga que testes passaram.
7. **Riscos, migração, rollback e questões em aberto**: somente relevantes, com condição que bloqueia e ação recomendada.
8. **Referências**: evidências locais Vxx com revisão, caminho e linhas; IDs de Jira/consultas somente no âmbito autorizado. Evite despejar recibos brutos, caminhos redundantes ou métricas inventadas.

Calibre a apresentação à demanda: uma mudança focal pode ter uma decisão, poucos passos e testes decisivos; investigação complexa exige contratos, impactos e alternativas pertinentes. Preserve conclusão, sustentação, readiness, R/AC e lacunas, não seções vazias. Zero defeitos após revisão fundamentada é válido; não invente achados. Não publique automaticamente no Jira. Se a modalidade solicitar artefato ou publicação, reutilize este parecer no contrato de entrega do docs-engineer e preserve readiness e referências. A responsabilidade final pela decisão é do LT.
