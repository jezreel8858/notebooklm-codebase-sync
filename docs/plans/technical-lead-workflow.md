# Plano — frente de liderança técnica

Base: develop após integração do PR #19 (acb886f441ffb8820f89fb8a9f045e29270efed0). Objetivo: solução técnica consultiva de demanda Jira, fundamentada na consulta Gemini e confrontada com código local, separada do suporte.

## Decisões
- Adicionar lt-root e lt-code-validator; compartilhar notebooklm-consultant para manter três papéis no fluxo LT e evitar multiplicação de agentes. Definir modelos com custo proporcional; não prometer enforcement do host.
- Quatro skills específicas, referências seletivas; reutilizar grounding/terminal sem alterar o transporte de consulta.
- Jira read-only opcional; intake colado funciona sem MCP. Skill canônica jira-mcp-usage limita campos, comentários, JQL, escopo, paginação, chamadas e reuso; configuração do servidor complementa os limites instrucionais. Nunca escrever no Jira ou nos clones.
- Helper local de inventário e validação mecânica em tools/, sem novos pacotes nem mudanças no gerador. Validação semântica pertence ao especialista, não ao helper.
- Handoff: requisitos R/AC, consulta única, parecer local com ledger e readiness, entrega humana. Não usar o fluxo para implementação.

## Entregas e aceite
1. Perfis e instruções: suporte existente preservado, fluxo LT separado, tools delimitadas, modelo no frontmatter dos três participantes.
2. Skills: demandas Jira reais com coleta mínima, projeção explícita, recibo de cobertura e handoff sem payload bruto, investigação e candidatos, revisão contrária no código, solução e testes rastreáveis. Falha externa e incerteza não são sucesso.
3. Helper: inventário por notebook/configuração, vínculo identidade/clone/revisão, blob Git e snapshot local com hash; entrada e saída limitadas, sem Git mutativo/rede ou acesso arbitrário. Testes positivos e negativos.
4. Guia e homologação: modelos/aliases, casos de revisão, alucinação, cobertura e segurança; comportamento real do IntelliJ/Gemini explicitamente pendente até ensaio.

Validação: testes focais do helper e checks do projeto no Actions; não executar suíte de projetos corporativos. Escopo não inclui mudar publicação, credenciais, Jira remoto ou fontes. Revisar no PR dedicado à feature.
