import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isRecord } from '../src/shared/validation.ts';
import {
    listLocalCatalogs,
    localCatalog,
    pinLocalCatalog,
    type LocalProject,
} from '../src/application/local/catalog.ts';
import {
    candidates,
    timedRetrieval,
    oneHop,
    limits,
    usage,
    terms,
    search,
    readEvidence,
    RetrievalError,
} from '../src/application/local/retrieval.ts';
import { validSourceGroups } from './agent-communication.ts';
import { policy, providerOf, sanitized } from './local-contract.ts';
import { pinnedStages, stageMatches } from './workflow-composition.ts';
import { historyDigest, receiptMessage, snapshot, type Fields } from './workflow-history.ts';
import {
    attempt,
    canonical,
    ensure,
    hash,
    id,
    keys,
    LifecycleError,
    object,
    sameContract,
    storedPacket,
    text,
} from './workflow-packet.ts';
import {
    effectiveSelectionGaps,
    finalizeReport,
    recoverReport,
    type Preparation,
    readPreparation,
} from './local-report.ts';

const str = { type: 'string', minLength: 1 };
const strings = { type: 'array', items: str };
const claim = {
    type: 'object',
    required: ['text', 'support', 'refs'],
    additionalProperties: false,
    properties: { text: str, support: { enum: ['supported', 'inference', 'hypothesis'] }, refs: strings },
};
const resultSchema = {
    type: 'object',
    additionalProperties: false,
    required: ['status', 'evidence', 'findings', 'limitations'],
    properties: {
        conclusion: str,
        abstention: { type: 'boolean', const: true },
        diagram_unavailable: str,
        scope_justification: {
            ...str,
            maxLength: 1000,
            description:
                'Exceção para expansion_restricted periférica com local_method=true e mode=method. Sem abstenção, diagrama, relationships, impacts ou data_lineage. Para PARCIAL use limitations.',
        },
        status: { enum: ['OK', 'PARCIAL'] },
        flow: {
            ...str,
            description:
                'Texto sobre métodos, chamadas, condições e caminhos internos. Sustente as afirmações em findings.',
        },
        diagram: str,
        limitations: {
            ...strings,
            description: 'Lacunas, limites da análise estática e dependências sem prova. Obrigatórias em PARCIAL.',
        },
        findings: {
            type: 'array',
            items: claim,
            description: 'Afirmações sustentadas por refs entregues nesta tentativa.',
        },
        business_rules: { type: 'array', items: claim, description: 'Regras, condições e consequências do negócio.' },
        evidence: strings,
        ...Object.fromEntries(
            ['impacts', 'data_lineage', 'alternatives', 'validation', 'hypotheses', 'recommended_actions'].map((k) => [
                k,
                { type: 'array', items: claim },
            ]),
        ),
        relationships: {
            type: 'array',
            description:
                'Apenas integrações resolved do catálogo, com IDs de projetos e refs válidas cobrindo as duas pontas. Para chamadas internas use flow e findings.',
            items: {
                ...claim,
                required: [...claim.required, 'source', 'target'],
                properties: {
                    ...claim.properties,
                    source: { ...str, description: 'ID do projeto de origem.' },
                    target: { ...str, description: 'ID do projeto de destino.' },
                },
            },
        },
    },
};
function tool(name: string, description: string, properties: Fields, required: string[] = [], readOnlyHint = false) {
    return {
        name,
        description,
        annotations: { readOnlyHint, destructiveHint: false, openWorldHint: false, idempotentHint: true },
        inputSchema: {
            type: 'object',
            required: ['workflow_id', 'handoff_id', ...required],
            additionalProperties: false,
            properties: { workflow_id: str, handoff_id: str, ...properties },
        },
    };
}
export const localTools = [
    tool(
        'resolve_local_context',
        'Confirme catalog_id, projects e method. Escolha humana exige catalog_sha256 da página e resposta numérica vinculada (user_answer em ask_questions, histórico em root_chat).',
        {
            terms: strings,
            catalog_id: str,
            catalog_sha256: str,
            user_answer: str,
            projects: strings,
            method: { enum: ['single', 'root_chat', 'ask_questions'] },
            page: { type: 'integer', minimum: 0 },
        },
        ['terms'],
    ),
    tool(
        'prepare_local_consultation',
        'Para recuperar, envie somente workflow_id e handoff_id da tentativa. Só REFINE_LOCAL_PROMPT publica com question, mode, requirements e diagram_required, mais external_facts se aplicável.',
        {
            question: str,
            mode: { ...str, description: 'Modo analítico definido na publicação. Omita ao recuperar.' },
            requirements: strings,
            diagram_required: { type: 'boolean' },
            external_facts: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: { origin: str, text: str },
                    required: ['origin', 'text'],
                    additionalProperties: false,
                },
            },
        },
    ),
    tool(
        'search_local_evidence',
        'Busca focal auditada, debita orçamento. Página inicial zero. Expansão requer justificativa e referência entregue.',
        { terms: strings, page: { type: 'integer', minimum: 0 }, expand_from: str, justification: str },
        ['terms'],
    ),
    tool(
        'read_local_evidence',
        'Entrega trecho não confiável de candidato e registra consumo na tentativa.',
        { evidence_ref: str },
        ['evidence_ref'],
    ),
    tool(
        'finalize_local_report',
        'Exige conclusion e achados citados, salvo abstenção fundamentada (PARCIAL, abstention=true, evidence e findings vazios). Em PARCIAL explique a ausência de diagrama obrigatório em diagram_unavailable.',
        { result: resultSchema },
        ['result'],
    ),
    tool(
        'recover_local_report',
        'Recupera markdown e receipt pelos IDs da tentativa consultiva. Em PRESENT_REPORT use presentation e reproduza markdown integral com checkpoint exato. Sem despacho.',
        {},
        [],
        true,
    ),
];

