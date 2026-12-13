import { isDeepStrictEqual } from 'node:util';
import { parse, stringify } from 'yaml';
import type { prepareConsultation } from './consultation-preparation.ts';
import { invalid } from './consultation-paths.ts';
import { activeRoot, receiptIdPattern } from './agent-communication.ts';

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
) {
    const original = result.prepared_ref.source_receipt_id;
    if (
        result.root_agent !== activeRoot ||
        'question' in result ||
        !validPreparationReceiptId(id, original, task === 'RECOVER_PREPARATION')
    )
        return invalid('Identidade do recibo de preparação inválida.');
    const envelope = {
        receipt: { id, agent: 'prompt-engineer', return_to: activeRoot, task, outcome: 'completed', result },
    };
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
