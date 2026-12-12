import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isRecord } from '../src/shared/validation.ts';

const providers = ['web-manual', 'mcp', 'cli', 'browser'] as const;
type Provider = (typeof providers)[number];
const weights = { correctness: 30, coverage: 25, traceability: 20, relationships: 15, depth: 10 } as const;
type Dimension = keyof typeof weights;
const dimensions = Object.keys(weights) as Dimension[];
type Review = Record<Dimension, 0 | 1 | 2 | null>;
const diagramWeights = { correctness: 30, coverage: 25, traceability: 15, depth: 5, diagram: 25 } as const;

interface Observation {
    provider: Provider;
    case_id: string;
    repetition: number;
    conditions_sha256: string;
    status: 'OK' | 'PARCIAL' | 'BLOQUEADO' | 'PENDENTE';
    latency_ms: number;
    answer_sha256: string | null;
    integrity: 'pass' | 'fail' | null;
    review: Review;
    diagram_review: 0 | 1 | 2 | null;
    diagram_integrity: 'pass' | 'fail' | null;
}

function digest(value: unknown): value is string {
    return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function identifier(value: unknown): value is string {
    return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(value);
}

function integer(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function readObservation(raw: unknown, diagramRequired: boolean): Observation {
    if (
        !isRecord(raw) ||
        !providers.some((provider) => provider === raw.provider) ||
        !identifier(raw.case_id) ||
        !integer(raw.repetition) ||
        raw.repetition < 1 ||
        !digest(raw.conditions_sha256) ||
        (raw.status !== 'OK' && raw.status !== 'PARCIAL' && raw.status !== 'BLOQUEADO' && raw.status !== 'PENDENTE') ||
        !integer(raw.latency_ms) ||
        (raw.answer_sha256 !== null && !digest(raw.answer_sha256)) ||
        (raw.integrity !== null && raw.integrity !== 'pass' && raw.integrity !== 'fail') ||
        !isRecord(raw.review)
    ) {
        throw new Error('Observação inválida; use null para dados não verificados.');
    }
    const review: Partial<Review> = {};
    for (const dimension of dimensions) {
        const value = raw.review[dimension];
        if (value !== null && value !== 0 && value !== 1 && value !== 2) {
            throw new Error('Revisão inválida: ' + dimension);
        }
        review[dimension] = value;
    }
    const diagramReview = raw.review.diagram ?? null;
    const diagramIntegrity = raw.diagram_integrity ?? null;
    if (
        (diagramReview !== null && diagramReview !== 0 && diagramReview !== 1 && diagramReview !== 2) ||
        (diagramIntegrity !== null && diagramIntegrity !== 'pass' && diagramIntegrity !== 'fail') ||
        (!diagramRequired && (diagramReview !== null || diagramIntegrity !== null))
    ) {
        throw new Error('Avaliação de diagrama incompatível com o caso.');
    }
    const usable = raw.status === 'OK' || raw.status === 'PARCIAL';
    if (usable !== (raw.answer_sha256 !== null)) {
        throw new Error('Hash da resposta deve existir somente para retorno utilizável.');
    }
    if (
        !usable &&
        (raw.integrity !== null ||
            diagramReview !== null ||
            diagramIntegrity !== null ||
            dimensions.some((dimension) => review[dimension] !== null))
    ) {
        throw new Error('Não pontue como resposta utilizável uma tentativa bloqueada ou pendente.');
    }
    return {
        provider: raw.provider as Provider,
        case_id: raw.case_id,
        repetition: raw.repetition,
        conditions_sha256: raw.conditions_sha256,
        status: raw.status,
        latency_ms: raw.latency_ms,
        answer_sha256: raw.answer_sha256,
        integrity: raw.integrity,
        review: review as Review,
        diagram_review: diagramReview,
        diagram_integrity: diagramIntegrity,
    };
}

function quality(item: Observation, diagramRequired: boolean): number | null {
    if (item.status === 'BLOQUEADO' || item.status === 'PENDENTE') return 0;
    if (item.integrity === null || dimensions.some((dimension) => item.review[dimension] === null)) return null;
    if (diagramRequired && (item.diagram_review === null || item.diagram_integrity === null)) return null;
    if (item.integrity === 'fail' || (diagramRequired && item.diagram_integrity === 'fail')) return 0;
    if (diagramRequired) {
        const { correctness, coverage, traceability, depth } = diagramWeights;
        return (
            ((item.review.correctness ?? 0) * correctness +
                (item.review.coverage ?? 0) * coverage +
                (item.review.traceability ?? 0) * traceability +
                (item.review.depth ?? 0) * depth +
                (item.diagram_review ?? 0) * diagramWeights.diagram) /
            2
        );
    }
    return dimensions.reduce((score, dimension) => score + ((item.review[dimension] ?? 0) * weights[dimension]) / 2, 0);
}

function mean(values: number[]): number | null {
    return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function percentile95(values: number[]): number | null {
    if (!values.length) return null;
    return [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1] ?? null;
}

/** Offline, paired and fail-closed: compare only the predeclared matrix; never make network calls. */
export function compareNotebookProviders(input: unknown) {
    if (
        !isRecord(input) ||
        input.schema_version !== 1 ||
        !Array.isArray(input.cases) ||
        !input.cases.length ||
        !integer(input.repetitions) ||
        input.repetitions < 1 ||
        input.repetitions > 100 ||
        !Array.isArray(input.observations)
    ) {
        throw new Error('Informe schema_version 1, casos, 1–100 repetições e observações.');
    }
    const cases = new Map<string, { conditions: string; diagramRequired: boolean }>();
    for (const item of input.cases as unknown[]) {
        if (
            !isRecord(item) ||
            !identifier(item.case_id) ||
            !digest(item.conditions_sha256) ||
            (item.diagram_required !== undefined && typeof item.diagram_required !== 'boolean') ||
            cases.has(item.case_id)
        ) {
            throw new Error('Caso inválido ou repetido.');
        }
        cases.set(item.case_id, {
            conditions: item.conditions_sha256,
            diagramRequired: item.diagram_required === true,
        });
    }
    const observations = new Map<string, Observation>();
    for (const raw of input.observations as unknown[]) {
        const declared = isRecord(raw) && typeof raw.case_id === 'string' ? cases.get(raw.case_id) : undefined;
        const item = readObservation(raw, declared?.diagramRequired === true);
        const key = item.case_id + ':' + item.repetition + ':' + item.provider;
        if (
            declared?.conditions !== item.conditions_sha256 ||
            item.repetition > input.repetitions ||
            observations.has(key)
        ) {
            throw new Error('Observação fora da matriz, duplicada ou condições divergentes: ' + key);
        }
        observations.set(key, item);
    }
    const missing: string[] = [];
    const unreviewed: string[] = [];
    for (const caseId of cases.keys()) {
        for (let repetition = 1; repetition <= input.repetitions; repetition++) {
            for (const provider of providers) {
                const key = caseId + ':' + repetition + ':' + provider;
                const item = observations.get(key);
                if (!item) missing.push(key);
                else if (quality(item, cases.get(caseId)?.diagramRequired === true) === null) unreviewed.push(key);
            }
        }
    }
    const comparable = missing.length === 0 && unreviewed.length === 0;
    const metrics = providers.map((provider) => {
        const rows = [...observations.values()].filter((item) => item.provider === provider);
        const usable = rows.filter((item) => item.status === 'OK' || item.status === 'PARCIAL');
        const scores = rows
            .map((item) => quality(item, cases.get(item.case_id)?.diagramRequired === true))
            .filter((value): value is number => value !== null);
        const diagrams = rows.filter((item) => cases.get(item.case_id)?.diagramRequired === true);
        return {
            provider,
            attempts: rows.length,
            usable: usable.length,
            partial: rows.filter((item) => item.status === 'PARCIAL').length,
            integrity_failures: usable.filter((item) => item.integrity === 'fail').length,
            integrity_unverified: usable.filter((item) => item.integrity === null).length,
            diagram_failures: diagrams.filter((item) => item.diagram_integrity !== 'pass').length,
            quality_0_to_100: comparable ? mean(scores) : null,
            mean_latency_ms: mean(rows.map((item) => item.latency_ms)),
            p95_latency_ms: percentile95(rows.map((item) => item.latency_ms)),
        };
    });
    const browser = metrics.find((item) => item.provider === 'browser');
    const manual = metrics.find((item) => item.provider === 'web-manual');
    const mcp = metrics.find((item) => item.provider === 'mcp');
    const browserQuality = browser?.quality_0_to_100;
    const manualQuality = manual?.quality_0_to_100;
    const mcpQuality = mcp?.quality_0_to_100;
    return {
        planned_per_provider: cases.size * input.repetitions,
        comparable,
        missing,
        unreviewed,
        metrics,
        // A candidate only; humans must additionally validate extraction and real account behavior.
        meets_proposed_quality_gate:
            comparable &&
            browser !== undefined &&
            mcp !== undefined &&
            typeof browserQuality === 'number' &&
            typeof manualQuality === 'number' &&
            typeof mcpQuality === 'number' &&
            browser.usable >= mcp.usable &&
            browser.integrity_failures === 0 &&
            browser.diagram_failures === 0 &&
            browserQuality >= manualQuality - 5 &&
            browserQuality >= mcpQuality + 5,
    };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const filename = process.argv[2];
        if (!filename || process.argv.length !== 3)
            throw new Error('Uso: node tools/compare-notebook-providers.ts ensaio.json');
        const input: unknown = JSON.parse(fs.readFileSync(filename, 'utf8'));
        const result = compareNotebookProviders(input);
        console.log(JSON.stringify(result, null, 2));
        if (!result.comparable) process.exitCode = 1;
    } catch (error) {
        console.error(error instanceof Error ? error.message : 'Falha na avaliação.');
        process.exitCode = 1;
    }
}