export function localStart(root: string, db: DatabaseSync, parent: unknown) {
    if (parent !== undefined) {
        id(parent);
        const prior = snapshot(db, parent);
        ensure(prior?.checkpoint && prior.review_decision && prior.status === 'END', 'LOCAL_PARENT');
        return { provider: String(prior.provider), parent };
    }
    const { provider } = policy(root);
    ensure(provider === 'notebooklm' || provider === 'local', 'CONSULTATION_PROVIDER_INVALID');
    return { provider, parent: null };
}

function selection(db: DatabaseSync, workflow: string) {
    return db.prepare('SELECT * FROM local_selection WHERE workflow_id=?').get(workflow);
}
function selectionDigest(workflow: string, catalog: string, projects: string[], method: string, choice: Fields) {
    return hash({ workflow, catalog, projects, method, choice });
}
function requireAccess(db: DatabaseSync, workflow: string, scopes: string[]) {
    const row = selection(db, workflow);
    if (!row) return;
    ensure(scopes.includes(String(row.scope)), 'LOCAL_SCOPE_DENIED');
    const catalog = localCatalog(db, String(row.catalog_id));
    const ids = JSON.parse(String(row.projects)) as string[];
    const projects = ids.map((id) => catalog.projects.find((p) => p.id === id)!);
    ensure(catalog.scope === row.scope && projects.length && projects.every(Boolean), 'LOCAL_SELECTION');
    const method = String(row.method);
    if (row.choice === null) return { catalog, projects, method, choice: null };
    const { digest, ...choice } = object(row.choice);
    ensure(digest === selectionDigest(workflow, catalog.id, ids, method, choice), 'LOCAL_SELECTION');
    return { catalog, projects, method, choice };
}
export function checkLocalRead(root: string, db: DatabaseSync, workflow: string, args: Fields) {
    if (providerOf(db, workflow) !== 'local' || args.review_decision === 'CLOSE') return;
    const bound = requireAccess(db, workflow, policy(root).scopes);
    const report = db.prepare('SELECT request_id,handoff_id FROM local_reports WHERE workflow_id=?').get(workflow);
    if (report)
        recoverReport(root, db, {
            workflow_id: workflow,
            handoff_id: String(report.handoff_id),
            request_id: String(report.request_id),
            lineage: readPreparation(db, workflow).body.lineage,
        });
    return bound?.choice;
}
function receipt(h: Fields, result: Fields) {
    return {
        id: h.id,
        task: h.task,
        agent: h.to,
        return_to: h.from,
        outcome: result.status === 'PARCIAL' ? 'partial' : 'completed',
        result,
    };
}
const selectionResult = (catalog: string, projects: string[]) => ({
    provider: 'local',
    status: 'CATALOG_READY',
    catalog_id: catalog,
    projects,
});
function preparedResult(h: Fields & { payload: Fields }, prep: Preparation) {
    return { provider: 'local', status: 'READY', route_id: h.payload.route_id, prepared_ref: prep.ref };
}

