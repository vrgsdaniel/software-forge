import { Database } from 'bun:sqlite';
import type { Unit } from './orca';

export type Task = {
  id: string; title: string; brief: string; outcome: string | null;
  state: 'draft' | 'launching' | 'unconfirmed' | 'delegated' | 'reported';
  worktreeId: string | null; paneKey: string | null;
};

export function taskQueue(db: Database, project: string) {
  db.run(`CREATE TABLE IF NOT EXISTS forge_tasks (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, title TEXT NOT NULL, brief TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('draft','launching','unconfirmed','delegated','reported')),
    worktreeId TEXT, paneKey TEXT, outcome TEXT, createdAt INTEGER NOT NULL
  )`);
  return {
    list: () => db.query<Task, [string]>('SELECT * FROM forge_tasks WHERE project = ? ORDER BY createdAt DESC, id').all(project),
    save(title: string, brief: string) {
      const id = crypto.randomUUID();
      db.run("INSERT INTO forge_tasks (id, project, title, brief, state, createdAt) VALUES (?, ?, ?, ?, 'draft', ?)",
        [id, project, title, brief, Date.now()]);
      return id;
    },
    claim: (id: string) => db.query<Task, [string, string]>(
      "UPDATE forge_tasks SET state = 'launching' WHERE project = ? AND id = ? AND state = 'draft' RETURNING *",
    ).get(project, id),
    finish(id: string, worker: Pick<Task, 'worktreeId' | 'paneKey'> | null) {
      db.run("UPDATE forge_tasks SET state = ?, worktreeId = ?, paneKey = ? WHERE project = ? AND id = ? AND state = 'launching'",
        [worker ? 'delegated' : 'unconfirmed', worker?.worktreeId ?? null, worker?.paneKey ?? null, project, id]);
    },
    report: (id: string, outcome: string) => db.run(
      "UPDATE forge_tasks SET state = 'reported', outcome = ? WHERE project = ? AND id = ? AND state = 'delegated'",
      [outcome, project, id],
    ).changes === 1,
  };
}

export function workerName(id: string) { return `forge-${id.slice(0, 13)}`; }

export function taskUnits(tasks: Task[]): Unit[] {
  return tasks.flatMap(task => task.worktreeId && task.paneKey ? [{
    id: task.id, label: task.title, role: 'Builder', lifetime: 'task',
    worktreeId: task.worktreeId, paneKey: task.paneKey,
  }] : []);
}
