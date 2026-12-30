import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import path from 'node:path';
import type { NlmCommandRunner } from '../src/domain/ports.ts';
import { DEFAULT_NLM_READ_POLICY } from '../src/domain/nlm.ts';
import { parseSourcesJson } from '../src/infrastructure/notebooklm/client.ts';
import { contextTarget } from './consultation-target.ts';
import { assertWorkflowBinding, type WorkflowBinding } from './workflow-binding.ts';
import { classifyNlmFailure, createNlmCommandRunner } from '../src/infrastructure/notebooklm/resilient-runner.ts';
import { writeJsonAtomic } from '../src/infrastructure/runtime/runtime.ts';
import { isRecord } from '../src/shared/validation.ts';
import type { ConsultationTargetPolicy } from './consultation-preparation.ts';
import { isConsultationNotebookId } from './consultation-client.ts';
import {
    hasPreparationState,
    invalid,
    isPreparedId,
    PreparationError,
    runtimeDirectory,
} from './consultation-paths.ts';
import { activeRoot, digestPattern } from './agent-communication.ts';
import { buildPack, evidenceReceipt, loadPack } from './evidence-pack.ts';
import { readLocalJson } from './consultation-journal.ts';
import { consultationDb, recordDuration } from './consultation-storage.ts';
import {
    publicationState,
    loadCatalog,
    readSourceCatalog,
    saveCatalog,
    sourceCatalog,
} from './consultation-selection.ts';
import { projectOptions, sourceLabel, sourcePicker } from './consultation-source-picker.ts';

export const catalogCommands = ['list-notebooks', 'list-sources', 'catalog-page', 'describe-notebook'];

const failures = {
    STARTUP: 'Não foi possível iniciar a CLI. Confira a configuração do projeto, o executável e o diretório de dados.',
    CLI: 'A CLI recusou o comando ou opção. Confira a versão do nlm selecionado pelo projeto.',
    PROFILE: 'Perfil nlm não encontrado. Confira o perfil e o diretório de dados usados pelo login.',
    AUTH: 'A CLI indicou falha de autenticação. Confira o perfil e a sessão com npm run nlm:login.',
    FORBIDDEN: 'Acesso negado pelo serviço. Confira as permissões da conta.',
    LOCAL: 'Falha local da CLI. Confira a instalação e as permissões de arquivos.',
    TLS: 'Falha na conexão TLS. Confira o certificado e o proxy com a equipe responsável.',
    NETWORK: 'Falha de conexão. Confira a rede e o proxy.',
    RATE_LIMIT: 'Limite de requisições atingido. Aguarde a liberação do serviço.',
    SERVICE: 'O serviço está indisponível. Retome quando ele se restabelecer.',
    TIMEOUT: 'O tempo de leitura se esgotou.',
    CANCELLED: 'Leitura cancelada.',
    UNKNOWN: 'A CLI falhou sem indicar uma causa reconhecida. Confira a instalação com npm run doctor.',
};

// Allow CLI startup and a slow HTTP read without spending the entire listing budget on the first process.
const catalogReadPolicy = {
    ...DEFAULT_NLM_READ_POLICY,
    readMaxAttempts: 2,
    readTimeoutMs: 60_000,
    readTotalTimeoutMs: 120_000,
};

async function readCatalog<T>(run: NlmCommandRunner, args: string[], parse: (stdout: string) => T): Promise<T> {
    const start = performance.now();
    let attempts = 0;
    let lastLimit = 0;
    let processTimeout = false;
    const read = createNlmCommandRunner({
        policy: catalogReadPolicy,
        run: async (command, timeout) => {
            attempts++;
            lastLimit = timeout;
            const result = await run(command, timeout);
            // The runner also marks an exhausted overall budget as timedOut.
            processTimeout = result.timedOut === true;
            return result;
        },
    });
    const result = await read(args);
    const reason = classifyNlmFailure(result);
    if (reason) {
        const exit =
            Number.isSafeInteger(result.code) && !result.notStarted && !result.timedOut ? ` (exit ${result.code})` : '';
        let message = `Catálogo nlm${exit}. ${failures[reason]}`;
        if (reason === 'TIMEOUT') {
            const origin = processTimeout ? 'processo' : result.timedOut ? 'total' : 'cli';
            const elapsed = Math.round(performance.now() - start);
            message += ` origem=${origin}, tentativas=${attempts}, decorrido_ms=${elapsed}, limite_ms=${lastLimit}.`;
        }
        throw new PreparationError('CATALOG_' + reason, message);
    }
    try {
        return parse(result.stdout);
    } catch {
        throw new PreparationError(
            'CATALOG_FORMAT',
            'Catálogo incompatível. Confira a saída JSON da CLI em terminal privado.',
        );
    }
}

