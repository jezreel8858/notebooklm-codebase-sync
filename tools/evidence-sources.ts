import { checkInventory, type SourceCatalog } from './consultation-selection.ts';
import { activeRoot } from './agent-communication.ts';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import type { NlmCommandRunner, NotebookClient } from '../src/domain/ports.ts';
import { resolveProjectNlmExecutable } from '../src/application/setup/nlm.ts';
import { validId } from '../src/domain/publication.ts';
import { isProcessAlive } from '../src/shared/time.ts';
import { acquireLock, writeJsonAtomic } from '../src/infrastructure/runtime/runtime.ts';
import { createCommandRunner, type ProcessRunner } from '../src/infrastructure/runtime/command-runner.ts';
import { notebookClient } from '../src/infrastructure/notebooklm/client.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import { check, sha } from './evidence-content.ts';
import { isConsultationNotebookId, type ConsultationResult } from './consultation-client.ts';
import { readLocalBytes, readLocalJson, readReservedConsultation } from './consultation-journal.ts';
import { isPreparedId, runtimeDirectory } from './consultation-paths.ts';
import type { PreparedReference } from './consultation-preparation.ts';
import type { EvidencePack } from './evidence-pack.ts';
import { saveOnce } from './evidence-jira.ts';

async function projectRunner(sanitizeLog: (text: string) => string) {
    const nlm = await resolveProjectNlmExecutable();
    return createCommandRunner({
        baseDir: projectRoot,
        executables: { nlm, git: null, codegraph: null, repomix: null },
        signal: new AbortController().signal,
        isInterrupted: () => false,
        logRaw: () => {},
        sanitizeLog,
        verbose: false,
    });
}

export function consultationNlm(sanitizeLog: (text: string) => string = () => ''): NlmCommandRunner {
    // Offline pages, empty policies and journal recovery must not load the pipeline configuration.
    let runner: Promise<ProcessRunner | undefined> | undefined;
    return async (args, budget = 120000) => {
        runner ??= projectRunner(sanitizeLog).catch(() => undefined);
        const run = await runner;
        if (!run) return { code: 1, stdout: '', notStarted: true };
        return run('nlm', args, { quiet: true, timeout: budget });
    };
}

export function evidenceClient() {
    return notebookClient(consultationNlm());
}

export function isolated(notebook: string, env: NodeJS.ProcessEnv) {
    return (
        isConsultationNotebookId(notebook) &&
        notebook.toLowerCase() !== env.NOTEBOOK_ID?.trim().toLowerCase() &&
        !!env.EVIDENCE_ISOLATED_NOTEBOOK_IDS?.toLowerCase()
            .split(',')
            .map((s) => s.trim())
            .includes(notebook.toLowerCase())
    );
}

