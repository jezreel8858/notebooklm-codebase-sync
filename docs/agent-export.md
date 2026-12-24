# Exportação de agentes Copilot

O comando prepara um pacote local para revisão e instalação manual. Use uma cópia confiável do projeto com Git, Node na versão de `package.json` e dependências instaladas. Escolha um diretório novo, em pai local existente, autorizado e exclusivo, fora do repositório de origem. Use a grafia canônica do diretório pai. No Windows, um caminho abreviado como `RUNNER~1` pode resultar em `EXPORT_REDIRECT`. Confira a pasta autorizada e use seu nome completo. Exemplos em PowerShell, com destinos ainda inexistentes.

```powershell
npm run agent:export -- code-reviewer --mode standalone --out "$env:TEMP/revisao"
npm run agent:export -- docs-engineer --mode standalone --out "$env:TEMP/redacao"
npm run agent:export -- docs-engineer --mode governed --out "$env:TEMP/redacao-governada"
npm run agent:export -- docs-engineer --mode governed --out "$env:TEMP/redacao-governada" --verify
```

Antes de integrar, repita o comando exato com `--verify` no checkout confiável. A verificação recalcula o pacote esperado a partir da mesma revisão e dos mesmos arquivos locais. Compara inclusive o manifesto, recusa alterações, ausências, redirecionamentos e arquivos extras. Não importa módulos, configurações ou caminhos do pacote. A exportação não escreve no workspace consumidor nem instala servidores.

## Instalação e segurança

1. Valide a origem. `manifest.json` identifica o schema `agent-package-v1`, HEAD Git de origem, modo, perfil, modelo, ferramentas requeridas, dependências e SHA-256 dos arquivos UTF-8 em LF, incluindo `INSTALL.md`. O manifesto não assina a autoria. Modificações locais podem mudar os digests na mesma revisão. Para distribuir, use uma revisão limpa e revisada.
2. Leia `INSTALL.md`. Revise as políticas de destino, inclusive `AGENTS.md`, instruções Copilot, configuração MCP, disponibilidade do modelo e permissões efetivas. Restrições do perfil dependem do host e do isolamento real do território. Sem esses controles, bloqueie. Não importe credenciais, estado de execução ou permissões de outro ambiente.
3. Compare os caminhos de `.github/` declarados em `files` com o destino. Integre manualmente apenas os ausentes, preservando a estrutura relativa. Reutilize arquivos idênticos. Em colisão ou política incompatível interrompa a instalação. Preserve arquivos globais e ferramentas do consumidor.
4. Confirme a descoberta do perfil no Copilot e as capacidades reais em um projeto isolado. Teste também a negativa de escrita e de acesso fora do território antes do uso com dados reais. Para reverter, retire apenas os arquivos novos do pacote que não sejam compartilhados.

Não use um diretório compartilhado com escritores concorrentes. Uma falha de E/S pode deixar um diretório incompleto. Preserve-o para inspeção, corrija a causa e escolha um destino novo. Nunca instale sem verificação bem-sucedida.

## Independente

Escolha explicitamente o perfil com sufixo `-standalone` para uma demanda independente, sem investigação durável vinculada. Em caso de falha de MCP ou dúvida sobre o vínculo, volte ao controlador. O pacote declara somente `read_file`, sem terminal, escrita, delegação ou rede. Os dois perfis devolvem texto no chat e usam os procedimentos técnicos compartilhados das respectivas skills. O consumidor dispensa Node, MCP, SQLite, catálogo, Workflow Contract e mapas governados. O vínculo independente vem de `references/standalone.md`, separado do bootstrap do perfil normal.

| Perfil | Entrada de exemplo | Resultado esperado |
| --- | --- | --- |
| `code-reviewer-standalone` | Revisar um diff textual completo fornecido em leitura com base, destino, origem, caminhos autorizados, critérios e evidências de teste | Parecer com achados localizados, impacto, revisão e limitações. Bloquear revisão divergente ou não comprovada |
| `docs-engineer-standalone` | Redigir ADR para a equipe com fatos autorizados, origens, contexto, decisão, alternativas e riscos | Rascunho Markdown com fontes, status e pendências. Não publicar nem gravar |

## Governado

O pacote requer runtime deste projeto previamente instalado em revisão compatível. Ele usa o perfil normal, as skills técnicas e as mesmas restrições do fluxo de [orquestração](agent-orchestration.md). O manifesto declara o restante como dependências externas, incluindo versão Node, scripts npm por digest da string do comando, contratos, binding de Pre-fetch, catálogo e cada instrução exigida com SHA-256 após normalização para LF.

Ao gerar e ao verificar, o exportador confere as fases do perfil com o plano e recalcula o [mapa de leitura alternativa](agent-registry.md) do próprio agente. O arquivo `docs/agent-prefetch/<id>.md` fica no runtime e seu digest em `dependencies.runtime.requires_lf_sha256`. Mapa ausente ou divergente impede a operação. Corrija a fonte canônica e regenere o mapa na origem antes de exportar novamente.

Confira `dependencies.runtime` contra a instalação autorizada, inclusive o fingerprint global do servidor e os hashes de instruções. Execute a verificação abaixo no runtime confiável para comparar o fingerprint com `workflow_contract_sha256`.

```powershell
node --input-type=module -e "import {workflowContractHash} from './tools/workflow-contract-version.ts'; console.log(workflowContractHash())"
```

O host deve dispor de Context Mode, `workflow-contract`, ferramentas do frontmatter e helpers declarados. O controlador precisa de uma reserva com `can_dispatch=true`. O especialista recebe `context_ref`, lê o contexto autorizado, submete o recibo e devolve `result_ref` à raiz. Aguardar o registro no ciclo durável. Sem versão, vínculo ou capacidade compatível, interrompa o despacho.

## Declarar outra exportação

No [catálogo](../.github/agents/catalog.yaml), o bloco opcional `portable` indica `skill`, o perfil de leitura `standalone` em `references/standalone.md` e os nomes de scripts npm requeridos em `helpers`. Separe a técnica das regras do host. O perfil independente declara nome com sufixo `-standalone`, descrição e somente `read_file`. O modelo vem do perfil governado. Não adicione configuração proprietária ao frontmatter.

Declare a skill e suas referências no Pre-fetch do agente. No perfil governado, mantenha os gatilhos das fases e o caminho literal do próprio mapa. Gere-o com `npm run agent:prefetch:generate` e valide com `npm run agent:prefetch:check`. Use links Markdown locais explícitos como `[modelo](references/modelo.md)` na skill e `[outro](outro.md)` entre referências irmãs. O exportador percorre apenas esse conjunto, não aceita dependências implícitas, ciclos ou navegação para fora da skill. Links remotos, definições indiretas e parâmetros de URL são recusados. Os controles estruturais não detectam todo conteúdo sensível em texto livre. Versione e revise esses arquivos como instruções públicas, sem dados privados. Teste as duas modalidades e os limites do host.

## Verificação sintética

Execute `node --test test/export-agent.test.ts`. As fixtures usam diretórios temporários fora da origem, validam hashes e dependências e simulam uma revisão em leitura e uma redação de ADR. Os exemplos de saída são montados por código de teste. Não medem inteligência de modelo nem comprovam funcionamento no Copilot IntelliJ.