const parseJson = (stdout: string): unknown => JSON.parse(stdout);

/** Interactive operator onboarding only. No automatic policy changes or account inventory in chat. */
export async function suggestNotebookPolicy(run: NlmCommandRunner, sanitize: (s: string) => string) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) return invalid('Use um terminal interativo privado.');
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
        const consent = await terminal.question('Exibir títulos da conta neste terminal privado? [s/N] ');
        if (consent.trim().toLowerCase() !== 's') return;
        const rows = await readCatalog(run, ['notebook', 'list', '--json'], parseJson);
        if (!Array.isArray(rows) || !rows.length) return invalid('Nenhum notebook disponível.');
        const ids = rows.map((item: unknown, i) => {
            if (!isRecord(item) || !isConsultationNotebookId(item.id) || typeof item.title !== 'string')
                return invalid('Lista de notebooks inválida.');
            console.log(
                i + 1,
                sanitize(item.title)
                    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
                    .slice(0, 160),
                '·',
                item.id.slice(-8),
            );
            return item.id.toLowerCase();
        });
        const choice = await terminal.question(
            'Quais destinos adicionais deseja permitir? Use números separados por vírgula ou Enter para cancelar. ',
        );
        if (!choice.trim()) return;
        const selected = choice.split(',').map((s) => {
            const id = ids[Number(s) - 1];
            if (!/^\d+$/.test(s.trim()) || !id) return invalid('Opção de notebook inválida.');
            return id;
        });
        console.log('Revise a lista completa antes de substituir a configuração local. Nenhum arquivo foi alterado.');
        console.log('CONSULT_ALLOWED_NOTEBOOK_IDS=' + [...new Set(selected)].join(','));
    } finally {
        terminal.close();
    }
}

interface Options {
    workflow?: WorkflowBinding;
    env?: NodeJS.ProcessEnv;
    onlyNotebook?: string;
    directory: string;
    policy: ConsultationTargetPolicy;
    run: NlmCommandRunner;
    sanitize: (text: string) => string;
    stateFile: string;
    descriptions?: string | undefined;
    preflight?: (notebook: string, ids: string[]) => Promise<object>;
}

function optionalFile(file: string): unknown {
    return existsSync(file) ? readLocalJson(file, 16 * 1024 * 1024) : undefined;
}

function allow(id: unknown, policy: ConsultationTargetPolicy) {
    if (!isConsultationNotebookId(id) || !policy.allowedNotebookIds.includes(id))
        throw new PreparationError('NOTEBOOK_TARGET_DENIED', 'Destino fora da política local.');
    return id;
}

function notebookRows(value: unknown, policy: ConsultationTargetPolicy) {
    if (!isRecord(value) || value.kind !== 'notebooks' || !Array.isArray(value.notebooks))
        return invalid('Referência de notebooks inválida.');
    return value.notebooks.map((row: unknown) => {
        if (!isRecord(row) || typeof row.title !== 'string') return invalid('Opção de notebook inválida.');
        const id = allow(row.id, policy);
        if (row.isolated !== (policy.isolatedNotebookIds?.includes(id) ?? false))
            return invalid('Política alterada. Atualize a lista.');
        return { ...row, id, title: row.title };
    });
}