const selectionPrompt = 'Seleção local · ';
function projectOptions(
    workflow: string,
    catalog: string,
    environment: string,
    page: number,
    entries: ReturnType<typeof candidates>['entries'],
) {
    const projects = entries.slice(page * limits.projects, (page + 1) * limits.projects);
    // Stable across the clarification handoff, specific to the ordered options in this investigation.
    const catalog_sha256 = hash({ workflow, catalog, page, projects });
    const labels = projects.map((p, i) =>
        [
            i + 1 + '.',
            p.name.slice(0, 48),
            p.branch.slice(0, 28),
            (p.commit ?? p.snapshot).slice(0, 12),
            p.id.slice(0, 12),
        ].join(' '),
    );
    const question = [
        selectionPrompt + catalog_sha256,
        environment + ' · ' + catalog.slice(0, 12),
        ...labels,
        'Quais projetos? Responda com os números separados por vírgula.',
    ].join('\n');
    return {
        projects,
        catalog_sha256,
        clarification: { question, reason: 'Confirmar o catálogo e as revisões', missing: 'projetos' },
        more: entries.length > (page + 1) * limits.projects,
    };
}

function recordedSelection(payload: Fields) {
    const history = Array.isArray(payload.clarification_history) ? payload.clarification_history : [];
    const recorded = history.filter(
        (item: unknown) => isRecord(item) && text(item.question) && item.question.startsWith(selectionPrompt),
    );
    ensure(recorded.length <= 1, 'LOCAL_SELECTION_REQUIRED');
    const observed: unknown = recorded[0];
    return observed;
}

function confirmProjects(payload: Fields, args: Fields, options: ReturnType<typeof projectOptions>, single: boolean) {
    const observed = recordedSelection(payload);
    if (args.method === 'single') {
        ensure(
            single && !observed && args.user_answer === undefined && args.catalog_sha256 === undefined,
            'LOCAL_SELECTION_REQUIRED',
        );
        return;
    }
    ensure(args.catalog_sha256 === options.catalog_sha256, 'LOCAL_SELECTION_REQUIRED');
    // Correlate what the host reported. The MCP cannot authenticate the person answering.
    let answer: unknown;
    if (isRecord(observed)) {
        ensure(
            args.method === observed.channel &&
                observed.question === options.clarification.question &&
                (args.user_answer === undefined ||
                    (args.method === 'ask_questions' && args.user_answer === observed.answer)),
            'LOCAL_SELECTION_REQUIRED',
        );
        answer = observed.answer;
    } else {
        ensure(args.method === 'ask_questions', 'LOCAL_SELECTION_REQUIRED');
        answer = args.user_answer;
    }
    ensure(text(answer) && /^\d+(?:\s*,\s*\d+)*$/.test(answer.trim()), 'LOCAL_SELECTION_REQUIRED');
    const indexes = answer.split(',').map(Number);
    ensure(
        validSourceGroups(indexes, options.projects.length) &&
            isDeepStrictEqual(
                indexes.map((index) => options.projects[index - 1]!.id),
                args.projects,
            ),
        'LOCAL_SELECTION',
    );
}

// Only the digest of the confirmation is retained, never a second copy of the human answer.
function confirmation(workflow: string, payload: Fields, args: Fields, page: number) {
    const { terms, method, projects, catalog_sha256, user_answer } = args;
    return hash({
        workflow,
        terms,
        method,
        projects,
        page,
        catalog_sha256,
        user_answer,
        recorded: recordedSelection(payload),
    });
}

function projectFilter(scope: Fields) {
    const { repositories = [], revision, environment } = scope;
    ensure(Array.isArray(repositories) && repositories.every(text), 'LOCAL_PROJECT');
    ensure(revision == null || text(revision), 'LOCAL_REVISION');
    ensure(environment == null || text(environment), 'LOCAL_SCOPE_DENIED');
    const allowed = new Set(repositories);
    return {
        restricted: allowed.size > 0 || !!revision,
        matches(p: LocalProject) {
            if (allowed.size && !allowed.has(p.repo) && !allowed.has(p.name) && !allowed.has(p.id)) return false;
            return !revision || p.snapshot === revision || p.branch === revision || !!p.commit?.startsWith(revision);
        },
    };
}

