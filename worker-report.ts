import { Database } from 'bun:sqlite';
import { taskQueue } from './tasks';
import type { WorkerCredentials } from './worker-access';

/** Record an explicit worker completion only for its enrolled task and checkout. */
export function recordWorkerReport(db: Database, identity: WorkerCredentials, taskId: string, outcome: string): boolean {
  const tasks = taskQueue(db, identity.project);
  return db.transaction(() => {
    const task = tasks.get(taskId);
    if (!task || task.seat !== identity.session || !task.worktreeId || !task.paneKey ||
        !db.query('SELECT 1 FROM forge_seats WHERE id=? AND project=? AND path=?').get(identity.session, identity.project, identity.path)) return false;
    if (task.state === 'reported') return task.outcome === outcome;
    return tasks.report(taskId, outcome);
  }).immediate();
}