type Remote = Pick<NotebookClient, 'add' | 'list' | 'get' | 'delete'>;
interface Journal {
    notebook: string;
    binding: string;
    baseline: string[];
    pending: string | null;
    created: { id: string; name: string }[];
    phase: 'publishing' | 'ready' | 'cleaning' | 'closed';
}
export interface SourceBinding {
    catalog?: SourceCatalog;
    base: string;
    ref: PreparedReference;
    notebook: string;
    digest: string;
}
export function sourceSession(binding: SourceBinding, env: NodeJS.ProcessEnv, client: Remote) {
    const { base, ref, notebook, digest } = binding;
    check(
        isPreparedId(ref.request_id) &&
            isolated(notebook, env) &&
            /^[a-f0-9]{64}$/.test(ref.sha256) &&
            /^[a-f0-9]{64}$/.test(digest),
        'Requer notebook dedicado em EVIDENCE_ISOLATED_NOTEBOOK_IDS, diferente do padrão.',
    );
    const sessions = runtimeDirectory(base, ['source-sessions'], true);
    const owner = path.join(sessions, notebook + '.owner');
    const file = path.join(sessions, ref.request_id + '.json');
    const identity = sha([ref.request_id, ref.sha256, digest, notebook].join(':'));
    const receipt = (id: string) => path.join(sessions, ref.request_id + '-' + sha(id) + '.receipt');
    const list = () => client.list(notebook, 30000);
    async function locked<T>(fn: () => Promise<T>) {
        const release = acquireLock(path.join(sessions, notebook + '.lock'), isProcessAlive);
        try {
            return await fn();
        } finally {
            release();
        }
    }
    function owns() {
        return fs.existsSync(owner) && readLocalBytes(owner, 64).toString() === identity;
    }
    function load() {
        const j = readLocalJson(file, 256 * 1024) as Journal;
        check(
            j.binding === identity &&
                j.notebook === notebook &&
                j.baseline.every(validId) &&
                ['publishing', 'ready', 'cleaning', 'closed'].includes(j.phase),
        );
        for (const v of j.created) {
            check(
                validId(v.id) &&
                    !j.baseline.includes(v.id) &&
                    v.name.startsWith(ref.request_id + '-') &&
                    readLocalBytes(receipt(v.id), 64).toString() === sha(identity + ':' + v.id + ':' + v.name),
                'Recibo de criação inválido.',
            );
        }
        return j;
    }
    function save(j: Journal) {
        writeJsonAtomic(file, j);
    }
    function confirm(j: Journal, name: string, id: string) {
        check(
            validId(id) && !j.baseline.includes(id) && !j.created.some((s) => s.id === id || s.name === name),
            'ID remoto já existente.',
        );
        saveOnce(receipt(id), Buffer.from(sha(identity + ':' + id + ':' + name)));
        j.created.push({ id, name });
        j.pending = null;
        save(j);
    }
    async function verify(j: Journal, pack: EvidencePack) {
        check(owns() && pack.digest === digest && !j.pending && j.created.length === pack.manifest.assets.length);
        const all = await list();
        if (binding.catalog)
            checkInventory(
                binding.catalog,
                all.filter((s) => j.baseline.includes(s.id)),
            );
        check(
            all.length === j.baseline.length + j.created.length &&
                j.baseline.every((id) => all.some((s) => s.id === id && s.status === 2)) &&
                pack.manifest.assets.every((a) =>
                    j.created.some(
                        (c) =>
                            c.name === a.name && all.some((s) => s.id === c.id && s.title === c.name && s.status === 2),
                    ),
                ),
            'Fontes alteradas ou ainda em processamento. Confira a sessão e retome sem reenvio.',
        );
    }
    async function reconcile(j: Journal) {
        if (!j.pending) return;
        const name = j.pending;
        const matches = (await list()).filter(
            (s) => s.title === name && !j.baseline.includes(s.id) && !j.created.some((c) => c.id === s.id),
        );
        check(matches.length === 1, 'Upload incerto. Preserve a sessão sem repetir o envio.');
        const source = matches[0]!;
        if (!fs.existsSync(receipt(source.id))) {
            check(
                name.endsWith('.md') &&
                    source.status === 2 &&
                    sha(await client.get(source.id, 30000)) ===
                        readLocalBytes(file + '.intent-' + sha(name), 64).toString(),
                'Sem comprovação de autoria. Reconciliação manual necessária.',
            );
        }
        confirm(j, name, source.id);
    }
    async function clean(j: Journal) {
        if (j.phase === 'closed') {
            if (owns()) fs.unlinkSync(owner);
            return;
        }
        check(owns());
        // An unconfirmed upload cannot authorize deletion. Still retire all independently receipted copies.
        if (j.pending) {
            try {
                await reconcile(j);
            } catch {
                check(j.pending, 'Reconciliação interrompida.');
            }
        }
        j.phase = 'cleaning';
        save(j);
        for (const { id, name } of j.created) {
            const sources = await list();
            check(
                j.baseline.every((b) => sources.some((s) => s.id === b)),
                'Inventário remoto incompleto.',
            );
            const item = sources.find((s) => s.id === id);
            if (!item) continue;
            check(item.title === name && owns(), 'Fonte alterada ou sessão divergente. Limpeza suspensa.');
            await client.delete(id);
            check(!(await list()).some((s) => s.id === id), 'Remoção pendente de confirmação.');
        }
        const final = await list();
        check(
            !j.pending &&
                !j.created.some((c) => final.some((s) => c.id === s.id)) &&
                j.baseline.every((id) => final.some((s) => s.id === id)),
            'Limpeza não confirmada.',
        );
        j.phase = 'closed';
        save(j);
        if (owns()) fs.unlinkSync(owner);
    }
    return {
        afterCleanup: (catalog: SourceCatalog, run: () => Promise<ConsultationResult>) =>
            locked(async () => {
                const prior = load();
                check(
                    catalog.notebook_id === notebook &&
                        !fs.existsSync(owner) &&
                        prior.phase === 'closed' &&
                        !prior.pending,
                    'Limpeza pendente.',
                );
                const sources = await list();
                check(
                    !sources.some(
                        (s) =>
                            prior.created.some((c) => c.id === s.id) ||
                            /^prep-[a-f0-9-]+-(?:part-|(?:ATT|D)\d+)/i.test(s.title),
                    ),
                    'Fontes temporárias ainda presentes.',
                );
                checkInventory(catalog, sources);
                return run();
            }),
        publish: (pack: EvidencePack) =>
            locked(async () => {
                check(
                    pack.digest === digest &&
                        pack.manifest.root === activeRoot &&
                        pack.manifest.request === ref.request_id &&
                        !readReservedConsultation(base, ref.request_id, ref.sha256),
                    'Referência reservada ou pacote divergente.',
                );
                let j: Journal;
                if (fs.existsSync(file)) {
                    j = load();
                    check(
                        owns() && (j.phase === 'publishing' || j.phase === 'ready'),
                        'Sessão encerrada ou em limpeza.',
                    );
                    await reconcile(j);
                    if (binding.catalog)
                        checkInventory(
                            binding.catalog,
                            (await list()).filter((s) => !j.created.some((c) => c.id === s.id)),
                        );
                } else {
                    const sources = await list();
                    check(
                        sources.length &&
                            sources.every(
                                (s) => s.status === 2 && !/^prep-[a-f0-9-]+-(?:part-|(?:ATT|D)\d+)/i.test(s.title),
                            ),
                        'Use um notebook dedicado com fontes de código prontas e sem investigações anteriores.',
                    );
                    if (binding.catalog) checkInventory(binding.catalog, sources);
                    saveOnce(owner, Buffer.from(identity));
                    j = {
                        notebook,
                        binding: identity,
                        baseline: sources.map((s) => s.id),
                        pending: null,
                        created: [],
                        phase: 'publishing',
                    };
                    save(j);
                }
                for (const asset of pack.manifest.assets) {
                    if (j.created.some((c) => c.name === asset.name)) continue;
                    const target = path.join(pack.directory, asset.name);
                    check(sha(readLocalBytes(target, asset.bytes)) === asset.sha256);
                    saveOnce(file + '.intent-' + sha(asset.name), Buffer.from(asset.sha256));
                    j.pending = asset.name;
                    save(j);
                    const id = await client.add(notebook, target);
                    if (id === null) {
                        j.pending = null;
                        save(j);
                        throw new Error('Upload não iniciado.');
                    }
                    confirm(j, asset.name, id);
                }
                for (let i = 0; i < 10; i++) {
                    const sources = await list();
                    if (
                        j.created.every((c) => sources.some((s) => s.id === c.id && s.status === 2)) ||
                        sources.some((s) => s.status === 3)
                    )
                        break;
                    await wait(1000);
                }
                await verify(j, pack);
                j.phase = 'ready';
                save(j);
                return {
                    status: 'READY',
                    sources: j.created.length,
                    prepared_ref: ref,
                    notebook,
                    evidence_sha256: digest,
                };
            }),
        cleanup: () =>
            locked(async () => {
                await clean(load());
                return { status: 'CLOSED' };
            }),
        consult: (pack: EvidencePack, run: (temporary: string[]) => Promise<ConsultationResult>) =>
            locked(async () => {
                const j = load();
                check(
                    pack.manifest.root === activeRoot &&
                        j.phase === 'ready' &&
                        (env.CONSULT_BROWSER_HISTORY ?? 'fresh') === 'fresh',
                    'Sessão exige fontes prontas e conversa fresh.',
                );
                await verify(j, pack);
                const result = await run(j.created.map((c) => c.id));
                // Release sources only after the answer is durable. Unknown effects require operator recovery.
                if ('answer' in result) {
                    try {
                        await clean(j);
                        return { result, cleanup: 'CLOSED' as const };
                    } catch {
                        return { result, cleanup: 'PENDING' as const };
                    }
                }
                return { result, cleanup: 'PENDING' as const };
            }),
    };
}
