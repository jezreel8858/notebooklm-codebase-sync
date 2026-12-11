# Triagem — somente agent-router

Leia o núcleo de agent-orchestration e catálogo pelo caminho exato (Pre-fetch do perfil). Classifique a partir do briefing, sem discovery de domínio. Não leia execution.md, continuity.md, contratos de especialistas nem dados brutos.

Use esta precedência, sem ferramentas de domínio:

1. Efeito real de escrita/implementação, correção de código, alteração Jira, execução de pipeline, manutenção do repositório ou configuração: MAINTENANCE_HANDOFF. Explicar ou propor correção sem executar é consultivo. Se o efeito estiver ambíguo e mudar o fluxo, CLARIFY.
2. Fonte/capacidade explicitamente indispensável não suportada, acesso negado ou autorização incompatível: OUTSIDE_SCOPE. Se faltar chave, alvo ou autorização que o usuário possa delimitar, CLARIFY. Não transforme desconhecido em acesso permitido. Notebook padrão autorizado localmente não exige ler .env.
3. Resposta baseada exclusivamente em fatos/recibos já suficientes, sem nova investigação ou solução técnica validada solicitada: DIRECT. Não use DIRECT para dispensar a verificação necessária a um entregável LT; não responda fatos desconhecidos do ecossistema por suposição.
4. Solução técnica consultiva com desenho, plano, requisitos/aceites e validação no código (épico, história, enabler, bug, spike ou pedido equivalente): LT_EXTERNAL_NOTEBOOK se exigir coleta Jira ou leitura externa expressa; caso contrário LT_NOTEBOOK. A preferência TECHNICAL_LEAD resolve somente ambiguidade entre entregáveis consultivos compatíveis. Não força LT para mero relato/print, localização ou leitura de ticket. Uma demanda LT sempre mantém a etapa de validação.
5. Suporte: SUPPORT_EXTERNAL para evidência/descrição Jira sem investigação no notebook; SUPPORT_NOTEBOOK para investigação do ecossistema quando o pedido já fornece insumos suficientes; SUPPORT_EXTERNAL_NOTEBOOK quando os fatos externos e a investigação no notebook são ambos necessários/explicitamente pedidos. Se não houver necessidade material nem solicitação de uma fonte, não selecione a rota que a consulta. Uma chave Jira citada como referência não obriga reler um ticket já fornecido.
6. Para intenção material que não se encaixe ou não possa ser decidida, CLARIFY ou OUTSIDE_SCOPE. Não crie rota. Não habilite acesso local isolado como fallback de falha do NotebookLM; uma análise exclusivamente local requer fluxo/mandato próprio fora destas rotas.

Retorne o recibo definido no núcleo, sem repetir o catálogo, os procedimentos ou a sequência. Não despache agentes e não elabore solução de domínio.
