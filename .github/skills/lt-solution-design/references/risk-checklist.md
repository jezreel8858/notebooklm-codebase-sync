# Checklist de qualidade proporcional

Selecione somente tópicos que podem mudar a decisão técnica. Não transforme o checklist em preenchimento de burocracia.

| Área | Questões que merecem evidência |
| --- | --- |
| Arquitetura | Mecanismo existente serve? Fronteiras, coesão, acoplamento, reuso, responsabilidade, complexidade e dependências. DDD, Adapter ou outros patterns só quando resolvem um problema concreto. |
| Contratos e integrações | Compatibilidade de API/schema/evento, versionamento, timeout, retry seguro/idempotência, erro, ordem, duplicação, correlação, consumidores, ambientes, chamadas legadas. |
| Dados | Autoridade e ciclo de vida do dado, validação, cardinalidade, migração, consistência, transações, rollback, concorrência, integridade, privacidade. |
| Segurança | Autenticação, autorização por operação/tenant, validação de entrada, confidencialidade, menor privilégio, exposição de logs e credenciais, fronteiras de confiança. |
| Desempenho e confiabilidade | Custo de consulta, latência, volume, limites, falhas transitórias/permanentes, backpressure, degradação e observabilidade. Não invente SLO ou escala. |
| UX e operação | Estados de carregamento/erro/vazio, acessibilidade e mensagens quando UI; métricas/logs, operação, configuração, implantação incremental e reversão quando aplicável. |
| Testabilidade | Teste de comportamento, dados de fixture, regressão, mocks no limite correto, integração entre sistemas, critérios mensuráveis, impacto em CI. Não exija suíte completa local. |

Para decisões relevantes, compare opções com critérios: atendimento aos requisitos, aderência ao código, complexidade de manutenção, compatibilidade, riscos e reversibilidade. Não escolha tecnologia apenas pela popularidade. Quando faltar informação para uma decisão irreversível, recomende spike ou condição em vez de assumir.

Para incidentes, use investigação causal: sintomas → caminho observado/possível → hipótese → evidências favoráveis e contrárias → teste discriminante → proposta. Para solução nova, use critérios de comportamento primeiro, depois plano e verificações, respeitando o princípio de evidência antes da declaração de conclusão. Não execute a mudança.
