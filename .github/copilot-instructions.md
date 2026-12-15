# GitHub Copilot — contrato do host

Aplique [AGENTS.md](../AGENTS.md). Confirme workspace, revisão confiável, sessão e permissão de armazenamento. Selecione o perfil pelo ID registrado. O mantenedor homologa IDs, modelos e ferramentas em Configure Agents/Tools. O frontmatter não garante isolamento nem confirma a seleção real. Não use wildcard ou agente genérico para substituir perfil ausente.

## Inicialização

O IntelliJ pode não carregar skills automaticamente. Reuse conteúdo integral atual. Desde a primeira leitura nova autorizada e indexável, use `context-mode/ctx_batch` na raiz do projeto. Se faltarem os dois arquivos iniciais, use o comando literal do perfil. Exemplo para a raiz

```json
{
  "commands": ["node tools/agent-context.ts agent-root PFinicio"],
  "queries": ["PFinicio"]
}
```

Troque a chave nos dois campos conforme o gatilho do perfil. Confira agente, origem e todos os blocos numerados até FIM. Se faltar só um dos dois pré-requisitos, leia apenas esse caminho literal autorizado por linhas com marcador e numeração. No servidor PowerShell use `Get-Content -LiteralPath` com `-Encoding utf8`. Não procure arquivos por varredura.

Se o leitor estiver tecnicamente indisponível, aplique G05 antes da leitura alternativa. Exija perfil habilitado, revisão e mapa próprio previamente verificados. Sem comprovação, pare. Use somente o leitor literal permitido pelo host e os intervalos autorizados pela [política de leitura](skills/context-mode-usage/SKILL.md). Falhas de validação nunca habilitam alternativa.

## Entrada e delegação

- Selecione agent-root para suporte, liderança técnica e implementação vinculada. Router First obrigatório pelo seletor nativo. Com `prepare_workflow` disponível, siga o [ciclo durável](../docs/workflow-lifecycle.md) antes do primeiro despacho. Respeite G11 e G12. Em manutenção autorizada da pipeline, siga README, código e testes.
- O provedor local exige ciclo durável e escopos autorizados para leitura e inferência. A recuperação local pode envolver inferência remota. Respeite o provedor fixado pelo serviço e a avaliação humana de cada resposta.
- Só a raiz despacha. Tente o ID canônico quando a ferramenta nativa permitir mesmo sem inventário. Observe o seletor, sem inventar parâmetros ou inferir modelo pelo relato do filho. Em falha, use o diagnóstico de host do perfil.
- Se disponível, `ask_questions` permite ao prompt-engineer esclarecer decisões materiais na própria invocação. A raiz medeia indisponibilidade ou mudança material. Nunca infira autorização.
- Para autoria e publicação use as [integrações dedicadas](../docs/technical-deliverables.md), sem ampliar as ferramentas dos investigadores.

Guias do mantenedor sobre [papéis e roteamento](../docs/agent-orchestration.md), [suporte](../docs/copilot-notebook-support.md) e [liderança técnica](../docs/technical-lead-workflow.md).
