import { setTimeout as delay } from 'node:timers/promises';
import { CONSULTATION_MAX_TRANSPORT_BYTES } from './consultation-output.ts';

export type BrowserFailureCode =
    | 'browser_start'
    | 'browser_auth'
    | 'browser_target'
    | 'browser_fresh_chat'
    | 'browser_sources'
    | 'browser_ui'
    | 'browser_timeout'
    | 'browser_limit';

export class BrowserFailure extends Error {
    readonly category: BrowserFailureCode;

    constructor(category: BrowserFailureCode) {
        super(category);
        this.category = category;
    }
}

export interface BrowserSnapshot {
    answer: string;
    codeBlocks: string[];
    references: Array<{ text: string; label: string | null }>;
    complete: boolean;
}

export interface BrowserChat {
    prepare(): Promise<number>;
    submit(): Promise<void>;
    snapshot(): Promise<BrowserSnapshot | null>;
}

interface BrowserClock {
    now(): number;
    pause(): Promise<void>;
}

const realClock: BrowserClock = {
    now: () => performance.now(),
    pause: () => delay(1000),
};

/** Stability alone is not completion. Require a positive, answer-scoped UI completion signal. */
export async function queryBrowserChat(
    chat: BrowserChat,
    timeoutMs: number,
    clock: BrowserClock = realClock,
) {
    const deadline = clock.now() + timeoutMs;
    const checkDeadline = (): void => {
        if (clock.now() >= deadline) throw new BrowserFailure('browser_timeout');
    };
    const selectedSources = await chat.prepare();
    checkDeadline();
    if (!Number.isSafeInteger(selectedSources) || selectedSources < 1) {
        throw new BrowserFailure('browser_sources');
    }
    // Exactly one submit attempt. No retries even if the click or subsequent observation fails.
    await chat.submit();
    let previous = '';
    let stable = 0;
    while (clock.now() < deadline) {
        const snapshot = await chat.snapshot();
        checkDeadline();
        if (snapshot && Buffer.byteLength(JSON.stringify(snapshot)) > CONSULTATION_MAX_TRANSPORT_BYTES) {
            throw new BrowserFailure('browser_limit');
        }
        if (snapshot?.complete && snapshot.answer.trim()) {
            const signature = JSON.stringify(snapshot);
            stable = signature === previous ? stable + 1 : 1;
            previous = signature;
            if (stable >= 3) {
                return {
                    status: 'success',
                    // The rendered UI is not a verified byte-for-byte native Markdown/citation export.
                    partial: true,
                    answer: snapshot.answer,
                    references: snapshot.references,
                    browser_capture: {
                        format: 'rendered_text',
                        selected_source_count: selectedSources,
                        citation_mapping: 'NOT_CHECKED',
                        code_blocks: snapshot.codeBlocks,
                        limitations: ['Native Markdown and citation-to-source mapping are not verified.'],
                    },
                };
            }
        } else {
            stable = 0;
            previous = '';
        }
        await clock.pause();
    }
    throw new BrowserFailure('browser_timeout');
}