function resolve(
    db: DatabaseSync,
    workflow: string,
    h: Fields & { id: string; payload: Fields },
    args: Fields,
    scopes: string[],
    parent: unknown,
    current: ReturnType<typeof requireAccess>,
    check?: () => void,
) {
    ensure(
        !h.payload.notebook_id &&
            !(isRecord(h.payload.scope) && h.payload.scope.notebook_id) &&
            !/\b(?:no|via|ao|use|usar|consulte|consultar)\s+(?:o\s+)?notebooklm\b/i.test(String(h.payload.request)),
        'LOCAL_REMOTE_REQUIRED',
    );
    const input = terms(args.terms);
    const scope = isRecord(h.payload.scope) ? h.payload.scope : {};
    const filter = projectFilter(scope);
    const page = args.page ?? 0;
    ensure(typeof page === 'number' && Number.isSafeInteger(page) && page >= 0, 'LOCAL_PAGE');
    const fixed = current ?? (typeof parent === 'string' ? requireAccess(db, parent, scopes) : undefined);
    ensure(typeof parent !== 'string' || fixed, 'LOCAL_PARENT');
    const authorized = (p: LocalProject) => {
        check?.();
        return filter.matches(p);
    };
    const options = fixed
        ? []
        : listLocalCatalogs(db).flatMap((header) => {
              check?.();
              if (!scopes.includes(header.scope) || (scope.environment && scope.environment !== header.environment))
                  return [];
              if (!filter.restricted) return [header];
              const projects = localCatalog(db, header.id).projects.filter(authorized).length;
              return projects ? [{ ...header, projects }] : [];
          });
    const chosen = args.catalog_id ?? fixed?.catalog.id ?? (options.length === 1 ? options[0]!.id : undefined);
    if (!chosen) {
        ensure(options.length, 'LOCAL_SCOPE_DENIED');
        return {
            status: 'NEEDS_SELECTION',
            catalogs: options.slice(page * 12, page * 12 + 12),
            more: options.length > page * 12 + 12,
        };
    }
    ensure(
        typeof chosen === 'string' && (fixed ? fixed.catalog.id === chosen : options.some((c) => c.id === chosen)),
        'LOCAL_CATALOG',
    );
    const catalog = fixed?.catalog ?? localCatalog(db, chosen);
    ensure(
        scopes.includes(catalog.scope) && (!scope.environment || scope.environment === catalog.environment),
        'LOCAL_SCOPE_DENIED',
    );
    let ids: string[];
    let choice: Fields | null;
    let method: string;
    if (fixed) {
        // A replay must never recompute candidates, expand a second hop or acquire another pin.
        ensure(fixed.projects.every(authorized), 'LOCAL_PROJECT');
        ids = fixed.projects.map((p) => p.id);
        ({ method, choice } = fixed);
        if (['projects', 'method', 'catalog_sha256', 'user_answer'].some((field) => field in args)) {
            ensure(choice, 'LOCAL_SELECTION_LEGACY');
            ensure(
                args.method === method &&
                    isDeepStrictEqual(args.projects, choice.projects) &&
                    confirmation(workflow, h.payload, args, page) === choice.confirmation_sha256,
                'LOCAL_SELECTION',
            );
        }
        ensure(args.page === undefined || page === choice?.page, 'LOCAL_SELECTION');
    } else {
        const projects = catalog.projects.filter(authorized);
        const allowed = new Set(projects.map((p) => p.id));
        const { entries, seeds } = candidates(db, { ...catalog, projects }, input, check);
        const choices = projectOptions(workflow, chosen, catalog.environment, page, entries);
        if (args.projects === undefined)
            return {
                status: 'NEEDS_SELECTION',
                catalog_id: chosen,
                scope: catalog.scope,
                environment: catalog.environment,
                partial: catalog.partial,
                unavailable: catalog.unavailable.length,
                ...choices,
                recommended: seeds.length === 1 ? [seeds[0]!.id] : [],
            };
        const original = args.projects;
        ensure(
            Array.isArray(original) &&
                original.length &&
                original.length <= limits.projects &&
                new Set(original).size === original.length &&
                original.every((id) => allowed.has(id)),
            'LOCAL_PROJECT',
        );
        confirmProjects(
            h.payload,
            args,
            choices,
            options.length === 1 &&
                seeds.length === 1 &&
                isDeepStrictEqual(original, [seeds[0]!.id]) &&
                choices.projects.some((p) => p.id === seeds[0]!.id),
        );
        const expanded = oneHop(catalog, original, allowed, check);
        ids = expanded.ids;
        method = String(args.method);
        choice = {
            projects: original,
            page,
            catalog_sha256: choices.catalog_sha256,
            confirmation_sha256: confirmation(workflow, h.payload, args, page),
            gaps: expanded.gaps.sort(),
        };
    }
    if (!current) {
        pinLocalCatalog(db, workflow, chosen, ids);
        db.prepare(
            'INSERT INTO local_selection(workflow_id,catalog_id,scope,projects,method,handoff_id,choice) VALUES (?,?,?,?,?,?,?)',
        ).run(
            workflow,
            chosen,
            catalog.scope,
            JSON.stringify(ids),
            method,
            h.id,
            choice && canonical({ ...choice, digest: selectionDigest(workflow, chosen, ids, method, choice) }),
        );
    }
    const result = selectionResult(chosen, ids);
    return {
        ...result,
        method,
        ...(choice && { page: choice.page, catalog_sha256: choice.catalog_sha256 }),
        gaps: effectiveSelectionGaps(choice),
        partial: catalog.partial,
        environment: catalog.environment,
        ...(h.task === 'SELECT_LOCAL_CONTEXT' && { receipt: receipt(h, result) }),
    };
}

