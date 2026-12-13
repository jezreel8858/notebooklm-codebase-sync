import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { projectRoot } from '../src/shared/project-root.ts';

// Fixed reads only. The empty heading is the preamble. null belongs to the specialist.
const sources: Record<string, string | Record<string, string | null>> = {
    'AGENTS.md': 'PFinicio',
    '.github/skills/context-mode-usage/SKILL.md': 'PFinicio',
    '.github/skills/agent-orchestration/references/handoff.md': 'PFcomum',
    '.github/skills/agent-orchestration/SKILL.md': 'PFcomum',
    '.github/agents/catalog.yaml': 'PFrota',
    '.github/skills/lt-demand-analysis/SKILL.md': 'PFlt',
    '.github/skills/lt-demand-analysis/references/work-item-contract.md': 'PFlt',
    '.github/skills/agent-orchestration/references/execution.md': {
        '': 'PFrota',
        'Protocolo canônico': 'PFrota',
        'Verificação local pela raiz': 'PFrota',
        'Rejeições do verificador': 'PFfalha',
        'Conferência de retorno': 'PFretorno',
        'Cobertura de DISCOVER': 'PFdescoberta',
        'Ilustração omitida em DISCOVER': 'PFdescoberta',
        'Conferência da triagem': 'PFretorno',
        'Matriz de avanço': 'PFretorno',
        'Avaliação humana obrigatória (G11)': 'PFresposta',
        'Despacho real pela raiz (Copilot)': 'PFrota',
        'Diagnóstico do host': 'PFfalha',
        'Tracking compacto (somente sessão)': 'PFrota',
        'Handoffs de domínio': 'PFretorno',
        Evidências: 'PFevidencias',
        Descoberta: 'PFdescoberta',
        Catálogo: 'PFselecao',
        Preparação: 'PFpreparo',
        Consulta: 'PFconsulta',
        'Liderança técnica': 'PFlt',
        Suporte: 'PFsuporte',
    },
    '.github/skills/evidence-preparation/SKILL.md': {
        '': 'PFevidencias',
        'Raiz de origem': 'PFevidencias',
        Descoberta: null,
        Preparação: null,
        'Consulta e recuperação': null,
    },
    '.github/skills/source-discovery/references/receipt.md': {
        '': 'PFdescoberta',
        'Briefing do root (handoff.payload)': 'PFdescoberta',
        'Retorno comum (receipt.result)': 'PFdescoberta',
        'Conferência de achados e anexos': 'PFdescoberta',
        'Extensão TECHNICAL_LEAD': 'PFdescoberta',
        'Exemplo completo de DISCOVER em liderança técnica': null,
        'Orçamento e consumo': 'PFdescoberta',
        'Decisão de suficiência': 'PFdescoberta',
    },
    '.github/skills/prompt-engineering-patterns/references/prompt-contract.md': {
        '': 'PFselecao',
        'Entrada da raiz': 'PFselecao',
        'Seleção de contexto': 'PFselecao',
        'Pergunta complementar': 'PFaprofundar',
        'Conteúdo do recibo READY no artefato': null,
        'Vínculo e escopo de READY': 'PFpreparo',
        'Elicitação e continuidade': 'PFpreparo',
        'Publicação determinística (somente prompt-engineer)': null,
        'Formato do recibo conversacional': 'PFpreparo',
        'Recuperação focal da projeção (RECOVER_PREPARATION)': 'PFprojecao',
        'Handoff e consumo': 'PFpreparo',
        'Política local de destino e compatibilidade': 'PFselecao',
    },
    '.github/skills/notebook-grounding/references/response-contract.md': {
        '': 'PFconsulta',
        'Resposta solicitada ao Gemini': null,
        'Registros verificáveis por modo': 'PFresposta',
        'Profundidade proporcional (não é rota, campo ou novo estado)': 'PFresposta',
        'Recibo do notebooklm-consultant para agent-root': 'PFconsulta',
        'Primeira entrega de agent-root': 'PFresposta',
        'Síntese posterior solicitada à raiz': 'PFsintese',
    },
    '.github/skills/agent-orchestration/references/continuity.md': {
        '': 'PFretomar',
        'Retomar AWAITING_USER_DECISION': 'PFdecisao',
        'Aprofundar a investigação': 'PFaprofundar',
        'Perda de contexto': 'PFperda',
        'Outras continuidades': 'PFretomar',
        'Recuperação focal da projeção READY': 'PFprojecao',
        'Correção focal de handoff da consulta': 'PFcorrecao',
        'Continuidade manual autorizada': 'PFmanual',
    },
};

// Keep numbered blocks together in ctx_batch, which ranks paragraphs out of order.
export function rootContext(phase: string): string {
    if (typeof phase !== 'string') throw new Error('Invalid phase');
    const blocks: string[] = [];
    for (const [file, plan] of Object.entries(sources)) {
        if (typeof plan === 'string' ? phase !== plan : !Object.values(plan).includes(phase)) continue;
        const target = path.join(projectRoot, file);
        if (path.relative(target, fs.realpathSync(target))) throw new Error('Unexpected instruction path');
        const text = fs.readFileSync(target, 'utf8').replaceAll('\r\n', '\n').trimEnd();
        const content = text.replace(/^---\n[\s\S]*?\n---\n/, '');
        if (!content.split('\n').some((line) => line.trim() && !line.startsWith('#'))) {
            throw new Error('Missing instruction content');
        }
        const lines = text.split('\n');
        const headings = [''];
        let active = typeof plan === 'string' || plan[''] === phase;
        let start = 0;
        let body = '';
        function flush(end: number) {
            if (body.trim()) blocks.push(`${file}:${start}-${end}\n${body}`);
            body = '';
        }
        for (const [index, line] of lines.entries()) {
            if (typeof plan !== 'string') {
                const heading = /^#{2,3} (.+)$/.exec(line)?.[1];
                if (heading) {
                    headings.push(heading);
                    active = plan[heading] === phase;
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
        if (typeof plan !== 'string' && headings.join('\n') !== Object.keys(plan).join('\n')) {
            throw new Error('Unexpected instruction sections');
        }
    }
    if (!blocks.length) throw new Error('Invalid or empty phase');
    const output = blocks
        .map((block, i) => `${phase} ${i + 1}/${blocks.length} ${block}${phase} FIM ${i + 1}`)
        .join('\n\n');
    if (blocks.length > 20 || Buffer.byteLength(output) > 15 * 1024) throw new Error('Oversized instruction batch');
    return output;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        if (path.relative(projectRoot, fs.realpathSync(process.cwd()))) throw new Error('Workspace mismatch');
        if (process.argv.length !== 3) throw new Error('Expected one phase');
        console.log(rootContext(process.argv[2]!));
    } catch {
        console.error('Pre-fetch inválido. Pare e confira a chave e a integridade dos arquivos canônicos.');
        process.exitCode = 1;
    }
}
