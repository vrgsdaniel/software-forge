import { Database } from 'bun:sqlite';
import type { Unit } from './orca';

export type Task = {
  id: string; title: string; brief: string; outcome: string | null;
  state: 'draft' | 'revision' | 'queued' | 'launching' | 'unconfirmed' | 'delegated' | 'reported' | 'closed';
  worktreeId: string | null; paneKey: string | null; seat: string | null;
  planner: string; revision: number; feedback: string | null;
};

export function taskQueue(db: Database, project: string) {
  db.transaction(() => {
    if (db.query<{ user_version: number }, []>('PRAGMA user_version').get()!.user_version >= 1) return;
    const old = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'forge_tasks'").get();
    if (old) db.run('ALTER TABLE forge_tasks RENAME TO forge_tasks_v0');
    db.run(`CREATE TABLE forge_tasks (
      id TEXT PRIMARY KEY, project TEXT NOT NULL, title TEXT NOT NULL, brief TEXT NOT NULL, state TEXT NOT NULL,
      worktreeId TEXT, paneKey TEXT, outcome TEXT, createdAt INTEGER NOT NULL,
      seat TEXT, planner TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 1, feedback TEXT, approvedAt INTEGER
    )`);
    if (old) {
      db.run(`INSERT INTO forge_tasks (id, project, title, brief, state, worktreeId, paneKey, outcome, createdAt)
        SELECT id, project, title, brief, state, worktreeId, paneKey, outcome, createdAt FROM forge_tasks_v0`);
      db.run('DROP TABLE forge_tasks_v0');
    }
    db.run('CREATE INDEX forge_task_project_state ON forge_tasks(project, state, approvedAt)');
    db.run(`CREATE TABLE forge_history (seq INTEGER PRIMARY KEY, taskId TEXT NOT NULL, label TEXT NOT NULL, text TEXT NOT NULL)`);
    db.run('CREATE INDEX forge_history_task ON forge_history(taskId)');
    db.run(`CREATE TABLE forge_seats (id TEXT PRIMARY KEY, project TEXT NOT NULL, path TEXT NOT NULL, heartbeat INTEGER)`);
    db.run(`CREATE TABLE forge_mail (id INTEGER PRIMARY KEY, seat TEXT NOT NULL, text TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued')`);
    db.run('CREATE INDEX forge_mail_seat_state ON forge_mail(seat, state, id)');
    db.run('PRAGMA user_version = 1');
  }).immediate();
  db.run(`CREATE TABLE IF NOT EXISTS forge_panes (
    seat TEXT PRIMARY KEY, worktreeId TEXT NOT NULL, paneKey TEXT NOT NULL
  )`);
  db.run('CREATE TABLE IF NOT EXISTS forge_review_slots (id TEXT PRIMARY KEY, project TEXT NOT NULL)');

  const get = (id: string) => db.query<Task, [string, string]>('SELECT * FROM forge_tasks WHERE project = ? AND id = ?').get(project, id);
  const history = (id: string, label: string, text: string) => db.run('INSERT INTO forge_history(taskId,label,text) VALUES (?,?,?)', [id,label,text]);
  const mail = (seat: string, text: string) => db.run('INSERT INTO forge_mail (seat,text) VALUES (?,?)', [seat,text]);
  const liveSince = () => Date.now() - 15_000;

  return {
    list: () => db.query<Task, [string]>('SELECT * FROM forge_tasks WHERE project = ? ORDER BY createdAt DESC, id').all(project),
    history: () => db.query<{ taskId:string; label:string; text:string }, [string]>(`SELECT h.taskId,h.label,h.text
      FROM forge_history h JOIN forge_tasks t ON t.id=h.taskId WHERE t.project=? ORDER BY h.seq DESC`).all(project),
    save(title: string, brief: string, planner: string) {
      return db.transaction(() => {
        const id = crypto.randomUUID();
        db.run("INSERT INTO forge_tasks (id,project,title,brief,state,createdAt,planner) VALUES (?,?,?,?,'draft',?,?)",
          [id, project, title, brief, Date.now(), planner]);
        history(id, 'Plan v1', `${title}\n${brief}`);
        return id;
      }).immediate();
    },
    requestRevision(id: string, revision: number, feedback: string, planner: string) {
      return db.transaction(() => {
        const task = get(id);
        if (task?.state !== 'draft' || task.revision !== revision || (task.planner && task.planner !== planner)) return false;
        db.run("UPDATE forge_tasks SET state='revision', planner=?, feedback=? WHERE id=?", [planner, feedback, id]);
        history(id, `Changes requested on v${revision}`, feedback);
        if (planner) mail(planner, `Revise Software Forge plan ${id}, version ${revision}. Do not implement it.\n\n${task.title}\n${task.brief}\n\nRequested changes:\n${feedback}\n\nUse forge_revise with this task ID and version to return the revision.`);
        return true;
      }).immediate();
    },
    revise(id: string, revision: number, title: string, brief: string, planner: string) {
      return db.transaction(() => {
        const task = get(id);
        if (task?.state !== 'revision' || task.revision !== revision || task.planner !== planner) return false;
        db.run("UPDATE forge_tasks SET title=?, brief=?, state='draft', revision=revision+1, feedback=NULL WHERE id=?", [title,brief,id]);
        history(id, `Plan v${revision + 1}`, `${title}\n${brief}`);
        return true;
      }).immediate();
    },
    approve(id: string, revision: number) {
      return db.transaction(() => {
        if (!db.run("UPDATE forge_tasks SET state='queued', approvedAt=? WHERE project=? AND id=? AND revision=? AND state='draft'",
          [Date.now(), project, id, revision]).changes) return false;
        history(id, `Plan v${revision} approved`, 'Queued for a new worker.');
        return true;
      }).immediate();
    },
    pull(seat: string, path: string, ready: boolean) {
      return db.transaction(() => {
        const touched = db.run('UPDATE forge_seats SET heartbeat=? WHERE project=? AND id=? AND path=?',
          [Date.now(), project, seat, path]).changes;
        if (!touched) return undefined;
        if (!ready) return null;
        return db.query<{id:number; text:string}, [string, string]>(`UPDATE forge_mail SET state='claimed'
          WHERE id=(SELECT id FROM forge_mail WHERE seat=? AND state='queued' ORDER BY id LIMIT 1)
          AND NOT EXISTS (SELECT 1 FROM forge_mail WHERE seat=? AND state='claimed') RETURNING id,text`).get(seat, seat);
      }).immediate();
    },
    acknowledge(seat: string, path: string, id: number) {
      return db.run(`UPDATE forge_mail SET state='handed' WHERE id=? AND seat=? AND state='claimed'
        AND EXISTS (SELECT 1 FROM forge_seats WHERE id=? AND project=? AND path=?)`,
        [id, seat, seat, project, path]).changes === 1;
    },
    seat(id: string, path: string) {
      db.transaction(() => {
        db.run(`INSERT INTO forge_seats (id,project,path) VALUES (?,?,?)
          ON CONFLICT(id) DO UPDATE SET heartbeat=NULL
          WHERE forge_seats.project=excluded.project AND forge_seats.path=excluded.path`, [id,project,path]);
        if (!db.query('SELECT 1 FROM forge_seats WHERE id=? AND project=? AND path=?').get(id,project,path)) {
          throw new Error('Session is already enrolled in another checkout.');
        }
      }).immediate();
    },
    isReady: (id: string) => Boolean(db.query('SELECT 1 FROM forge_seats WHERE id=? AND project=? AND heartbeat>=?').get(id,project,liveSince())),
    get,
    binding: (id: string) => db.query<{worktreeId:string; paneKey:string}, [string]>(
      'SELECT worktreeId,paneKey FROM forge_panes WHERE seat=?',
    ).get(id),
    bind(id: string, worker: Pick<Task, 'worktreeId' | 'paneKey'>) {
      db.run('INSERT OR REPLACE INTO forge_panes (seat,worktreeId,paneKey) VALUES (?,?,?)',
        [id, worker.worktreeId, worker.paneKey]);
    },
    mailState: (id: string) => db.query<{state:string}, [string]>(
      'SELECT state FROM forge_mail WHERE seat=? ORDER BY id DESC LIMIT 1',
    ).get(id)?.state ?? null,
    finish(id: string, worker: Pick<Task, 'worktreeId' | 'paneKey'>) {
      db.transaction(() => {
        const task = get(id);
        if (task?.state !== 'launching') throw new Error('Task is not claimed.');
        const seat = task.seat ?? task.id;
        const prompt = task.feedback ? `Implementation feedback for ${task.title}:\n\n${task.feedback}`
          : `Approved Software Forge task: ${task.title}\n\n${task.brief}`;
        mail(seat, `${prompt}\n\nWork only in this task checkout. Do not commit, push or merge. When your configured native omp subagents are available, use them for independent task-local exploration, testing or self-review. Keep concurrent delegates read-only and serialize writes in the parent checkout; do not broaden permissions or create separate checkouts without operator approval. If delegation is unavailable or unconfirmed, work directly or ask the operator. Wait for all delegated work to settle, inspect its results and verify the final changes yourself before reporting. Self-review is not the independent Forge acceptance review. When your work is finished, use forge_worker_report with taskId ${task.id} and a concise summary of changed files, checks run, and open items. Call it only after implementation is complete. If the tool is unavailable, report in this session for the operator to record.`);
        db.run("UPDATE forge_tasks SET state='delegated', worktreeId=?, paneKey=?, seat=?, feedback=NULL WHERE id=?",
          [worker.worktreeId, worker.paneKey, seat, id]);
        history(id, 'Worker inbox', task.seat ? 'Feedback queued to the existing session.' : 'Approved brief queued to the new worker session.');
      }).immediate();
    },
    fail(id: string, detail: string) {
      db.transaction(() => {
        if (db.run("UPDATE forge_tasks SET state='unconfirmed' WHERE project=? AND id=? AND state='launching'", [project,id]).changes) {
          history(id, 'Handoff unconfirmed', detail);
        }
      }).immediate();
    },
    feedback(id: string, text: string) {
      return db.transaction(() => {
        if (!db.run("UPDATE forge_tasks SET state='queued', feedback=?, approvedAt=? WHERE project=? AND id=? AND state='reported' AND seat IS NOT NULL",
          [text,Date.now(),project,id]).changes) return false;
        history(id, 'Implementation changes requested', text);
        return true;
      }).immediate();
    },
    report(id: string, outcome: string) {
      return db.transaction(() => {
        if (!db.run(`UPDATE forge_tasks SET state='reported', outcome=? WHERE project=? AND id=? AND state='delegated'
          AND (seat IS NULL OR 'handed' = (SELECT state FROM forge_mail WHERE seat=forge_tasks.seat ORDER BY id DESC LIMIT 1))`,
          [outcome,project,id]).changes) return false;
        history(id, 'Worker handoff', outcome);
        return true;
      }).immediate();
    },
    close(id: string) {
      return db.transaction(() => {
        if (!db.run("UPDATE forge_tasks SET state='closed' WHERE project=? AND id=? AND state IN ('reported','unconfirmed')", [project,id]).changes) return false;
        history(id, 'Closed', 'Review history and the checkout are retained.');
        return true;
      }).immediate();
    },
  };
}

