import { activeRoot } from './agent-communication.ts';
import { workflowSession } from '../src/infrastructure/persistence/workflow-db.ts';
import path from 'node:path';
import { loadEnvFile } from '../src/infrastructure/config/environment.ts';
import { createDiagnosticSanitizer } from '../src/infrastructure/runtime/process-diagnostics.ts';
import { projectRoot } from '../src/shared/project-root.ts';
import {
    allocatePreparation,
    consultationsDirectory,
    consultationTargetPolicy,
    isPreparedId,
    loadPreparedConsultation,
    PreparationError,
    verifyFollowUp,
} from './consultation-preparation.ts';
import { check } from './evidence-content.ts';
import { buildPack, importChat, evidenceInbox, loadPack } from './evidence-pack.ts';
import { collectJira, imageRecoveryStatus, jiraKey } from './evidence-jira.ts';
import { evidenceClient, sourceSession } from './evidence-sources.ts';
import { asciiJson } from './consultation-output.ts';
import { browserSettings } from './consultation-browser-settings.ts';

async function main([command, id, root, receipt, hash, consent, ...extra]: string[]) {
    if (command === 'init' && root === undefined) {
        if (id !== undefined) {
            check(jiraKey.test(id), 'Chave Jira inválida.');
            loadEnvFile(path.join(projectRoot, '.env'));
        }
        const base = consultationsDirectory(projectRoot);
        const result = allocatePreparation(base);
        evidenceInbox(base, result.request_id, true);
        return {
            ...result,
            inbox: '.pipeline-runtime/consultations/evidence/' + result.request_id + '/inbox',
            ...(id ? imageRecoveryStatus(id, process.env) : {}),
        };
    }
    check(
        id && isPreparedId(id) && root && !extra.length,
        'Use init, chat, jira, recover-images, build, publish ou cleanup. Consulte docs/investigation-evidence.md.',
    );
    if (command === 'publish' || command === 'build')
        check(root === activeRoot, 'Use agent-root para novas evidências.');
    const base = consultationsDirectory(projectRoot, false);
    const env = loadEnvFile(path.join(projectRoot, '.env'));
    if (command === 'chat' && receipt && hash === undefined) {
        return importChat(evidenceInbox(base, id), process.env.EVIDENCE_CHAT_DIRECTORY, root, receipt);
    }
    if (command === 'jira' && receipt && hash === undefined) {
        return collectJira(evidenceInbox(base, id), root, receipt.split(','), process.env);
    }
    if (command === 'recover-images' && receipt && hash === '--local-ocr' && consent === undefined) {
        check(process.platform === 'win32', 'OCR local indisponível neste sistema.');
        return collectJira(evidenceInbox(base, id), root, receipt.split(','), process.env, fetch, 'ocr');
    }
    if (command === 'build' && receipt === undefined) {
        return buildPack(base, id, root, createDiagnosticSanitizer(env.secrets));
    }
    check(
        receipt &&
            hash &&
            ((command === 'publish' && consent === '--approve-and-clean') ||
                (command === 'cleanup' && consent === '--confirm')),
    );
    const ref = { request_id: id, source_receipt_id: receipt, sha256: hash };
    const { summary, selection } = loadPreparedConsultation(base, ref, root);
    const { resolved_notebook_id: notebook, evidence_sha256: digest } = summary;
    check(
        notebook &&
            digest &&
            summary.evidence_mode === 'sources' &&
            consultationTargetPolicy(process.env).allowedNotebookIds.includes(notebook),
    );
    const session = sourceSession(
        { base, ref, notebook, digest, ...(selection ? { catalog: selection.catalog } : {}) },
        process.env,
        evidenceClient(),
    );
    if (command === 'cleanup') return session.cleanup();
    // Reject invalid browser mode before publishing. Prepared consultations always use a fresh chat.
    browserSettings(process.env, 'prepared');
    verifyFollowUp(base, id, summary, createDiagnosticSanitizer(env.secrets));
    return session.publish(loadPack(base, id, root, digest));
}

workflowSession(projectRoot, () => main(process.argv.slice(2)))
    .then((result) => console.log(asciiJson(result)))
    .catch((error: unknown) => {
        // Neither remote diagnostics nor parser exceptions may echo content or credentials.
        const modeError = error instanceof PreparationError && error.code === 'INVALID_BROWSER_MODE';
        const detail =
            modeError || (error instanceof Error && error.name === 'EvidenceError')
                ? error.message
                : 'Falha local ou remota. Confira arquivos, permissões e sessão. Preserve recibos.';
        console.log(asciiJson({ status: 'BLOCKED', detail, ...(modeError ? { code: error.code } : {}) }));
        process.exitCode = 1;
    });
