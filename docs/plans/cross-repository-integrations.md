# Mapa de integrações entre projetos

## Mandato, baseline e resultado

O mantenedor autorizou em 10/12/2026 elaborar o plano, implementar a feature completa,
abrir PR e integrar em `develop` após aprovação dos checks e da revisão técnica.
Baseline: `984779c0a3ef988ac6015b69e7f854be6a4d20c3`.

A feature acrescenta fatos e relações HTTP/RabbitMQ verificáveis às fontes de contexto
de cada projeto. O gerador distingue código, contrato, configuração e lacunas.
A análise estática não comprova execução em produção nem garante o acerto do modelo.

## Diagnóstico e decisões

O CodeGraph atual analisa um snapshot por projeto, sem reconciliar interfaces de rede.
Os workers geram e publicam imediatamente. O cache anterior considera somente a revisão
local, de modo que uma alteração no destino não invalidaria uma referência na origem.

1. Separar preparação, reconciliação por notebook/ambiente e conclusão/publicação.
   Preparar projetos em paralelo; manter o mutex de publicação por notebook, semaphore
   de uploads, journals, retomada de pendências e preservação de fontes anteriores.
2. Usar TypeScript Compiler API para TS/JS, `java-parser` CST para Java e `yaml` AST para
   configuração/contratos, todos sem executar código analisado e sem dependências nativas.
   Manter CodeGraph para relações internas. Não instalar outro banco de grafos.
3. Extrair exclusivamente arquivos selecionados pelo Repomix; preservar verificação de
   bytes, snapshot, linhas físicas, exclusões e checagem de segurança. Não ler `.env`
   ou configurações externas implicitamente para resolver o ambiente analisado.
4. Relações incluem evidências das pontas e configuração disponível, regra aplicada,
   identidades e revisões. Estados: `resolved`, `ambiguous`, `unresolved`, `unsupported`.
   Uma declaração de contrato não prova implementação nem implantação.
5. HTTP exige identidade de serviço/base URL, método e rota compatíveis. Prefixos
   públicos configurados são removidos antes de comparar com a rota do endpoint.
   Restrições desconhecidas e expressões dinâmicas não podem gerar resolução afirmativa.
6. AMQP exige broker lógico e vhost conhecidos. Aplicar semântica de exchanges direct,
   topic, fanout e padrão; considerar binding e consumidor. Fanout e múltiplos consumidores
   representam destinos possíveis, não execução garantida. Padrões ausentes são diagnósticos.
7. Contratos OpenAPI e AsyncAPI existentes são entradas auxiliares; referências externas
   não são buscadas automaticamente. Perfis e propriedades conflitantes permanecem explícitos.
8. Armazenar cache local de fatos com identidade da geração base e checksum, validando
   o schema na leitura. Quando necessário renderizar novamente, materializar o snapshot
   e revalidar todas as evidências contra os arquivos selecionados. A projeção incorpora
   revisões externas; alterações em B podem alterar o documento de A.
9. Manter catálogo JSON local por notebook/ambiente e relatório separado de publicação.
   Não declarar a coleção remota consistente se houver projetos ausentes, excluídos da
   execução ou com publicação pendente. Não há transação remota de múltiplos projetos.
10. Inserir seção `Integrações` no Markdown de contexto e considerar todo o conteúdo nos
    limites existentes de palavras/bytes/transporte. Não criar fonte por protocolo, endpoint
    ou diretório; nomes públicos continuam limpos. O catálogo JSON não é enviado.

## Contratos e configuração

`src/domain/integration.ts` define configurações, evidências, fatos, relações, projeções e
catálogos tipados. `integrations` é herdado de defaults/grupo/repositório:

- `enabled`: ativo por padrão; exige seleção de código para extrair fatos.
- `environment`: `default` por padrão; arquivos de perfil só entram no ambiente selecionado.
- `serviceId`: slug do projeto por padrão; identidade lógica explícita quando necessário.
- `httpBaseUrls`: bases públicas explícitas sem credenciais, query ou fragmento.
- `properties`: overrides não secretos, sem interpolar/executar expressões da aplicação.
- `rabbitmq.broker` e `virtualHost`: desconhecidos até disponíveis na configuração autorizada.

Aliases manuais são identificados como configurações e incluídos no fingerprint; não recebem
coordenadas de arquivo inventadas. Dados de runtime/produção não são inferidos de nomes.

## Frentes de implementação e arquivos

