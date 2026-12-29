import type { DatabaseSync } from 'node:sqlite';
import { registry, type Stage } from './agent-registry.ts';
import { workflow } from './workflow-rules.ts';
import { taskContracts } from './task-contracts.ts';

export function composition(route: unknown, delivery: unknown, provider: unknown = 'notebooklm') {
    if (route === '') return [registry.stages[registry.entry_stage]!];
    const stages = provider === 'local' ? registry.localStages : registry.stages;
    const plan = workflow(route, delivery, stages);
    if (!plan) throw new Error('Invalid workflow composition');
    return [...plan.stage_ids, ...plan.after_review_ids].map((id) => stages[id]!);
}

export function pinnedStages(db: DatabaseSync, id: string) {
    const flow = db
        .prepare('SELECT route_id,delivery_mode,composition,provider FROM investigations WHERE id=?')
        .get(id)!;
    const stages = composition(flow.route_id, flow.delivery_mode, flow.provider);
    if (JSON.stringify(stages) !== flow.composition) throw new Error('Workflow composition changed');
    return stages;
}

/** Called only during an explicitly reviewed release upgrade, never on resume.
 * The old controller identified attempts by accepted prefix. Reject any historical
 * executor/task that cannot be mapped uniquely to that exact position. */
export function bindLegacyStages(db: DatabaseSync, id: string) {
    const flow = db.prepare('SELECT route_id,delivery_mode,composition FROM investigations WHERE id=?').get(id)!;
    if (flow.composition !== null) return;
    const stages = composition(flow.route_id, flow.delivery_mode);
    const rows = db
        .prepare(
            `SELECT a.handoff_id,a.agent,a.task,s.position
        FROM workflow_attempts a LEFT JOIN workflow_steps s USING(workflow_id,handoff_id)
        WHERE a.workflow_id=? ORDER BY a.rowid`,
        )
        .all(id);
    let position = 0;
    for (const row of rows) {
        const matches = stages.filter((s) => stageMatches(s, row.agent, row.task));
        if (
            matches.length !== 1 ||
            matches[0] !== stages[position] ||
            (row.position !== null && row.position !== position)
        )
            throw new Error('Incompatible historical stage');
        db.prepare('UPDATE workflow_attempts SET stage_id=? WHERE workflow_id=? AND handoff_id=?').run(
            matches[0]!.id,
            id,
            row.handoff_id!,
        );
        if (row.position !== null) position++;
    }
    if (!rows.length || position !== db.prepare('SELECT count(*) n FROM workflow_steps WHERE workflow_id=?').get(id)!.n)
        throw new Error('Incomplete historical workflow');
    db.prepare('UPDATE investigations SET composition=? WHERE id=?').run(JSON.stringify(stages), id);
}

export function stageMatches(stage: Stage, executor: unknown, task: unknown) {
    return stage.executor === executor && taskContracts[stage.contract]!.tasks.includes(String(task));
}
