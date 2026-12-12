const userRoles = ['.from-user-container', '.from-user-message-card-content', '.from-user-message-inner-content'];
const answerRoles = ['.to-user-container', '.to-user-message-card-content', '.to-user-message-inner-content'];
const allRoles = [...userRoles, ...answerRoles];
const descendants = allRoles.map((selector) => selector + ' *').join(', ');
const outermost = (roles: string[]) => roles.map((selector) => selector + ':not(' + descendants + ')').join(', ');

/** One root per turn, including Material cards nested inside legacy wrappers. */
export const browserChatDom = {
    user: outermost(userRoles),
    answer: outermost(answerRoles),
    turns: outermost(allRoles),
    body: '[data-testid="chat-message-text"], .message-text-content',
    primaryBody: '[data-testid="chat-message-text"]',
    legacyBody: '.message-text-content',
    thinking: 'thinking-chain-view',
};

export function inspectChatLayout(root: HTMLElement, selectors: typeof browserChatDom) {
    const turns = Array.from(root.querySelectorAll<HTMLElement>(selectors.turns));
    const bodies = Array.from(root.querySelectorAll<HTMLElement>(selectors.body));
    const unknown = bodies.filter((body) => !body.closest(selectors.turns));
    const structuralClass = (name: string) =>
        name.length <= 96 && /^[a-z][a-z0-9_-]*$/i.test(name) && /user|message|chat|card|content/i.test(name);
    return {
        user_turns: turns.filter((turn) => turn.matches(selectors.user)).length,
        answers: turns.filter((turn) => turn.matches(selectors.answer)).length,
        legacy_user_containers: root.querySelectorAll('.from-user-container').length,
        legacy_answer_containers: root.querySelectorAll('.to-user-container').length,
        user_cards: root.querySelectorAll('.from-user-message-card-content').length,
        answer_cards: root.querySelectorAll('.to-user-message-card-content').length,
        user_inner_contents: root.querySelectorAll('.from-user-message-inner-content').length,
        answer_inner_contents: root.querySelectorAll('.to-user-message-inner-content').length,
        testid_bodies: root.querySelectorAll(selectors.primaryBody).length,
        unclassified_bodies: unknown.length,
        // Only bounded tag/class hints, never text, IDs, attributes, or source names.
        unclassified_body_ancestors: unknown.slice(0, 3).map((body) => {
            const ancestors: Array<{ tag: string; classes: string[] }> = [];
            let current: HTMLElement | null = body;
            for (let depth = 0; current && depth < 6; depth++, current = current.parentElement) {
                ancestors.push({
                    tag: current.tagName.toLowerCase(),
                    classes: Array.from(current.classList).filter(structuralClass).slice(0, 8),
                });
            }
            return ancestors;
        }),
        ambiguous_turns: turns.filter((turn) => {
            const primary = turn.querySelectorAll(selectors.primaryBody).length;
            const count = primary || turn.querySelectorAll(selectors.legacyBody).length;
            const opposite = turn.matches(selectors.user)
                ? '.to-user-container, .to-user-message-card-content, .to-user-message-inner-content'
                : '.from-user-container, .from-user-message-card-content, .from-user-message-inner-content';
            return count > 1 || turn.matches(opposite) || turn.querySelector(opposite) !== null;
        }).length,
    };
}

interface TranscriptOptions {
    selectors: typeof browserChatDom;
    question: string;
    diagnostics: boolean;
}