// Display shortcuts only. Never change group numbers, ownership, publication pins or the catalog hash.
function projectRows(groups: { group: number; title: string; count: number; project?: string | undefined }[]) {
    const partitions = new Map<string, typeof groups>();
    for (const row of groups)
        if (row.project) {
            if (!partitions.has(row.project)) partitions.set(row.project, []);
            partitions.get(row.project)!.push(row);
        }
    const sets = new Map<string, Map<string, number>>();
    const ambiguous = new Set(groups.map((g) => g.title.toLowerCase()));
    for (const { title, count, group, project } of groups) {
        if (project) continue;
        const parts = /^(.+?)(?:-| +)parte(?:-| +)([a-z]{1,3})(?:\.md)?$/i.exec(title);
        if (!parts || count !== 1) continue;
        const name = parts[1]!,
            key = parts[2]!.toLowerCase();
        const set = sets.get(name) ?? new Map<string, number>();
        if (set.has(key)) ambiguous.add(name.toLowerCase());
        set.set(key, group);
        sets.set(name, set);
    }
    const shortcuts = new Map<number, { title: string; groups: number[] }>();
    const hidden = new Set<number>();
    for (const [title, parts] of sets) {
        if (ambiguous.has(title.toLowerCase()) || parts.size < 2) continue;
        const numbers = [...parts.values()];
        shortcuts.set(numbers[0]!, { title, groups: numbers });
        for (const n of numbers.slice(1)) hidden.add(n);
    }
    return groups
        .filter((g) => !hidden.has(g.group) && (!g.project || partitions.get(g.project)?.[0] === g))
        .map((g) => {
            if (g.project) {
                const rows = partitions.get(g.project)!;
                return {
                    title: g.title.replace(/-(code|context)(?:\.md)?$/i, ''),
                    groups: rows.map((r) => r.group),
                    count: rows.reduce((n, r) => n + r.count, 0),
                };
            }
            const set = shortcuts.get(g.group);
            return set
                ? { ...set, count: set.groups.length, by_title: true }
                : { title: g.title, groups: [g.group], count: g.count };
        });
}

function page(
    value: unknown,
    hash: string,
    policy: ConsultationTargetPolicy,
    offset = '0',
    search = '',
    projects = false,
) {
    if (!/^(0|[1-9]\d{0,5})$/.test(offset) || !/^[\p{L}\p{N}_.-]{0,64}$/u.test(search))
        return invalid('Informe offset numérico e filtro simples de título.');
    const start = Number(offset);
    const sources =
        isRecord(value) && value.kind === 'sources'
            ? readSourceCatalog(value, allow(value.notebook_id, policy))
            : undefined;
    if (projects && !sources) return invalid('Projetos exigem o catálogo de fontes.');
    const rows = sources?.groups.map((g, i) => ({
        group: i + 1,
        title: g.title,
        count: g.ids.length,
        ...(g.category && { category: g.category, project: g.project }),
    }));
    const count = rows?.reduce((sum, row) => sum + row.count, 0) ?? 0;
    const items = rows
        ? projects
            ? projectOptions(projectRows(rows))
            : rows.map((row) =>
                  count > 1 ? { ...row, label: sourceLabel('Grupo ' + row.group + ' · ' + row.title, row.count) } : row,
              )
        : notebookRows(value, policy);
    const term = search.toLowerCase();
    const matching = items.filter(
        (item) =>
            item.title.toLowerCase().includes(term) ||
            (projects &&
                'label' in item &&
                typeof item.label === 'string' &&
                item.label.slice(0, item.label.lastIndexOf(' (')).toLowerCase().includes(term)),
    );
    const next = start + 12;
    return {
        kind: projects ? 'projects' : sources ? 'sources' : 'notebooks',
        catalog_sha256: hash,
        total: items.length,
        matching: matching.length,
        ...(sources
            ? {
                  notebook_id: sources.notebook_id,
                  source_count: count,
                  ...(sources.query_mode && { query_mode: sources.query_mode }),
              }
            : {}),
        ...(count > 1 && { picker: sourcePicker(count, projects, !start && !search) }),
        items: matching.slice(start, next),
        next_offset: next < matching.length ? next : null,
    };
}

function resolveContextTarget(options: Options, id?: string) {
    if (options.workflow)
        assertWorkflowBinding(path.resolve(options.directory, '../..'), options.workflow, undefined, 'REFINE_PROMPT');
    return contextTarget(options.directory, options.policy, options.env ?? {}, options.workflow, id);
}

function contextRequest(args: string[]) {
    if (!args.length) return;
    const [flag, id, root, digest, next] = args;
    if (id && isPreparedId(id) && root === activeRoot) {
        if (flag === '--build' && args.length === 3) return { id, list: true };
        if (flag === '--resume' && digest && digestPattern.test(digest)) {
            if (args.length === 4) return { id, digest, list: false };
            if (args.length === 5 && next === '--list-notebooks') return { id, digest, list: true };
        }
    }
    return invalid(
        'Use prepare-context [--build <id> agent-root | --resume <id> agent-root <sha256> [--list-notebooks]].',
    );
}

