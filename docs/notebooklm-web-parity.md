# NotebookLM Web Parity — plano e operação experimental

Baseline: develop `487b46c546203692eaf00f10b92198c8f9b75cc5`.

## Diagnóstico e decisões

O helper existente já envia uma consulta nova, todas as fontes por padrão, timeout de 300 s (30–600), recebe uma única resposta JSON-RPC, preserva answer/evidence, reserva atomicamente e recupera sem nova submissão. O [upstream 0.18.2](https://github.com/jacob-bd/gemini-notebook-mcp-cli/blob/v0.18.2/src/notebooklm_tools/mcp/tools/chat.py) não expõe modelo/nível de pensamento no notebook_query; [o serviço](https://github.com/jacob-bd/gemini-notebook-mcp-cli/blob/v0.18.2/src/notebooklm_tools/services/chat.py) resolve as fontes e chama o cliente com orçamento de tempo. Isto não comprova modelo inferior, truncamento no servidor ou paridade com a interface web. A estabilidade de texto isolada é insuficiente: [a integração web arquivada](https://github.com/PleasePrompto/notebooklm-mcp/releases/tag/v2.0.0) registra mudanças de seletores e respostas intermediárias. Não reutilizamos técnicas de evasão dessa integração.

- T01: preservar MCP e revisar contrato upstream, distinguir captura de qualidade semântica.
- T02: seleção explícita pelo operador via CONSULT_PROVIDER; MCP permanece default; sem auto/fallback.
- T03: Playwright opcional, Chrome instalado, perfil exclusivo local, login manual; sem exportar/importar cookies.
- T04: adaptador interno stdio reutiliza timeout, cancelamento e limite do helper. Confirma notebook, conversa nova, todas as fontes selecionadas, pergunta e uma tentativa de submissão.
- T05: exige novo par de mensagens, marcador de conclusão dentro da resposta, input ocioso e três observações estáveis; timeout bloqueia. Não considere isso homologação do DOM atual.
- T06: preserva texto renderizado, blocos de código e marcadores de citação; não declara Markdown original ou mapa número → source_id. Resultado web PARCIAL por construção até validação da extração; nunca fabrica evidência.
- T07: erros categorizados e sem retry automático. Cancelamento do processo usa o mecanismo já existente. Estado incerto mantém a reserva. O provedor é registrado no journal e na projeção.
- T08: benchmark pareado offline (ver eval/notebook-web-parity). Comparar qualidade, integridade e latência contra código da mesma revisão.
- T09: documentação de setup, operação, rollback e limitações.
- T10: testes focais simulados e CI; homologação autenticada em ambiente autorizado é obrigatória antes de promoção.

## Instalação opcional (operador)

Use somente se permitido pelas políticas do Google e do ambiente. Não use perfil pessoal principal, não automatize senha/MFA, não contorne CAPTCHA, acesso ou limites. Se o navegador/conta recusar a operação, pare. Instale o Chrome por canal aprovado da organização.

```sh
npm install --prefix .pipeline-tools/notebooklm-browser --no-save --no-package-lock --ignore-scripts playwright@1.66.0
node tools/consultation-browser-worker.ts login
```

Entre manualmente na conta correta na janela aberta; pressione Enter para fechar. O perfil persiste em `.pipeline-runtime/notebooklm-browser/profile`, ignorado pelo Git. Proteja esse diretório como credencial, não sincronize, copie ou envie seu conteúdo. Não execute login e consulta simultâneos. Não há dependência adicional obrigatória, instalação automática, navegador remoto, serviço HTTP ou alteração na publicação de fontes.

No notebook de teste, confirme que todas as fontes estão selecionadas, que há um controle visível "New chat"/"Nova conversa" (ou histórico com esse controle) e que o botão de copiar aparece somente no fim de uma resposta. O adaptador é conservador: se não reconhecer o controle, se houver histórico não zerado ou não reconhecer a seleção das fontes, bloqueia. Não apaga conversas, não altera a configuração do chat e não marca fontes automaticamente. Seletores candidatos estão centralizados em consultation-browser-ui.ts; não foram verificados nesta sessão contra a interface autenticada atual.

Edite **apenas como operador** o .env local:

```dotenv
CONSULT_PROVIDER=browser
```

Use o mesmo comando de consulta existente. O consultor não ganha ferramentas, não lê o perfil e não escolhe o provedor. Para teste manual, crie um ID independente e o pedido local conforme [guia](copilot-notebook-support.md). Não reexecute o ID já reservado para trocar de provedor. Para reverter, remova CONSULT_PROVIDER ou configure mcp. A recuperação de IDs anteriores é independente da configuração atual.

## Diagnóstico e limites

BROWSER_START: Playwright/Chrome/perfil indisponível; BROWSER_AUTH_REQUIRED: sessão redirecionada para login; BROWSER_TARGET: destino diferente; BROWSER_FRESH_CHAT: conversa nova não comprovada; BROWSER_SOURCES: seleção não comprovada; BROWSER_UI: interface incompatível/efeito incerto; BROWSER_TIMEOUT: não houve conclusão comprovada. A observação query/reply_received é do adaptador local, não prova de envio/efeito no Google. TIMEOUT, CANCELLED e erros do transporte existente mantêm seus significados. Nunca faça fallback ou retry após reserva, nem trate texto estável como conclusão técnica.

O browser retorna PARCIAL sem truncamento local; o texto renderizado e os blocos de código ficam integralmente no resultado sanitizado dentro dos limites. O formato nativo Markdown, os IDs de citação e a quantidade total de fontes em UI virtualizada não estão comprovados. Se o botão de copiar aparecer antes da conclusão ou os seletores mudarem, o ensaio autenticado deverá rejeitar o adaptador até correção. O estado da interface web não prova nível de raciocínio, modelo ou identidade da conta. Operador verifica conta, plano, notebook, fontes e configuração.

## Aceite para promoção

Rodar os casos pareados do benchmark na mesma conta e snapshot, incluindo perguntas longas, diagrama, múltiplas fontes, contradições, limites e abstenção. Conferir retorno integral e cada citação no código/manifesto; registrar todas as falhas e latências. Não habilitar browser como padrão ou roteamento automático sem ganho verificável e extração homologada. Testes simulados verificam contratos locais, não qualidade do Gemini ou funcionamento da interface atual.
