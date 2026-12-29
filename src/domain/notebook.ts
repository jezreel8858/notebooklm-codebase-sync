import type { Packaging } from '../../pipeline.types.ts';

export function isConsultationNotebookId(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value) &&
        !/^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(value)
    );
}

export type NotebookMode = 'baseline' | 'intelligent';
export type { Packaging };
export const DEFAULT_PACKAGING: Packaging = 'hybrid';

export function queryMode(env: NodeJS.ProcessEnv): NotebookMode {
    const mode = env.NOTEBOOK_QUERY_MODE?.trim() ?? 'baseline';
    if (mode !== 'baseline' && mode !== 'intelligent') throw new Error('NOTEBOOK_QUERY_MODE inválido.');
    return mode;
}

export function baselineId(env: NodeJS.ProcessEnv) {
    const id = env.NOTEBOOK_ID?.trim().toLowerCase();
    if (!isConsultationNotebookId(id)) throw new Error('NOTEBOOK_ID inválido.');
    return id;
}

export function experimentalId(env: NodeJS.ProcessEnv) {
    const id = env.NOTEBOOK_INTELLIGENT_ID?.trim().toLowerCase();
    const ids = (key: string) =>
        env[key]
            ?.toLowerCase()
            .split(',')
            .map((s) => s.trim()) ?? [];
    if (!isConsultationNotebookId(id) || id === baselineId(env))
        throw new Error('NOTEBOOK_INTELLIGENT_ID deve ser um UUID válido e distinto de NOTEBOOK_ID.');
    const allowed = ids('CONSULT_ALLOWED_NOTEBOOK_IDS');
    if (
        !allowed.every(isConsultationNotebookId) ||
        !allowed.includes(id) ||
        ids('EVIDENCE_ISOLATED_NOTEBOOK_IDS').includes(id)
    )
        throw new Error('Destino experimental exige allowlist válida e não pode ser dedicado a evidências.');
    return id;
}

export function publicationTarget(mode: NotebookMode, env: NodeJS.ProcessEnv) {
    const baseline = baselineId(env);
    const packaging =
        (mode === 'intelligent' ? env.NOTEBOOK_INTELLIGENT_PACKAGING?.trim() : undefined) ?? DEFAULT_PACKAGING;
    if (packaging !== DEFAULT_PACKAGING)
        throw new Error('NOTEBOOK_INTELLIGENT_PACKAGING inválido. Use hybrid ou remova a variável.');
    return { baseline, notebookId: mode === 'intelligent' ? experimentalId(env) : baseline, packaging } as const;
}