function contextFailure(stage: string, error: unknown) {
    if (error instanceof PreparationError) return error;
    if (stage === 'resume')
        return new PreparationError(
            'EVIDENCE_RESUME',
            'Não foi possível validar o pacote original. Confira o identificador e o hash do build.',
        );
    return new PreparationError(
        'EVIDENCE_BUILD',
        error instanceof Error && error.name === 'EvidenceError'
            ? error.message
            : 'Falha ao montar as evidências. Confira os arquivos locais.',
    );
}

/** Stop at the first human decision. Keep completed receipts if a later read fails. */
export async function prepareContext(args: string[], options: Options) {
    const request = contextRequest(args);
    let stage = request?.digest ? 'resume' : 'build';
    let evidence: ReturnType<typeof buildPack> | undefined;
    let notebooks: ReturnType<typeof page> | undefined;
    try {
        if (request) {
            const { id, digest } = request;
            if (hasPreparationState(options.directory, id))
                throw new PreparationError(
                    'PREPARATION_CONFLICT',
                    'Há registro de preparação ou consulta. Reconcilie a tentativa antes de prosseguir.',
                    { phase: 'journal', submission: 'unknown' },
                );
            evidence = digest
                ? evidenceReceipt(loadPack(options.directory, id, activeRoot, digest))
                : buildPack(options.directory, id, activeRoot, options.sanitize);
            // Only a report with all attachments omitted is guaranteed to stay inline.
            if (!request.list || !evidence.text_only) return { evidence };
        }
        stage = 'list-notebooks';
        const target = resolveContextTarget(options);
        const list = await catalogCommand(
            stage,
            [],
            target ? { ...options, onlyNotebook: target.notebook_id } : options,
        );
        if (target && 'total' in list && !list.total)
            throw new PreparationError(
                'NOTEBOOK_TARGET_UNAVAILABLE',
                'Destino vinculado indisponível. Confira a conta e a permissão.',
            );
        if (!('catalog_sha256' in list)) return invalid('Lista de notebooks inválida.');
        notebooks = list;
        if (list.total !== 1) return { evidence, notebooks };
        const notebook = list.items[0];
        if (!notebook || !('id' in notebook)) return invalid('Opção de notebook inválida.');
        stage = 'list-sources';
        const sources = await catalogCommand(stage, [list.catalog_sha256, notebook.id, '--preflight'], {
            ...options,
            projectSources: true,
        });
        return { evidence, notebooks, sources };
    } catch (error) {
        const failure = contextFailure(stage, error);
        return {
            status: 'BLOQUEADO',
            stage,
            code: failure.code,
            message: failure.message,
            diagnostic: failure.diagnostic,
            evidence,
            notebooks,
        };
    }
}

export async function catalogCommand(name: string, args: string[], options: Options & { projectSources?: boolean }) {
    const start = performance.now();
    let ok = false;
    try {
        const result = await runCatalogCommand(name, args, options);
        ok = true;
        return result;
    } finally {
        if (catalogCommands.includes(name)) recordDuration(options.directory, name, ok, start);
    }
}

