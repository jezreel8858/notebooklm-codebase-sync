# Formatação Jira por host

Contrato verificado na revisão [fdcec2e](https://github.com/sooperset/mcp-atlassian/tree/fdcec2e0ef46613ab7a4116a59278321592746a1) do mcp-atlassian: [conversão cliente](https://github.com/sooperset/mcp-atlassian/blob/fdcec2e0ef46613ab7a4116a59278321592746a1/src/mcp_atlassian/jira/client.py#L342-L380), [parser ADF](https://github.com/sooperset/mcp-atlassian/blob/fdcec2e0ef46613ab7a4116a59278321592746a1/src/mcp_atlassian/models/jira/adf.py#L514), [wiki markup](https://github.com/sooperset/mcp-atlassian/blob/fdcec2e0ef46613ab7a4116a59278321592746a1/src/mcp_atlassian/preprocessing/jira.py#L1010), [schema de update](https://github.com/sooperset/mcp-atlassian/blob/fdcec2e0ef46613ab7a4116a59278321592746a1/src/mcp_atlassian/servers/jira.py#L2370). Não presuma a versão/configuração local.

| Destino | Representação | Entrada |
| --- | --- | --- |
| Jira Cloud via MCP verificado | ADF | Markdown; conversor pode suportar macros Jira; homologar. |
| Server/DC com tradução ativa | Wiki markup | Markdown convertido pelo MCP. |
| Server/DC com tradução desativada | Wiki markup | Wiki markup diretamente conforme schema; não converter duas vezes. |
| Host/versão desconhecido | Não confirmado | Prévia Markdown portátil; publicação depende de formato verificado. |

Prefira H2/H3, negrito discreto, listas, parágrafos curtos, tabelas simples e fences com linguagem. Não use uma tabela para toda a descrição; mantenha critérios legíveis. Evite HTML, checkboxes especiais, menções, painéis e macros não verificadas. Mermaid no Jira é texto salvo se renderizador/plugin comprovado; use ASCII curto ou link autorizado a diagrama real. Em Markdown de repositório, Mermaid é opcional.

Exemplo de recursos ricos do parser Cloud verificado (usar apenas se suportado e homologado, não como exigência):

````markdown
{expand:Detalhes técnicos}
```text
Evidência sintética e sanitizada.
```
{expand}

- Validação: {status:color=yellow|title=Pendente}
````

Em Server/DC, confira tradução e suporte às macros; caso contrário use título, texto e bloco simples. Não invente status de validação; indicador visual não muda estado da issue.

**Preservação:** get_issue pode converter ADF/wiki em Markdown com perda de macros, mídia, tabelas complexas ou semântica. A revisão verificada tenta preservar mídia Cloud no update, mas pode retornar a descrição nova se essa preservação falhar. Isso não garante roundtrip. Atualização parcial que exige preservação fiel deve bloquear se representação atual completa/compatível não puder ser comprovada. Para substituição completa explicitamente aprovada, mostre texto final e riscos de conversão; não esconda perdas conhecidas. Verifique read-back e declare limites de renderização: texto equivalente não comprova aparência visual. Sem aprovação para perda de conteúdo, não escreva. Referência: [update_issue e preservação de mídia](https://github.com/sooperset/mcp-atlassian/blob/fdcec2e0ef46613ab7a4116a59278321592746a1/src/mcp_atlassian/jira/issues.py#L1405-L1421).
