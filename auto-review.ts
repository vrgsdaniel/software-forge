import { Database } from 'bun:sqlite';

export type AutoReviewPhase = 'pending' | 'launching' | 'waiting' | 'feedback' | 'finished' | 'blocked';
export type AutoReviewState = {
  project: string; taskId: string; enabled: boolean; attemptId: string | null;
  phase: AutoReviewPhase; reason: string | null;
};
type Row = Omit<AutoReviewState, 'enabled'> & { enabled: number };

const edges: Record<AutoReviewPhase, readonly AutoReviewPhase[]> = {
  pending: ['launching', 'blocked'],
  launching: ['waiting', 'blocked'],
  waiting: ['feedback', 'finished', 'blocked'],
  feedback: ['finished', 'blocked'],
  finished: [],
  blocked: [],
};

/** Durable, project-scoped control for one automatic review round per task. */
export function autoReviewStore(db: Database, project: string) {
  db.run(`CREATE TABLE IF NOT EXISTS forge_auto_reviews (
    project TEXT NOT NULL, taskId TEXT NOT NULL, enabled INTEGER NOT NULL,
    attemptId TEXT, phase TEXT NOT NULL, reason TEXT,
    PRIMARY KEY (project, taskId)
  )`);
  const decode = (row: Row): AutoReviewState => ({ ...row, enabled: !!row.enabled });
  const get = (taskId: string): AutoReviewState | null => {
    const row = db.query<Row, [string, string]>('SELECT * FROM forge_auto_reviews WHERE project=? AND taskId=?').get(project, taskId);
    return row ? decode(row) : null;
  };
  const run = <T>(fn: () => T) => db.transaction(fn).immediate();
  return {
    get,
    list(): AutoReviewState[] {
      return db.query<Row, [string]>('SELECT * FROM forge_auto_reviews WHERE project=? ORDER BY taskId').all(project).map(decode);
    },
    setEnabled(taskId: string, enabled: boolean): AutoReviewState {
      return run(() => {
        db.run(`INSERT INTO forge_auto_reviews(project,taskId,enabled,phase) VALUES (?,?,?,'pending')
          ON CONFLICT(project,taskId) DO UPDATE SET enabled=excluded.enabled`, [project, taskId, enabled ? 1 : 0]);
        return get(taskId)!;
      });
    },
    /** Persist the attempt before any review launch; reenabling never creates another round. */
    begin(taskId: string): AutoReviewState | null {
      return run(() => {
        const state = get(taskId);
        if (!state?.enabled) return null;
        if (!state.attemptId) {
          db.run('UPDATE forge_auto_reviews SET attemptId=? WHERE project=? AND taskId=?', [crypto.randomUUID(), project, taskId]);
          return get(taskId)!;
        }
        return state;
      });
    },
    /** Replays are idempotent; callers must not treat a replay as an exclusive launch claim. */
    transition(taskId: string, attemptId: string, from: AutoReviewPhase, to: AutoReviewPhase, reason: string | null = null): boolean {
      if (!edges[from]?.includes(to) || (to === 'blocked' ? !reason : reason !== null)) return false;
      return run(() => {
        const state = get(taskId);
        if (!state?.enabled || !attemptId || state.attemptId !== attemptId) return false;
        if (state.phase === to) return state.reason === reason;
        if (state.phase !== from) return false;
        db.run('UPDATE forge_auto_reviews SET phase=?, reason=? WHERE project=? AND taskId=?', [to, reason, project, taskId]);
        return true;
      });
    },
  };
}