function prepare(
    db: DatabaseSync,
    workflow: string,
    h: Fields & { id: string; payload: Fields },
    args: Fields,
    bound: NonNullable<ReturnType<typeof requireAccess>>,
    parent: unknown,
    sanitize: (s: string) => string,
) {
    const { catalog, projects } = bound;
    const prior = typeof parent === 'string' ? readPreparation(db, parent) : undefined;
    const existing =
        db.prepare('SELECT 1 FROM local_preparations WHERE workflow_id=?').get(workflow) &&
        readPreparation(db, workflow);
    if (!existing || Object.keys(args).length > 2) {
        if (h.task === 'CONSULT_ARTIFACTS' && existing)
            throw new LifecycleError('LOCAL_PREPARATION', {
                field: 'mode' in args ? 'mode' : 'prepare_local_consultation',
                owner: 'artifact-consultant',
                expected: 'Para recuperar, envie somente workflow_id e handoff_id da tentativa consultiva.',
                next_step:
                    'Remova os campos adicionais. mode é analítico e pertence à publicação pelo prompt-engineer.',
            });
        ensure(
            h.task === 'REFINE_LOCAL_PROMPT' &&
                text(args.question) &&
                args.question.length <= 8000 &&
                text(args.mode) &&
                args.mode.length <= 64 &&
                Array.isArray(args.requirements) &&
                args.requirements.length <= 40 &&
                args.requirements.every(text) &&
                typeof args.diagram_required === 'boolean',
            'LOCAL_PREPARATION',
        );
        const external = args.external_facts ?? [];
        ensure(
            Array.isArray(external) &&
                external.length <= 20 &&
                external.every((f) => isRecord(f) && text(f.origin) && text(f.text) && Object.keys(f).length === 2),
            'LOCAL_FACTS',
        );
        const output = isRecord(h.payload.output_requirements) ? h.payload.output_requirements : {};
        const scope = isRecord(h.payload.scope) ? h.payload.scope : {};
        // Old sealed preparations must replay with exactly their original fields.
        const recorded =
            existing && existing.body.selection_gaps === undefined
                ? {}
                : {
                      selection_gaps: effectiveSelectionGaps(bound.choice),
                      ...(args.mode === 'method' &&
                          projects.length === 1 &&
                          scope.discover_integrations === false &&
                          Array.isArray(scope.repositories) &&
                          scope.repositories.length === 1 &&
                          !args.diagram_required &&
                          !output.diagram_type &&
                          !external.length && { local_method: true }),
                  };
        const body = {
            provider: 'local',
            workflow_id: workflow,
            handoff_id: h.id,
            question: args.question,
            mode: args.mode,
            requirements: args.requirements,
            objective: h.payload.objective ?? null,
            original_request: h.payload.request,
            output,
            clarifications: h.payload.clarification_history,
            diagram_required:
                args.diagram_required || text(output.diagram_type) || String(output.format).toLowerCase() === 'mermaid',
            external_facts: external,
            catalog_id: catalog.id,
            scope: catalog.scope,
            environment: catalog.environment,
            partial: catalog.partial,
            unavailable: catalog.unavailable.length,
            ...recorded,
            projects,
            budget: limits,
            lineage: prior?.body.lineage ?? workflow,
            parent_request_id: prior?.ref.request_id ?? null,
        };
        const encoded = canonical(body);
        ensure(Buffer.byteLength(encoded) <= 32768 && sanitized(body, sanitize), 'LOCAL_SENSITIVE');
        if (existing) ensure(existing.ref.sha256 === hash(body), 'LOCAL_PREPARATION_CONFLICT');
        else
            db.prepare('INSERT INTO local_preparations VALUES(?,?,?,?,?,?)').run(
                workflow,
                h.id,
                'local-' + randomUUID(),
                encoded,
                hash(body),
                body.lineage,
            );
    }
    const prep = existing ?? readPreparation(db, workflow);
    ensure(
        (h.task === 'REFINE_LOCAL_PROMPT' && prep.ref.source_receipt_id === h.id) ||
            (h.task === 'CONSULT_ARTIFACTS' && isDeepStrictEqual(h.payload.prepared_ref, prep.ref)),
        'LOCAL_ATTEMPT',
    );
    return {
        preparation: prep.body,
        prepared_ref: prep.ref,
        usage: usage(db, prep.body.lineage),
        ...(h.task === 'REFINE_LOCAL_PROMPT' && { receipt: receipt(h, preparedResult(h, prep)) }),
    };
}
function linked(db: DatabaseSync, workflow: string, handoff: unknown) {
    return !!db
        .prepare(
            `SELECT 1 FROM local_preparations WHERE workflow_id=? AND handoff_id=?
 UNION ALL SELECT 1 FROM local_reports WHERE workflow_id=? AND handoff_id=?
 UNION ALL SELECT 1 FROM local_operations WHERE workflow_id=? AND handoff_id=?
 UNION ALL SELECT 1 FROM local_selection WHERE workflow_id=? AND handoff_id=?`,
        )
        .get(
            workflow,
            String(handoff),
            workflow,
            String(handoff),
            workflow,
            String(handoff),
            workflow,
            String(handoff),
        );
}
export function preventLostWork(db: DatabaseSync, workflow: string, row: Fields, args: Fields) {
    if (args.disposition === 'not_run') ensure(!linked(db, workflow, row.handoff_id), 'WORKFLOW_EFFECT_UNCERTAIN');
}

