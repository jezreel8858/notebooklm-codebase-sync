import { setTimeout as delay } from 'node:timers/promises';
import { CONSULTATION_MAX_TRANSPORT_BYTES } from './consultation-output.ts';
import { diagramType } from './consultation-validation.ts';

export type BrowserFailureCode =
    | 'browser_start'
    | 'browser_busy'
    | 'browser_auth'
    | 'browser_target'
    | 'browser_fresh_chat'
    | 'browser_history_protected'
    | 'browser_history_unstable'
    | 'browser_draft_present'
    | 'browser_history_changed'
    | 'browser_prompt_changed'
    | 'browser_turn_correlation'
    | 'browser_turn_question'
    | 'browser_turn_order'
    | 'browser_turn_newness'
    | 'browser_chat_layout'
    | 'browser_sources'
    | 'browser_sources_ids'
    | 'browser_sources_master'
    | 'browser_sources_composer'
    | 'browser_sources_total'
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
    codeDisplayTexts?: string[];
    history?: { policy: BrowserHistoryPolicy; previousUserTurns: number; previousAnswers: number; cleared?: boolean };
    references: Array<{ text: string; label: string | null }>;
    complete: boolean;
}

export interface BrowserChat {
    restoreSources?: () => Promise<string>;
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

export type BrowserCheckboxState = 'checked' | 'unchecked' | 'mixed' | 'unknown';

export interface BrowserSourceObservation {
    master_matches: number;
    master_state: BrowserCheckboxState;
    rows_checked: number;
    rows_unchecked: number;
    rows_mixed: number;
    rows_unknown: number;
    composer_count: number | null;
    notebook_count: number | null;
}

export function verifyBrowserSources(observation: BrowserSourceObservation) {
    const {
        master_matches,
        master_state,
        rows_checked,
        rows_unchecked,
        rows_mixed,
        rows_unknown,
        composer_count,
        notebook_count,
    } = observation;
    const rows = rows_checked + rows_unchecked + rows_mixed + rows_unknown;
    const rejected = (reason: string) => ({ ...observation, selected_sources: null, reason });
    const accepted = (count: number, reason: string) => ({ ...observation, selected_sources: count, reason });
    if (master_matches > 1) return rejected('ambiguous_master');
    if (master_state === 'mixed' || master_state === 'unchecked' || rows_unchecked || rows_mixed) {
        return rejected('not_all_selected');
    }
    if (composer_count === 0 || notebook_count === 0) return rejected('empty_selection');
    if (
        (composer_count !== null && notebook_count !== null && composer_count !== notebook_count) ||
        (composer_count !== null && rows > composer_count) ||
        (notebook_count !== null && rows > notebook_count)
    ) {
        return rejected('count_mismatch');
    }
    // The composer reports selected sources. The independent notebook total or checked
    // master can establish all-selected even when source rows are collapsed or virtualized.
    if (composer_count !== null && composer_count > 0) {
        if (notebook_count === composer_count) return accepted(composer_count, 'selected_matches_total');
        if (master_matches === 1 && master_state === 'checked') return accepted(composer_count, 'master_and_composer');
    }
    if (master_matches === 1 && master_state === 'checked' && notebook_count !== null && notebook_count > 0) {
        return accepted(notebook_count, 'master_and_total');
    }
    if (rows_checked > 0 && rows_checked === rows) {
        if (notebook_count === rows) return accepted(rows, 'rows_match_total');
        if (notebook_count === null && master_matches === 1 && master_state === 'checked') {
            return accepted(rows, 'master_and_rows');
        }
    }
    return rejected('insufficient_evidence');
}

/** Bound readiness observation; never click a source control or retry the actual query. */
export async function waitForBrowserSources(
    read: () => Promise<BrowserSourceObservation>,
    timeoutMs: number,
    clock: BrowserClock = realClock,
) {
    const deadline = clock.now() + timeoutMs;
    let latest = verifyBrowserSources(await read());
    let previous = latest.selected_sources === null ? '' : JSON.stringify(latest);
    while (clock.now() < deadline) {
        await clock.pause();
        if (clock.now() >= deadline) break;
        latest = verifyBrowserSources(await read());
        const signature = latest.selected_sources === null ? '' : JSON.stringify(latest);
        if (signature && signature === previous && clock.now() < deadline) return latest;
        previous = signature;
    }
    return latest.selected_sources === null
        ? latest
        : { ...latest, selected_sources: null, reason: 'unstable_selection' };
}

export type BrowserHistoryPolicy = 'fresh' | 'continue';

export interface BrowserHistoryObservation {
    userTurns: number;
    answers: number;
    draftPresent: boolean;
    layoutKnown?: boolean;
}

export function sameTurnCounts(left: BrowserHistoryObservation, right: BrowserHistoryObservation): boolean {
    return (
        left.layoutKnown !== false &&
        right.layoutKnown !== false &&
        left.userTurns === right.userTurns &&
        left.answers === right.answers
    );
}

/** Counts must settle before we anchor a new query; no history content is returned. */
export async function waitForBrowserHistory(
    read: () => Promise<BrowserHistoryObservation>,
    timeoutMs: number,
    clock: BrowserClock = realClock,
): Promise<BrowserHistoryObservation | null> {
    const deadline = clock.now() + timeoutMs;
    let previous: BrowserHistoryObservation | null = null;
    let stable = 0;
    while (clock.now() < deadline) {
        const state = await read();
        if (clock.now() >= deadline) break;
        if (previous && sameTurnCounts(previous, state) && previous.draftPresent === state.draftPresent) stable++;
        else stable = 1;
        if (stable >= 3 && state.layoutKnown !== false) return state;
        previous = state;
        await clock.pause();
    }
    return null;
}

export function classifyNewTurn(baseline: BrowserHistoryObservation, current: BrowserHistoryObservation) {
    const users = current.userTurns - baseline.userTurns;
    const answers = current.answers - baseline.answers;
    if (users < 0 || users > 1 || answers < 0 || answers > 1) return 'divergent';
    return users === 1 && answers === 1 ? 'appended' : 'pending';
}

// A textarea exposes LF for both CRLF and CR. Every other character must match before the click.
export function matchesBrowserInput(value: string, question: string): boolean {
    return value === question.replace(/\r\n?/g, '\n');
}

export interface BrowserQuestionCandidate {
    kind: string;
    text: string;
}

/** Compare the whole question. Diagnostic output contains lengths/flags, never text. */
export function compareBrowserQuestion(expected: string, candidates: readonly BrowserQuestionCandidate[]) {
    const normalize = (value: string): string => value.normalize('NFC').replace(/\s+/g, ' ').trim();
    const wanted = normalize(expected);
    const comparisons = candidates.map(({ kind, text }) => {
        const observed = normalize(text);
        let prefix = 0;
        let suffix = 0;
        const shorter = Math.min(wanted.length, observed.length);
        while (prefix < shorter && wanted[prefix] === observed[prefix]) prefix++;
        while (suffix < shorter && wanted[wanted.length - 1 - suffix] === observed[observed.length - 1 - suffix]) {
            suffix++;
        }
        return {
            kind,
            chars: text.length,
            normalized_chars: observed.length,
            exact_match: text === expected,
            normalized_match: observed === wanted,
            common_prefix_chars: prefix,
            common_suffix_chars: suffix,
            prefix_only: observed.length < wanted.length && prefix === observed.length,
        };
    });
    return {
        expected_chars: expected.length,
        expected_normalized_chars: wanted.length,
        matchesQuestion: wanted.length > 0 && comparisons.some((candidate) => candidate.normalized_match),
        matching_variants: comparisons
            .filter((candidate) => candidate.normalized_match)
            .map((candidate) => candidate.kind),
        candidates: comparisons,
    };
}

export interface BrowserTranscriptTurn {
    role: 'user' | 'answer';
    matchesQuestion: boolean;
}

/** Project rendered turn order; this is not a provider conversation ID. */
export function summarizeBrowserTranscript(turns: readonly BrowserTranscriptTurn[]) {
    let lastUser = -1;
    let userTurns = 0;
    let answers = 0;
    let matchingUsers = 0;
    for (const [index, turn] of turns.entries()) {
        if (turn.role === 'user') {
            lastUser = index;
            userTurns++;
            if (turn.matchesQuestion) matchingUsers++;
        } else {
            answers++;
        }
    }
    const after = lastUser === -1 ? [] : turns.slice(lastUser + 1);
    return {
        userTurns,
        answers,
        matchingUsers,
        latestUserMatches: lastUser !== -1 && turns[lastUser]?.matchesQuestion === true,
        answersAfterLatestUser: after.length,
        latestAnswerIndex: lastUser !== -1 && after.length === 1 ? answers - 1 : null,
    };
}

export function correlateBrowserTranscript(
    before: readonly BrowserTranscriptTurn[],
    after: readonly BrowserTranscriptTurn[],
    activeMatchingTurnObserved: boolean,
) {
    const baseline = summarizeBrowserTranscript(before);
    const current = summarizeBrowserTranscript(after);
    const newMatch = current.matchingUsers === baseline.matchingUsers + 1;
    const exactAppend =
        after.length === before.length + 2 &&
        before.every((turn, index) => {
            const next = after[index];
            return next?.role === turn.role && next.matchesQuestion === turn.matchesQuestion;
        }) &&
        after[before.length]?.role === 'user' &&
        after[before.length + 1]?.role === 'answer';
    if (!current.latestUserMatches) return { answerIndex: null, reason: 'question' as const };
    if (current.answersAfterLatestUser !== 1) return { answerIndex: null, reason: 'order' as const };
    if (!newMatch || (!exactAppend && !activeMatchingTurnObserved)) {
        return { answerIndex: null, reason: 'newness' as const };
    }
    return { answerIndex: current.latestAnswerIndex, reason: 'matched' as const };
}

export function parseBrowserHistory(value: string | undefined): BrowserHistoryPolicy {
    if (value === undefined || value === 'fresh') return 'fresh';
    if (value === 'continue') return 'continue';
    throw new Error('CONSULT_BROWSER_HISTORY deve ser fresh ou continue.');
}

export function parseBrowserHeadless(value: string | undefined): boolean {
    if (value === undefined || value === 'true') return true;
    if (value === 'false') return false;
    throw new Error('CONSULT_BROWSER_HEADLESS deve ser true ou false.');
}

export interface ComposerState {
    inputReady: boolean;
    placeholder: string;
    buttonVisible: boolean;
    buttonLabel: string;
    icon: string;
    stopVisible: boolean;
    buttonDisabled?: boolean;
    inputEmpty?: boolean;
    submitControl?: boolean;
}

/** A disabled, identified send control is normal when the composer is empty. */
export function isComposerIdle(state: ComposerState): boolean {
    const idlePlaceholder = /^(faça uma pergunta|pergunte|ask a question|ask anything|ask or create)/i.test(
        state.placeholder,
    );
    const sendRecognized =
        /^(arrow_upward|arrow_upward_alt|send|arrow_up|lucide-arrow-up)$/i.test(state.icon) ||
        /^(send|enviar)(?:\s|$)/i.test(state.buttonLabel);
    const knownControl = state.submitControl === true && idlePlaceholder;
    return (
        state.inputReady &&
        state.buttonVisible &&
        !state.stopVisible &&
        !/^(respondendo|responding|gerando|generating|thinking|pensando)(?:\s|[.…]|$)/i.test(state.placeholder) &&
        !/stop|parar|interromper|cancel/i.test(state.buttonLabel) &&
        !/^(stop|stop_circle|square|cancel)$/i.test(state.icon) &&
        (sendRecognized || knownControl)
    );
}

/** Positive generation signal; an unrecognized button or disabled input alone is insufficient. */
export function isComposerGenerating(state: ComposerState): boolean {
    return (
        state.stopVisible ||
        /^(respondendo|responding|gerando|generating|thinking|pensando)(?:\s|[.…]|$)/i.test(state.placeholder) ||
        /^(stop|parar|interromper|cancelar)(?:\s|$)/i.test(state.buttonLabel) ||
        /^(stop|stop_circle|square|cancel)$/i.test(state.icon)
    );
}

function fencedBlock(code: string): string {
    let longest = 2;
    for (const match of code.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
    const fence = '`'.repeat(longest + 1);
    const language = diagramType(code) !== null ? 'mermaid' : '';
    return fence + language + '\n' + code + (code.endsWith('\n') ? '' : '\n') + fence;
}

/** Preserve all rendered prose; restore code fences from the original pre/code text without using the OS clipboard. */
export function renderBrowserAnswer(snapshot: BrowserSnapshot) {
    let cursor = 0;
    let answer = '';
    const unplaced: string[] = [];
    for (const [index, code] of snapshot.codeBlocks.entries()) {
        if (!code.trim()) {
            if (snapshot.codeDisplayTexts?.[index]?.trim()) unplaced.push(fencedBlock(code));
            continue;
        }
        const displayed = snapshot.codeDisplayTexts?.[index] ?? code;
        const offset = displayed ? snapshot.answer.indexOf(displayed, cursor) : -1;
        if (offset < 0 || snapshot.answer.indexOf(displayed, offset + displayed.length) >= 0) {
            unplaced.push(fencedBlock(code));
            continue;
        }
        answer += snapshot.answer.slice(cursor, offset) + '\n\n' + fencedBlock(code) + '\n\n';
        cursor = offset + displayed.length;
    }
    answer += snapshot.answer.slice(cursor);
    if (unplaced.length) answer += '\n\n' + unplaced.join('\n\n');
    return { answer, unplacedBlocks: unplaced.length };
}

/** Stability alone is not completion. Require a positive, answer-scoped UI completion signal. */
export async function queryBrowserChat(
    chat: BrowserChat,
    timeoutMs: number,
    clock: BrowserClock = realClock,
    beforeSubmit?: () => void,
) {
    const started = clock.now();
    const deadline = started + timeoutMs;
    const checkDeadline = (): void => {
        if (clock.now() >= deadline) throw new BrowserFailure('browser_timeout');
    };
    const selectedSources = await chat.prepare();
    checkDeadline();
    if (!Number.isSafeInteger(selectedSources) || selectedSources < 1) {
        throw new BrowserFailure('browser_sources');
    }
    // Exactly one submit attempt. No retries even if the click or subsequent observation fails.
    const sending = clock.now();
    beforeSubmit?.();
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
                const rendered = renderBrowserAnswer(snapshot);
                return {
                    status: 'success',
                    // Operational success is distinct from native format and semantic verification.
                    partial: rendered.unplacedBlocks > 0,
                    answer: rendered.answer,
                    references: snapshot.references,
                    browser_capture: {
                        format: 'rendered_markdown',
                        capture_version: 1,
                        response_complete: true,
                        capture_integrity: rendered.unplacedBlocks > 0 ? 'LIMITED' : 'NO_DETECTED_LOSS',
                        unplaced_code_blocks: rendered.unplacedBlocks,
                        native_markdown: 'NOT_CHECKED',
                        selected_source_count: selectedSources,
                        ...(chat.restoreSources
                            ? {
                                  preparation_ms: Math.round(sending - started),
                                  response_ms: Math.round(clock.now() - sending),
                                  total_ms: Math.round(clock.now() - started),
                              }
                            : {}),
                        citation_mapping: 'NOT_CHECKED',
                        code_blocks: snapshot.codeBlocks,
                        ...(snapshot.history ? { history: snapshot.history } : {}),
                        limitations: [
                            'Native Markdown and citation-to-source mapping are not verified.',
                            ...(rendered.unplacedBlocks
                                ? ['Some code blocks were appended without a verified position.']
                                : []),
                            ...(snapshot.history?.policy === 'continue'
                                ? ['Existing conversation history may influence this response.']
                                : []),
                        ],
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
