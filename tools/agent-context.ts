import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { projectRoot } from '../src/shared/project-root.ts';

const root = 'agent-root';
const router = 'agent-router';
const discovery = 'source-discovery';
const prompt = 'prompt-engineer';
const consultant = 'notebooklm-consultant';
const validator = 'lt-code-validator';
const implementer = 'code-implementer';
const reviewer = 'code-reviewer';
const author = 'docs-engineer';
const publisher = 'jira-publisher';
const agents = [
    root,
    router,
    discovery,
    prompt,
    consultant,
    validator,
    implementer,
    reviewer,
    author,
    publisher,
] as const;
type Agent = (typeof agents)[number];
type Readers = Partial<Record<Agent, string>>;

function everyone(phase: string): Readers {
    return Object.fromEntries(agents.map((agent) => [agent, phase]));
}

// A single empty heading selects a whole file. Otherwise every level 2/3 heading
// is listed in source order. A missing role never grants access to that section.
const sources: Record<string, Record<string, Readers>> = {
    'AGENTS.md': {
        '': everyone('PFinicio'),
    },
    '.github/skills/context-mode-usage/SKILL.md': {
        '': everyone('PFinicio'),
    },
    'docs/workflow-lifecycle.md': {
        '': everyone('PFduravel'),
        'Identidade e limites': everyone('PFduravel'),
        'Execução pela raiz': { [root]: 'PFduravel' },
        'Contexto e retorno do especialista': Object.fromEntries(
            agents.filter((agent) => agent !== root).map((agent) => [agent, 'PFduravel']),
        ),
        'Retomada e reconciliação': { [root]: 'PFduravel' },
        'Vínculo nos helpers de consulta': { [prompt]: 'PFduravel', [consultant]: 'PFduravel' },
        'Ativação e compatibilidade': {},
    },
    '.github/skills/agent-orchestration/references/handoff.md': {
        '': everyone('PFcomum'),
        'Entrada e retorno': everyone('PFcomum'),
        Rastreabilidade: everyone('PFcomum'),
        'Retificação do recibo': { ...everyone('PFretificar'), [root]: 'PFcomum' },
        'Diagnóstico do especialista': everyone('PFcomum'),
    },
    '.github/skills/agent-orchestration/SKILL.md': {
        '': { [root]: 'PFcomum', [router]: 'PFcomum' },
    },
    '.github/agents/catalog.yaml': {
        '': { [root]: 'PFrota', [router]: 'PFcatalogo' },
    },
    '.github/skills/agent-orchestration/references/execution.md': {
        '': { [root]: 'PFrota' },
        'Protocolo canônico': { [root]: 'PFrota' },
        'Verificação local pela raiz': { [root]: 'PFrota' },
        'Rejeições do verificador': { [root]: 'PFfalha' },
        'Conferência de retorno': { [root]: 'PFretorno' },
        'Cobertura de DISCOVER': { [root]: 'PFdescoberta' },
        'Ilustração omitida em DISCOVER': { [root]: 'PFdescoberta' },
        'Conferência da triagem': { [root]: 'PFretorno' },
        'Matriz de avanço': { [root]: 'PFretorno' },
        'Avaliação humana obrigatória (G11)': { [root]: 'PFresposta' },
        'Despacho real pela raiz (Copilot)': { [root]: 'PFrota' },
        'Diagnóstico do host': { [root]: 'PFfalha' },
        'Tracking compacto (somente sessão)': { [root]: 'PFrota' },
        'Handoffs de domínio': { [root]: 'PFretorno' },
        Evidências: { [root]: 'PFevidencias' },
        Descoberta: { [root]: 'PFdescoberta' },
        Catálogo: { [root]: 'PFselecao' },
        Preparação: { [root]: 'PFpreparo' },
        Consulta: { [root]: 'PFconsulta' },
        'Liderança técnica': { [root]: 'PFlt' },
        Suporte: { [root]: 'PFsuporte' },
    },
    '.github/skills/agent-orchestration/references/continuity.md': {
        '': { [root]: 'PFretomar' },
        'Retomar AWAITING_USER_DECISION': { [root]: 'PFdecisao' },
        'Aprofundar a investigação': { [root]: 'PFaprofundar' },
        'Perda de contexto': { [root]: 'PFperda' },
        'Outras continuidades': { [root]: 'PFretomar' },
        'Recuperação focal da projeção READY': { [root]: 'PFprojecao' },
        'Correção focal de handoff da consulta': { [root]: 'PFcorrecao' },
        'Continuidade manual autorizada': { [root]: 'PFmanual' },
    },
    '.github/skills/agent-orchestration/references/delivery.md': {
        '': { [root]: 'PFentrega' },
    },
    '.github/skills/agent-orchestration/references/routing.md': {
        '': { [router]: 'PFtriagem' },
    },
    '.github/skills/lt-demand-analysis/SKILL.md': {
        '': { [root]: 'PFlt' },
    },
    '.github/skills/lt-demand-analysis/references/work-item-contract.md': {
        '': { [root]: 'PFlt', [discovery]: 'PFlt' },
    },
    '.github/skills/evidence-preparation/SKILL.md': {
        '': {
            [root]: 'PFevidencias',
            [discovery]: 'PFevidencias',
            [prompt]: 'PFevidencias',
            [consultant]: 'PFevidencias',
        },
        'Raiz de origem': { [root]: 'PFevidencias' },
        Descoberta: { [discovery]: 'PFevidencias' },
        Preparação: { [prompt]: 'PFevidencias' },
        'Consulta e recuperação': { [consultant]: 'PFevidencias' },
    },
    '.github/skills/source-discovery/SKILL.md': {
        '': { [discovery]: 'PFcomum' },
    },
    '.github/skills/source-discovery/references/receipt.md': {
        '': { [root]: 'PFdescoberta', [discovery]: 'PFcomum' },
        'Briefing do root (handoff.payload)': { [root]: 'PFdescoberta', [discovery]: 'PFcomum' },
        'Retorno comum (receipt.result)': { [root]: 'PFdescoberta', [discovery]: 'PFretorno' },
        'Conferência de achados e anexos': { [root]: 'PFdescoberta', [discovery]: 'PFretorno' },
        'Extensão TECHNICAL_LEAD': { [root]: 'PFdescoberta', [discovery]: 'PFlt' },
        'Exemplo completo de DISCOVER em liderança técnica': {},
        'Orçamento e consumo': { [root]: 'PFdescoberta', [discovery]: 'PFcomum' },
        'Decisão de suficiência': { [root]: 'PFdescoberta', [discovery]: 'PFretorno' },
    },
    '.github/skills/jira-mcp-usage/SKILL.md': {
        '': { [discovery]: 'PFjira', [publisher]: 'PFcomum' },
        'Antes da chamada de coleta': { [discovery]: 'PFjira' },
        'Evidências do card (SUPPORT e TECHNICAL_LEAD)': { [discovery]: 'PFjira' },
        'Coleta mínima (workflow TECHNICAL_LEAD)': { [discovery]: 'PFlt' },
        'Orçamento de coleta por demanda / recorte': { [discovery]: 'PFjira' },
        'Falhas e segurança': { [discovery]: 'PFjira', [publisher]: 'PFcomum' },
    },
    '.github/skills/jira-mcp-usage/references/query-patterns.md': {
        '': { [discovery]: 'PFjira' },
        'Chave exata antes de JQL': { [discovery]: 'PFjira' },
        'Busca focal e em duas etapas': { [discovery]: 'PFbusca' },
        'Paginação: limite explícito e cobertura': { [discovery]: 'PFbusca' },
        'Critérios de aceite em campo customizado': { [discovery]: 'PFcampos' },
        'Proteção do servidor e do host': { [discovery]: 'PFjira' },
    },
    '.github/skills/jira-mcp-usage/references/attachments.md': {
        '': { [discovery]: 'PFanexos' },
        'Inventário antes do conteúdo': { [discovery]: 'PFanexos' },
        'Escolha sem duplicação': { [discovery]: 'PFanexos' },
        'Evidência, contexto e segurança': { [discovery]: 'PFanexos' },
        'Habilitação pelo mantenedor': {},
    },
    '.github/skills/prompt-engineering-patterns/references/prompt-contract.md': {
        '': { [root]: 'PFselecao', [prompt]: 'PFcomum' },
        'Entrada da raiz': { [root]: 'PFselecao', [prompt]: 'PFcomum' },
        'Seleção de contexto': { [root]: 'PFselecao', [prompt]: 'PFselecao' },
        'Pergunta complementar': { [root]: 'PFaprofundar', [prompt]: 'PFaprofundar' },
        'Conteúdo do recibo READY no artefato': { [prompt]: 'PFpublicar' },
        'Vínculo e escopo de READY': { [root]: 'PFpreparo', [prompt]: 'PFpublicar' },
        'Elicitação e continuidade': { [root]: 'PFpreparo', [prompt]: 'PFrefinar' },
        'Publicação determinística (somente prompt-engineer)': { [prompt]: 'PFpublicar' },
        'Formato do recibo conversacional': { [root]: 'PFpreparo', [prompt]: 'PFcomum' },
        'Recuperação focal da projeção (RECOVER_PREPARATION)': { [root]: 'PFprojecao', [prompt]: 'PFrecuperar' },
        'Handoff e consumo': { [root]: 'PFpreparo', [prompt]: 'PFpublicar' },
        'Política local de destino e compatibilidade': { [root]: 'PFselecao', [prompt]: 'PFcomum' },
    },
    '.github/skills/prompt-engineering-patterns/SKILL.md': {
        '': { [prompt]: 'PFrefinar' },
    },
    '.github/skills/notebook-grounding/SKILL.md': {
        '': { [prompt]: 'PFsintese' },
    },
    '.github/skills/notebook-grounding/references/response-contract.md': {
        '': { [root]: 'PFconsulta', [prompt]: 'PFsintese', [consultant]: 'PFretorno' },
        'Resposta solicitada ao Gemini': { [prompt]: 'PFsintese' },
        'Registros verificáveis por modo': { [root]: 'PFresposta', [prompt]: 'PFsintese', [consultant]: 'PFresposta' },
        'Profundidade proporcional (não é rota, campo ou novo estado)': {
            [root]: 'PFresposta',
            [prompt]: 'PFsintese',
            [consultant]: 'PFresposta',
        },
        'Recibo do notebooklm-consultant para agent-root': { [root]: 'PFconsulta', [consultant]: 'PFretorno' },
        'Primeira entrega de agent-root': { [root]: 'PFresposta' },
        'Síntese posterior solicitada à raiz': { [root]: 'PFsintese' },
    },
    '.github/skills/notebook-grounding/references/evidence-policy.md': {
        '': { [prompt]: 'PFsintese', [consultant]: 'PFresposta', [validator]: 'PFinspecao' },
    },
    '.github/skills/notebook-grounding/references/investigation-modes.md': {
        '': { [prompt]: 'PFsintese' },
        'INCIDENT_DIAGNOSIS — diagnóstico de incidentes': { [prompt]: 'PFincidente' },
        'FLOW_TRACING — rastreamento de fluxo': { [prompt]: 'PFfluxo' },
        'IMPACT_ANALYSIS — análise de impacto': { [prompt]: 'PFimpacto' },
        'BUSINESS_RULES — regras de negócio': { [prompt]: 'PFregras' },
        'DATA_LINEAGE — rastreabilidade de dados': { [prompt]: 'PFdados' },
        'INTEGRATION_ANALYSIS — integrações': { [prompt]: 'PFintegracao' },
        'ARCHITECTURE_ANALYSIS — arquitetura': { [prompt]: 'PFarquitetura' },
        'CODE_LOCATION — localização de código': { [prompt]: 'PFlocalizacao' },
        'SOLUTION_ADVISORY — proposta de solução': { [prompt]: 'PFsolucao' },
        'GENERAL_SUPPORT — suporte geral': { [prompt]: 'PFsuporte' },
    },
    '.github/skills/lt-demand-analysis/references/notebook-brief.md': {
        '': { [prompt]: 'PFlt', [consultant]: 'PFlt' },
        'Prompt ao Gemini': { [prompt]: 'PFlt' },
        'Retorno à raiz de origem': { [consultant]: 'PFlt' },
    },
    '.github/skills/notebook-terminal/SKILL.md': {
        '': { [consultant]: 'PFcomum' },
        'Relatório operacional obrigatório': { [consultant]: 'PFcomum' },
        'Procedimento (agente)': { [consultant]: 'PFcomum' },
        'Submissão em CONSULT': { [consultant]: 'PFconsulta' },
        'Recibo dos dois comandos': { [consultant]: 'PFcomum' },
        'Nova tentativa autorizada em CONSULT': { [consultant]: 'PFconsulta' },
        'Conferência do resultado': { [consultant]: 'PFretorno' },
        'Recuperação explícita da mesma etapa': { [consultant]: 'PFrecuperar' },
        'Leitura integral sem sobrecarregar o contexto': { [consultant]: 'PFresposta' },
        'Dados e saída': { [consultant]: 'PFcomum' },
    },
    '.github/skills/context-mode-usage/references/tool-routing.md': {
        '': { [prompt]: 'PFprojecao', [consultant]: 'PFprojecao', [validator]: 'PFprojecao' },
        'Ferramentas autorizadas': { [prompt]: 'PFprojecao', [consultant]: 'PFprojecao', [validator]: 'PFprojecao' },
        'Code Mode em Windows e Linux': {
            [prompt]: 'PFprojecao',
            [consultant]: 'PFprojecao',
            [validator]: 'PFprojecao',
        },
        'Catálogo local de fontes': { [prompt]: 'PFprojecao' },
        'Resultado local NotebookLM — somente consultor': { [consultant]: 'PFprojecao' },
        'Validação LT — somente validador': { [validator]: 'PFprojecao' },
        'Busca em índice': { [prompt]: 'PFprojecao', [consultant]: 'PFprojecao', [validator]: 'PFprojecao' },
        'Limites observáveis': { [prompt]: 'PFprojecao', [consultant]: 'PFprojecao', [validator]: 'PFprojecao' },
    },
    '.github/skills/lt-code-validation/SKILL.md': {
        '': { [validator]: 'PFcomum' },
    },
    '.github/skills/lt-code-validation/references/local-inspection.md': {
        '': { [validator]: 'PFinspecao' },
    },
    '.github/skills/lt-code-validation/references/validation-ledger.md': {
        '': { [validator]: 'PFinspecao' },
    },
    '.github/skills/lt-solution-design/SKILL.md': {
        '': { [validator]: 'PFparecer' },
        'Desenho pelo validador': { [validator]: 'PFparecer' },
        'Consolidação pelo host': {},
    },
    '.github/skills/lt-solution-design/references/solution-contract.md': {
        '': { [validator]: 'PFparecer' },
        'Recibo interno do validador': { [validator]: 'PFparecer' },
        'Entrega ao LT — Markdown pronto para copiar ao Jira': { [validator]: 'PFdesenho' },
    },
    '.github/skills/code-implementation/references/contract.md': {
        '': { [root]: 'PFexecucao', [validator]: 'PFexecucao', [implementer]: 'PFcomum', [reviewer]: 'PFcomum' },
        'Decisão, escopo e continuidade': {
            [root]: 'PFexecucao',
            [validator]: 'PFexecucao',
            [implementer]: 'PFcomum',
            [reviewer]: 'PFcomum',
        },
        'Resolução pelo lt-code-validator': { [root]: 'PFexecucao', [validator]: 'PFexecucao' },
        'Despacho e recibos': {
            [root]: 'PFexecucao',
            [validator]: 'PFexecucao',
            [implementer]: 'PFcomum',
            [reviewer]: 'PFcomum',
        },
    },
    '.github/skills/code-implementation/SKILL.md': {
        '': { [implementer]: 'PFcomum' },
        'IMPLEMENT e FIX_IMPLEMENTATION': { [implementer]: 'PFimplementar' },
        'PUBLISH_PR e RECONCILE_PR': { [implementer]: 'PFpublicar' },
    },
    '.github/skills/code-review/SKILL.md': {
        '': { [reviewer]: 'PFcomum' },
    },
    '.github/skills/documentation-writing-patterns/SKILL.md': {
        '': { [author]: 'PFcomum' },
    },
    '.github/skills/documentation-writing-patterns/references/delivery-contract.md': {
        '': { [author]: 'PFcomum' },
    },
    '.github/skills/documentation-writing-patterns/references/document-templates.md': {
        '': { [author]: 'PFmodelo' },
        'Solução técnica': { [author]: 'PFsolucao' },
        'ADR (MADR)': { [author]: 'PFadr' },
        'Plano de implementação': { [author]: 'PFplano' },
        Runbook: { [author]: 'PFrunbook' },
        Postmortem: { [author]: 'PFpostmortem' },
        'Regras de negócio': { [author]: 'PFregras' },
        Integração: { [author]: 'PFintegracao' },
        'Tutorial / how-to': { [author]: 'PFtutorial' },
        'Referência / README': { [author]: 'PFreferencia' },
        'RFC / PRD': { [author]: 'PFrfc' },
        'Metadados opcionais': { [author]: 'PFmodelo' },
    },
    '.github/skills/documentation-writing-patterns/references/local-materialization.md': {
        '': { [author]: 'PFarquivo' },
    },
    '.github/skills/jira-writing-patterns/SKILL.md': {
        '': { [author]: 'PFjira' },
    },
    '.github/skills/jira-writing-patterns/references/issue-templates.md': {
        '': { [author]: 'PFjira' },
        Épico: { [author]: 'PFepico' },
        História: { [author]: 'PFhistoria' },
        'Task técnica': { [author]: 'PFtarefa' },
        Subtask: { [author]: 'PFsubtarefa' },
        'Bug/incidente': { [author]: 'PFbug' },
        Enabler: { [author]: 'PFenabler' },
        Spike: { [author]: 'PFspike' },
        'Exemplo de critérios para história': { [author]: 'PFhistoria' },
        'Critérios por tipo': { [author]: 'PFjira' },
    },
    '.github/skills/jira-writing-patterns/references/formatting.md': {
        '': { [author]: 'PFformato', [publisher]: 'PFformato' },
        'Jira Cloud': { [author]: 'PFcloud', [publisher]: 'PFcloud' },
        'Server/DC': { [author]: 'PFserver', [publisher]: 'PFserver' },
        'Host ou versão desconhecida': { [author]: 'PFportatil', [publisher]: 'PFportatil' },
        Preservação: { [author]: 'PFformato', [publisher]: 'PFformato' },
    },
    '.github/skills/jira-mcp-usage/references/publication-contract.md': {
        '': { [publisher]: 'PFcomum' },
        'Operação e alvo': { [publisher]: 'PFcomum' },
        'PREPARE (sem escrita)': { [publisher]: 'PFprevia' },
        'Autorização da prévia': { [publisher]: 'PFcontrole' },
        RECONCILE_PUBLICATION: { [publisher]: 'PFreconciliar' },
        APPLY: { [publisher]: 'PFaplicar' },
        'Resultado e limites': { [publisher]: 'PFcontrole' },
    },
    '.github/skills/jira-mcp-usage/references/write-operations.md': {
        '': { [publisher]: 'PFcomum' },
        PREPARE: { [publisher]: 'PFprevia' },
        APPLY: { [publisher]: 'PFaplicar' },
        'Verificação e orçamento': { [publisher]: 'PFcontrole' },
    },
};

