// Public diagnostic vocabulary. No keys, values or parser messages from an untrusted request.
const actions = {
    CORRECT_INPUT: [
        'agent-root',
        'Corrija apenas a entrada do verificador com dados confirmados e revalide antes de despachar.',
    ],
    REQUEST_CORRECTION: [
        'producer',
        'Solicite ao emissor a correção do campo no mesmo retorno, uma vez, sem reexecutar a etapa. Revalide o recibo íntegro.',
    ],
    VERIFY_BINDING: [
        'agent-root',
        'Confira o vínculo com o original e a seleção observada. Suspenda se houver divergência ou faltar prova.',
    ],
    REQUEST_DECISION: [
        'developer',
        'Confira a decisão humana vinculada. Se faltar, solicite-a sem presumir autorização.',
    ],
    RECOVER_PREPARATION: [
        'producer',
        'Confira as condições de recuperação de READY e recupere apenas a projeção uma vez antes de CONSULT.',
    ],
    RECONCILE: ['agent-root', 'Preserve o vínculo e confira o estado por leitura autorizada. Não repita o efeito.'],
    STOP: ['agent-root', 'Suspenda o avanço e preserve a tentativa até resolver o impedimento.'],
} as const;

export const workflowProblems = {
    INPUT_SHAPE: ['input', 'Objeto com apenas os argumentos declarados de check_workflow.', 'CORRECT_INPUT'],
    SUMMARY_REDUNDANT: [
        'summary_redundant',
        'Booleano opcional. Use true somente após confirmar que o resumo não acrescenta informação.',
        'CORRECT_INPUT',
    ],
    OPERATION_UNKNOWN: [
        'operation',
        'validate_route, validate_handoff, validate_receipt ou evaluate_transition.',
        'CORRECT_INPUT',
    ],
    ROUTE_UNAVAILABLE: [
        'route_id',
        'Rota e modalidade com todos os executores habilitados. Confira o catálogo antes de prosseguir.',
        'STOP',
    ],
    ROUTE_UNKNOWN: ['route_id', 'Rota existente no catálogo.', 'CORRECT_INPUT'],
    DELIVERY_UNKNOWN: ['delivery_mode', 'Modalidade existente no catálogo.', 'CORRECT_INPUT'],
    DELIVERY_INCOMPATIBLE: ['delivery_mode', 'Modalidade permitida para a rota aceita.', 'CORRECT_INPUT'],
    STAGES_REQUIRED: [
        'accepted_stages',
        'Prefixo iniciado pela triagem. Use accepted_stage_ids ou accepted_stages no modo legado.',
        'CORRECT_INPUT',
    ],
    STAGES_BEFORE_ROUTER: ['accepted_stages', 'Ausente ou vazia antes da primeira triagem.', 'CORRECT_INPUT'],
    STAGES_ORDER: [
        'accepted_stages',
        'Prefixo exato da rota aceita. Não misture IDs de etapa e nomes de executor. Use IDs para executores repetidos.',
        'CORRECT_INPUT',
    ],
    STAGES_FINISHED: ['handoff.to', 'Nenhum despacho após o fim da fila.', 'CORRECT_INPUT'],
    HANDOFF_SHAPE: ['handoff', 'Objeto com apenas id, from, to, task e payload.', 'CORRECT_INPUT'],
    HANDOFF_ID: ['handoff.id', 'Identificador da tentativa no formato Tn-n-n.', 'CORRECT_INPUT'],
    HANDOFF_ROOT: ['handoff.from', 'A raiz ativa agent-root.', 'CORRECT_INPUT'],
    HANDOFF_AGENT: ['handoff.to', 'Especialista existente no catálogo.', 'CORRECT_INPUT'],
    HANDOFF_STAGE: ['handoff.to', 'Próximo agente indicado por evaluate_transition.', 'CORRECT_INPUT'],
    HANDOFF_TASK: ['handoff.task', 'Tarefa do agente compatível com a rota atual.', 'CORRECT_INPUT'],
    HANDOFF_PAYLOAD: ['handoff.payload', 'Objeto não vazio conforme a etapa.', 'CORRECT_INPUT'],
    HANDOFF_WORKFLOW: ['handoff.payload.workflow', 'Workflow da rota aceita.', 'CORRECT_INPUT'],
    HANDOFF_ROUTE: ['handoff.payload.route_id', 'Mesma rota aceita.', 'CORRECT_INPUT'],
    HANDOFF_DELIVERY: ['handoff.payload.delivery_mode', 'Mesma modalidade aceita.', 'CORRECT_INPUT'],
    HANDOFF_INVENTORY: ['handoff.payload.attachment_inventory', 'true para DISCOVER.', 'CORRECT_INPUT'],
    HANDOFF_KEY: ['handoff.payload.issue_key', 'Chave Jira principal do pedido autorizado.', 'CORRECT_INPUT'],
    HANDOFF_SOURCES: [
        'handoff.payload.sources',
        'Fontes autorizadas contendo a chave principal como referência Jira.',
        'CORRECT_INPUT',
    ],
    HANDOFF_OPERATION: [
        'handoff.payload.operation',
        'Operação CREATE ou UPDATE correspondente à entrega Jira.',
        'CORRECT_INPUT',
    ],
    HANDOFF_INTENT: [
        'handoff.payload.intent',
        'IMPLEMENT somente na validação da rota IMPLEMENTATION.',
        'CORRECT_INPUT',
    ],
    HANDOFF_RETRY: [
        'handoff.payload.retry_not_sent',
        'Ausente ou true somente em CONSULT com não envio comprovado.',
        'CORRECT_INPUT',
    ],
    HANDOFF_REF_ONLY: ['handoff.payload', 'Apenas prepared_ref e, quando permitido, retry_not_sent.', 'CORRECT_INPUT'],
    MESSAGE_REQUIRED: ['message', 'Uma única resposta textual sanitizada do agente observado.', 'CORRECT_INPUT'],
    MESSAGE_FENCE: ['message.envelope', 'Bloco YAML único com receipt na raiz, com ou sem cercas.', 'CORRECT_INPUT'],
    REVIEW_PREREQUISITE: [
        'accepted_stages',
        'Validação LT aceita antes da entrega que a exige, após decisão humana vinculada.',
        'VERIFY_BINDING',
    ],
    HANDOFF_PLAN: ['handoff.payload.plan_sha256', 'SHA-256 do plano autorizado.', 'VERIFY_BINDING'],
    HANDOFF_REVISION: ['handoff.payload.revision_sha256', 'SHA-256 da revisão vinculada.', 'VERIFY_BINDING'],
    HANDOFF_REPOS: [
        'handoff.payload.repositories',
        'Repositórios únicos com base, branch, head, baseline e caminhos válidos.',
        'VERIFY_BINDING',
    ],
    HANDOFF_TESTS: ['handoff.payload.test_runs', 'Testes aprovados em todos os heads da revisão.', 'VERIFY_BINDING'],
    HANDOFF_PASSED: ['handoff.payload.tests_passed', 'true com execuções verificadas.', 'VERIFY_BINDING'],
    HANDOFF_REF: [
        'handoff.payload.prepared_ref',
        'Referência original com somente request_id, sha256 e source_receipt_id.',
        'VERIFY_BINDING',
    ],
    HANDOFF_REQUEST: ['handoff.payload.prepared_ref.request_id', 'Identificador prep-UUID original.', 'VERIFY_BINDING'],
    HANDOFF_REVIEW: ['handoff.payload.review', 'Revisão com o request_id da preparação original.', 'VERIFY_BINDING'],
    HANDOFF_CHECKPOINT: [
        'handoff.payload.checkpoint',
        'Checkpoint original iniciado pelo prep-UUID.',
        'VERIFY_BINDING',
    ],
    HANDOFF_VALIDATION_ID: ['handoff.payload.request_id', 'Identificador prep-UUID da validação.', 'VERIFY_BINDING'],
    HANDOFF_VALIDATION_LINK: [
        'handoff.payload',
        'Vínculo da validação por request_id, prepared_ref, review ou checkpoint.',
        'VERIFY_BINDING',
    ],
    HANDOFF_HASH: ['handoff.payload.prepared_ref.sha256', 'SHA-256 da preparação original.', 'VERIFY_BINDING'],
    HANDOFF_SOURCE: [
        'handoff.payload.prepared_ref.source_receipt_id',
        'Identificador Tn-n-n do recibo de preparação.',
        'VERIFY_BINDING',
    ],
    HANDOFF_PREVIEW: [
        'handoff.payload.preview',
        'Prévia Jira válida, com operação, alvo e campos da autorização.',
        'VERIFY_BINDING',
    ],
    HANDOFF_BASELINE: ['handoff.payload.baseline', 'Baseline idêntica à da prévia autorizada.', 'VERIFY_BINDING'],
    HANDOFF_FIELDS: [
        'handoff.payload.fields',
        'Campos da prévia ou proposta autorizada sem mudanças.',
        'VERIFY_BINDING',
    ],
    HANDOFF_TARGET: ['handoff.payload.target', 'Mesmo destino da prévia ou operação vinculada.', 'VERIFY_BINDING'],
    HANDOFF_REVIEWED: [
        'handoff.payload.reviewed_revision',
        'Revisão aprovada idêntica à revisão de publicação.',
        'VERIFY_BINDING',
    ],
    HANDOFF_UNCHANGED: ['handoff.payload.unchanged', 'Escopo e plano permanecem inalterados.', 'VERIFY_BINDING'],
    HANDOFF_ROUNDS: [
        'handoff.payload.rounds',
        'Rodadas únicas e vinculadas à preparação e revisão originais.',
        'VERIFY_BINDING',
    ],
    SELECTED_AGENT: [
        'selected_agent',
        'Agente efetivamente observado no host igual ao destinatário.',
        'VERIFY_BINDING',
    ],
    RECEIPT_ID: ['receipt.id', 'Mesmo identificador da tentativa original.', 'VERIFY_BINDING'],
    RECEIPT_AGENT: ['receipt.agent', 'Especialista do despacho e seleção observada.', 'VERIFY_BINDING'],
    RECEIPT_ROOT: ['receipt.return_to', 'Mesma raiz do despacho.', 'VERIFY_BINDING'],
    RECEIPT_ADDRESS: [
        'receipt',
        'Endereço canônico ou par from e to completo e inequívoco, sem mistura.',
        'VERIFY_BINDING',
    ],
    RECEIPT_TASK: ['receipt.task', 'Mesma tarefa do despacho original.', 'VERIFY_BINDING'],
    RECEIPT_CONFLICT: ['receipt', 'Mesmo resultado da tentativa já aceita.', 'VERIFY_BINDING'],
    REVIEW_DECISION: [
        'review_decision',
        'Decisão humana vinculada após G11, VALIDATE ou DELIVER permitida pela rota.',
        'REQUEST_DECISION',
    ],
    JIRA_AUTHORIZATION: [
        'handoff.payload.authorized',
        'Autorização humana para aplicar a prévia Jira exata.',
        'REQUEST_DECISION',
    ],
    PR_AUTHORIZATION: [
        'handoff.payload.pr_authorized',
        'Autorização explícita de publicação da revisão aprovada.',
        'REQUEST_DECISION',
    ],
    IMPLEMENT_AUTHORIZATION: [
        'handoff.payload.implementation_authorized',
        'Autorização explícita para implementar o plano vinculado.',
        'REQUEST_DECISION',
    ],
    MESSAGE_YAML: [
        'message.yaml',
        'YAML válido com dois espaços por nível, sem duplicatas, aliases ou raiz adicional.',
        'REQUEST_CORRECTION',
    ],
    MESSAGE_TRAILING: [
        'message.trailing_text',
        'Recibo único sem conteúdo externo, exceto resumo redundante permitido em DISCOVER.',
        'REQUEST_CORRECTION',
    ],
    RECEIPT_SHAPE: ['receipt', 'Envelope único com apenas os atributos definidos no contrato.', 'REQUEST_CORRECTION'],
    RECEIPT_OUTCOME: [
        'receipt.outcome',
        'completed, partial, pending, blocked ou failed de acordo com o estado da tarefa.',
        'REQUEST_CORRECTION',
    ],
    RECEIPT_RESULT: [
        'receipt.result',
        'Resultado estruturado não vazio ou null permitido em falha.',
        'REQUEST_CORRECTION',
    ],
    RECEIPT_DIAGNOSTIC: [
        'receipt.diagnostic',
        'Diagnóstico com code, observed e next_step textuais não vazios.',
        'REQUEST_CORRECTION',
    ],
    RECEIPT_STATUS: ['receipt.result.status', 'PARTIAL quando a cobertura Jira é parcial.', 'REQUEST_CORRECTION'],
    IMPLEMENT_STATUS: ['receipt.result.status', 'IMPLEMENTED com completed ou TESTS_FAILED com partial.', 'RECONCILE'],
    IMPLEMENT_REVIEW_STATUS: [
        'receipt.result.status',
        'REVIEWED com completed ou CHANGES_REQUESTED com partial.',
        'REQUEST_CORRECTION',
    ],
    PR_STATUS: ['receipt.result.status', 'PR_VERIFIED com completed ou UNVERIFIED_EFFECT com pending.', 'RECONCILE'],
    PREPARATION_STATUS: [
        'receipt.result.status',
        'READY com completed ou estado de pendência compatível com a tarefa.',
        'REQUEST_CORRECTION',
    ],
    CONSULT_STATUS: [
        'receipt.result.status',
        'OK com completed, PARCIAL com partial ou PENDENTE com pending.',
        'RECONCILE',
    ],
    PUBLICATION_STATUS: [
        'receipt.result.status',
        'PREVIEW_READY para a prévia, VERIFIED ou NO_CHANGE após confirmação, ou situação parcial ou incerta declarada.',
        'RECONCILE',
    ],
    ROUTER_STATUS: ['receipt.result.status', 'READY com completed para uma decisão de triagem.', 'REQUEST_CORRECTION'],
    CATALOG_STATUS: [
        'receipt.result.status',
        'CATALOG_READY com completed ou NEEDS_SELECTION com pending.',
        'REQUEST_CORRECTION',
    ],
    DISCOVERY_STATUS: [
        'receipt.result.status',
        'COMPLETE_FOR_SCOPE com completed ou PARTIAL com partial. Em bloqueio, informe o diagnóstico.',
        'REQUEST_CORRECTION',
    ],
    FILE_STATUS: ['receipt.result.status', 'FILE_VERIFIED com completed ou PARTIAL com partial.', 'RECONCILE'],
    DRAFT_STATUS: ['receipt.result.status', 'DRAFT_READY com completed ou PARTIAL com partial.', 'REQUEST_CORRECTION'],
    RECEIPT_OBJECTIVE: ['receipt.result.objective', 'Objetivo textual explícito e não vazio.', 'REQUEST_CORRECTION'],
    RECEIPT_WORKFLOW: ['receipt.result.workflow', 'Workflow da rota e do despacho.', 'REQUEST_CORRECTION'],
    RECEIPT_LIMITS: [
        'receipt.result.limitations',
        'Lista de limitações com lacunas identificadas quando parcial.',
        'REQUEST_CORRECTION',
    ],
    DISCOVERY_FINDINGS: [
        'receipt.result.findings',
        'Lista de achados ou, em LT, requisitos e aceites no intake.',
        'REQUEST_CORRECTION',
    ],
    FINDING_ID: ['receipt.result.findings[].id', 'Identificador Fxx único por achado.', 'VERIFY_BINDING'],
    FINDING_KIND: [
        'receipt.result.findings[].kind',
        'Use somente OBSERVED, REPORTED, INFERRED ou CONFLICT. Em LT mantenha requisitos no intake e metadados no work_item ou related_items. Não invente uma classificação.',
        'REQUEST_CORRECTION',
    ],
    FINDING_STATEMENT: [
        'receipt.result.findings[].statement',
        'Descrição textual não vazia do achado.',
        'REQUEST_CORRECTION',
    ],
    FINDING_ORIGIN: [
        'receipt.result.findings[].origin_ref',
        'Origem textual vinculada a uma fonte autorizada.',
        'VERIFY_BINDING',
    ],
    ATTACHMENT_COUNT: [
        'receipt.result.attachments.discovered',
        'Total igual ao número de itens ou null somente em PARTIAL.',
        'REQUEST_CORRECTION',
    ],
    ATTACHMENT_ID: [
        'receipt.result.attachments.items[].id',
        'Identificador ATTxx único no inventário.',
        'VERIFY_BINDING',
    ],
    ATTACHMENT_ISSUE: [
        'receipt.result.attachments.items[].issue',
        'Chave de uma fonte Jira autorizada.',
        'VERIFY_BINDING',
    ],
    ATTACHMENT_SOURCE: [
        'receipt.result.attachments.items[].attachment_id',
        'Identificador textual único por chave de origem.',
        'VERIFY_BINDING',
    ],
    ATTACHMENT_IMAGE: [
        'receipt.result.attachments.items[].image',
        'VERIFIED só para conteúdo interpretado. Em OMITTED use UNAVAILABLE sem acesso visual, TRUNCATED com corte observado ou UNREADABLE se ilegível. Download não comprova leitura.',
        'REQUEST_CORRECTION',
    ],
    ATTACHMENT_MATERIALITY: [
        'receipt.result.attachments.items[].materiality',
        'OPTIONAL ou REQUIRED conforme a dependência da evidência.',
        'REQUEST_CORRECTION',
    ],
    ATTACHMENT_STATUS: [
        'receipt.result.attachments.items[].status',
        'ANALYZED com observation ou OMITTED com reason. Sem leitura verificável, registre a omissão e atualize as contagens.',
        'REQUEST_CORRECTION',
    ],
    ATTACHMENT_REASON: [
        'receipt.result.attachments.items[].reason',
        'Motivo documentado da omissão.',
        'REQUEST_CORRECTION',
    ],
    ATTACHMENT_OBSERVATION: [
        'receipt.result.attachments.items[].observation',
        'Observação sanitizada do conteúdo efetivamente analisado.',
        'REQUEST_CORRECTION',
    ],
    ATTACHMENT_ANALYZED: [
        'receipt.result.attachments.analyzed',
        'Contagem exata de itens ANALYZED.',
        'REQUEST_CORRECTION',
    ],
    ATTACHMENT_OMITTED: [
        'receipt.result.attachments.omitted',
        'Contagem exata de itens OMITTED.',
        'REQUEST_CORRECTION',
    ],
    ATTACHMENT_LINK: [
        'receipt.result.findings[].attachment_ref',
        'Referência de item analisado da mesma chave ou null para relato textual.',
        'VERIFY_BINDING',
    ],
    DISCOVERY_ATTACHMENTS: [
        'receipt.result.attachments',
        'Inventário coerente com contagens, identidade, materialidade, leitura e referências de mídia.',
        'REQUEST_CORRECTION',
    ],
    DISCOVERY_COVERAGE: [
        'receipt.result.coverage',
        'Chamadas, itens lidos e lacunas da cobertura Jira por chave.',
        'REQUEST_CORRECTION',
    ],
    DISCOVERY_INTAKE: [
        'receipt.result.intake',
        'Intake TECHNICAL_LEAD com workflow correspondente.',
        'REQUEST_CORRECTION',
    ],
    DISCOVERY_OBJECTIVE: ['receipt.result.intake.objective', 'Objetivo textual da demanda.', 'REQUEST_CORRECTION'],
    DISCOVERY_REQUIREMENTS: [
        'receipt.result.intake.requirements',
        'Requisitos Rxx únicos com descrição e origem válida.',
        'REQUEST_CORRECTION',
    ],
    DISCOVERY_ACCEPTANCE: [
        'receipt.result.intake.acceptance',
        'Aceites ACxx únicos com descrição e origem válida ou lista vazia.',
        'REQUEST_CORRECTION',
    ],
    DISCOVERY_JIRA: [
        'receipt.result.intake.jira_retrieval',
        'Chamadas, chave lida e omissões coerentes com a coleta.',
        'REQUEST_CORRECTION',
    ],
    DISCOVERY_JIRA_STATUS: [
        'receipt.result.intake.jira_retrieval.status',
        'NOT_NEEDED sem chamadas, COMPLETE_FOR_SCOPE ou PARTIAL com leitura.',
        'REQUEST_CORRECTION',
    ],
    ROUTER_PROFILE: ['receipt.result.router', 'Identificador do agente de triagem observado.', 'REQUEST_CORRECTION'],
    ROUTER_FIELDS: [
        'receipt.result',
        'Campos de classificação canônicos, sem diretivas de despacho nem aliases conflitantes.',
        'REQUEST_CORRECTION',
    ],
    ROUTER_OUTPUT: ['receipt.result.output_requirements', 'Objeto de requisitos de saída.', 'REQUEST_CORRECTION'],
    ROUTER_NOTES: ['receipt.result.notes', 'Lista de notas textuais.', 'REQUEST_CORRECTION'],
    ROUTER_MISSING: ['receipt.result.missing', 'Lista de dados ausentes.', 'REQUEST_CORRECTION'],
    RESULT_QUESTION: [
        'receipt.result.question',
        'Pergunta textual somente quando exigida pelo estado.',
        'REQUEST_CORRECTION',
    ],
    SELECTION_OPTIONS: ['receipt.result.options', 'Lista não vazia de opções.', 'REQUEST_CORRECTION'],
    SELECTION_TYPE: ['receipt.result.selection_type', 'notebook ou sources.', 'REQUEST_CORRECTION'],
    CLARIFICATION: [
        'receipt.result.clarification',
        'Pergunta com question, reason e missing textuais.',
        'REQUEST_CORRECTION',
    ],
    RESULT_SCOPE: [
        'receipt.result.scope',
        'Escopo autorizado preservado, inclusive chave e destino.',
        'VERIFY_BINDING',
    ],
    RESULT_ROUTE: ['receipt.result.route_id', 'Rota existente, compatível com o despacho e a etapa.', 'VERIFY_BINDING'],
    ROUTE_DELIVERABLE: [
        'receipt.result.route_id',
        'Solução técnica nova exige liderança técnica. Confira o pedido original e use LT_EXTERNAL_NOTEBOOK se precisar coletar no Jira.',
        'REQUEST_CORRECTION',
    ],
    RESULT_MODE: [
        'receipt.result.delivery_mode',
        'Modalidade permitida pela rota e correspondente ao despacho.',
        'VERIFY_BINDING',
    ],
    RESULT_TARGET: ['receipt.result.delivery_target', 'Ausente ou null para CHAT.', 'VERIFY_BINDING'],
    RESULT_PREVIOUS: ['receipt.result.previous_route', 'Sem mudança de rota na projeção CHAT.', 'VERIFY_BINDING'],
    DISCOVERY_SOURCES: [
        'receipt.result.sources',
        'Conjunto de fontes Jira solicitado, sem duplicatas ou mudança de instância.',
        'VERIFY_BINDING',
    ],
    DISCOVERY_WORK: ['receipt.result.intake.work_item', 'Origem Jira e chave principal do pedido.', 'VERIFY_BINDING'],
    CATALOG_DIGEST: ['receipt.result.catalog_sha256', 'SHA-256 do catálogo exibido.', 'VERIFY_BINDING'],
    SELECTION_REQUIRED: [
        'receipt.result.source_selection',
        'Seleção vinculada ao catálogo e à decisão humana.',
        'VERIFY_BINDING',
    ],
    SELECTION_CATALOG: [
        'receipt.result.source_selection.catalog_sha256',
        'SHA-256 do catálogo de fontes.',
        'VERIFY_BINDING',
    ],
    SELECTION_DIGEST: [
        'receipt.result.source_selection.selected_sha256',
        'SHA-256 das fontes selecionadas.',
        'VERIFY_BINDING',
    ],
    SELECTION_AVAILABLE: [
        'receipt.result.source_selection.available',
        'Total inteiro positivo de fontes disponíveis.',
        'VERIFY_BINDING',
    ],
    SELECTION_COUNT: [
        'receipt.result.source_selection.selected',
        'Total inteiro positivo até a quantidade disponível.',
        'VERIFY_BINDING',
    ],
    SELECTION_GROUPS: [
        'receipt.result.source_selection.groups',
        'all com seleção integral ou grupos únicos em faixa e contagem compatíveis.',
        'VERIFY_BINDING',
    ],
    NOTEBOOK_ID: ['receipt.result.notebook_id', 'UUID válido do notebook escolhido.', 'VERIFY_BINDING'],
    NOTEBOOK_RESOLVED: [
        'receipt.result.resolved_notebook_id',
        'Mesmo identificador de notebook normalizado.',
        'VERIFY_BINDING',
    ],
    SCOPE_ISSUE: [
        'receipt.result.scope.issue_key',
        'Chave Jira autorizada e correspondente ao despacho.',
        'VERIFY_BINDING',
    ],
    RESULT_ROOT: ['receipt.result.root_agent', 'Mesma raiz de origem do despacho.', 'VERIFY_BINDING'],
    PREPARED_REF: [
        'receipt.result.prepared_ref',
        'Referência completa e vinculada à preparação, ausente em CATALOG_READY.',
        'VERIFY_BINDING',
    ],
    PREPARED_REQUEST: [
        'receipt.result.prepared_ref.request_id',
        'Identificador prep-UUID da preparação.',
        'VERIFY_BINDING',
    ],
    PREPARED_HASH: ['receipt.result.prepared_ref.sha256', 'SHA-256 da preparação.', 'VERIFY_BINDING'],
    PREPARED_SOURCE: [
        'receipt.result.prepared_ref.source_receipt_id',
        'Identificador do despacho REFINE_PROMPT original.',
        'VERIFY_BINDING',
    ],
    READY_TRAILING: [
        'message.trailing_text',
        'READY íntegro com texto externo, elegível somente para recuperação da projeção.',
        'RECOVER_PREPARATION',
    ],
    RESULT_REQUEST: ['receipt.result.request_id', 'Mesmo prep-UUID da consulta ou validação original.', 'RECONCILE'],
    CONSULT_TRANSPORT: [
        'receipt.result.transport_status',
        'Transporte compatível com o estado OK ou PARCIAL.',
        'RECONCILE',
    ],
    CONSULT_REVIEW: ['receipt.result.review', 'Revisão da consulta vinculada ao despacho.', 'RECONCILE'],
    REVIEW_STATUS: ['receipt.result.review.status', 'AWAITING_USER_DECISION até a decisão humana.', 'RECONCILE'],
    REVIEW_ROOT: ['receipt.result.review.return_to', 'Mesma raiz da consulta.', 'RECONCILE'],
    REVIEW_STAGES: ['receipt.result.review.released_stages', 'Lista vazia antes da avaliação humana.', 'RECONCILE'],
    REVIEW_INVESTIGATION: [
        'receipt.result.review.investigation',
        'Rodada e parentes coerentes com a consulta.',
        'RECONCILE',
    ],
    REVIEW_REQUEST: ['receipt.result.review.request_id', 'Mesmo request_id da referência.', 'RECONCILE'],
    REVIEW_CHECKPOINT: [
        'receipt.result.review.checkpoint',
        'Vínculo íntegro entre consulta, recibo, preparação e relatório.',
        'RECONCILE',
    ],
    REVIEW_REPORT: [
        'receipt.result.review.report',
        'Relatório Markdown autocontido com caminho, tamanho e SHA-256 verificados.',
        'RECONCILE',
    ],
    REVIEW_PATH: ['receipt.result.review.report.path', 'Caminho canônico do relatório da mesma consulta.', 'RECONCILE'],
    REVIEW_HASH: ['receipt.result.review.report.sha256', 'SHA-256 do relatório recuperado.', 'RECONCILE'],
    PUBLICATION_OPERATION: [
        'receipt.result.operation',
        'Operação CREATE ou UPDATE correspondente à prévia.',
        'RECONCILE',
    ],
    PUBLICATION_TARGET: ['receipt.result.target', 'Mesmo destino da operação autorizada.', 'RECONCILE'],
    PUBLICATION_FIELDS: [
        'receipt.result.fields',
        'Campos idênticos aos da prévia ou correspondentes à proposta focal.',
        'RECONCILE',
    ],
    PUBLICATION_BASELINE: [
        'receipt.result.baseline',
        'Baseline Jira íntegra com destino, tipos ou campos da prévia.',
        'RECONCILE',
    ],
    PUBLICATION_READ_BACK: [
        'receipt.result.read_back',
        'Releitura por item com chave única, versão e campos correspondentes à prévia.',
        'RECONCILE',
    ],
    IMPLEMENT_REVISION: [
        'receipt.result.revision_sha256',
        'Revisão válida, nova ao corrigir e idêntica à vinculada em revisão ou publicação.',
        'RECONCILE',
    ],
    IMPLEMENT_REPOS: [
        'receipt.result.repositories',
        'Repositórios, bases, heads e caminhos válidos e vinculados.',
        'RECONCILE',
    ],
    IMPLEMENT_TESTS: [
        'receipt.result.test_runs',
        'Execuções e códigos de saída de todos os heads coerentes com o estado.',
        'RECONCILE',
    ],
    IMPLEMENT_PASSED: [
        'receipt.result.tests_passed',
        'Indicador coerente com os testes e estado declarados.',
        'RECONCILE',
    ],
    PR_RESULTS: [
        'receipt.result.pull_requests',
        'Um rascunho aberto e verificado por repositório, na ordem e revisão vinculadas.',
        'RECONCILE',
    ],
    DOCUMENT_PATH: ['receipt.result.path', 'Arquivo verificado no destino autorizado.', 'RECONCILE'],
    VALIDATION_REQUESTS: [
        'receipt.result.request_ids',
        'Série de consultas idêntica à sequência aceita.',
        'VERIFY_BINDING',
    ],
    VALIDATION_BASE: ['receipt.result.baseline', 'Baseline não vazia da validação.', 'VERIFY_BINDING'],
    VALIDATION_EVIDENCE: ['receipt.result.local_evidence', 'Evidência local não vazia da validação.', 'VERIFY_BINDING'],
    VALIDATION_UNCHANGED: [
        'receipt.result.unchanged',
        'Confirmação de escopo inalterado para implementação.',
        'VERIFY_BINDING',
    ],
    RESULT_PLAN: ['receipt.result.plan_sha256', 'SHA-256 válido do plano vinculado.', 'VERIFY_BINDING'],
    VALIDATION_CHECKPOINT: [
        'receipt.result.checkpoint',
        'Checkpoint não vazio idêntico ao autorizado.',
        'VERIFY_BINDING',
    ],
    VALIDATION_FINDINGS: [
        'receipt.result.finding_ids',
        'Mesmo conjunto de achados Axx sem duplicatas.',
        'VERIFY_BINDING',
    ],
    VALIDATION_TARGETS: [
        'receipt.result.targets',
        'Alvos com fonte, repositório, branch, head e arquivos explícitos.',
        'VERIFY_BINDING',
    ],
    VALIDATION_INTENT: ['receipt.result.request', 'Pedido textual de implementação.', 'REQUEST_CORRECTION'],
    VALIDATION_STRATEGY: ['receipt.result.test_strategy', 'Estratégia de testes não vazia.', 'REQUEST_CORRECTION'],
    VALIDATION_STATUS: [
        'receipt.result.validation_status',
        'COMPLETE ou PARTIAL coerente com a prontidão.',
        'REQUEST_CORRECTION',
    ],
    VALIDATION_READINESS: [
        'receipt.result.readiness',
        'CONDITIONAL em parcial ou READY_FOR_LT_REVIEW na validação completa.',
        'REQUEST_CORRECTION',
    ],
    REVIEW_FINDINGS: [
        'receipt.result.findings',
        'Lista vazia para REVIEWED ou achados para CHANGES_REQUESTED.',
        'REQUEST_CORRECTION',
    ],
    DOCUMENT_TITLE: ['receipt.result.title', 'Título textual do rascunho.', 'REQUEST_CORRECTION'],
    DOCUMENT_DRAFT: ['receipt.result.draft', 'Conteúdo textual do rascunho.', 'REQUEST_CORRECTION'],
    DOCUMENT_FIELDS: [
        'receipt.result.fields',
        'Campos summary ou description com texto não vazio.',
        'REQUEST_CORRECTION',
    ],
    DOCUMENT_ITEMS: [
        'receipt.result.items',
        'Um a cinco itens com projeto, tipo, resumo, descrição e pai opcional.',
        'REQUEST_CORRECTION',
    ],
    BASELINE_STALE: [
        'handoff.payload.baseline_status',
        'Baseline revalidada antes de implementar, revisar ou publicar.',
        'STOP',
    ],
    RESULT_STALE: ['receipt.result.baseline_status', 'Baseline revalidada antes de avançar.', 'STOP'],
    REQUIRED_ATTACHMENT: [
        'receipt.result.attachments',
        'Omissão REQUIRED exige PARTIAL com outcome partial. Suspenda o avanço até resolver a lacuna. Preserve a materialidade.',
        'STOP',
    ],
    STAGE_BLOCKED: [
        'receipt.diagnostic',
        'Impedimento relatado pelo especialista resolvido antes da retomada.',
        'STOP',
    ],
    STAGE_FAILED: ['receipt.diagnostic', 'Falha relatada pelo especialista reconciliada antes da retomada.', 'STOP'],
    INTERNAL_FAILURE: ['operation', 'Verificador local disponível e íntegro.', 'STOP'],
    RPC_PARSE: ['jsonrpc', 'Uma mensagem JSON válida por linha.', 'CORRECT_INPUT'],
    RPC_REQUEST: [
        'jsonrpc',
        'Envelope JSON-RPC 2.0 válido com método e identificador de requisição válido.',
        'CORRECT_INPUT',
    ],
    RPC_PARAMS: ['params', 'Nome check_workflow e objeto arguments.', 'CORRECT_INPUT'],
    RPC_METHOD: ['method', 'Método suportado pelo servidor.', 'CORRECT_INPUT'],
    RPC_SIZE: ['jsonrpc', 'Requisição de até 256 KiB sem truncar o recibo.', 'CORRECT_INPUT'],
} as const satisfies Record<string, readonly [string, string, keyof typeof actions]>;
export type Problem = keyof typeof workflowProblems;
type Decision =
    | 'INVALID_INPUT'
    | 'INVALID_ROUTE'
    | 'INVALID_TRANSITION'
    | 'INVALID_HANDOFF'
    | 'INVALID_RECEIPT'
    | 'STOP';

export function problem(decision: Decision, code: Problem) {
    return { decision, code, field: workflowProblems[code][0] };
}

export function invalidReceipt(code: Problem) {
    return problem('INVALID_RECEIPT', code);
}

export type Guidance = {
    field: string;
    expected: string;
    next_step: string;
    owner?: string;
    action?: keyof typeof actions;
};

export function describe<T extends string>(code: T, guide: Guidance) {
    const { field, expected, next_step, action = 'CORRECT_INPUT', owner = actions[action][0] } = guide;
    return { version: 1, code, field, expected, owner, action, next_step };
}

export function diagnostic(code: Problem) {
    const [field, expected, action] = workflowProblems[code];
    const [owner, next_step] = actions[action];
    return describe(code, { field, expected, owner, action, next_step });
}