export function verifyLocalReceipt(
    db: DatabaseSync,
    workflow: string,
    h: Fields & { id: string; payload: Fields },
    submitted: Fields,
    decision: string,
) {
    if (!['REFINE_LOCAL_PROMPT', 'CONSULT_ARTIFACTS', 'SELECT_LOCAL_CONTEXT'].includes(String(h.task))) return;
    if (decision === 'WAIT_FOR_ANSWER' || decision === 'STOP') {
        ensure(
            !db
                .prepare(
                    'SELECT 1 FROM local_preparations WHERE workflow_id=? AND handoff_id=? UNION ALL SELECT 1 FROM local_reports WHERE workflow_id=? AND handoff_id=?',
                )
                .get(workflow, h.id, workflow, h.id),
            'LOCAL_RESULT_EXISTS',
        );
        return;
    }
    const selected = selection(db, workflow);
    ensure(selected, 'LOCAL_SELECTION');
    let expected: Fields;
    if (h.task === 'SELECT_LOCAL_CONTEXT')
        expected = selectionResult(String(selected.catalog_id), JSON.parse(String(selected.projects)) as string[]);
    else if (h.task === 'REFINE_LOCAL_PROMPT') expected = preparedResult(h, readPreparation(db, workflow));
    else {
        const stored = db
            .prepare('SELECT result,digest FROM local_reports WHERE workflow_id=? AND handoff_id=?')
            .get(workflow, h.id);
        ensure(stored && hash(object(stored.result)) === stored.digest, 'LOCAL_REPORT_REQUIRED');
        expected = object(stored.result);
    }
    ensure(isDeepStrictEqual(receipt(h, expected), submitted), 'LOCAL_RECEIPT');
}

// Count linked preparations, never attempts or downstream work. Old preparations
// without ancestry cannot establish an ordinal. A contradictory link is an error.
function consultationRound(db: DatabaseSync, prep: Preparation) {
    const visited = new Set<string>();
    for (;;) {
        const { workflow_id, lineage, parent_request_id } = prep.body;
        ensure(!visited.has(workflow_id), 'LOCAL_REVIEW_INTEGRITY');
        visited.add(workflow_id);
        const parent = db.prepare('SELECT parent_id FROM investigations WHERE id=?').get(workflow_id)!.parent_id;
        if (parent_request_id === undefined) return null;
        if (parent === null) {
            ensure(parent_request_id === null && lineage === workflow_id, 'LOCAL_REVIEW_INTEGRITY');
            return visited.size;
        }
        const prior = readPreparation(db, String(parent));
        ensure(
            prior.ref.request_id === parent_request_id &&
                prior.body.lineage === lineage &&
                db
                    .prepare(
                        `SELECT 1 FROM investigations i JOIN local_reports r ON r.workflow_id=i.id
                JOIN agent_receipts a USING(workflow_id,handoff_id,checkpoint)
                JOIN user_decisions d USING(workflow_id,checkpoint)
                WHERE i.id=? AND i.status='END' AND i.provider='local' AND r.request_id=?`,
                    )
                    .get(String(parent), parent_request_id),
            'LOCAL_REVIEW_INTEGRITY',
        );
        prep = prior;
    }
}