/** Serialized by Playwright: no captured module values. */
export function inspectBrowserTranscript(elements: HTMLElement[], options: TranscriptOptions) {
    const { selectors, diagnostics } = options;
    const normalize = (value: string): string => value.normalize('NFC').replace(/\s+/g, ' ').trim();
    const expected = normalize(options.question);
    const collect = (root: HTMLElement, prefix: string) => {
        const candidates: Array<{ kind: string; text: string }> = [];
        const add = (kind: string, value: string | null | undefined): void => {
            if (typeof value === 'string' && value.length <= 16384) {
                candidates.push({ kind: prefix + kind, text: value });
            }
        };
        add('_visible', root.innerText);
        add('_text', root.textContent);
        const clone = root.cloneNode(true) as HTMLElement;
        clone
            .querySelectorAll('button, [role="button"], mat-icon, svg, script, style')
            .forEach((node) => node.remove());
        add('_without_controls', clone.textContent);
        const render = (node: Node, markdown: boolean): string => {
            if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
            if (node.nodeType !== Node.ELEMENT_NODE) return '';
            const element = node as HTMLElement;
            const tag = element.tagName.toLowerCase();
            if (tag === 'br') return '\n';
            const content = Array.from(element.childNodes, (child) => render(child, markdown)).join('');
            if (/^h[1-6]$/.test(tag)) {
                return '\n' + (markdown ? '#'.repeat(Number(tag[1])) + ' ' : '') + content + '\n';
            }
            if (markdown && /^(strong|b)$/.test(tag)) return '**' + content + '**';
            if (markdown && /^(em|i)$/.test(tag)) return '*' + content + '*';
            if (markdown && tag === 'code' && !element.closest('pre')) return '\x60' + content + '\x60';
            if (/^(p|div|section|article|li|ul|ol|pre|blockquote)$/.test(tag)) {
                const marker = markdown && tag === 'li' && element.parentElement?.tagName === 'UL' ? '- ' : '';
                return '\n' + marker + content + '\n';
            }
            return content;
        };
        add('_structured_text', render(clone, false));
        add('_structured_markdown', render(clone, true));
        return candidates;
    };
    let latestCandidates: Array<{ kind: string; text: string }> = [];
    let latestQuestionStructure: { body_present: boolean; controls: number; expand_control: boolean } | null = null;
    const turns = elements.map((node) => {
        if (!node.matches(selectors.user)) return { role: 'answer' as const, matchesQuestion: false };
        const primary = node.querySelectorAll<HTMLElement>(selectors.primaryBody);
        const bodies = primary.length ? primary : node.querySelectorAll<HTMLElement>(selectors.legacyBody);
        const body = bodies.length === 1 ? bodies[0] : undefined;
        const candidates =
            bodies.length > 1 ? [] : [...(body ? collect(body, 'body') : []), ...collect(node, 'container')];
        if (diagnostics) {
            latestCandidates = candidates;
            const controls = Array.from(node.querySelectorAll('button, [role="button"]'));
            const expandControl = controls.some((control) => {
                const label =
                    control.getAttribute('aria-label') ?? control.getAttribute('title') ?? control.textContent ?? '';
                return /^(show more|read more|expand|ver mais|mostrar mais|ler mais|expandir)$/i.test(label.trim());
            });
            latestQuestionStructure = {
                body_present: body !== undefined,
                controls: controls.length,
                expand_control: expandControl,
            };
        }
        return {
            role: 'user' as const,
            matchesQuestion: expected.length > 0 && candidates.some(({ text }) => normalize(text) === expected),
        };
    });
    return { turns, latestCandidates, latestQuestionStructure };
}

interface AnswerOptions {
    selectors: typeof browserChatDom;
    capture: boolean;
}

/** Capture the final-answer body only; never read the thinking subtree. */
export function inspectBrowserAnswer(container: HTMLElement, options: AnswerOptions) {
    const { selectors, capture } = options;
    const primary = container.querySelectorAll<HTMLElement>(selectors.primaryBody);
    const bodies = primary.length ? primary : container.querySelectorAll<HTMLElement>(selectors.legacyBody);
    const body = bodies.length === 1 ? bodies[0] : undefined;
    const copy = Array.from(container.querySelectorAll('button')).some((button) => {
        if (button.disabled || button.closest('pre, code, ' + selectors.thinking)) return false;
        if (!button.getClientRects().length) return false;
        const label =
            button.getAttribute('aria-label') ??
            button.getAttribute('title') ??
            button.getAttribute('mattooltip') ??
            '';
        const material = button.querySelector('mat-icon');
        const icon = (
            material?.getAttribute('data-mat-icon-name') ??
            material?.getAttribute('svgicon') ??
            material?.textContent ??
            button.querySelector('svg')?.getAttribute('data-icon') ??
            ''
        ).trim();
        const explicit = /^(copy response|copy answer|copiar resposta)$/i.test(label);
        const generic = /^(copy|copiar|copiar texto)$/i.test(label) || /^(content_copy|file_copy|copy)$/i.test(icon);
        return explicit || (!body?.contains(button) && generic);
    });
    const finalText = (element: HTMLElement): string => {
        if (element.matches(selectors.thinking)) return '';
        if (!element.querySelector(selectors.thinking)) return element.innerText;
        return Array.from(element.childNodes, (node) => {
            if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
            if (node.nodeType === Node.ELEMENT_NODE) return finalText(node as HTMLElement);
            return '';
        }).join('\n');
    };
    const answer = body ? finalText(body) : '';
    const code = Array.from(body?.querySelectorAll<HTMLElement>('pre') ?? []).filter(
        (block) => !block.closest(selectors.thinking),
    );
    const codeBlocks = code.map((block) => block.querySelector('code')?.textContent ?? block.textContent ?? '');
    const citations = Array.from(
        body?.querySelectorAll<HTMLElement>('button.citation-marker, button[data-citation]') ?? [],
    ).filter((marker) => !marker.closest(selectors.thinking));
    const busy = container.matches('[aria-busy="true"]') || container.querySelector('[aria-busy="true"]') !== null;
    const mermaid = /^\s*(sequenceDiagram|flowchart|graph|classDiagram|erDiagram|stateDiagram)\b/;
    return {
        body_present: body !== undefined,
        copy_control: copy,
        final_content_present: answer.trim().length > 0,
        thinking_components: body?.querySelectorAll(selectors.thinking).length ?? 0,
        code_block_count: code.length,
        mermaid_block_count: codeBlocks.filter((block) => mermaid.test(block)).length,
        citation_marker_count: citations.length,
        answer: capture ? answer : '',
        codeBlocks: capture ? codeBlocks : [],
        codeDisplayTexts: capture ? code.map((block) => block.innerText) : [],
        references: capture
            ? citations.map((marker) => ({ text: marker.innerText, label: marker.getAttribute('aria-label') }))
            : [],
        complete: body !== undefined && answer.trim().length > 0 && copy && !busy,
    };
}
