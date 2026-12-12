# Modos de investigação

Escolha pelo resultado que o usuário precisa, não por palavras-chave isoladas. Um modo principal por consulta; combine somente critérios indispensáveis de outro modo. As seções abaixo complementam a base comum do contrato de resposta. Não exija todas as seções para todas as perguntas. Em cada modo, peça os registros V1 como apresentação dos próprios achados, sem duplicar conteúdo. Consulte o formato no [contrato de resposta](response-contract.md#registros-verificáveis-por-modo). Campos opcionais só quando pertinentes; os específicos de protocolo são condicionais.

## INCIDENT_DIAGNOSIS — diagnóstico de incidentes

Registro V1 (campos base: sintoma, esperado, hipotese, teste, evidencias; opcionais: reproducao, contraprovas, impacto, mitigacao). Um registro por hipótese; `teste` é uma verificação proposta, não executada.

Use para falhas, comportamento inesperado, erros de integração e investigação de causa.
- Separe sintomas informados pelo usuário, condições de reprodução conhecidas, comportamento esperado e comportamento inferido do código.
- Rastreie fronteiras do fluxo (entrada/saída, contrato, revisão/ambiente), compare caso funcional e falho quando houver dados e localize a primeira divergência comprovada. Ordene hipóteses pela evidência, indique contraprovas e o que falta; proponha uma verificação discriminante mínima, sem corrigir por tentativa ou repetir efeito incerto.
- Identifique possível causa raiz, projetos/usuários/funcionalidades afetados (sem estimar impacto real sem dados), teste ou observação que discrimine as hipóteses e eventual mitigação com riscos.
- Código compatível com uma falha não comprova que ela ocorreu. Só declare causa confirmada se houver evidência causal suficiente no escopo.

## FLOW_TRACING — rastreamento de fluxo

Registro V1 (campos base: trilha, passo, origem, acao, destino, evidencias; opcionais: condicao, mecanismo, retorno, falhas, simbolo). Numere `passo` a partir de 1 em cada `trilha` (principal, falha etc.), na ordem da resposta. Reuse literalmente o destino anterior como origem seguinte quando for o mesmo elo; use outra trilha para caminhos distintos.

Use para percorrer uma ação da interface ao serviço, mensageria, integração legada ou banco.
- Registre origem, passos ordenados, símbolo responsável, entrada/saída, regra de decisão, chamada e destino. Referencie cada elo.
- Distinga fluxo síncrono, assíncrono, caminhos alternativos, falhas e lacunas. Não conecte componentes apenas por pertencerem ao mesmo projeto.
- Se solicitado, use o tipo de Mermaid pedido (sequenceDiagram para fluxo sequencial). Registre os participantes e chamadas sustentadas, da origem até o destino solicitado, incluindo integrações e persistência quando encontradas. Preserve caminhos de retorno/falhas relevantes e marque elos hipotéticos, ambíguos ou indeterminados; não invente nome de tabela ou consulta. Use DATA_LINEAGE como complemento somente se necessário.

## IMPACT_ANALYSIS — análise de impacto

Registro V1 (campos base: alteracao, alvo, dependencia, direcao, efeito, evidencias; opcionais: compatibilidade, risco, validacao). `direcao`: direto, indireto ou candidato; não trate candidato como impacto confirmado.

Use para alterações em campos, regras, endpoints, mensagens, tabelas ou componentes.
- Delimite o elemento alterado; liste dependências diretas e indiretas comprovadas, consumidores, contratos e dados.
- Separe impactos confirmados estaticamente, candidatos e desconhecidos. Explique o mecanismo e a direção de cada impacto, sem declarar cobertura exaustiva.
- Aponte riscos de compatibilidade/migração, validações focais e perguntas pendentes; não autorize nem execute a mudança.

## BUSINESS_RULES — regras de negócio

Registro V1 (campos base: condicao, resultado, excecoes, origem_regra, evidencias; opcionais: precedencia, configuracao, implementacao). `origem_regra`: implementada, documentada, observada ou inferida. Em excecoes, declare as exceções encontradas, nenhuma identificada ou desconhecido; não deduza inexistência.

Use para descobrir, explicar ou comparar regras existentes.
- Identifique condição, resultado, exceções, precedência, validações, constantes/configurações e ponto de implementação.
- Separe regra implementada, documentação/intenção declarada, comportamento observado e inferência sobre intenção de negócio. Identifique divergências.
- Use tabela condição → ação → exceção → evidência quando ajudar; não invente regras para casos ausentes.

## DATA_LINEAGE — rastreabilidade de dados

Registro V1 (campos base: trilha, passo, campo, origem, transformacao, destino, evidencias; opcionais: armazenamento, consumidores, filtros, transacao). Numere `passo` a partir de 1 por `trilha`; use rótulos iguais para a mesma fronteira e outra trilha para ramificações. `transformacao` pode indicar identidade quando não houver transformação.

Use para origem de um campo, DTO, evento, consulta, entidade ou persistência.
- Identifique origem, transformação/validação, aliases/mapeamento, transporte, armazenamento e consumidores com evidência por passo.
- Preserve nomes exatos de campos/tabelas/colunas somente quando encontrados. Diferencie mapeamento ORM, SQL declarado, schema/migração e execução real.
- Indique valores nulos/defaults, filtros e fronteiras transacionais quando comprovados. Não invente SQL, registros reais ou dados pessoais.

## INTEGRATION_ANALYSIS — integrações

Registro V1 (campos base: origem, destino, protocolo, contrato, resolucao, execucao, evidencias_origem, evidencias_destino; opcionais: configuracao, ambiente, metodo, rota, operacao, namespace, wsdl, broker, vhost, exchange, routing_key, binding, fila). `resolucao`: resolved, ambiguous, unresolved, unsupported ou unknown; `execucao`: observed ou not_demonstrated. Separe evidências das duas pontas. Quando protocolo for HTTP/HTTPS, inclua metodo e rota; SOAP, operacao, namespace, wsdl; AMQP/RabbitMQ, broker, vhost, exchange, routing_key, binding, fila. Explicite desconhecido/default, sem inventar. `rota` é caminho iniciado por /.

Use para descobrir chamadas entre projetos e interfaces externas, inclusive legado.
- HTTP: identidade do serviço, ambiente/base/gateway quando comprovados, método, rota efetiva, contrato e endpoint.
- SOAP: endereço/serviço, operação, namespace/QName, versão, ação, contrato WSDL e implementação. Um WSDL no consumidor não prova que ele é provedor.
- AMQP/RabbitMQ: produtor, broker/vhost, exchange/tipo, routing key, binding, fila e consumidor. Não confunda roteamento possível com entrega.
- Outros protocolos: preserve o mecanismo realmente encontrado; não imponha um protocolo a um padrão desconhecido.
- Para cada relação, cite origem, destino (ou candidatos), configuração/contrato, evidências das duas pontas, resolução estática e se há observação de execução. Declare lacunas e ambiguidades.

## ARCHITECTURE_ANALYSIS — arquitetura

Registro V1 (campos base: componente, responsabilidade, fronteira, dependencias, natureza, evidencias; opcionais: riscos, oportunidades). `natureza`: implementada, documentada ou proposta. Um registro por componente/relação material.

Use para avaliar componentes, limites, dependências e desenho do ecossistema.
- Identifique responsabilidades, fronteiras, dependências, acoplamento, dados/integrações e decisões documentadas.
- Separe arquitetura implementada, intenção documental e proposta; cite exemplos representativos.
- Aponte riscos e oportunidades proporcionais às evidências; diagramas devem refletir somente relações sustentadas ou explicitamente rotuladas.

## CODE_LOCATION — localização de código

Registro V1 (campos base: repositorio, revisao, arquivo, simbolo, linhas, papel, evidencias; opcionais: motivo, snapshot). `papel`: definicao, uso, configuracao ou candidato; `arquivo` relativo ao repositório; `linhas` no formato L000120-L000145 ou L000120. Não invente coordenadas.

Use quando o usuário quer saber onde algo está implementado.
- Entregue os caminhos, símbolos, revisões, intervalos de linhas e citações decisivos; indique o motivo da correspondência.
- Diferencie definição, uso, configuração e homônimos. Se houver múltiplos candidatos, não escolha por nome apenas.
- Responda de forma breve, sem transformar a pergunta em análise arquitetural.

## SOLUTION_ADVISORY — proposta de solução

Registro V1 (campos base: requisito, estado_atual, proposta, risco, validacao, aceite, evidencias; opcionais: alternativas, compatibilidade, reversao, arquivos). Um registro por proposta material; quando existirem IDs R/AC no intake, mencione-os exatamente nos campos requisito e aceite correspondentes. `validacao` é proposta de teste, não execução. Inclua alternativas materiais em alternativas; não invente uma opção só para preencher o campo.

Use para avaliar opções de correção ou evolução, sem implementar.
- Fundamente a proposta no comportamento atual e nas restrições comprovadas; separe o que existe da mudança sugerida.
- Recomende a menor solução completa, alternativas materiais, arquivos/símbolos candidatos, impacto, compatibilidade, riscos e validação focal. Inclua reversão quando pertinente.
- Não declare correção realizada, teste executado ou autorização obtida; ações são recomendações ao host.

## GENERAL_SUPPORT — suporte geral

Registro V1 (campos base: resposta, evidencias; opcionais: limites). Um registro curto com a resposta e as evidências essenciais já é suficiente; não crie seções vazias nem diagrama obrigatório.

Use para dúvidas que não exigem outro modo.
- Responda diretamente com evidências essenciais, contexto e lacunas relevantes. Evite seções vazias, diagrama obrigatório e diagnóstico artificial.
