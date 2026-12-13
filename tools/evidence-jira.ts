import path from 'node:path';
import fs from 'node:fs';
import { isRecord } from '../src/shared/validation.ts';
import { publishLocalExclusive, readLocalBytes } from './consultation-journal.ts';
import { check, imageType, maxAttachment, maxTotal, sha } from './evidence-content.ts';

export const jiraKey = /^[A-Z][A-Z0-9_]{1,48}-[1-9]\d{0,15}$/;
export const jiraId = /^[1-9]\d{0,19}$/;
export function saveOnce(file: string, bytes: Buffer) {
    check(
        publishLocalExclusive(file, bytes) || readLocalBytes(file, bytes.length).equals(bytes),
        'Arquivo existente divergente. Preserve a investigação.',
    );
}

/** Local prerequisites only. Never expose a setting, test credentials or contact the server. */
function jiraBlockers(issue: string, env: NodeJS.ProcessEnv) {
    const blockers: string[] = [];
    if (!jiraKey.test(issue)) blockers.push('JIRA_KEY_INVALID');
    if (
        !/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(env.EVIDENCE_JIRA_ORIGIN ?? '') ||
        !URL.canParse(env.EVIDENCE_JIRA_ORIGIN ?? '')
    )
        blockers.push('JIRA_HTTPS_ORIGIN_REQUIRED');
    if (!/^(Basic|Bearer) [^\s]+$/.test(env.EVIDENCE_JIRA_AUTHORIZATION ?? ''))
        blockers.push('JIRA_AUTH_FORMAT_REQUIRED');
    if (!(env.EVIDENCE_JIRA_PROJECTS ?? '').split(',').some((s) => s.trim() === issue.split('-')[0]))
        blockers.push('JIRA_PROJECT_NOT_ALLOWED');
    return blockers;
}

export function jiraConfigured(issue: string, env: NodeJS.ProcessEnv) {
    return jiraBlockers(issue, env).length === 0;
}

export function imageRecoveryStatus(issue: string, env: NodeJS.ProcessEnv, platform = process.platform) {
    const blockers = jiraBlockers(issue, env);
    if (platform !== 'win32') blockers.unshift('WINDOWS_REQUIRED');
    return { image_recovery: blockers.length === 0, image_recovery_blockers: blockers };
}

/** Read only selected IDs from the exact issue. Never follow attachment URLs or redirects. */
export async function collectJira(
    inbox: string,
    issue: string,
    ids: string[],
    env: NodeJS.ProcessEnv,
    request = fetch,
    purpose: 'operator' | 'ocr' = 'operator',
) {
    const recovery = purpose === 'ocr';
    check(
        jiraKey.test(issue) &&
            ids.length > 0 &&
            ids.length <= (recovery ? 3 : 32) &&
            ids.every((x) => jiraId.test(x)) &&
            new Set(ids).size === ids.length,
    );
    const origin = env.EVIDENCE_JIRA_ORIGIN;
    const authorization = env.EVIDENCE_JIRA_AUTHORIZATION;
    check(jiraConfigured(issue, env), 'Configure a origem HTTPS, projeto e autorização Jira do operador.');
    async function get(route: string, limit: number) {
        const response = await request(origin + '/rest/api/3/' + route, {
            redirect: 'error',
            headers: { authorization: authorization! },
            signal: AbortSignal.timeout(60000),
        });
        const stream = response.body;
        check(
            response.status !== 401 && response.status !== 403,
            'Jira negou acesso. Interrompa sem repetir a leitura.',
        );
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
    const marker = path.join(inbox, '..', 'image-recovery.json');
    if (recovery) {
        check(
            !fs.existsSync(path.join(inbox, '..', 'inventory.json')) &&
                !fs.existsSync(path.join(inbox, '..', 'manifest.json')) &&
                !fs.readdirSync(inbox).length,
            'Preserve o inventário, a decisão e os arquivos existentes.',
        );
        check(
            publishLocalExclusive(marker, JSON.stringify({ issue, ids })),
            'Recuperação de imagem já iniciada. Não repita a coleta.',
        );
    } else check(!fs.existsSync(marker), 'Recuperação já iniciada. Reconcilie a investigação.');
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
        if (recovery)
            check(
                /^(png|jpe?g|webp)$/.test(ext) &&
                    item.mimeType.toLowerCase() === 'image/' + ext.replace(/^jpg$/, 'jpeg'),
                'Recuperação exige imagem com MIME compatível.',
            );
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
            inventory.reduce((n, i) => n + (i.size ?? 0), 0) <= (recovery ? 2 * 1024 * 1024 : maxTotal),
        'Inventário Jira inconsistente ou excessivo.',
    );
    const receipts = [];
    const staged = new Map<string, Buffer>();
    for (const item of inventory) {
        if (!item.selected) {
            receipts.push(item);
            continue;
        }
        const bytes = await get('attachment/content/' + item.id + '?redirect=false', item.size);
        check(bytes.length === item.size, 'Anexo incompleto.');
        const file = 'jira-' + item.id + '.' + item.ext;
        if (recovery) {
            check(imageType(bytes) === item.ext.replace('jpeg', 'jpg'), 'Assinatura da imagem divergente.');
            staged.set(file, bytes);
        } else saveOnce(path.join(inbox, file), bytes);
        receipts.push({ ...item, file, sha256: sha(bytes) });
    }
    for (const [file, bytes] of staged) saveOnce(path.join(inbox, file), bytes);
    saveOnce(
        path.join(inbox, 'jira.json'),
        Buffer.from(JSON.stringify({ issue, items: receipts, ...(recovery ? { ocr: true } : {}) })),
    );
    return { issue, items: recovery ? receipts.filter((item) => item.selected) : receipts };
}
