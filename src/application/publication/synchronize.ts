import path from 'node:path';
import type { Logger } from '../../domain/pipeline.ts';
import type { ResolvedTask } from '../../domain/config.ts';
import type { PublicationManifest } from './publisher.ts';
import { validId, type PublicationRecord, type PublicationResult } from '../../domain/publication.ts';
import type { NotebookClient, Transmit } from '../../domain/ports.ts';
import type { StateRepository } from '../../domain/state-repository.ts';
import { errorMessage, hasErrorCode, isRecord } from '../../shared/validation.ts';
import { readManifest } from '../generation/artifacts.ts';
import { publish, replacePendingGeneration, validatePendingState, STATE_VERSION } from './publisher.ts';

interface SynchronizeOptions {
    task: ResolvedTask;
    record: PublicationRecord;
    manifest: PublicationManifest;
    directory: string;
    territory: string;
    staging: string;
    repository: StateRepository;
    client: NotebookClient;
    transmit: Transmit;
    recoverMissingIds?: ReadonlySet<string> | undefined;
    signal: AbortSignal;
    log: Logger;
}

/** Resume the durable journal before publishing a different, validated generation. */
export async function synchronizePublication(options: SynchronizeOptions): Promise<PublicationResult> {
    const { task, record, manifest, directory, territory, staging, repository, client, transmit, signal, log } =
        options;
    const checkTitles = (artifacts: ReadonlyArray<{ displayTitle: string }>): void => {
        const titles = new Set(artifacts.map(({ displayTitle }) => displayTitle.normalize('NFC').toLowerCase()));
        for (const [key, other] of repository.entries()) {
            if (
                key === task.stateKey ||
                !isRecord(other) ||
                other.notebookId !== task.notebookId ||
                other.state_version !== STATE_VERSION
            )
                continue;
            const active = isRecord(other.active) ? Object.values(other.active) : [];
            const pending =
                isRecord(other.pending) && isRecord(other.pending.intents) ? Object.values(other.pending.intents) : [];
            const unresolved = isRecord(other.unresolvedUploads) ? Object.values(other.unresolvedUploads) : [];
            const collision = [...active, ...pending, ...unresolved].find(
                (source) =>
                    isRecord(source) &&
                    typeof source.displayTitle === 'string' &&
                    titles.has(source.displayTitle.normalize('NFC').toLowerCase()),
            );
            if (isRecord(collision))
                throw new Error(
                    `Colisão de configuração no notebook: ${String(collision.displayTitle)} pertence a outra tarefa.`,
                );
        }
    };
    const send = (
        publicationRecord: PublicationRecord,
        payload: PublicationManifest,
        from: string,
    ): Promise<PublicationResult> =>
        publish({
            task,
            record: publicationRecord,
            manifest: payload,
            directory: from,
            staging,
            previous: repository.get(task.stateKey),
            client,
            save: (state) => repository.save(task.stateKey, state),
            transmit,
            signal,
            checkTitles,
            recoverMissingIds: options.recoverMissingIds,
            log: (message, level) => log(message, level ?? 'AVISO'),
        });
    const state = repository.get(task.stateKey);
    let removed = 0;
    if (isRecord(state) && state.pending !== undefined) {
        validatePendingState(state, task.notebookId);
        const pendingId = state.pending.generationId;
        if (pendingId !== manifest.generation_id) {
            const { pending, ...stateWithoutPending } = state;
            const intents = Object.values(pending.intents);
            const hasCleanup = Object.hasOwn(pending, 'cleanupIds');
            const replacePending = (previousManifest?: PublicationManifest) =>
                replacePendingGeneration({
                    task,
                    record,
                    manifest,
                    previous: state,
                    client,
                    signal,
                    previousManifest,
                    recoverMissingIds: options.recoverMissingIds,
                    log,
                    save: (replacement) => repository.save(task.stateKey, replacement),
                });
            if (intents.length === 0 && !hasCleanup) {
                await replacePending();
                log(
                    `Pendência anterior sem uploads iniciados substituída pela nova geração. Anterior=${pendingId}, nova=${manifest.generation_id}.`,
                );
            } else {
                const pendingDirectory = path.join(territory, pendingId);
                const knownIds = new Set(intents.map(({ sourceId }) => sourceId).filter(Boolean));
                const effects =
                    `intenções=${intents.length}, IDs de upload conhecidos=${knownIds.size}, ` +
                    `limpezas pendentes=${pending.cleanupIds?.length ?? 0}, registro de limpeza=${hasCleanup ? 'presente' : 'ausente'}`;
                const interrupted = (error: unknown): Error => {
                    const manifestPath = path.join(pendingDirectory, 'manifest.json');
                    return new Error(
                        `Publicação interrompida. Geração pendente ${pendingId}, manifesto ${manifestPath}: ${errorMessage(error)} (${effects}). Fontes anteriores e estado preservados.`,
                        { cause: error },
                    );
                };
                let pendingManifest: PublicationManifest | undefined;
                try {
                    pendingManifest = readManifest(pendingDirectory);
                } catch (error) {
                    if (!hasErrorCode(error, 'ENOENT') || hasCleanup) throw interrupted(error);
                    let reconciled;
                    try {
                        reconciled = await replacePending();
                    } catch (recoveryError) {
                        throw interrupted(
                            new Error(`${errorMessage(error)}; recuperação por IDs: ${errorMessage(recoveryError)}`, {
                                cause: recoveryError,
                            }),
                        );
                    }
                    log(
                        `Pendência sem manifesto reconciliada por IDs: ${reconciled.verified} fonte(s) comprovada(s), ${reconciled.absent} ausente(s). ` +
                            `Anterior=${pendingId}, nova=${manifest.generation_id}. Limpeza somente após confirmar o novo lote.`,
                    );
                }
                if (
                    pendingManifest &&
                    !hasCleanup &&
                    intents.every(({ sourceId }) => validId(sourceId)) &&
                    intents.some(
                        ({ phase, sourceId }) =>
                            phase === 'processing_failed' ||
                            phase === 'retiring_failed' ||
                            (validId(sourceId) && options.recoverMissingIds?.has(sourceId)),
                    )
                ) {
                    try {
                        const recovered = await replacePending(pendingManifest);
                        removed += recovered.removed ?? 0;
                        log(
                            'Geração pendente reconciliada e substituída pela atual: ' +
                                `${recovered.verified} fonte(s) anterior(es) comprovada(s); limpeza após confirmação.`,
                        );
                        pendingManifest = undefined;
                    } catch (error) {
                        throw interrupted(error);
                    }
                }
                if (pendingManifest) {
                    log(`Retomando geração pendente ${pendingId} antes da atual ${manifest.generation_id}.`, 'INFO');
                    if (
                        hasCleanup &&
                        pendingManifest.artifacts.some(({ artifactKey }) => !pending.intents[artifactKey]?.sourceId)
                    ) {
                        throw new Error(
                            `Limpeza registrada sem IDs de upload para todos os artefatos da geração ${pendingId} (${effects}). Fontes anteriores e estado preservados.`,
                        );
                    }
                    const {
                        active: _active,
                        status: _status,
                        state_version: _stateVersion,
                        unresolvedUploads: _unresolvedUploads,
                        ...pendingRecord
                    } = stateWithoutPending;
                    const recovered = await send(pendingRecord, pendingManifest, pendingDirectory);
                    if (recovered.status !== 'OK') return recovered;
                    removed += recovered.removed;
                }
            }
        }
    }
    const result = await send(record, manifest, directory);
    return { ...result, removed: removed + result.removed };
}
