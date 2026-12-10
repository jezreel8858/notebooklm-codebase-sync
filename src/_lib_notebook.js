'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { hashIdentity } = require('./_lib_config');
const { sha256 } = require('./_lib_snapshot');
const { transportMarker, validateCodeCoverage } = require('./_lib_artifacts');

const STATE_VERSION = 2;
const READY_TIMEOUT_MS = 600_000;
const POLL_INTERVAL_MS = 3_000;
const validId = (id) => typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,255}$/i.test(id);
const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function isPublished(previous, fingerprint) {
    if (previous?.state_version !== STATE_VERSION || previous.status !== 'OK' || previous.pending ||
        previous.fingerprint !== fingerprint) return false;
    const sources = Object.values(previous.active ?? {});
    return sources.length > 0 && sources.every((source) => validId(source?.sourceId) && source.phase === 'confirmed');
}

function parseSourcesJson(stdout) {
    const parsed = JSON.parse(stdout);
    const list = Array.isArray(parsed) ? parsed : parsed?.sources ?? parsed?.data;
    if (!Array.isArray(list)) throw new Error('Formato de lista de fontes inválido.');
    const seen = new Set();
    return list.map((item) => {
        const id = item?.id ?? item?.source_id;
        const title = item?.title;
        if (!validId(id) || typeof title !== 'string' || !title.trim() || seen.has(id)) {
            throw new Error('Listagem com ID duplicado ou fonte sem ID/título válido.');
        }
        seen.add(id);
        return { id, title, status: item.status };
    });
}

function notebookClient(run) {
    async function json(args) {
        const result = await run(args);
        if (result.code !== 0) throw new Error(`nlm source ${args[1]} falhou (exit ${result.code}).`);
        return JSON.parse(result.stdout);
    }
    return {
        async list(notebook) {
            const result = await run(['source', 'list', notebook, '--json']);
            if (result.code !== 0) throw new Error(`nlm source list falhou (exit ${result.code}).`);
            return parseSourcesJson(result.stdout);
        },
        async add(notebook, file) {
            const result = await run(['source', 'add', notebook, '--file', file, '--json']);
            if (result.notStarted) return null;
            if (result.code !== 0) throw new Error(`nlm source add teve resultado indeterminado (exit ${result.code}).`);
            let added;
            try { added = JSON.parse(result.stdout); } catch { /* Resultado indeterminado. */ }
            if (added?.source_type !== 'file' || !validId(added.source_id) ||
                typeof added.title !== 'string' || !added.title.trim()) {
                throw new Error('JSON de upload inválido. A criação pode ter ocorrido.');
            }
            return added.source_id;
        },
        async get(id) {
            const result = await json(['source', 'get', id, '--json']);
            if (typeof result?.content !== 'string' || !result.content.trim()) {
                throw new Error('Conteúdo remoto indisponível.');
            }
            return result.content;
        },
        async rename(notebook, id, title) {
            const result = await run(['source', 'rename', id, title, '--notebook', notebook]);
            return result.code === 0;
        },
        async delete(id) {
            await run(['source', 'delete', id, '--confirm']);
        },
    };
}

function legacyTitles(sourceName, receipt) {
    const prefix = escapeRegex(sourceName);
    return new RegExp(`^(?:${prefix}(?:\\.\\d+)?${receipt}(?:\\.md)?|` +
        `${prefix}-graph(?:-\\d+)?${receipt}(?:\\.txt)?)$`, 'i');
}

function legacyIds(sources, sourceName, owner) {
    const owned = legacyTitles(sourceName, `--sync-${owner}-[a-f0-9]{32}`);
    return sources.filter((source) => owned.test(source.title)).map(({ id }) => id);
}

function identifies(content, intent) {
    return content.split(/\r?\n/).some((line) => line.trim().replace(/\s+/g, ' ') === transportMarker(intent));
}

async function recoverIntent(client, sources, pending, intent, now) {
    const baseline = new Set(pending.baselineSourceIds);
    const title = intent.displayTitle.toLowerCase();
    const candidates = sources.filter((source) => !baseline.has(source.id) &&
        [title, title.slice(0, -3)].includes(source.title.toLowerCase()));
    const matches = [];
    for (const candidate of candidates) {
        if (identifies(await client.get(candidate.id), intent)) matches.push(candidate.id);
    }
    if (matches.length !== 1) throw new Error(`Criação indeterminada de ${intent.displayTitle}: ${matches.length} correspondência(s).`);
    intent.sourceId = matches[0];
    intent.uploadedAt = now();
    intent.phase = 'processing';
}

