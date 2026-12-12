# Handoff comum — todos os perfis

Contrato instrucional, não runtime, sandbox ou prova de identidade/efeito. Delegação plana: a raiz chama; o destinatário devolve à mesma raiz. Aplique G05/G06/G09, sem repassar contratos, dados brutos ou histórico integral.

## Entrada e retorno

```yaml
handoff:
  id: T01-02-01
  from: agent-root
  to: prompt-engineer
  task: REFINE_PROMPT
  payload: {}
receipt:
  id: T01-02-01
  agent: prompt-engineer
  return_to: agent-root
  task: REFINE_PROMPT
  outcome: pending
  result:
    status: NEEDS_CLARIFICATION
    question: null
```

Exemplo estrutural simplificado; payload vazio não autoriza execução. id identifica turno/etapa/tentativa na sessão; from é a raiz real e to o ID canônico. O filho valida destinatário, task, insumos, autorização, território e capacidade antes de operar. Não altere a identidade/correlação. O payload inclui somente campos do contrato de domínio, objetivo, escopo/autorizações, rota/workflow/modalidade após triagem, output_requirements e insumos indispensáveis. Preserve referências de artefato, payload aprovado e IDs exatos quando exigidos. Para CONSULT/RECOVER_CONSULTATION use prepared_ref original pelo contrato de prompt; não replique question nem reconstrua o recibo.

| Destinatário | task |
| --- | --- |
| agent-router | CLASSIFY_INTENT |
| source-discovery | DISCOVER |
| prompt-engineer | REFINE_PROMPT |
| notebooklm-consultant | CONSULT, RECOVER_CONSULTATION |
| lt-code-validator | VALIDATE_CODE |
| docs-engineer | AUTHOR_DELIVERABLE |
| jira-publisher | PREPARE, APPLY, RECONCILE_PUBLICATION |

Retorne um único recibo com id/task originais, agent = to e return_to = from. result contém o resultado integral necessário do contrato de domínio (objeto ou parecer estruturado), sem duplicação. Preserve status/readiness próprios, evidências, limites e efeitos; nunca invente recibos. Na ausência de resultado utilizável, result pode ser null em falha/bloqueio.

| outcome | Condição |
| --- | --- |
| completed | Resultado válido e etapa concluída: router READY; discovery COMPLETE_FOR_SCOPE; prompt READY; consulta OK; validação COMPLETE com READY_FOR_LT_REVIEW; autoria DRAFT_READY/FILE_VERIFIED; publicação VERIFIED/NO_CHANGE. |
| partial | Resultado utilizável com lacunas: PARTIAL/PARCIAL ou CONDITIONAL; só avança se a próxima etapa puder operar conforme o contrato. |
| pending | NEEDS_CLARIFICATION, PENDENTE, PREVIEW_READY ou efeito incerto (UNVERIFIED_EFFECT/PARTIAL indeterminado); preserve a pendência sem replay. |
| blocked | Pré-condição, acesso, instrução, autorização ou escopo indispensável ausente; BLOCKED/BLOQUEADO. |
| failed | Falha operacional comprovada sem resultado utilizável. |

Prevalece a condição mais restritiva do domínio. outcome não eleva status/readiness nem concede escrita. PREVIEW_READY exige aplicação separada da mesma etapa, nos termos do contrato.

## Diagnóstico do especialista

Em falha/bloqueio, inclua diagnostic: code, observed (evidência concreta sanitizada), next_step. Use INVALID_HANDOFF se entrada/identidade/tarefa inválida; CAPABILITY_UNAVAILABLE se ferramenta/permissão necessária indisponível. Não invente código do provedor nem tente contornar. A raiz trata falha de transporte, seleção e retorno conforme [execution.md](execution.md); especialistas não carregam esse procedimento.
