import fs from 'node:fs';
import path from 'node:path';
import { loadEnvFile } from '../src/infrastructure/config/environment.ts';
import { createDiagnosticSanitizer } from '../src/infrastructure/runtime/process-diagnostics.ts';
import { resolvePipelineExecutable } from '../src/infrastructure/runtime/runtime.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import { isRecord } from '../src/shared/validation.ts';
import { repoIdentity } from '../src/domain/paths.ts';
import { readLocalJson } from './consultation-journal.ts';
import {
    createGitReader,
    inspectRepository,
    inventoryEntry,
    loadLocalState,
    parseEvidenceCheck,
    verifyEvidence,
    summarizeEvidenceChecks,
} from './lt-evidence-core.ts';

import { consultationTargetPolicy, consultationsDirectory, reviewSources } from './consultation-preparation.ts';
import { localRequest } from './local-contract.ts';
import {
    implementationRequest,
    resolveImplementation,
    loadEvidenceConfig,
    localTasks,
    reviewManifests,
} from './implementation-resolution.ts';
import { implementationCheckout, inspectReserved, CheckoutError } from './implementation-checkout.ts';
import { digestPattern } from './agent-communication.ts';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function requestFile(name: string): unknown {
    if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(name)) throw new Error('Identificador de pedido inválido.');
    const directory = path.join(projectRoot, '.pipeline-runtime', 'lt');
    const expected = path.join(fs.realpathSync.native(projectRoot), '.pipeline-runtime', 'lt');
    if (fs.realpathSync.native(directory) !== expected) throw new Error('Diretório LT redirecionado.');
    return readLocalJson(path.join(directory, name + '.json'), 256 * 1024);
}

function output(value: unknown, success = true, sanitize = (text: string) => text): void {
    console.log(JSON.stringify(value, (_key, item: unknown) => (typeof item === 'string' ? sanitize(item) : item), 2));
    if (!success) process.exitCode = 1;
}

