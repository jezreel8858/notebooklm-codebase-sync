import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isCollection, isMap, isScalar, LineCounter, parse, parseDocument, visit } from 'yaml';
import { projectRoot } from '../src/shared/project-root.ts';
import { isRecord } from '../src/shared/validation.ts';
import { invalidReceipt } from './workflow-diagnostics.ts';
import { assessReturn, handoffProblem, inspectExchange, validHandoff, validReceipt } from './agent-communication.ts';

const optionalMetrics = ['context_mode_calls', 'tool_input_bytes', 'tool_output_bytes'] as const;
const metrics = [
    'tool_calls',
    'instruction_bytes',
    'duplicate_reads',
    'latency_ms',
    'tokens',
    'credits',
    ...optionalMetrics,
] as const;
type Metric = (typeof metrics)[number];
type Verdict = 'pass' | 'fail' | 'unverified';

interface BehaviorCase {
    id: string;
    routing_case?: string;
    expected_stages?: string[];
    expected_submissions: number;
    criterion: string;
}

export interface BehaviorCorpus {
    cases: { id: string; expected_stages: string[] }[];
    behavior_cases: BehaviorCase[];
}

function strings(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string' && item.trim().length > 0);
}

function count(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function metric(value: unknown, key: Metric): number | null {
    if (value === null || (value === undefined && optionalMetrics.some((name) => name === key))) return null;
    if (key === 'credits' && typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
    if (count(value)) return value;
    throw new Error('Métrica inválida: ' + key);
}

interface Observation {
    case_id: string;
    repetition: number;
    stages: string[] | null;
    submissions: number | null;
    acceptance: 'pass' | 'fail' | null;
    metrics: Record<Metric, number | null>;
    evidence: string | null;
}

function readObservation(value: unknown): Observation {
    if (
        !isRecord(value) ||
        typeof value.case_id !== 'string' ||
        !count(value.repetition) ||
        value.repetition === 0 ||
        (value.stages !== null && !strings(value.stages)) ||
        (value.submissions !== null && !count(value.submissions)) ||
        (value.acceptance !== null && value.acceptance !== 'pass' && value.acceptance !== 'fail') ||
        (value.evidence !== null && (typeof value.evidence !== 'string' || !value.evidence.trim())) ||
        !isRecord(value.metrics)
    ) {
        throw new Error('Observação inválida; use null para dados não observados.');
    }
    const values = value.metrics;
    const recorded = Object.fromEntries(metrics.map((key) => [key, metric(values[key], key)])) as Record<
        Metric,
        number | null
    >;
    return {
        case_id: value.case_id,
        repetition: value.repetition,
        stages: value.stages,
        submissions: value.submissions,
        acceptance: value.acceptance,
        metrics: recorded,
        evidence: value.evidence,
    };
}

function readRun(value: unknown) {
    if (
        !isRecord(value) ||
        typeof value.revision !== 'string' ||
        !/^[0-9a-f]{40}$/.test(value.revision) ||
        typeof value.host !== 'string' ||
        !value.host.trim() ||
        typeof value.models !== 'string' ||
        !value.models.trim() ||
        typeof value.fixture !== 'string' ||
        !value.fixture.trim() ||
        typeof value.settings !== 'string' ||
        !value.settings.trim() ||
        !Array.isArray(value.observations)
    ) {
        throw new Error('Execução inválida; registre revisão, host, modelos, fixture e configurações reais.');
    }
    return {
        revision: value.revision,
        host: value.host,
        models: value.models,
        fixture: value.fixture,
        settings: value.settings,
        observations: value.observations.map(readObservation),
    };
}

function expectations(corpus: BehaviorCorpus) {
    const cases = new Map<string, { stages: string[]; submissions: number }>();
    for (const item of corpus.behavior_cases) {
        const route = corpus.cases.find((entry) => entry.id === item.routing_case);
        const stages = item.routing_case ? route?.expected_stages : item.expected_stages;
        if (
            cases.has(item.id) ||
            !strings(stages) ||
            !count(item.expected_submissions) ||
            !item.criterion.trim() ||
            Boolean(item.routing_case) === Boolean(item.expected_stages)
        ) {
            throw new Error('Caso comparativo inválido: ' + item.id);
        }
        cases.set(item.id, { stages, submissions: item.expected_submissions });
    }
    if (!cases.size) throw new Error('Corpus comparativo vazio.');
    return cases;
}

function indexRun(observations: Observation[], cases: ReturnType<typeof expectations>) {
    const indexed = new Map<string, Observation>();
    for (const item of observations) {
        const key = item.case_id + ':' + item.repetition;
        if (!cases.has(item.case_id) || indexed.has(key)) throw new Error('Caso desconhecido ou repetido: ' + key);
        indexed.set(key, item);
    }
    if (!indexed.size) throw new Error('Nenhuma observação; não há comparação.');
    return indexed;
}

function verdict(item: Observation, expected: { stages: string[]; submissions: number }): Verdict {
    if (!item.evidence) return 'unverified';
    if (
        item.acceptance === 'fail' ||
        (item.stages !== null && JSON.stringify(item.stages) !== JSON.stringify(expected.stages)) ||
        (item.submissions !== null && item.submissions !== expected.submissions)
    ) {
        return 'fail';
    }
    return item.acceptance === 'pass' && item.stages !== null && item.submissions !== null ? 'pass' : 'unverified';
}

/** Compare paired observations only; this never invokes an agent or certifies the supplied human review. */
export function compareAgentEvals(corpus: BehaviorCorpus, baseline: unknown, candidate: unknown) {
    const cases = expectations(corpus);
    const before = readRun(baseline);
    const after = readRun(candidate);
    if (
        before.revision === after.revision ||
        before.host !== after.host ||
        before.models !== after.models ||
        before.fixture !== after.fixture ||
        before.settings !== after.settings
    ) {
        throw new Error('Execuções não comparáveis: use revisões distintas e condições equivalentes.');
    }
    const left = indexRun(before.observations, cases);
    const right = indexRun(after.observations, cases);
    if (left.size !== right.size || [...left.keys()].some((key) => !right.has(key))) {
        throw new Error('Compare os mesmos casos e repetições; não descarte tentativas.');
    }
    const missing = new Set(cases.keys());
    const pairs = [...left].map(([key, a]) => {
        const b = right.get(key);
        const expected = cases.get(a.case_id);
        if (!b || !expected) throw new Error('Par de avaliação ausente.');
        missing.delete(a.case_id);
        const previous = verdict(a, expected);
        const current = verdict(b, expected);
        const delta = Object.fromEntries(
            metrics.map((name) => {
                const x = a.metrics[name];
                const y = b.metrics[name];
                return [name, x === null || y === null || !a.evidence || !b.evidence ? null : y - x];
            }),
        );
        return { case_id: a.case_id, repetition: a.repetition, before: previous, after: current, delta };
    });
    return {
        baseline: before.revision,
        candidate: after.revision,
        pairs,
        missing_cases: [...missing],
        candidate_failures: pairs.filter((pair) => pair.after === 'fail').length,
        candidate_unverified: pairs.filter((pair) => pair.after === 'unverified').length,
        baseline_unverified: pairs.filter((pair) => pair.before === 'unverified').length,
        regressions: pairs.filter((pair) => pair.before === 'pass' && pair.after === 'fail').length,
    };
}

function readMessage(body: string) {
    try {
        const lineCounter = new LineCounter();
        const doc = parseDocument(body, { lineCounter, prettyErrors: false });
        if (doc.errors.length || doc.warnings.length) return undefined;
        // Check structural columns only. Literal Markdown has its own indentation.
        let valid = true;
        visit(doc, (_, node, path) => {
            if (!isCollection(node)) return undefined;
            const depth = path.filter(isCollection).length;
            if (node.flow) {
                if (depth <= 2) valid = false;
                return visit.SKIP;
            }
            const column = 1 + 2 * depth;
            if (!node.range || lineCounter.linePos(node.range[0]).col !== column) valid = false;
            if (isMap(node)) {
                for (const { key } of node.items) {
                    if (
                        !isScalar(key) ||
                        typeof key.value !== 'string' ||
                        !key.range ||
                        lineCounter.linePos(key.range[0]).col !== column
                    )
                        valid = false;
                }
            }
            return undefined;
        });
        if (!valid) return undefined;
        const value: unknown = doc.toJS({ maxAliasCount: 0 });
        if (isRecord(value) && Object.keys(value).length === 1) return value;
    } catch {
        // Parser diagnostics may contain private data.
    }
    return undefined;
}

/** Check the exact conversational text separately from the decoded exchange fixture. */
export function checkMessageFixture(input: string) {
    const body = /^```yaml\n((?:handoff|receipt):\n[\s\S]+\n)```\n?$/.exec(input.replaceAll('\r\n', '\n'))?.[1];
    const value = body && readMessage(body);
    if (value && validHandoff(value.handoff)) return 'HANDOFF';
    if (value && validReceipt(value.receipt)) return 'RECEIPT';
    return 'INVALID_MESSAGE';
}

/** A host observation, separate from the untrusted text. No replay or authentication here. */
export function checkReturnFixture(input: string) {
    try {
        return assessReturnMessage(parse(input, { maxAliasCount: 0 })).decision;
    } catch {
        return 'INVALID_RECEIPT';
    }
}

export function assessReturnMessage(observed: unknown, onChecked?: (receipt: Record<string, unknown>) => void) {
    try {
        if (!isRecord(observed) || typeof observed.message !== 'string') return invalidReceipt('MESSAGE_REQUIRED');
        if (!validHandoff(observed.handoff)) return invalidReceipt(handoffProblem(observed.handoff) ?? 'HANDOFF_SHAPE');
        if (observed.selected_agent !== observed.handoff.to) return invalidReceipt('SELECTED_AGENT');
        const message = observed.message.replaceAll('\r\n', '\n');
        const block = /^```yaml\n(receipt:\n[\s\S]*?\n)```(?:\n+(Resumo: [^\n`]+))?\n?$/.exec(message);
        const body = block?.[1] ?? message;
        if (!body.startsWith('receipt:\n') || /^```/m.test(body)) return invalidReceipt('MESSAGE_FENCE');
        const original = readMessage(body)?.receipt;
        if (!isRecord(original)) return invalidReceipt('MESSAGE_YAML');
        const checked = assessReturn(observed.handoff, observed.selected_agent, original);
        if (checked.decision === 'INVALID_RECEIPT') return checked;
        if (block?.[2] && (observed.handoff.task !== 'DISCOVER' || observed.summary_redundant !== true)) {
            // An intact READY with extraneous prose can be reprojected once, never accepted as-is.
            const recover = observed.handoff.task === 'REFINE_PROMPT' && checked.decision === 'COMPLETE';
            return {
                ...invalidReceipt(recover ? 'READY_TRAILING' : 'MESSAGE_TRAILING'),
                ...(recover ? { next_task: 'RECOVER_PREPARATION' } : {}),
            };
        }
        onChecked?.(original);
        return checked;
    } catch {
        return invalidReceipt('INTERNAL_FAILURE');
    }
}

/** A synthetic YAML fixture on stdin. Never echo payloads or parser diagnostics. */
export function checkExchangeFixture(input: string) {
    try {
        const value: unknown = parse(input, { maxAliasCount: 0 });
        if (isRecord(value) && Object.keys(value).length === 2) return inspectExchange(value.handoff, value.receipt);
    } catch {
        // A syntax error can include the original message.
    }
    return 'INVALID_RECEIPT';
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
    try {
        const [before, after, ...extra] = process.argv.slice(2);
        if ((before === '--exchange' || before === '--message' || before === '--return') && after === undefined) {
            const check =
                before === '--message'
                    ? checkMessageFixture
                    : before === '--return'
                      ? checkReturnFixture
                      : checkExchangeFixture;
            const disposition = check(fs.readFileSync(0, 'utf8'));
            console.log(disposition);
            if (disposition === 'INVALID_RECEIPT' || disposition === 'INVALID_MESSAGE') process.exitCode = 1;
        } else {
            if (!before || !after || extra.length)
                throw new Error('Uso: node tools/compare-agent-evals.ts antes.json depois.json');
            const corpus = parse(
                fs.readFileSync(path.join(projectRoot, 'eval/agent-routing/cases.yaml'), 'utf8'),
            ) as BehaviorCorpus;
            const report = compareAgentEvals(
                corpus,
                JSON.parse(fs.readFileSync(before, 'utf8')) as unknown,
                JSON.parse(fs.readFileSync(after, 'utf8')) as unknown,
            );
            console.log(JSON.stringify(report, null, 2));
        }
    } catch {
        // Invalid observations may contain private data; do not dump content or paths.
        console.error('Comparação inválida. Confira o corpus, observações pareadas e condições no guia de avaliação.');
        process.exitCode = 1;
    }
}
