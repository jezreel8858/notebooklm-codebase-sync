import { registry } from './agent-registry.ts';
import { isDeepStrictEqual } from 'node:util';
import { parse, stringify } from 'yaml';
import type { prepareConsultation, runPreparedConsultation } from './consultation-preparation.ts';
import { invalid } from './consultation-paths.ts';
import { activeRoot, receiptIdPattern } from './agent-communication.ts';

// Legacy serializers have no workflow binding. Never guess between compatible executors.
function executor(contract: string) {
    const names = new Set(
        Object.values(registry.stages)
            .filter((stage) => stage.contract === contract && registry.agents[stage.executor]!.enabled)
            .map((stage) => stage.executor),
    );
    if (names.size !== 1) throw new Error('Ambiguous or unavailable executor');
    return [...names][0]!;
}

export function validPreparationReceiptId(id: string, original: string, recovery: boolean) {
    return (
        receiptIdPattern.test(id) &&
        receiptIdPattern.test(original) &&
        (recovery ? id !== original && id.split('-')[0] === original.split('-')[0] : id === original)
    );
}

/** Serialize only the question-free projection returned by prepare or inspect-prepared. */
export function preparationReceipt(
    result: ReturnType<typeof prepareConsultation>,
    id: string,
    task: 'REFINE_PROMPT' | 'RECOVER_PREPARATION',
    agent = executor('REFINE_PROMPT'),
) {
    const original = result.prepared_ref.source_receipt_id;
    if (
        result.root_agent !== activeRoot ||
        'question' in result ||
        !validPreparationReceiptId(id, original, task === 'RECOVER_PREPARATION')
    )
        return invalid('Identidade do recibo de preparação inválida.');
    return receiptYaml({
        receipt: { id, agent, return_to: activeRoot, task, outcome: 'completed', result },
    });
}

/** Only a bound failure can be projected here. Never infer a submission state from the error code. */
export function blockedConsultationReceipt(
    { result, preparation }: Awaited<ReturnType<typeof runPreparedConsultation>>,
    id: string,
    task: 'CONSULT' | 'RECOVER_CONSULTATION',
    agent = executor('CONSULT'),
) {
    const ref = preparation.prepared_ref;
    if (
        preparation.root_agent !== activeRoot ||
        !receiptIdPattern.test(id) ||
        id === ref.source_receipt_id ||
        result.status !== 'BLOQUEADO'
    )
        return invalid('Recibo de bloqueio inválido.');
    const { diagnostic, code, message, status, provider } = result;
    const observed = diagnostic ? `phase=${diagnostic.phase} submission=${diagnostic.submission}\n${message}` : message;
    return receiptYaml({
        receipt: {
            id,
            agent,
            return_to: activeRoot,
            task,
            outcome: 'blocked',
            result: {
                ...ref,
                status,
                transport_status: status,
                code,
                ...(provider ? { provider } : {}),
                mode: preparation.mode,
                preparation,
                review: null,
            },
            diagnostic: {
                code,
                observed,
                next_step:
                    task === 'CONSULT'
                        ? 'Preserve a referência e reconcilie com RECOVER_CONSULTATION antes de decidir qualquer retomada.'
                        : 'Confira o bloqueio e a reserva com a raiz. Não reenvie automaticamente.',
            },
        },
    });
}

function receiptYaml(envelope: object) {
    // Quoted JSON strings keep literal newlines, ambiguous scalars and terminal code pages safe.
    const yaml = stringify(envelope, {
        aliasDuplicateObjects: false,
        lineWidth: 0,
        defaultKeyType: 'PLAIN',
        defaultStringType: 'QUOTE_DOUBLE',
        doubleQuotedAsJSON: true,
        blockQuote: false,
    }).replace(/[\u007f-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
    if (!isDeepStrictEqual(parse(yaml, { maxAliasCount: 0 }), envelope)) return invalid('Projeção YAML divergente.');
    return '```yaml\n' + yaml + '```\n';
}