| Frente | Responsabilidade | Território |
| --- | --- | --- |
| Coordenação | Contratos, configuração, orquestração, cache, embalagem, documentos, PR/CI | `src/domain/*`, `src/application/pipeline/*`, `src/application/generation/artifacts.ts`, `src/application/integration/collect.ts`, `src/infrastructure/integration/cache.ts`, configuração, README e plano |
| Java | Controllers, clientes identificáveis, publicadores, listeners e topologia Spring AMQP | `src/infrastructure/integration/java*.ts`, `test/integration-java.test.ts` |
| TS e configuração | Angular/TS, propriedades e perfis, OpenAPI/AsyncAPI, coordenadas compartilhadas | `src/infrastructure/integration/{source,typescript,configuration,contracts}.ts` e testes correspondentes |
| Reconciliação | Regras HTTP/AMQP, validação, renderização limitada e casos negativos | `src/application/integration/{reconcile,render,validate}.ts`, testes de reconciliação/artefatos e fixtures de avaliação |

## Verificações focais e critérios de aceite

- HTTP: composição classe/método; serviço correto entre rotas homônimas; placeholders;
  constraints; aliases públicos; ausência de configuração; nenhum match por string isolada.
- RabbitMQ: direct/topic/fanout/padrão; broker/vhost distintos; binding ausente; constantes;
  consumidores múltiplos; expressões dinâmicas e padrões não suportados.
- Extração: comentários e strings não são chamadas; referências locais válidas; nenhum
  arquivo fora da seleção; contratos declarados não convertidos em chamadas implementadas.
- Proveniência: repo/snapshot/commit, hash, arquivo, linhas e trecho literal verificáveis.
- O empacotamento separa código e contexto, divide cada categoria só no limite e preserva os metadados.
- Pipeline: barreira entre extração e publicação; mudança somente em B atualiza A;
  execução idêntica não repete uploads; cache corrompido é descartado; falha de um projeto
  conserva cobertura parcial e fontes antigas; pendências continuam retomáveis.
- Configuração: herança previsível, validação de tipos e aliases, controles para desabilitar.
- Avaliação: adicionar corpus de vários projetos e roteiro de comparação no Gemini;
  validar referências mecanicamente, mantendo revisão semântica e respostas reais separadas.

Executar localmente apenas testes novos/afetados e verificações estáticas. A suíte ampla
será executada pelo GitHub Actions em Windows/Linux e Node 22.18/24. Abrir PR depois das
validações focais; acompanhar checks, corrigir causas confirmadas e obter revisão independente
dos componentes implementados antes do merge autorizado.

## Escopo e limites

Esta entrega cobre padrões HTTP e Spring AMQP suportados pelos extratores e contratos
publicáveis. Wrappers desconhecidos, reflexão, SpEL, gateways arbitrários e protocolos ainda
não implementados não são afirmados como resolvidos. OpenTelemetry, acesso a produção,
GraphRAG próprio e garantias de acerto do LLM ficam fora desta feature.

## Riscos, compatibilidade e rollback

A mudança no gerador invalida gerações anteriores uma vez; manter estado e artefatos para
retomada. Preservar manifestos existentes e atualizar a identidade das novas gerações.
Configuração de integrações pode ser desabilitada sem remover código/grafo/índice.
O plano não amplia silenciosamente a seleção para arquivos potencialmente secretos;
documentar inclusão explícita de contratos/configs. Rollback por revert do PR, preservando
o estado de publicação e os arquivos de recuperação. Não simular respostas do Gemini como
validação real da qualidade do modelo.

## Implementação e revisão

As três frentes de extração/reconciliação foram implementadas em paralelo à integração da
pipeline. Revisão cruzada entre agentes cobre coerência semântica, proveniência e retomada.
Os testes focais da pipeline confirmam atualização de A quando somente B muda, reutilização
sem uploads duplicados, descarte de cache corrompido, retomada após falha remota e cobertura
parcial para projetos filtrados ou com extração desabilitada. A fixture de publicação legada
exercita explicitamente `integrations.enabled: false`; os novos testes exercitam o modo ativo.

O protocolo em `eval/integrations/README.md` fornece um ensaio reproduzível e critérios para
comparação de respostas reais. Não houve consulta a uma conta Gemini nem avaliação de
assertividade do modelo durante a implementação. O PR registra os resultados estáticos,
focais, revisão técnica e os checks amplos que condicionam o merge autorizado.
