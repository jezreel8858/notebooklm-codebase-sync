# Plano de unificação da entrada consultiva

Base `ad65b43` de develop, após o PR #45. Os dois perfis têm o mesmo modelo,
ferramentas e contratos. A preferência LT só desempata pedidos ambíguos.
Remover a segunda entrada reduz a escolha inicial e a duplicação de instruções.
O risco está na continuidade de consultas e anexos vinculados à identidade antiga.

## Etapas

1. Manter apenas `agent-root` no catálogo e no host. O router classifica o
   objetivo de cada demanda. Se a dúvida entre investigar e propor solução
   mudar o trabalho, pedir um esclarecimento focal. Preservar intake, requisitos,
   aceites, baseline e validação independente nas rotas LT.
2. Aceitar somente a raiz ativa em novas trocas, preparação, montagem de
   evidências, publicação e submissão. Aplicar as restrições nos helpers e
   na CLI antes dos efeitos. Preservar a referência e os bytes originais
   das consultas históricas de `lt-root`. Permitir conferência e recuperação
   local pelo operador e limpeza explícita de fontes já registradas. Não
   converter o recibo antigo em handoff ativo, autorização ou nova consulta.
3. Sincronizar instruções e exemplos. Após qualquer resposta do NotebookLM,
   apresentar o Markdown autocontido e aguardar decisão do desenvolvedor.
   Manter os limites entre consulta, validação, entrega e implementação.
4. Validar catálogo, contratos, exemplos de roteamento e helpers com dados
   sintéticos. Conferir tipos, lint, formatação e testes focais. Homologar
   separadamente a descoberta no host e integrações externas.

## Critérios de aceite

- Oito perfis, um orquestrador, dez rotas e cinco modalidades de entrega.
- Leitura simples, solução LT, mudança de intenção e ambiguidade seguem
  a intenção atual. A pausa para revisão precede validação e entrega.
- Uma preparação histórica sem reserva não é submetida. Uma com resultado
  pode ser recuperada sem provedor. Trocas de raiz ou hashes são rejeitadas.
- Anexos vinculados continuam verificáveis, sem publicação por identidade
  inativa. A limpeza permanece restrita ao journal e ao consentimento original
  com confirmação do operador.

Para reverter, restaurar a revisão anterior dos perfis, contratos e helpers
em conjunto. A mudança dispensa migração de artefatos, reservas e relatórios.
