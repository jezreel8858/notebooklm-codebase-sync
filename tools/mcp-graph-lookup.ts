import { z } from 'zod';
import { sha256 } from '../src/shared/identity.ts';
import { createDiagnosticSanitizer } from '../src/infrastructure/runtime/process-diagnostics.ts';
import { isRecord } from '../src/shared/validation.ts';
import { eligible } from './mcp-git-lookup.ts';

export const graphLimits = { queries: 8, bytes: 16384, depth: 2, results: 5, neighbors: 6 } as const;
export const nativeTools = ['where', 'query', 'fn_impact'] as const;
export const graphNames = ['graph_find_symbol', 'graph_callers', 'graph_callees', 'graph_impact'] as const;
export const graphInstructions = `Use o MCP nativo do CodeGraph para investigar os elos incertos da resposta. Comece localizando símbolos e chamadores ou chamadas que possam revelar evidências fora dos recortes iniciais. As quatro ferramentas graph_* compartilham ${graphLimits.queries} consultas, independentes das oito consultas git_evidence. Priorize lacunas decisivas. Use o nome exato do repositório e o nome simples do método ou classe. O grafo de cada repositório é estático, pode omitir ligações e não prova execução. Valide as pistas com linhas do Git antes de corrigir a resposta. Uma busca incompleta, vazia ou recusada mantém a incerteza. Quando esgotar um orçamento, só use o outro se necessário.`;
type Operation = (typeof graphNames)[number];
type Native = (typeof nativeTools)[number];
export const graphDescriptions: Record<Operation, string> = {
    graph_find_symbol: 'Localize a definição de um símbolo no repositório, inclusive fora dos trechos iniciais.',
    graph_callers: 'Localize chamadores diretos de um método ou função.',
    graph_callees: 'Identifique funções ou métodos chamados diretamente pelo símbolo.',
    graph_impact: 'Identifique dependentes do símbolo em até dois níveis de chamadas.',
};
const symbol = /^[\p{L}_$][\p{L}\p{N}_$.]*$/u;
export const graphParams = z.strictObject({
    repository: z.string().min(1).max(200).describe('Nome exato de um repositório do lote, sem o commit.'),
    symbol: z.string().min(2).max(140).regex(symbol).describe('Nome do método, função ou classe, sem parênteses.'),
    file: z
        .string()
        .min(1)
        .max(512)
        .optional()
        .describe('Nome ou caminho relativo de arquivo para distinguir homônimos.'),
});
type Index = { repository: string; commit: string; tree: string; files: number; inventory: string; ms: number };
type NativeCall = (
    repo: string,
    tool: Native,
    args: Record<string, unknown>,
) => Promise<{ info: Index; indexed: Map<string, number>; body: unknown } | undefined>;
type Hit = { file: string; line: number; name: string };
type Decision = {
    operation: Operation;
    native: Native;
    status: 'DENIED' | 'OK' | 'NO_MATCH' | 'LIMIT' | 'UNAVAILABLE';
    reason?: string;
    bytes: number;
    index?: Index;
    hits?: Hit[];
    sha256?: string;
};