async function main(): Promise<void> {
    const [operation, argument, ...extra] = process.argv.slice(2);
    const implementationWorkflow = extra.at(-2) === '--implementation-workflow' ? extra.at(-1) : undefined;
    if (implementationWorkflow && uuid.test(implementationWorkflow)) extra.splice(-2);
    const validation = extra[0] === '--validation-workflow' && extra.length === 2 ? extra[1] : undefined;
    if (
        !implementationWorkflow &&
        validation &&
        uuid.test(validation) &&
        ['inventory', 'resolve', 'verify'].includes(String(operation))
    )
        extra.splice(0);
    if (operation === '--help' && argument === undefined) {
        console.log(
            'lt:evidence -- inventory [notebookId|checkpoint] [--validation-workflow <uuid>] | verify <pedido> | resolve <checkpoint> | plan <pedido> | isolate <pedido> <sha256> --approved | resume|inspect <pedido> <sha256>. Para G12 local, acrescente --implementation-workflow <uuid> ao final.',
        );
        return;
    }
    const checkout = operation === 'isolate' || operation === 'inspect' || operation === 'resume';
    const implementation = operation === 'plan' || operation === 'resolve' || checkout;
    if (
        (!implementation && operation !== 'inventory' && operation !== 'verify') ||
        (!argument && operation !== 'inventory') ||
        extra.length !== (operation === 'isolate' ? 2 : checkout ? 1 : 0) ||
        (checkout && !digestPattern.test(extra[0] ?? '')) ||
        (operation === 'isolate' && extra[1] !== '--approved')
    )
        throw Error('INVALID_OPERATION');
    const env = loadEnvFile(path.join(projectRoot, '.env'));
    const sanitize = createDiagnosticSanitizer(env.secrets);
    const request = operation === 'verify' && argument ? requestFile(argument) : null;
    if (operation === 'verify' && (!isRecord(request) || !Array.isArray(request.checks))) {
        throw new Error('Pedido deve conter checks.');
    }
    const scope = implementation && operation !== 'resolve' ? implementationRequest(requestFile(argument!)) : undefined;
    const checkpoint =
        scope?.checkpoint ?? (operation === 'verify' && isRecord(request) ? request.checkpoint : argument);
    const local = typeof checkpoint === 'string' && localRequest.test(checkpoint.split(':')[0]!);
    if (
        operation === 'verify' &&
        isRecord(request) &&
        Object.hasOwn(request, 'checkpoint') &&
        (!local || Object.keys(request).length !== 2)
    )
        throw new Error('INVALID_LOCAL_CHECK');
    if ((validation || implementationWorkflow) && !local) throw Error('INVALID_LOCAL_CHECK');
    if (local && checkout && !implementationWorkflow) throw Error('LOCAL_REVIEW_REQUIRED');
    const review = local
        ? (await import('./local-review.ts')).verifyLocalReview(
              projectRoot,
              checkpoint,
              validation,
              implementationWorkflow
                  ? {
                        workflow: implementationWorkflow,
                        operation: operation!,
                        name: argument!,
                        request: scope,
                        digest: extra[0],
                    }
                  : undefined,
          )
        : undefined;
    const remote =
        !review && implementation
            ? reviewSources(consultationsDirectory(projectRoot, false), scope?.checkpoint ?? argument!, sanitize)
            : undefined;
    if (remote && !consultationTargetPolicy(process.env).allowedNotebookIds.includes(remote.notebook))
        throw Error('DENIED');
    const notebookId = review
        ? undefined
        : (remote?.notebook ??
          (operation === 'inventory' ? argument : isRecord(request) ? request.notebookId : undefined) ??
          process.env.NOTEBOOK_ID);
    if (
        !review &&
        (typeof notebookId !== 'string' || !uuid.test(notebookId) || /^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(notebookId))
    ) {
        throw new Error('Notebook autorizado não identificado; configure NOTEBOOK_ID ou informe UUID.');
    }
    const { config, tasks } = await loadEvidenceConfig(projectRoot, implementation && !review);
    if (review && fs.realpathSync.native(config.baseDir) !== fs.realpathSync.native(projectRoot))
        throw Error('LOCAL_ROOT');
    const scoped = review
        ? localTasks(review, tasks, config.baseDir)
        : tasks.filter((task) => task.notebookId === notebookId);
    if (!scoped.length || scoped.length > 100) throw new Error('Escopo ausente ou acima de 100 tarefas.');
    const selection = review ?? remote;
    const identity = review
        ? { provider: review.provider, scope: review.scope, catalog_id: review.catalog_id }
        : { notebook_id: notebookId };
    const executable = resolvePipelineExecutable('git', config.runtime.binaries.git, config.baseDir);
    const git = executable ? createGitReader(executable) : () => null;
    if (selection && (implementation || operation === 'inventory')) {
        const resolved = resolveImplementation(
            selection,
            review ? undefined : loadLocalState(config.runtime.stateFile),
            scoped,
            config.baseDir,
            git,
            scope,
        );
        if (scope && executable && (operation === 'resume' || operation === 'inspect')) {
            const context = {
                workspace: projectRoot,
                baseDir: config.baseDir,
                root: process.env.IMPLEMENTATION_ROOT ?? '',
                executable,
            };
            output(
                inspectReserved(context, scope, review ?? remote!.notebook, extra[0]!, operation, resolved.plan_sha256),
                true,
                sanitize,
            );
            return;
        }
        if (!scope || !resolved.plan || !checkout) {
            const valid = !scope || !!resolved.plan;
            output(
                {
                    status: !scope ? 'RESOLUTION' : valid ? 'PLAN_READY' : 'BLOCKED',
                    ...identity,
                    ...(scope ? { finding_ids: scope.finding_ids, checkpoint: scope.checkpoint } : {}),
                    sources: resolved.sources,
                    plan_sha256: resolved.plan_sha256,
                },
                valid,
                sanitize,
            );
            return;
        }
        if (!executable) throw Error('GIT_REQUIRED');
        const context = {
            workspace: projectRoot,
            baseDir: config.baseDir,
            root: process.env.IMPLEMENTATION_ROOT ?? '',
            executable,
        };
        output(implementationCheckout(context, resolved.plan, extra[0]!, operation), true, sanitize);
        return;
    }
    if (operation === 'inventory') {
        const state = loadLocalState(config.runtime.stateFile);
        const entries = scoped.map((task) => inventoryEntry(inspectRepository(config.baseDir, task, git), state));
        output({ status: 'OK', repositories: entries, stateAvailable: state !== null }, true, sanitize);
        return;
    }
    const rawChecks = isRecord(request) && Array.isArray(request.checks) ? request.checks : [];
    if (!rawChecks.length || rawChecks.length > 24) throw new Error('Informe de 1 a 24 checks.');
    const checks = rawChecks.map(parseEvidenceCheck);
    if (new Set(checks.map(({ id }) => id)).size !== checks.length) throw new Error('IDs de evidência duplicados.');
    // Resolve only requested projects; never scan an entire clone to verify a citation.
    const repositories = scoped
        .filter((task) =>
            checks.some(
                (check) =>
                    check.branch === task.branch &&
                    check.repository === repoIdentity(task.url, config.baseDir) &&
                    (!check.sourceName || task.sourceName === check.sourceName),
            ),
        )
        .map((task) => inspectRepository(config.baseDir, task, git));
    const pins = review ? reviewManifests(review, repositories, config.baseDir) : undefined;
    const results = checks.map((check) => verifyEvidence(repositories, check, git, sanitize, pins));
    const complete = results.every((result) => result.status === 'MATCHED');
    output(
        {
            status: complete ? 'OK' : 'PARCIAL',
            ...(review ? identity : {}),
            coordinate_checks: summarizeEvidenceChecks(results),
            results,
        },
        complete,
        sanitize,
    );
}

main().catch((error: unknown) => {
    // Config parsing and Git errors can contain private URLs/paths. Never dump raw exceptions.
    output(
        {
            status: 'BLOQUEADO',
            ...(error instanceof CheckoutError ||
            (error instanceof Error &&
                [
                    'LOCAL_REVIEW_REQUIRED',
                    'LOCAL_REVIEW_SCOPE',
                    'LOCAL_SCOPE_DENIED',
                    'LOCAL_GENERATION_UNAVAILABLE',
                    'LOCAL_REPORT_INTEGRITY',
                    'LOCAL_REVIEW_INTEGRITY',
                ].includes(error.message))
                ? { code: error.message }
                : {}),
            message: 'Não foi possível conferir o escopo ou pedido. Consulte o guia LT.',
        },
        false,
    );
});
