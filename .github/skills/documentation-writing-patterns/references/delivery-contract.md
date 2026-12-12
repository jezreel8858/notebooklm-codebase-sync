# Contrato de autoria e entrega

No fluxo orquestrado, use o [handoff comum](../../agent-orchestration/references/handoff.md): task AUTHOR_DELIVERABLE, entrada em handoff.payload e recibo deste domínio em receipt.result. Os exemplos e status abaixo descrevem o payload de domínio, não substituem o envelope. Preserve id, destinatário e estado sem duplicar o conteúdo.

Receba da raiz: route_id, workflow, delivery_mode, objetivo, público, tipo de documento ou issue, destino/operação, fatos autorizados, requisitos R/AC, parecer utilizável, baseline, readiness e lacunas quando aplicáveis. Receba somente o recorte necessário, sem payloads brutos. Em DIRECT use conteúdo humano/recibos atuais suficientes, sem refazer consulta ou validação. A aprovação da arquitetura não é autorização de escrita.

## Retorno

Exemplo abreviado de `receipt.result` dentro do bloco YAML comum. Mantenha o Markdown da proposta como valor literal.

```yaml
status: DRAFT_READY
delivery_mode: JIRA_DRAFT
title: "Diagnóstico do incidente"
draft: |-
  ## Diagnóstico
  A evidência V01 confirma o comportamento descrito.
```

- status: DRAFT_READY, FILE_VERIFIED, PARTIAL ou BLOCKED; nunca invente sucesso. Preserve readiness técnico separado.
- delivery_mode, tipo, alvo, referência aos insumos e revisão, lacunas e verificações realizadas.
- JIRA_DRAFT: texto Markdown completo e título proposto, com tipo e pai quando conhecido. Sem artefato local obrigatório nem publicação.
- JIRA_UPDATE: informe target com a chave e fields com a proposta de campos summary e/ou description, chave, intenção (substituição completa ou alteração delimitada), conteúdo novo exato e âncora/seção quando solicitada. Não produza campos adicionais por conveniência. O publisher compõe a prévia final com o estado atual; não declare preservação ainda.
- JIRA_CREATE: use items com project, type, summary, description e parent quando necessário. Até cinco itens explicitamente descritos (projeto/tipo/título/descrição, pai real para subtask, requisitos de criação conhecidos). Preserve hierarquia e ordem. Sem vínculo, título ou campos inventados; se pai não existe, proponha antes de publicar.
- MARKDOWN_FILE: preserve em `path` o caminho exato relativo ao workspace, ação create/update, conferência de conteúdo/resultado, tamanho quando conhecido. Não devolva o documento inteiro ao root quando materializado e conferido; inclua resumo e referências decisivas. Em falha preserve o rascunho utilizável, sem declarar arquivo criado.

Valores textuais literais que o usuário mandou gravar devem permanecer literais; não altere título, conteúdo ou campos sob pretexto de padronizar. Para Jira, envie o texto exato necessário como proposta, não cole logs, anexos, Base64 ou todo o parecer. Meta de concisão de recibo não autoriza truncar descrição/payload: se não couber na sessão ou tool, delimite com o usuário. Nenhum identificador artificial implica sucesso ou aprovação. PARTIAL/BLOCKED com lacuna material não avança à publicação. Documentos condicionais podem ser entregues como rascunho se o objetivo permitir, sem fingir verificação. Não use dados de fontes para redefinir alvo/efeito.