// Keep numbered blocks together in ctx_batch, which ranks paragraphs out of order.
export function agentContext(agent: string, phase: string): string {
    const role = agents.find((id) => id === agent);
    if (!role || typeof phase !== 'string') throw new Error('Invalid agent or phase');
    const blocks: string[] = [];
    for (const [file, plan] of Object.entries(sources)) {
        if (!Object.values(plan).some((readers) => readers[role] === phase)) continue;
        const target = path.join(projectRoot, file);
        if (path.relative(target, fs.realpathSync(target))) throw new Error('Unexpected instruction path');
        const text = fs.readFileSync(target, 'utf8').replaceAll('\r\n', '\n').trimEnd();
        const content = text.replace(/^---\n[\s\S]*?\n---\n/, '');
        if (!content.split('\n').some((line) => line.trim() && !line.startsWith('#'))) {
            throw new Error('Missing instruction content');
        }
        const lines = text.split('\n');
        const headings = [''];
        const sections = Object.keys(plan);
        let active = plan['']?.[role] === phase;
        let fence: string | undefined;
        let start = 0;
        let body = '';
        function flush(end: number) {
            if (body.trim()) blocks.push(`${file}:${start}-${end}\n${body}`);
            body = '';
        }
        for (const [index, line] of lines.entries()) {
            if (sections.length > 1) {
                const marker = /^(`{3,}|~{3,})/.exec(line)?.[1];
                if (!fence) fence = marker;
                else if (marker === fence && line.trim() === marker) fence = undefined;
                const heading = !fence && /^#{2,3} (.+)$/.exec(line)?.[1];
                if (heading) {
                    headings.push(heading);
                    active = plan[heading]?.[role] === phase;
                    if (!active) flush(index);
                }
            }
            if (!active) continue;
            // Leave room for the command and both markers inside a 4 KiB text chunk.
            if (Buffer.byteLength(body + line) > 3500) flush(index);
            if (Buffer.byteLength(line) > 3500) throw new Error('Oversized instruction line');
            if (!body) start = index + 1;
            body += (line || ' ') + '\n';
        }
        flush(lines.length);
        if (fence || headings.join('\n') !== sections.join('\n')) {
            throw new Error('Unexpected instruction sections');
        }
    }
    if (!blocks.length) throw new Error('Invalid or empty phase');
    const output = blocks
        .map((block, i) => `${phase} ${i + 1}/${blocks.length} ${role} ${block}${phase} FIM ${i + 1}`)
        .join('\n\n');
    if (blocks.length > 20 || Buffer.byteLength(output) > 15 * 1024) throw new Error('Oversized instruction batch');
    return output;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        if (path.relative(projectRoot, fs.realpathSync(process.cwd()))) throw new Error('Workspace mismatch');
        if (process.argv.length !== 4) throw new Error('Expected an agent and one phase');
        console.log(agentContext(process.argv[2]!, process.argv[3]!));
    } catch {
        console.error('Pre-fetch inválido. Pare e confira o perfil, a chave e a integridade dos arquivos canônicos.');
        process.exitCode = 1;
    }
}
