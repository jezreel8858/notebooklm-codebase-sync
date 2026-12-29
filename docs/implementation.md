# Da correção sugerida ao PR

Após ler o relatório no agent-root, escolha o recorte. “Valide A03” produz um parecer. “Implemente A03” inclui a validação e, se a solução continuar a mesma, implementação local, testes e revisão independente. “Solicite o PR e aguarde” libera a publicação da revisão aceita em draft. Uma autorização conjunta trata as etapas na mesma ordem. A raiz nunca aprova ou integra o PR.

## Preparação do ambiente

1. Configure uma pasta **existente e privada** em `IMPLEMENTATION_ROOT` na configuração local. Exemplo para Windows, `D:\workspace-development`. Use caminho absoluto real, fora da pipeline, de `repos/` e de outros repositórios Git. Garanta acesso do host somente aos destinos previstos. O helper rejeita redirecionamentos e sobreposição. Sem essa configuração, consultas e pareceres continuam disponíveis.
2. Mantenha a pipeline sincronizada antes de investigar. Configure `CONSULT_STATE_FILE` quando o catálogo precisar localizar o arquivo de estado fora da raiz. Deve apontar para o mesmo estado da pipeline. A integração exige uma publicação confirmada e seleção verificável da rodada. Não rode a sincronização durante resolução ou clonagem.
3. Confira os perfis code-implementer e code-reviewer no host e a capacidade de ler o checkout externo. Somente o implementador edita. Homologue o isolamento de testes e o acesso ao provedor antes da publicação. Os perfis e a CLI controlam o procedimento, sem substituir a sandbox ou autenticar o mandato humano.
4. Use Git com suporte a `ls-tree --format`, origem HTTPS ou SSH com usuário Git e autorização de acesso por ferramentas locais. O isolamento usa o clone local, sem baixar código da rede. O checkout não configura tokens. Se o projeto exige submódulos, links simbólicos ou scripts sem ambiente seguro, interrompa e indique a necessidade específica.

## Identidade e isolamento

O sufixo de `repo-<slug>__<hash>` vem da identidade da tarefa. O helper lê a tarefa da configuração, resolve o caminho e confere a raiz Git e a origem. Nunca componha caminhos pela aparência do título. A seleção registra uma impressão SHA-256 por ID confirmado, incluindo notebook, tarefa, título, digest, geração e snapshot. O checkpoint vincula a seleção da rodada, o resultado e o relatório. IDs temporários, fontes manuais e preparações anteriores sem esse vínculo servem como contexto consultivo. Não autorizam edição.

A confirmação operacional começa em `resolve` e termina no plano de arquivos. Consulte o [contrato e o exemplo de pedido](../.github/skills/code-implementation/references/contract.md). Os comandos abaixo são executados pelos especialistas a partir da raiz da pipeline.

Em G12 local, registre o [mandato da nova investigação](local-artifact-intelligence.md#validação-implantação-e-retorno) e acrescente `--implementation-workflow <UUID de IMPLEMENTATION>` ao final dos comandos. Na reserva de VALIDATE_CODE com intenção IMPLEMENT, use `resolve`, `inventory`, `verify` e `plan`. O parecer completo deve identificar o pedido e os alvos exatos do plano, incluindo arquivos novos. O serviço vincula os campos à etapa IMPLEMENT, que exige `unchanged` e `implementation_authorized` verdadeiros. Somente nessa reserva ativa use `isolate`. Para recuperar ou revisar o checkout, mantenha o UUID da implementação original em `resume` e `inspect`, inclusive em correções posteriores. Incerteza exige reconciliação. Publicação exige autorização própria.

| Sufixo de `npm run --silent lt:evidence --` | Uso |
| --- | --- |
| `resolve <checkpoint>` | Projeta fontes permanentes selecionadas, candidatos, revisão e estado. |
| `plan <pedido>` | Confere identidade, SHA, caminhos e conteúdo, produzindo plan_sha256 para o escopo completo. |
| `isolate <pedido> <plan_sha256> --approved` | Após decisão humana, reserva uma vez e cria clones independentes em diretórios r01, r02 etc. |
| `resume <pedido> <plan_sha256>` | Verifica checkout limpo após interrupção ou antes de uma correção. Não recria o destino. |
| `inspect <pedido> <plan_sha256>` | Confere branches, origens, integridade, commits e diff. Devolve revision_sha256 para testes, revisão e publicação. |

MATCHED_COMMIT exige commit e árvore publicados iguais aos do alvo. MATCHED_CONTENT compara o hash dos arquivos existentes no manifesto local com os blobs de HEAD. Uma diferença de terminação de linha pode impedir equivalência byte a byte. Não converta isso em confirmação automática. Em STALE, AMBIGUOUS ou UNVERIFIED decisivo, informe o motivo e revalide após corrigir a divergência. O estado local não prova a situação remota atual. Não escolha outro repositório silenciosamente.

Uma sincronização que altere a base não elimina o acesso de leitura ao checkout já reservado. Em resume ou inspect com baseline_status REVALIDATION_REQUIRED, preserve os commits e revalide o plano antes de continuar, revisar ou publicar. A reconciliação é somente leitura.

A área `.pipeline-runtime/implementations/` guarda a reserva privada, vinculada ao plano. Cada clone fica sob `IMPLEMENTATION_ROOT/<plan_sha256>/rNN` com branch de trabalho própria. A clonagem local não compartilha objetos nem altera as branches de `repos/`. O helper não faz push, reset ou remoção. Limite de 24 caminhos por plano e 64 commits lineares por alvo. Mudança da seleção, estado, caminho, revisão ou conteúdo pode bloquear a retomada. Preserve a reserva e os clones. Uma clonagem interrompida, divergência da base ou trabalho não identificado requer reconciliação antes de agir.

## Entrega e homologação

O [implementador](../.github/skills/code-implementation/SKILL.md) executa a correção e os testes do projeto. O [revisor](../.github/skills/code-review/SKILL.md) confronta os commits com o parecer e os aceites. Uma correção reinicia os testes e a revisão da nova versão. A publicação requer autorização e uma revisão específica, com PR por repositório e conferência remota. Uma resposta incerta exige consulta em leitura antes de nova ação.

Para homologar no host, use projetos descartáveis com nomes iguais, um snapshot local e uma publicação Git. Teste a aprovação focal, uma mudança de geração, um arquivo fora de escopo, falha de teste, pedido de correção e revisão repetida. Em um provedor de teste autorizado, confira também PR já existente, divergência da base e perda da resposta de criação. Compare a sequência observada aos [casos de avaliação](../eval/agent-routing/cases.yaml). Os testes locais não certificam o despacho do host ou os efeitos remotos.

## Seleção do executor e revisão

Use os [bindings da etapa](agent-architecture.md) para trocar um executor de validação, implementação ou revisão. Preserve o plano autorizado, alvos, revisão, evidências de testes e a independência do revisor. A autorização de implementação não concede publicação de PR. O [revisor independente exportado](agent-export.md) pode examinar evidências fornecidas e devolver parecer no chat. Esse parecer não avança um workflow governado.