export function floorQueue(db: Database, projects: string[], limit: number) {
  const enrolled = JSON.stringify(projects);
  const capacity = db.query<{active:number; queued:number}, [string, string]>(`SELECT
    count(CASE WHEN state IN ('launching','delegated','unconfirmed') THEN 1 END) +
      (SELECT count(*) FROM forge_review_slots WHERE project IN (SELECT value FROM json_each(?))) active,
    count(CASE WHEN state='queued' THEN 1 END) queued FROM forge_tasks
    WHERE project IN (SELECT value FROM json_each(?))`);
  const claim = db.query<Task & {project:string}, [number, string, string]>(`UPDATE forge_tasks
    SET state='launching', approvedAt=? WHERE id=(
      SELECT id FROM forge_tasks WHERE state='queued'
      AND project IN (SELECT value FROM json_each(?)) AND project IN (SELECT value FROM json_each(?))
      ORDER BY approvedAt, rowid LIMIT 1
    ) RETURNING *`);
  return {
    capacity: () => ({...capacity.get(enrolled, enrolled)!, limit}),
    claim: db.transaction((ready: string[]) => {
      const now = Date.now();
      db.run(`UPDATE forge_tasks SET state='unconfirmed' WHERE state='launching'
        AND project IN (SELECT value FROM json_each(?)) AND coalesce(approvedAt,createdAt) < ?`,
        [enrolled, now - 150_000]);
      if (capacity.get(enrolled, enrolled)!.active >= limit) return null;
      return claim.get(now, enrolled, JSON.stringify(ready));
    }).immediate,
  };
}

export function workerName(id: string) { return `forge-${id.slice(0, 13)}`; }

export function taskUnits(tasks: Task[], includeClosed = false): Unit[] {
  return tasks.flatMap(task => task.worktreeId && task.paneKey && (includeClosed || task.state !== 'closed') ? [{
    id: task.id, label: task.title, role: 'Builder', lifetime: 'task',
    worktreeId: task.worktreeId, paneKey: task.paneKey,
  }] : []);
}