async function runCatalogCommand(name: string, args: string[], options: Options & { projectSources?: boolean }) {
    const { directory, policy, run, sanitize, stateFile } = options;
    const label = (text: string, max = 160) =>
        sanitize(text)
            .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, max) || 'Sem título';
    const cache = (id: string) => path.join(runtimeDirectory(directory, ['catalogs'], true), id + '.summary.json');
    const publish = (value: object, projects = false) =>
        page(value, saveCatalog(directory, value), policy, '0', '', projects);
    try {
        if (name === 'catalog-page') {
            const projects = args.at(-1) === '--projects';
            const fields = projects ? args.slice(0, -1) : args;
            if (fields.length < 2 || fields.length > 3 || fields.includes('--projects'))
                return invalid('Página de catálogo inválida.');
            const hash = fields[0]!;
            return page(loadCatalog(directory, hash), hash, policy, fields[1], fields[2], projects);
        }
        if (name === 'list-notebooks' && (args.length === 0 || (args.length === 1 && args[0] === '--isolated'))) {
            const isolated = args.length === 1;
            const eligible = policy.allowedNotebookIds.filter(
                (id) =>
                    (!options.onlyNotebook || id === options.onlyNotebook) &&
                    (policy.isolatedNotebookIds?.includes(id) ?? false) === isolated,
            );
            const descriptions: unknown = JSON.parse(options.descriptions?.trim() || '{}');
            if (!isRecord(descriptions)) return invalid('Descrições locais inválidas.');
            const rows = eligible.length ? await readCatalog(run, ['notebook', 'list', '--json'], parseJson) : [];
            if (!Array.isArray(rows)) throw new PreparationError('CATALOG_FORMAT', 'Lista de notebooks incompatível.');
            const seen = new Set<string>();
            const notebooks = rows.flatMap((row: unknown) => {
                if (!isRecord(row) || !isConsultationNotebookId(row.id) || !eligible.includes(row.id.toLowerCase()))
                    return [];
                const id = row.id.toLowerCase();
                if (seen.has(id) || typeof row.title !== 'string') return invalid('Inventário de notebooks ambíguo.');
                seen.add(id);
                const local = descriptions[id];
                const cached = consultationDb(
                    directory,
                    (db) =>
                        db.prepare('SELECT notebook AS id, summary FROM notebook_summaries WHERE notebook=?').get(id) ??
                        null,
                );
                const saved = cached === undefined ? optionalFile(cache(id)) : cached;
                const custom = typeof local === 'string' && !!local.trim();
                const description = custom ? local : isRecord(saved) && saved.id === id ? saved.summary : undefined;
                return [
                    {
                        id,
                        title: label(row.title),
                        isolated,
                        source_count: Number.isSafeInteger(row.source_count) ? row.source_count : null,
                        ...(typeof description === 'string'
                            ? {
                                  description: label(description, 280),
                                  description_source: custom ? 'local' : 'cached_ai',
                              }
                            : {}),
                    },
                ];
            });
            return publish({ kind: 'notebooks', notebooks });
        }
        if (name === 'list-sources' && (args.length === 2 || (args.length === 3 && args[2] === '--preflight'))) {
            const id = allow(args[1], policy);
            const notebook = notebookRows(loadCatalog(directory, args[0]), policy).find((n) => n.id === id);
            if (!notebook) return invalid('Notebook ausente da lista apresentada.');
            const target = resolveContextTarget(options, id);
            const sources = await readCatalog(run, ['source', 'list', id, '--json'], parseSourcesJson);
            if (sources.some((s) => /^prep-[a-f0-9-]+-(?:part-|(?:ATT|D)\d+)/i.test(s.title)))
                return invalid('Há fontes de investigação no destino. Confira a limpeza antes de escolher.');
            const state = publicationState(stateFile, id);
            const catalog = sourceCatalog(id, notebook.title, sources, state, label);
            if (target && (options.workflow || target.query_mode === 'intelligent' || options.env?.NOTEBOOK_QUERY_MODE))
                catalog.query_mode = target.query_mode;
            if (args.length === 2) return publish(catalog);
            const start = performance.now();
            let ok = false;
            try {
                // sourceCatalog already validated the same authorized nlm listing.
                const preflight = options.preflight
                    ? await options.preflight(
                          id,
                          sources.map((source) => source.id),
                      )
                    : { provider: 'nlm', source_count: sources.length, query_submitted: false };
                ok = true;
                return { ...publish(catalog, options.projectSources && sources.length > 1), preflight };
            } finally {
                recordDuration(directory, 'preflight', ok, start);
            }
        }
        // Operator only. Never issue one AI summary request per notebook during discovery.
        if (name === 'describe-notebook' && args.length === 1) {
            const id = allow(args[0], policy);
            const data = await readCatalog(run, ['notebook', 'describe', id, '--json'], parseJson);
            if (!isRecord(data) || typeof data.summary !== 'string' || !data.summary.trim())
                return invalid('Resumo indisponível.');
            const result = { id, summary: label(data.summary, 280), description_source: 'cached_ai' };
            if (
                !consultationDb(directory, (db) =>
                    db
                        .prepare('INSERT OR REPLACE INTO notebook_summaries VALUES (?,?,?)')
                        .run(id, result.summary, Date.now()),
                )
            )
                writeJsonAtomic(cache(id), result);
            return result;
        }
        return invalid('Comando de catálogo inválido.');
    } catch (error) {
        if (error instanceof PreparationError) throw error;
        throw new PreparationError(
            'CATALOG_UNAVAILABLE',
            'Catálogo indisponível. Confira o nlm, os metadados e as permissões locais.',
        );
    }
}
