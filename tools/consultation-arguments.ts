import { parseArgs } from 'node:util';
import { activeRoot, receiptIdPattern } from './agent-communication.ts';
import { validPreparationReceiptId } from './preparation-receipt.ts';
import { validateWorkflowBinding, type WorkflowBinding } from './workflow-binding.ts';
import {
    PreparationError,
    validatePreparationIdentity,
    validatePreparedReference,
    type PreparedReference,
} from './consultation-preparation.ts';

export type PreparedCommand =
    | 'prepare'
    | 'inspect-prepared'
    | 'prepared'
    | 'recover-prepared'
    | 'read-prepared'
    | 'project-prepared';

export type PreparedArguments = (
    | { command: 'prepare'; requestId: string; rootAgent: string; sourceReceiptId: string; yamlId?: string }
    | { command: 'inspect-prepared'; ref: PreparedReference; rootAgent: string; yamlId?: string }
    | {
          command: 'prepared' | 'recover-prepared';
          ref: PreparedReference;
          rootAgent: string;
          receiptOnly: boolean;
          yamlId?: string;
          report?: true;
          retryNotSent?: true;
      }
    | { command: 'project-prepared'; ref: PreparedReference; rootAgent: string; unit: string; offset: number }
    | {
          command: 'read-prepared';
          ref: PreparedReference;
          rootAgent: string;
          field: 'answer' | 'evidence';
          offset: number;
      }
) & { workflow?: WorkflowBinding };

export function isPreparedCommand(value: string | undefined): value is PreparedCommand {
    return (
        value === 'prepare' ||
        value === 'inspect-prepared' ||
        value === 'prepared' ||
        value === 'recover-prepared' ||
        value === 'read-prepared' ||
        value === 'project-prepared'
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
    const projects = command === 'project-prepared';
    const acceptsReceiptOnly = command === 'prepared' || command === 'recover-prepared';
    let rootAgent: string;
    let sourceReceiptId: string;
    let receiptOnly = false;
    let report = false;
    let retryNotSent = false;
    let yamlId: string | undefined;
    let field: string | undefined;
    let offset: string | undefined;
    let unit: string | undefined;
    let workflow: WorkflowBinding | undefined;

    if (tail.length === 0 || tail[0]?.startsWith('--')) {
        try {
            const { values, tokens } = parseArgs({
                args: tail,
                options: {
                    'root-agent': { type: 'string' },
                    'source-receipt-id': { type: 'string' },
                    'workflow-id': { type: 'string' },
                    'handoff-id': { type: 'string' },
                    'receipt-only': { type: 'boolean' },
                    'receipt-yaml': { type: 'string' },
                    report: { type: 'boolean' },
                    'retry-not-sent': { type: 'boolean' },
                    field: { type: 'string' },
                    offset: { type: 'string' },
                    unit: { type: 'string' },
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
                (seen.has('retry-not-sent') && (command !== 'prepared' || !seen.has('report'))) ||
                (seen.has('report') && !seen.has('receipt-only')) ||
                (!readsPage && seen.has('field')) ||
                (!readsPage && !projects && seen.has('offset')) ||
                (!projects && seen.has('unit'))
            ) {
                return invalidArguments();
            }
            rootAgent = typeof values['root-agent'] === 'string' ? values['root-agent'] : '';
            sourceReceiptId = typeof values['source-receipt-id'] === 'string' ? values['source-receipt-id'] : '';
            yamlId = values['receipt-yaml'];
            if (seen.has('workflow-id') !== seen.has('handoff-id')) return invalidArguments();
            if (seen.has('workflow-id')) {
                const candidate = { workflow_id: values['workflow-id'], handoff_id: values['handoff-id'] };
                validateWorkflowBinding(candidate);
                workflow = candidate;
                if (
                    rootAgent !== activeRoot ||
                    (yamlId !== undefined && yamlId !== workflow.handoff_id) ||
                    (command === 'prepare' && sourceReceiptId !== workflow.handoff_id)
                )
                    return invalidArguments();
            }
            if (
                yamlId !== undefined &&
                (rootAgent !== activeRoot ||
                    (acceptsReceiptOnly
                        ? !seen.has('report') || !receiptIdPattern.test(yamlId) || yamlId === sourceReceiptId
                        : (command !== 'prepare' && command !== 'inspect-prepared') ||
                          !validPreparationReceiptId(yamlId, sourceReceiptId, command === 'inspect-prepared')))
            )
                return invalidArguments();
            receiptOnly = values['receipt-only'] === true;
            report = values.report === true;
            retryNotSent = values['retry-not-sent'] === true;
            field = typeof values.field === 'string' ? values.field : undefined;
            offset = typeof values.offset === 'string' ? values.offset : undefined;
            unit = typeof values.unit === 'string' ? values.unit : undefined;
        } catch {
            return invalidArguments();
        }
    } else {
        if (projects) return invalidArguments();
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

    const binding = workflow ? { workflow } : {};
    if (command === 'prepare') {
        validatePreparationIdentity(requestId, rootAgent, sourceReceiptId);
        return { command, requestId, rootAgent, sourceReceiptId, ...(yamlId ? { yamlId } : {}), ...binding };
    }
    const ref = { request_id: requestId, sha256, source_receipt_id: sourceReceiptId };
    validatePreparedReference(ref, rootAgent, command === 'prepared' ? 'active' : 'stored');
    if (command === 'read-prepared') {
        if (
            (field !== 'answer' && field !== 'evidence') ||
            offset === undefined ||
            !/^(0|[1-9]\d*)$/.test(offset) ||
            !Number.isSafeInteger(Number(offset))
        ) {
            throw new PreparationError('INVALID_RESULT_RANGE', 'Campo ou offset de resultado inválido.');
        }
        return { command, ref, rootAgent, field, offset: Number(offset), ...binding };
    }
    if (command === 'project-prepared') {
        const selected = unit ?? 'index';
        const start = offset ?? '0';
        if (
            !/^(?:index|answer|evidence|(?:mermaid|section)-[1-9]\d{0,7})$/.test(selected) ||
            !/^(0|[1-9]\d*)$/.test(start) ||
            !Number.isSafeInteger(Number(start)) ||
            (selected === 'index' && Number(start) !== 0)
        ) {
            throw new PreparationError('INVALID_RESULT_RANGE', 'Unidade ou offset de projeção inválido.');
        }
        return { command, ref, rootAgent, unit: selected, offset: Number(start), ...binding };
    }
    if (command === 'inspect-prepared') return { command, ref, rootAgent, ...(yamlId ? { yamlId } : {}), ...binding };
    return {
        command,
        ref,
        rootAgent,
        receiptOnly,
        ...(yamlId ? { yamlId } : {}),
        ...(report ? { report: true } : {}),
        ...(retryNotSent ? { retryNotSent: true } : {}),
        ...binding,
    };
}