// Nothing from native text, snippets, excerpts, errors or absolute paths is
// forwarded. Every returned location must exist in this Git projection.
export function graphLookup(version: string, call: NativeCall) {
    const sanitize = createDiagnosticSanitizer();
    const decisions: Decision[] = [];
    // Keep a cold build for a second repository from starving a pending RPC
    // or racing the native server's private registry updates.
    let queue = Promise.resolve();
    let bytes = 0,
        refused = 0;
    async function lookup(operation: Operation, input: unknown) {
        if (decisions.length >= graphLimits.queries || bytes >= graphLimits.bytes) {
            refused++;
            return JSON.stringify({ status: 'LIMIT', remaining: 0 });
        }
        const native =
            operation === 'graph_find_symbol' ? 'where' : operation === 'graph_impact' ? 'fn_impact' : 'query';
        const d: Decision = { operation, native, status: 'DENIED', bytes: 0 };
        decisions.push(d);
        const reply = (status: Decision['status'], payload: object = {}) => {
            d.status = status;
            return JSON.stringify({ status, remaining: graphLimits.queries - decisions.length, ...payload });
        };
        try {
            const q = graphParams.safeParse(input);
            if (!q.success || !graphNames.includes(operation)) return reply('DENIED');
            const { file, symbol: name, repository } = q.data;
            if (file && !eligible(file)) return reply('DENIED');
            const request =
                native === 'where'
                    ? { target: name }
                    : { name, ...(file ? { file } : {}), depth: native === 'fn_impact' ? graphLimits.depth : 1 };
            const next = queue.then(() =>
                call(repository, native, { ...request, limit: graphLimits.results, no_tests: true }),
            );
            queue = next.then(
                () => undefined,
                () => undefined,
            );
            const response = await next;
            if (!response) return reply('DENIED');
            const { info, indexed, body } = response;
            if (!isRecord(body) || !Array.isArray(body.results) || info.repository !== repository)
                return reply('UNAVAILABLE');
            d.index = info;
            const hits: Hit[] = [];
            function point(x: unknown) {
                if (
                    !isRecord(x) ||
                    typeof x.file !== 'string' ||
                    typeof x.name !== 'string' ||
                    typeof x.line !== 'number'
                )
                    return;
                const f = x.file.replaceAll('\\', '/');
                if (
                    !indexed.has(f) ||
                    !eligible(f) ||
                    !Number.isSafeInteger(x.line) ||
                    x.line < 1 ||
                    x.line > indexed.get(f)!
                )
                    return;
                if (!symbol.test(x.name) || x.name.length > 180 || sanitize(x.name) !== x.name || sanitize(f) !== f)
                    return;
                const hit = { file: f, line: x.line, name: x.name };
                hits.push(hit);
                return hit;
            }
            const neighbors = (x: unknown) =>
                Array.isArray(x) ? x.slice(0, graphLimits.neighbors).map(point).filter(Boolean) : [];
            const results = [];
            for (const record of body.results.slice(0, graphLimits.results)) {
                if (!isRecord(record)) continue;
                if (
                    file &&
                    record.file !== file &&
                    !(typeof record.file === 'string' && !file.includes('/') && record.file.endsWith('/' + file))
                )
                    continue;
                const match = point(record);
                if (!match) continue;
                if (operation === 'graph_callers') results.push({ ...match, callers: neighbors(record.callers) });
                else if (operation === 'graph_callees') results.push({ ...match, callees: neighbors(record.callees) });
                else if (operation === 'graph_impact' && isRecord(record.levels))
                    results.push({
                        ...match,
                        direct: neighbors(record.levels['1']),
                        second: neighbors(record.levels['2']),
                    });
                else results.push(match);
            }
            if (!results.length) return reply('NO_MATCH');
            const result = reply('OK', { repository, commit: info.commit, results });
            const size = Buffer.byteLength(result);
            if (bytes + size > graphLimits.bytes) return reply('LIMIT');
            bytes += size;
            d.hits = hits;
            d.bytes = size;
            d.sha256 = sha256(result);
            return result;
        } catch (error) {
            d.reason =
                error instanceof Error && /^CODEGRAPH_(PIN|EMPTY|INDEX|RESPONSE)$/.test(error.message)
                    ? error.message
                    : isRecord(error) && error.code === -32001
                      ? 'TIMEOUT'
                      : 'NATIVE_FAILURE';
            return reply('UNAVAILABLE');
        }
    }
    return {
        lookup,
        drain: () => queue,
        receipt: () => ({ server: 'codegraph', version, limits: graphLimits, bytes, refused, decisions }),
    };
}
export type GraphLookup = ReturnType<typeof graphLookup>;
