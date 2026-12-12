import path from 'node:path';
import fs from 'node:fs';
import { isRecord } from '../src/shared/validation.ts';
import { publishLocalExclusive, readLocalBytes } from './consultation-journal.ts';
import { check, maxAttachment, maxTotal, sha } from './evidence-content.ts';

export const jiraKey = /^[A-Z][A-Z0-9_]{1,48}-[1-9]\d{0,15}$/;
export const jiraId = /^[1-9]\d{0,19}$/;
export function saveOnce(file: string, bytes: Buffer) {
    check(
        publishLocalExclusive(file, bytes) || readLocalBytes(file, bytes.length).equals(bytes),
        'Arquivo existente divergente. Preserve a investigação.',
    );
}

/** Read only selected IDs from the exact issue. Never follow attachment URLs or redirects. */
export async function collectJira(
    inbox: string,
    issue: string,
    ids: string[],
    env: NodeJS.ProcessEnv,
    request = fetch,
) {
    check(
        jiraKey.test(issue) &&
            ids.length > 0 &&
            ids.length <= 32 &&
            ids.every((x) => jiraId.test(x)) &&
            new Set(ids).size === ids.length,
    );
    const origin = env.EVIDENCE_JIRA_ORIGIN;
    const authorization = env.EVIDENCE_JIRA_AUTHORIZATION;
    check(
        origin &&
            /^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(origin) &&
            authorization &&
            /^(Basic|Bearer) [^\s]+$/.test(authorization) &&
            env.EVIDENCE_JIRA_PROJECTS?.split(',')
                .map((s) => s.trim())
                .includes(issue.split('-')[0]!),
        'Configure a origem HTTPS, projeto e autorização Jira do operador.',
    );
    async function get(route: string, limit: number) {
        const response = await request(origin + '/rest/api/3/' + route, {
            redirect: 'error',
            headers: { authorization: authorization! },
            signal: AbortSignal.timeout(60000),
        });
        const stream = response.body;
        check(response.status === 200 && stream && !response.redirected, 'Falha na leitura seletiva do Jira.');
        let total = 0;
        const chunks: Buffer[] = [];
        const reader = stream.getReader();
        try {
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                total += value.length;
                check(total <= limit, 'Resposta Jira maior que o permitido.');
                chunks.push(Buffer.from(value));
            }
        } finally {
            await reader.cancel();
        }
        return Buffer.concat(chunks);
    }
    check(!fs.existsSync(path.join(inbox, 'jira.json')), 'Coleta já registrada. Reuse o inventário da investigação.');
    const raw = await get('issue/' + issue + '?fields=attachment', 2 * 1024 * 1024);
    const ticket: unknown = JSON.parse(raw.toString('utf8'));
    check(
        isRecord(ticket) && ticket.key === issue && isRecord(ticket.fields) && Array.isArray(ticket.fields.attachment),
        'Issue ou inventário divergente.',
    );
    const items: unknown[] = ticket.fields.attachment;
    const inventory = items.map((item) => {
        check(isRecord(item) && typeof item.id === 'string' && jiraId.test(item.id));
        if (!ids.includes(item.id)) return { id: item.id, selected: false as const };
        check(
            typeof item.filename === 'string' &&
                typeof item.size === 'number' &&
                Number.isSafeInteger(item.size) &&
                item.size > 0 &&
                item.size <= maxAttachment &&
                typeof item.mimeType === 'string',
        );
        const ext = path.extname(item.filename).slice(1).toLowerCase();
        check(
            /^(json|ndjson|jsonl|log|txt|md|csv|png|jpe?g|webp)$/.test(ext) &&
                /^(text\/[\w.+-]+|application\/(json|x-ndjson|octet-stream)|image\/(png|jpeg|webp))$/i.test(
                    item.mimeType,
                ),
            'Tipo de anexo incompatível.',
        );
        return { id: item.id, selected: true as const, ext, size: item.size };
    });
    check(
        inventory.length <= 128 &&
            new Set(inventory.map((i) => i.id)).size === inventory.length &&
            ids.every((id) => inventory.some((i) => i.id === id)) &&
            inventory.reduce((n, i) => n + (i.size ?? 0), 0) <= maxTotal,
        'Inventário Jira inconsistente ou excessivo.',
    );
    const receipts = [];
    for (const item of inventory) {
        if (!item.selected) {
            receipts.push(item);
            continue;
        }
        const bytes = await get('attachment/content/' + item.id + '?redirect=false', item.size);
        check(bytes.length === item.size, 'Anexo incompleto.');
        const file = 'jira-' + item.id + '.' + item.ext;
        saveOnce(path.join(inbox, file), bytes);
        receipts.push({ ...item, file, sha256: sha(bytes) });
    }
    saveOnce(path.join(inbox, 'jira.json'), Buffer.from(JSON.stringify({ issue, items: receipts })));
    return { issue, items: receipts };
}