function recovery(
    db: DatabaseSync,
    state: NonNullable<ReturnType<typeof snapshot>>,
    row: Fields,
    h: Fields & { id: string },
    prep: Preparation,
    recovered: ReturnType<typeof recoverReport>,
) {
    const { result, markdown, report, checkpoint } = recovered;
    const { workflow_id, status } = state;
    const handoff_id = h.id;
    const ref = prep.ref;
    const original = { markdown, receipt: receipt(h, result) };
    ensure(
        isDeepStrictEqual(result.prepared_ref, ref) &&
            isDeepStrictEqual(state.prepared_ref, ref) &&
            checkpoint === [ref.request_id, ref.source_receipt_id, ref.sha256, report.sha256].join(':'),
        'LOCAL_REVIEW_INTEGRITY',
    );
    if (row.status !== 'COMPLETED') {
        ensure(
            row.revision === state.revision && !state.review_decision && !state.checkpoint && status === row.agent,
            'LOCAL_REVIEW_INTEGRITY',
        );
        if (row.status !== 'RESULT_READY') return { ...original, next_action: 'RECOVER' };
        ensure(isDeepStrictEqual(object(row.receipt), original.receipt), 'LOCAL_REVIEW_INTEGRITY');
        return { ...original, next_action: 'RECORD' };
    }
    const accepted = db
        .prepare(
            `SELECT r.*,s.position FROM agent_receipts r JOIN workflow_steps s USING(workflow_id,handoff_id)
        WHERE r.workflow_id=? AND r.handoff_id=?`,
        )
        .get(workflow_id, handoff_id);
    ensure(
        accepted &&
            accepted.task === h.task &&
            accepted.agent === h.to &&
            accepted.decision === 'AWAITING_USER_DECISION' &&
            accepted.checkpoint === checkpoint &&
            state.checkpoint === checkpoint &&
            accepted.handoff_sha256 === historyDigest(h) &&
            accepted.receipt_sha256 === historyDigest(receiptMessage(original.receipt)) &&
            isDeepStrictEqual(object(row.receipt), original.receipt),
        'LOCAL_REVIEW_INTEGRITY',
    );
    const round = consultationRound(db, prep);
    if (status !== 'AWAITING_USER_DECISION') {
        ensure(state.review_decision, 'LOCAL_REVIEW_INTEGRITY');
        return { ...original, next_action: status === 'END' ? 'COMPLETE' : 'BLOCKED' };
    }
    ensure(
        !state.review_decision &&
            state.last?.handoff_id === handoff_id &&
            accepted.revision === state.revision &&
            accepted.position === state.accepted_stages.length - 1 &&
            !db
                .prepare(
                    "SELECT 1 FROM workflow_attempts WHERE workflow_id=? AND status IN ('RESERVED','RESULT_READY','UNCERTAIN')",
                )
                .get(workflow_id),
        'LOCAL_REVIEW_INTEGRITY',
    );
    return {
        ...original,
        next_action: 'PRESENT_REPORT',
        presentation: {
            status,
            workflow_id,
            handoff_id,
            prepared_ref: ref,
            report_ref: report,
            link: '[Parecer técnico local](' + report.path + ')',
            round,
            ...(round === null && { round_limitation: 'Linhagem histórica insuficiente para numerar a rodada.' }),
            checkpoint,
            instruction:
                'Exiba link e rodada, reproduza markdown integral sem alterações, mostre checkpoint exato e aguarde a decisão humana.',
        },
    };
}