async function publish({
    task, record, manifest, directory, staging, previous, client, save, transmit, signal, checkTitles,
    now = Date.now, wait = delay, log = () => {},
}) {
    try {
        validateCodeCoverage(manifest);
    } catch (error) {
        log(error.message);
        return { status: 'PARCIAL', uploaded: 0, removed: 0 };
    }
    const notebook = task.notebookId;
    const owner = hashIdentity(task.stateKey).slice(0, 16);
    const prior = previous?.state_version === STATE_VERSION ? previous : null;
    const state = { ...record, state_version: STATE_VERSION, status: 'PARCIAL', active: prior?.active ?? {}, pending: prior?.pending };
    const persist = () => save(structuredClone(state));
    let removed = 0;
    let uploaded = 0;
    try {
        let sources = await client.list(notebook);
        const list = async () => {
            signal?.throwIfAborted();
            return client.list(notebook);
        };
        signal?.throwIfAborted();
        if (state.pending && state.pending.generationId !== manifest.generation_id) {
            throw new Error('A publicação pendente deve ser retomada antes de iniciar outra geração.');
        }
        const pending = state.pending ??= {
            generationId: manifest.generation_id, baselineSourceIds: sources.map(({ id }) => id),
            legacyOwnedIds: legacyIds(sources, task.sourceName, owner), intents: {},
        };
        const intents = pending.intents;
        checkTitles?.(manifest.artifacts);
        const unprovenTitle = legacyTitles(task.sourceName, '');
        const manual = sources.filter(({ id, title }) => !pending.legacyOwnedIds.includes(id) &&
            !Object.values(state.active).some(({ sourceId }) => sourceId === id) &&
            !Object.values(intents).some(({ sourceId }) => sourceId === id) &&
            (manifest.artifacts.some(({ displayTitle }) => displayTitle.toLowerCase() === title.toLowerCase()) ||
                unprovenTitle.test(title) || previous?.legacyIds?.includes(id)));
        if (manual.length) log(`${manual.length} fonte(s) sem propriedade comprovada preservada(s).`);
        await persist();

        for (const intent of Object.values(intents)) {
            signal?.throwIfAborted();
            if (intent.sourceId) continue;
            await recoverIntent(client, sources, pending, intent, now);
            await persist();
        }
        const pendingUploads = manifest.artifacts.filter(({ artifactKey }) => !Object.hasOwn(intents, artifactKey));
        const peak = sources.length + pendingUploads.length;
        if (pendingUploads.length && peak > task.notebookSourceLimit) {
            throw new Error(`Capacidade insuficiente: atuais=${sources.length}, pico=${peak}, limite=${task.notebookSourceLimit}.`);
        }
        for (const artifact of pendingUploads) {
            const filename = path.join(directory, artifact.localPath);
            if (!fs.lstatSync(filename).isFile() || sha256(fs.readFileSync(filename)) !== artifact.digest) {
                throw new Error(`Digest local divergente: ${artifact.displayTitle}.`);
            }
        }
        const results = await Promise.allSettled(pendingUploads.map((artifact) => transmit(async () => {
            for (let attempt = 0; attempt <= task.uploadRetries; attempt++) {
                signal?.throwIfAborted();
                const { artifactKey, displayTitle, digest, localPath } = artifact;
                const intent = {
                    owner, operationId: randomUUID(), artifactKey, displayTitle, digest,
                    snapshotId: manifest.snapshot_id, generationId: manifest.generation_id, phase: 'creating',
                };
                const file = path.join(staging, displayTitle);
                const payload = fs.readFileSync(path.join(directory, localPath));
                if (sha256(payload) !== digest) throw new Error(`Digest local divergente: ${displayTitle}.`);
                fs.writeFileSync(file, Buffer.concat([Buffer.from(transportMarker(intent) + '\n\n'), payload]), { mode: 0o600 });
                intents[artifactKey] = intent;
                await persist();
                const sourceId = await client.add(notebook, file);
                if (sourceId !== null) {
                    intent.sourceId = sourceId;
                    intent.uploadedAt = now();
                    intent.phase = 'processing';
                    await persist();
                    return;
                }
                // Only a launcher failure before spawning proves that creation never ran.
                delete intents[artifactKey];
                await persist();
                if (attempt < task.uploadRetries) await wait(task.uploadRetryDelayMs, undefined, { signal });
            }
            throw new Error(`Falha ao iniciar upload de ${artifact.displayTitle}.`);
        })));
        const uploadErrors = results.filter(({ status }) => status === 'rejected');
        if (uploadErrors.length) throw uploadErrors[0].reason;

        const batch = manifest.artifacts.map(({ artifactKey }) => intents[artifactKey]);
        const ids = new Set(batch.map(({ sourceId }) => sourceId));
        if (ids.size !== batch.length || [...ids].some((id) => !validId(id) || pending.baselineSourceIds.includes(id))) {
            throw new Error('IDs de upload inválidos, duplicados ou presentes no baseline.');
        }
        if (pendingUploads.length) sources = await list();
        for (;;) {
            const byId = new Map(sources.map((source) => [source.id, source]));
            let changed = false;
            for (const intent of batch) {
                const status = byId.get(intent.sourceId)?.status ?? null;
                if (intent.remoteStatus === status) continue;
                intent.remoteStatus = status;
                intent.phase = status === 3 ? 'processing_failed' : status === 2 ? 'ready' : 'processing';
                changed = true;
            }
            if (changed) await persist();
            const waiting = batch.filter((intent) => byId.get(intent.sourceId)?.status !== 2);
            if (!waiting.length) break;
            if (waiting.some((intent) => byId.get(intent.sourceId)?.status === 3)) {
                throw new Error('Falha de indexação no NotebookLM (status 3).');
            }
            const until = Math.min(...waiting.map(({ uploadedAt }) => uploadedAt + READY_TIMEOUT_MS));
            if (now() >= until) {
                for (const intent of waiting.filter(({ uploadedAt }) => now() >= uploadedAt + READY_TIMEOUT_MS)) {
                    intent.phase = 'processing_timeout';
                }
                throw new Error('Tempo de indexação esgotado ou ID/status ainda indisponível.');
            }
            await wait(Math.min(POLL_INTERVAL_MS, until - now()), undefined, { signal });
            sources = await list();
        }
        let verifyTitles = false;
        for (const intent of batch) {
            intent.phase = 'ready';
            if (sources.find(({ id }) => id === intent.sourceId).title !== intent.displayTitle) {
                signal?.throwIfAborted();
                intent.phase = 'title_pending';
                await persist();
                if (!await client.rename(notebook, intent.sourceId, intent.displayTitle)) {
                    throw new Error(`Renomeação pendente: ${intent.displayTitle}.`);
                }
                verifyTitles = true;
            }
        }
        if (verifyTitles) sources = await list();
        for (const intent of batch) {
            signal?.throwIfAborted();
            const source = sources.find(({ id }) => id === intent.sourceId);
            if (source?.title !== intent.displayTitle || source?.status !== 2) {
                throw new Error(`Título ou prontidão divergente por ID: ${intent.displayTitle}.`);
            }
            intent.phase = 'content_pending';
            await persist();
            if (!identifies(await client.get(intent.sourceId), intent)) {
                throw new Error(`Marcador remoto divergente: ${intent.displayTitle}.`);
            }
            intent.phase = 'confirmed';
        }
        uploaded = batch.length;
        pending.cleanupIds ??= [...new Set([
            ...Object.values(state.active).map(({ sourceId }) => sourceId), ...pending.legacyOwnedIds,
        ])].filter((id) => validId(id) && !ids.has(id));
        await persist();
        for (const id of [...pending.cleanupIds]) {
            signal?.throwIfAborted();
            if (sources.some((source) => source.id === id)) {
                await client.delete(id);
                sources = await list();
                if (sources.some((source) => source.id === id)) throw new Error(`Limpeza pendente para o ID ${id}.`);
                removed++;
            }
            pending.cleanupIds = pending.cleanupIds.filter((remaining) => remaining !== id);
            await persist();
        }
        signal?.throwIfAborted();
        const active = Object.fromEntries(batch.map((intent) => [intent.artifactKey, intent]));
        await save({ ...state, active, pending: undefined, status: 'OK' });
        return { status: 'OK', uploaded, removed };
    } catch (error) {
        await persist();
        log(error instanceof SyntaxError ? 'Resposta JSON inválida do NotebookLM.' : error.message);
        return { status: 'PARCIAL', uploaded, removed };
    }
}

module.exports = { STATE_VERSION, isPublished, notebookClient, parseSourcesJson, publish, validId };
