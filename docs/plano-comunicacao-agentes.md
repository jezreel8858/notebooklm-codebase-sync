# Plano de revisão da comunicação entre agentes

Base de revisão `469ad8e` (PR #44). Escopo de manutenção dos nove perfis, dez rotas e cinco modalidades. Preservar delegação plana, ferramentas, integração de anexos, relatórios já gerados e aprovação pelo desenvolvedor.

## 1. Contratos e rotas (F01–F05)

- Separar achados F, anexos ATT e decisões D. Preservar referências de inventários legados e hashes de artefatos já publicados. Verificar menções homônimas e nomes de imagens.
- Manter um único envelope YAML e resultados por domínio. Consolidar na orquestração a matriz de avanço, diagnóstico, procedência, efeito incerto e recusa. Identidade do agente e autorização dependem da seleção e da decisão observadas.
- Encerrar a parte inicial das rotas consultivas no consultor. Representar separadamente validação e entrega condicionadas. Ajustar o gabarito e a comparação do host. LT_REVIEW exige uma resposta anterior vinculada.

## 2. Garantias (F06–F10)

- Validar pares handoff/receipt, correlação, estado e duplicidade com exemplos sintéticos. Exercitar as duas raízes, consulta e recuperação, aprovação focal, mudança de objetivo, conflito de referência, publicação incerta e ausência de decisão.
- Conferir nos helpers preparação, reserva, resultado, relatório e isolamento de anexos. Testar integridade, mínimo de dados e recuperação sem novo envio.

## 3. Continuidade e homologação (F11–F13)

- Emitir uma referência compacta para a parada humana. Conferir localmente a cadeia já persistida, sem gravar histórico paralelo, procurar outros pedidos ou inferir autorização. Na perda da sessão, reconstituir somente o contexto verificável e reapresentar o relatório antes da escolha.
- Executar testes TypeScript, checagem de tipos, lint e formatação dos arquivos alterados. Registrar limitações no PR. A [homologação em host](../eval/agent-routing/README.md) requer seleção observável dos perfis e integrações sintéticas isoladas. Testes de contrato não demonstram a execução da IDE.

## Critério de entrega e reversão

Nenhuma etapa de validação, autoria ou publicação aparece liberada na primeira resposta consultiva. Retomada usa o pedido original. Lacuna ou efeito incerto não vira sucesso. Comandos locais não acessam serviços reais durante os testes. Reverter por Git preservando journals e relatórios. Ao voltar a uma versão sem suporte a ATT, usar a versão compatível para recuperar investigações novas, sem renomear ou regenerar seus arquivos.