export function localAction(root: string, db: DatabaseSync, name: string, workflow: string, args: Fields): Fields {
    try {
        keys(args, Object.keys(localTools.find((t) => t.name === name)!.inputSchema.properties));
        sameContract(db, workflow);
        const state = snapshot(db, workflow)!;
        ensure(state.provider === 'local', 'LOCAL_PROVIDER');
        const { row, handoff: h } = attempt(db, workflow, args.handoff_id);
        const recovering = name === 'recover_local_report';
        const ready = row.status === 'RESERVED' || row.status === 'UNCERTAIN';
        if (!recovering || ready) {
            const stage = pinnedStages(db, workflow)[state.accepted_stages.length];
            ensure(
                ready &&
                    row.revision === state.revision &&
                    stage &&
                    stage.id === row.stage_id &&
                    stageMatches(stage, row.agent, row.task),
                'LOCAL_ATTEMPT',
            );
        } else ensure(['RESULT_READY', 'COMPLETED'].includes(String(row.status)), 'LOCAL_ATTEMPT');
        storedPacket(db, workflow, row, h);
        const { scopes, sanitize } = policy(root);
        const bound = requireAccess(db, workflow, scopes);
        function reply(data: Fields) {
            return { decision: 'LOCAL_RESULT', can_dispatch: false, ...data };
        }
        if (name === 'resolve_local_context') {
            ensure(
                row.status === 'RESERVED' && ['SELECT_LOCAL_CONTEXT', 'REFINE_LOCAL_PROMPT'].includes(String(h.task)),
                'LOCAL_PHASE',
            );
            const parent = state.parent_workflow_id;
            const run = (check?: () => void) => resolve(db, workflow, h, args, scopes, parent, bound, check);
            if (bound) return reply(run());
            const lineage = typeof parent === 'string' ? readPreparation(db, parent).body.lineage : workflow;
            return reply(timedRetrieval(db, { workflow_id: workflow, handoff_id: h.id, lineage }, 'resolve', run));
        }
        ensure(bound, 'LOCAL_SELECTION');
        if (name === 'prepare_local_consultation') {
            ensure(row.status === 'RESERVED' || Object.keys(args).length === 2, 'LOCAL_ATTEMPT');
            return reply(prepare(db, workflow, h, args, bound, state.parent_workflow_id, sanitize));
        }
        ensure(h.task === 'CONSULT_ARTIFACTS', 'LOCAL_PHASE');
        const prep = readPreparation(db, workflow);
        ensure(
            isDeepStrictEqual(prep.ref, h.payload.prepared_ref) &&
                prep.body.catalog_id === bound.catalog.id &&
                isDeepStrictEqual(prep.body.projects, bound.projects),
            'LOCAL_PREPARATION',
        );
        const ctx = {
            ...bound,
            attempt: {
                workflow_id: workflow,
                handoff_id: h.id,
                request_id: prep.ref.request_id,
                lineage: prep.body.lineage,
            },
        };
        if (recovering) {
            const recovered = recoverReport(root, db, ctx.attempt);
            return reply(recovery(db, state, row, h, prep, recovered));
        }
        if (name === 'finalize_local_report') {
            ensure(
                row.status === 'RESERVED' ||
                    db.prepare('SELECT 1 FROM local_reports WHERE workflow_id=?').get(workflow),
                'LOCAL_ATTEMPT',
            );
            const result = finalizeReport(root, db, ctx, prep, args.result, sanitize);
            return reply({ receipt: receipt(h, result) });
        }
        ensure(!db.prepare('SELECT 1 FROM local_reports WHERE workflow_id=?').get(workflow), 'LOCAL_RESULT_EXISTS');
        ensure(row.status === 'RESERVED', 'LOCAL_ATTEMPT');
        const result =
            name === 'search_local_evidence'
                ? search(db, root, ctx, args.terms, args.page ?? 0, args.expand_from, args.justification)
                : readEvidence(db, root, ctx, args.evidence_ref, sanitize);
        return reply({ ...result, usage: usage(db, prep.body.lineage) });
    } catch (error) {
        if (error instanceof LifecycleError) throw error;
        if (error instanceof RetrievalError && error.message.endsWith('_BUDGET'))
            return {
                decision: 'INVALID_WORKFLOW',
                workflow_error: error.message,
                can_dispatch: false,
                coverage: 'incomplete',
                gaps: [error.message],
                next_step:
                    'Respeite o limite acumulado. Indique as lacunas em resultado parcial ou bloqueado. Não reinicie a investigação.',
            };
        if (error instanceof RetrievalError || (error instanceof Error && /^LOCAL_[A-Z_]+$/.test(error.message)))
            throw new LifecycleError(error.message);
        throw new LifecycleError('LOCAL_INTEGRITY');
    }
}
