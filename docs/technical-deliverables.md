# Entregáveis técnicos — Markdown e Jira

A autoria e publicação são etapas posteriores às investigações, não novos processos de arquitetura. A adaptação usa [documentation-writing-patterns do Deep Agents](https://github.com/jezreel8858/deep-agents-copilot/blob/ab30431b01811ccad950d9d4353a7385629ba4c9/.github/skills/documentation-writing-patterns/SKILL.md), [jira-writing-patterns](https://github.com/jezreel8858/deep-agents-copilot/blob/ab30431b01811ccad950d9d4353a7385629ba4c9/.github/skills/jira-writing-patterns/SKILL.md), materialização pelo docs-engineer e segregação de escrita Jira. Não importamos gates físicos de planejamento, pr-gatekeeper ou microtarefas compulsórias.

## Uso

| Pedido | Modalidade | Efeito |
| --- | --- | --- |
| Explique ou elabore solução técnica | CHAT | Parecer no chat. |
| Formate o parecer como história/bug/task | JIRA_DRAFT | Texto formatado, sem escrita. |
| Gere um .md deste parecer | MARKDOWN_FILE | Arquivo local verificado. |
| Atualize summary/description de PROJ-123 | JIRA_UPDATE | Prévia, autorização e atualização de campos exatos. |
| Crie estas duas subtasks em PROJ-123 | JIRA_CREATE | Tipos/campos/pai verificados, prévia e criações individuais autorizadas. |

O router retorna route_id + delivery_mode; a raiz resolve o par no [catálogo](../.github/agents/catalog.yaml). Se já houver dados/parecer válidos, DIRECT evita nova investigação. Se precisar de solução técnica, a rota LT mantém preparação de prompt, consulta única NotebookLM e validador. A raiz despacha docs-engineer, depois jira-publisher somente para publicação. PREPARE e APPLY são duas fases do mesmo especialista, com aprovação específica entre elas quando necessária; não há delegação recursiva.

## Markdown e formatação Jira

- docs-engineer aplica [redação documental](../.github/skills/documentation-writing-patterns/SKILL.md), com templates de ADR, runbook, solução, plano, integração, regras de negócio e outros. Para Jira, [redação de cards](../.github/skills/jira-writing-patterns/SKILL.md) seleciona seções de épico, história, task, subtask, bug, enabler ou spike. Critérios testáveis e referências preservam requisitos e readiness, sem inventar dados.
- Documentos corporativos ficam por padrão em `.pipeline-runtime/deliverables/`, ignorada pelo Git, na raiz do workspace. Criação/edição exige ferramentas nativas com destino verificável; crie o diretório pelo editor se necessário. Edição de documento existente precisa de caminho exato; não sobrescreva outro pedido. Para arquivos versionados ou clones, use manutenção separada autorizada.
- [Formatação](../.github/skills/jira-writing-patterns/references/formatting.md) distingue Markdown, ADF Cloud e wiki Server/DC, inclusive tradução desativada. Títulos, listas, tabelas curtas e código portável são padrão; macros e Mermaid dependem de suporte. Read-back textual não comprova renderização.
- Atualização focal que exige preservar mídia/formatação bloqueia se o MCP só devolver representação com perda não avaliável. Substituição completa é possível mediante prévia integral e autorização específica, sem ocultar riscos de conversão. Não limpe campos, anexos ou vínculos por conveniência.

## Integração Jira de escrita (opcional, desabilitada por padrão)

Mantenha o servidor existente `mcp-atlassian` de leitura com READ_ONLY_MODE=true e filtro de projetos. Configure **uma instância separada** com alias local `mcp-atlassian-write`, mesma instância Jira autorizada, credencial de menor privilégio adequada a criar/editar somente nos projetos permitidos. Não copie credenciais para o Git nem altere .env da pipeline. Use a versão homologada do servidor e o mecanismo local de configuração MCP do IntelliJ.

Exemplo de variáveis da integração dedicada (projeto fictício; configuração local do servidor, não .env da pipeline):

```dotenv
READ_ONLY_MODE=false
JIRA_PROJECTS_FILTER=PROJ
ENABLED_TOOLS=jira_get_issue,jira_get_project_issue_types,jira_get_create_fields,jira_create_issue,jira_update_issue
```

Atribua os aliases `mcp-atlassian-write/jira_*` específicos somente a jira-publisher; não habilite wildcard. Não acrescente escrita ao source-discovery nem aos roots. Confirme READ_ONLY_MODE efetivo, escopo, identidade da conta, schema e modo de markup realmente anunciados. Se a instância não permitir a mesma seleção ou houver herança de ferramentas que impeça controlar efeitos, não habilite escrita na sessão de investigação. Use sessão dedicada do publisher com ferramenta/credencial de menor privilégio, prévia íntegra e aprovação real pelo host quando suportada, ou entregue apenas o rascunho. O frontmatter é instrucional, não uma sandbox nem garantia de isolamento.

## Protocolo e limitações

A [publicação](../.github/skills/jira-mcp-usage/references/publication-contract.md) separa proposta, prévia, autorização, aplicação e read-back. Só os campos summary/description podem ser atualizados; criação aceita título, descrição, tipo confirmado e parent necessário. Campo obrigatório adicional sem suporte bloqueia com lacuna. Criação de até cinco itens explicitamente delimitados, sem bulk; pare ao primeiro resultado indeterminado. Não há delete, transição, comentário, worklog, anexação ou atribuição automática.

Prévia não autoriza escrita. Aprovação específica já dada para valores exatos pode ser reaproveitada; caso contrário, confirme a prévia integral. Reconfira baseline antes de escrever; se mudou, não sobrescreva. O MCP verificado não oferece CAS neste contrato; existe janela residual de concorrência. Em timeout/efeito incerto, reconcilie somente por leitura, sem replay automático. Se resultado não puder ser verificado, não declare sucesso. Não há journal novo de publicação Jira: continuidade depende de prévia/recibos integrais na sessão. Não use esse fluxo para operações que exigem garantia de atomicidade, perda zero ou repetição idempotente não disponível.

## Homologação

Execute os [cenários sintéticos](../eval/technical-deliverables/README.md) em workspace e projeto Jira de teste autorizados. Verifique ferramentas/credenciais e restrições antes da primeira escrita, renderização real e preservação de campos. Os testes de roteamento conferem estrutura e composição, não chamadas à instância corporativa nem o comportamento do LLM. Nenhuma dependência nova ou alteração da pipeline de indexação é necessária.
