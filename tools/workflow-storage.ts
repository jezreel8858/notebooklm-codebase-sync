import { listLocalCatalogs } from '../src/application/local/catalog.ts';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { projectRoot } from '../src/shared/project-root.ts';
import {
    createWorkflowDb,
    snapshotWorkflowDb,
    transaction,
    upgradeWorkflowDb,
    withWorkflowDb,
} from '../src/infrastructure/persistence/workflow-db.ts';
import { stateSchema, importPipelineState } from '../src/infrastructure/persistence/state-repository.ts';
import {
    interruptionMigration,
    stabilizationMigration,
    localMigration,
    compositionMigration,
    historyMigration,
    historySchema,
} from './workflow-schema.ts';
import { evidenceSchema, importEvidence } from './evidence-storage.ts';
import { consultationSchema } from './consultation-storage.ts';
import { importConsultations } from './consultation-import.ts';

function overview(db: DatabaseSync) {
    return db
        .prepare(
            `SELECT
        (SELECT count(*) FROM pipeline_state) AS pipeline_state,
        (SELECT count(*) FROM preparations) AS preparations,
        (SELECT count(*) FROM catalogs) AS catalogs,
        (SELECT count(*) FROM source_selections) AS selections,
        (SELECT count(*) FROM consultations) AS attempts,
        (SELECT count(*) FROM consultations WHERE status IN ('RESERVED','PENDENTE') OR
            (status='BLOQUEADO' AND json_extract(result,'$.diagnostic.submission') IS NOT 'not_sent')) AS pending_attempts,
        (SELECT count(*) FROM evidence_metadata) AS evidence_metadata,
        (SELECT count(*) FROM source_sessions WHERE phase <> 'closed') AS open_sessions,
        (SELECT count(*) FROM source_owners) AS reserved_notebooks,
        (SELECT count(*) FROM investigations) AS investigations,
        (SELECT count(*) FROM investigations WHERE status <> 'END') AS open_investigations,
        (SELECT count(*) FROM agent_receipts) AS receipts,
        (SELECT count(*) FROM user_decisions) AS decisions,
        (SELECT count(*) FROM workflow_attempts) AS workflow_attempts,
        (SELECT count(*) FROM workflow_attempts WHERE status IN ('RESERVED','RESULT_READY','UNCERTAIN')) AS pending_workflow_attempts`,
        )
        .get();
}

class ImportFailure extends Error {}

export function initializeWorkflowDb(root: string) {
    return createWorkflowDb(root, (db) => {
        db.exec(stateSchema + consultationSchema + evidenceSchema + historySchema);
        const sources = {
            pipeline_state: importPipelineState,
            consultations: importConsultations,
            evidence: importEvidence,
        };
        for (const [stage, read] of Object.entries(sources)) {
            try {
                read(db, root);
            } catch (cause) {
                throw new ImportFailure(
                    'Falha na importação de ' +
                        stage +
                        '. Confira o formato, os vínculos e as permissões. Preserve os originais.',
                    { cause },
                );
            }
        }
        return {
            storage: 'sqlite',
            schema: db.prepare('PRAGMA user_version').get()?.user_version,
            imported: overview(db),
        };
    });
}

export function migrateWorkflowDb(root: string) {
    const upgraded = upgradeWorkflowDb(root, (db, previous) => {
        if (previous === 1) db.exec(historyMigration);
        if (previous < 3) db.exec(compositionMigration);
        if (previous < 4) db.exec(localMigration);
        if (previous < 5) db.exec(stabilizationMigration);
        db.exec(interruptionMigration);
        return overview(db);
    });
    if (!upgraded) return initializeWorkflowDb(root);
    if (!upgraded.upgraded) return { storage: 'sqlite', ...upgraded };
    const { result, ...details } = upgraded;
    return { storage: 'sqlite', ...details, counts: result };
}

export function storageStatus(root: string) {
    return (
        withWorkflowDb(root, (db) => ({
            storage: 'sqlite',
            schema: db.prepare('PRAGMA user_version').get()?.user_version,
            counts: overview(db),
            local_catalogs: listLocalCatalogs(db),
            metrics: db
                .prepare(
                    `SELECT operation,outcome,count(*) AS samples,
            round(avg(duration_ms),1) AS mean_ms,max(duration_ms) AS max_ms
            FROM execution_metrics GROUP BY operation,outcome ORDER BY operation,outcome`,
                )
                .all(),
        })) ?? { storage: 'files' }
    );
}

function active<T>(root: string, action: (db: DatabaseSync) => T) {
    const result = withWorkflowDb(root, action);
    if (result === undefined) throw new Error('Armazenamento SQLite inativo.');
    return result;
}

export function backupWorkflowDb(root: string) {
    return active(root, (db) => snapshotWorkflowDb(root, db));
}

/** Only disposable, reproducible data is eligible. No cascade to a journal, catalog, or decision. */
export function collectStorage(root: string, days: number, apply = false) {
    if (!Number.isSafeInteger(days) || days < 1 || days > 36500) throw new Error('Prazo inválido.');
    const until = Date.now() - days * 86400000;
    return active(root, (db) =>
        transaction(db, () => {
            function collect(table: 'execution_metrics' | 'notebook_summaries', field: 'recorded_at' | 'updated_at') {
                const clause = ` FROM ` + table + ' WHERE ' + field + ' < ?';
                return apply
                    ? db.prepare('DELETE' + clause).run(until).changes
                    : db.prepare('SELECT count(*) AS n' + clause).get(until)?.n;
            }
            return {
                applied: apply,
                older_than_days: days,
                metrics: collect('execution_metrics', 'recorded_at'),
                summaries: collect('notebook_summaries', 'updated_at'),
            };
        }),
    );
}

function run(args: string[]) {
    const root = args[0] === '--root' && args[1] ? path.resolve(args.splice(0, 2)[1]!) : projectRoot;
    const [command, days, flag] = args;
    if (args.length === 1) {
        if (command === 'migrate') return migrateWorkflowDb(root);
        if (command === 'status') return storageStatus(root);
        if (command === 'backup') return backupWorkflowDb(root);
    }
    if (
        command === 'gc' &&
        days &&
        /^\d+$/.test(days) &&
        args.length <= 3 &&
        (flag === undefined || flag === '--apply')
    )
        return collectStorage(root, Number(days), flag === '--apply');
    throw new Error('Argumentos inválidos.');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    try {
        console.log(JSON.stringify(run(process.argv.slice(2)), null, 2));
    } catch (error) {
        console.error(
            error instanceof ImportFailure
                ? error.message
                : 'Falha no armazenamento local. Confira a versão, os vínculos, as permissões e operações em curso. Preserve os arquivos. Uso: node tools/workflow-storage.ts [--root <base>] status|migrate|backup|gc <dias> [--apply]',
        );
        process.exitCode = 1;
    }
}
