import { parseArgs } from 'node:util';
import {
    PreparationError,
    validatePreparationIdentity,
    validatePreparedReference,
    type PreparedReference,
} from './consultation-preparation.ts';

export type PreparedCommand = 'prepare' | 'inspect-prepared' | 'prepared' | 'recover-prepared' | 'read-prepared';

export type PreparedArguments =
    | { command: 'prepare'; requestId: string; rootAgent: string; sourceReceiptId: string }
    | { command: 'inspect-prepared'; ref: PreparedReference; rootAgent: string }
    | { command: 'prepared' | 'recover-prepared'; ref: PreparedReference; rootAgent: string; receiptOnly: boolean }
    | {
          command: 'read-prepared';
          ref: PreparedReference;
          rootAgent: string;
          field: 'answer' | 'evidence';
          offset: number;
      };

export function isPreparedCommand(value: string | undefined): value is PreparedCommand {
    return (
        value === 'prepare' ||
        value === 'inspect-prepared' ||
        value === 'prepared' ||
        value === 'recover-prepared' ||
        value === 'read-prepared'
    );
}

function invalidArguments(): never {
    throw new PreparationError(
        'INVALID_PREPARATION_ARGUMENTS',
        'Use --root-agent e --source-receipt-id; argumentos ausentes, repetidos ou incompatíveis.',
    );
}

/** Named flags for agents; legacy positional syntax remains available to operators. */
export function parsePreparedArguments(command: PreparedCommand, args: string[]): PreparedArguments {
    const requestId = args[0] ?? '';
    const sha256 = command === 'prepare' ? '' : (args[1] ?? '');
    const tail = args.slice(command === 'prepare' ? 1 : 2);
    const readsPage = command === 'read-prepared';
    const acceptsReceiptOnly = command === 'prepared' || command === 'recover-prepared';
    let rootAgent: string;
    let sourceReceiptId: string;
    let receiptOnly = false;
    let field: string | undefined;
    let offset: string | undefined;

    if (tail.length === 0 || tail[0]?.startsWith('--')) {
        try {
            const { values, tokens } = parseArgs({
                args: tail,
                options: {
                    'root-agent': { type: 'string' },
                    'source-receipt-id': { type: 'string' },
                    'receipt-only': { type: 'boolean' },
                    field: { type: 'string' },
                    offset: { type: 'string' },
                },
                strict: true,
                allowPositionals: false,
                tokens: true,
            });
            const seen = new Set<string>();
            for (const token of tokens) {
                if (token.kind !== 'option' || seen.has(token.name)) return invalidArguments();
                seen.add(token.name);
            }
            if (
                (!acceptsReceiptOnly && seen.has('receipt-only')) ||
                (!readsPage && (seen.has('field') || seen.has('offset')))
            ) {
                return invalidArguments();
            }
            rootAgent = typeof values['root-agent'] === 'string' ? values['root-agent'] : '';
            sourceReceiptId = typeof values['source-receipt-id'] === 'string' ? values['source-receipt-id'] : '';
            receiptOnly = values['receipt-only'] === true;
            field = typeof values.field === 'string' ? values.field : undefined;
            offset = typeof values.offset === 'string' ? values.offset : undefined;
        } catch {
            return invalidArguments();
        }
    } else {
        rootAgent = tail[0] ?? '';
        sourceReceiptId = tail[1] ?? '';
        const extra = tail.slice(2);
        if (readsPage) {
            if (extra.length !== 2) return invalidArguments();
            [field, offset] = extra;
        } else if (acceptsReceiptOnly) {
            if (extra.length > 1 || (extra.length === 1 && extra[0] !== '--receipt-only')) {
                return invalidArguments();
            }
            receiptOnly = extra[0] === '--receipt-only';
        } else if (extra.length) {
            return invalidArguments();
        }
    }

    if (command === 'prepare') {
        validatePreparationIdentity(requestId, rootAgent, sourceReceiptId);
        return { command, requestId, rootAgent, sourceReceiptId };
    }
    const ref = { request_id: requestId, sha256, source_receipt_id: sourceReceiptId };
    validatePreparedReference(ref, rootAgent);
    if (command === 'read-prepared') {
        if (
            (field !== 'answer' && field !== 'evidence') ||
            offset === undefined ||
            !/^(0|[1-9]\d*)$/.test(offset) ||
            !Number.isSafeInteger(Number(offset))
        ) {
            throw new PreparationError('INVALID_RESULT_RANGE', 'Campo ou offset de resultado inválido.');
        }
        return { command, ref, rootAgent, field, offset: Number(offset) };
    }
    if (command === 'inspect-prepared') return { command, ref, rootAgent };
    return { command, ref, rootAgent, receiptOnly };
}
