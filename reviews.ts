import { Database } from 'bun:sqlite';
import { taskQueue } from './tasks';

export type ReviewBinding = { worktreeId: string; paneKey: string; sessionId: string };
export type ReviewIdentity = {
  planVersion: number; brief: string; patch: string; patchId: string; worker: ReviewBinding;
};
export type ReviewOutcome = 'no_findings' | 'changes_requested';
export type ReviewState = 'launching' | 'unconfirmed' | 'reviewing' | 'reported' | 'stale' | 'failed';
export type ReviewAttempt = {
  project: string; taskId: string; id: string; planVersion: number; brief: string; patch: string; patchId: string;
  worker: ReviewBinding; reviewer: ReviewBinding | null; state: ReviewState;
  findings: string | null; outcome: ReviewOutcome | null; launchError: string | null;
  reviewerSeat: string | null; handoffMailId: number | null;
};
type Row = Omit<ReviewAttempt, 'worker' | 'reviewer'> & { worker: string; reviewer: string | null };
type Delivery = { id: string; reviewId: string; text: string; state: 'queued' | 'handing' | 'unconfirmed' | 'delivered' | 'routed'; receipt: string | null };

const bindingEquals = (a: ReviewBinding, b: ReviewBinding) =>
  a.worktreeId === b.worktreeId && a.paneKey === b.paneKey && a.sessionId === b.sessionId;
const validBinding = (b: ReviewBinding | null | undefined): b is ReviewBinding =>
  !!b && !!b.worktreeId && !!b.paneKey && !!b.sessionId;
const matches = (attempt: ReviewAttempt, identity: ReviewIdentity | null | undefined) =>
  !!identity && validBinding(identity.worker) && attempt.planVersion === identity.planVersion &&
  attempt.brief === identity.brief && attempt.patch === identity.patch && attempt.patchId === identity.patchId && bindingEquals(attempt.worker, identity.worker);
const decode = (row: Row): ReviewAttempt => ({ ...row, worker: JSON.parse(row.worker), reviewer: row.reviewer ? JSON.parse(row.reviewer) : null });

const reviewContext = 'This is a patch-only review. The approved brief is the only issue context available; the baseline commit ID identifies the baseline but its files are not accessible. The patch contains committed, staged and unstaged diffs plus untracked files; these are successive layers, not interchangeable snapshots. No worker conversation or report is supplied. If the supplied material is insufficient, state that limitation in your findings rather than assuming missing context.';

/** Persistence only: callers must obtain fresh, unambiguous identity from their evidence source. */
export function reviewStore(db: Database, project: string) {
  db.run(`CREATE TABLE IF NOT EXISTS forge_review_attempts (
    project TEXT NOT NULL, taskId TEXT NOT NULL, id TEXT NOT NULL,
    planVersion INTEGER NOT NULL, brief TEXT NOT NULL, patch TEXT NOT NULL, patchId TEXT NOT NULL, worker TEXT NOT NULL,
    reviewer TEXT, state TEXT NOT NULL, findings TEXT, outcome TEXT, launchError TEXT,
    reviewerSeat TEXT, handoffMailId INTEGER,
    PRIMARY KEY (project, taskId, id)
  )`);
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS forge_review_one_active ON forge_review_attempts(project, taskId)
    WHERE state IN ('launching', 'unconfirmed', 'reviewing')`);
  db.run('CREATE UNIQUE INDEX IF NOT EXISTS forge_review_reviewer_seat ON forge_review_attempts(reviewerSeat) WHERE reviewerSeat IS NOT NULL');
  db.run(`CREATE TABLE IF NOT EXISTS forge_review_deliveries (
    project TEXT NOT NULL, taskId TEXT NOT NULL, reviewId TEXT NOT NULL, id TEXT NOT NULL,
    text TEXT NOT NULL, state TEXT NOT NULL, receipt TEXT,
    PRIMARY KEY (project, taskId, reviewId), UNIQUE (project, id)
  )`);
  const get = (taskId: string, id: string): ReviewAttempt | null => {
    const row = db.query<Row, [string, string, string]>('SELECT * FROM forge_review_attempts WHERE project=? AND taskId=? AND id=?').get(project, taskId, id);
    return row ? decode(row) : null;
  };
  const delivery = (taskId: string, reviewId: string): Delivery | null =>
    db.query<Delivery, [string, string, string]>('SELECT id, reviewId, text, state, receipt FROM forge_review_deliveries WHERE project=? AND taskId=? AND reviewId=?').get(project, taskId, reviewId);
  const run = <T>(fn: () => T) => db.transaction(fn).immediate();
  const update = (taskId: string, id: string, sql: string, params: (string | number | null)[]) =>
    db.run(`UPDATE forge_review_attempts SET ${sql} WHERE project=? AND taskId=? AND id=?`, [...params, project, taskId, id]);

  return {
    get,
    current: (taskId: string, id: string, identity: ReviewIdentity | null) => {
      const attempt = get(taskId, id);
      return !!attempt && matches(attempt, identity);
    },
    list(taskId: string): ReviewAttempt[] {
      return db.query<Row, [string, string]>('SELECT * FROM forge_review_attempts WHERE project=? AND taskId=? ORDER BY rowid DESC').all(project, taskId).map(decode);
    },
    delivery,
    /** Call once during server recovery, before starting new launches. */
    recoverLaunching(): number {
      return db.run("UPDATE forge_review_attempts SET state='unconfirmed', launchError='Launch interrupted by restart' WHERE project=? AND state='launching'", [project]).changes;
    },
    /** Idempotent only for the same attempt and snapshot; never starts a second active launch. */
    begin(taskId: string, id: string, snapshot: ReviewIdentity, current: ReviewIdentity | null): boolean {
      if (!taskId || !id || !Number.isInteger(snapshot.planVersion) || snapshot.planVersion < 1 || !snapshot.brief || !snapshot.patch || !snapshot.patchId || !validBinding(snapshot.worker)) return false;
      return run(() => {
        const existing = get(taskId, id);
        if (existing) return matches(existing, snapshot) && matches(existing, current);
        const probe = { ...snapshot } as ReviewAttempt;
        if (!matches(probe, current)) return false;
        const previous = db.query<Row, [string, string]>(
          "SELECT * FROM forge_review_attempts WHERE project=? AND taskId=? AND state='reported'").all(project, taskId).map(decode);
        if (previous.some(attempt => matches(attempt, snapshot))) return false;
        const active = db.query('SELECT 1 FROM forge_review_attempts WHERE project=? AND taskId=? AND state IN (\'launching\',\'unconfirmed\',\'reviewing\')').get(project, taskId);
        if (active) return false;
        db.run(`INSERT INTO forge_review_attempts(project,taskId,id,planVersion,brief,patch,patchId,worker,state)
          VALUES (?,?,?,?,?,?,?,?,'launching')`, [project, taskId, id, snapshot.planVersion, snapshot.brief, snapshot.patch, snapshot.patchId, JSON.stringify(snapshot.worker)]);
        return true;
      });
    },
    /** This is the entire reviewer-visible handoff, not an attempt or worker record. */
    payload(taskId: string, id: string, current: ReviewIdentity | null): { reviewAttemptId: string; planVersion: number; brief: string; patch: string; context: string } | null {
      const a = get(taskId, id);
      if (!a || !matches(a, current) || !['launching', 'unconfirmed', 'reviewing'].includes(a.state)) return null;
      return { reviewAttemptId: a.id, planVersion: a.planVersion, brief: a.brief, patch: a.patch, context: reviewContext };
    },
    assign(taskId: string, id: string, reviewer: ReviewBinding, seat: string, current: ReviewIdentity | null): boolean {
      if (!validBinding(reviewer) || !seat || reviewer.sessionId !== seat) return false;
      return run(() => {
        const a = get(taskId, id);
        if (!a || !matches(a, current)) return false;
        if (a.state === 'reviewing') return !!a.reviewer && bindingEquals(a.reviewer, reviewer) && a.reviewerSeat === seat;
        if (a.state !== 'launching' && a.state !== 'unconfirmed') return false;
        if (db.query('SELECT 1 FROM forge_review_attempts WHERE reviewerSeat=?').get(seat)) return false;
        const payload = JSON.stringify({ reviewAttemptId: a.id, planVersion: a.planVersion, brief: a.brief, patch: a.patch, context: reviewContext });
        const mail = db.query<{ id: number }, [string, string]>("INSERT INTO forge_mail(seat,text) VALUES (?,?) RETURNING id").get(seat, payload)!;
        update(taskId, id, "reviewer=?, reviewerSeat=?, handoffMailId=?, state='reviewing', launchError=NULL", [JSON.stringify(reviewer), seat, mail.id]);
        return true;
      });
    },
    launchFailed(taskId: string, id: string, error: string, uncertain: boolean, current: ReviewIdentity | null): boolean {
      if (!error) return false;
      return run(() => {
        const a = get(taskId, id);
        if (!a || !matches(a, current)) return false;
        const state = uncertain ? 'unconfirmed' : 'failed';
        if (a.state === state) return a.launchError === error;
        if (a.state !== 'launching') return false;
        update(taskId, id, 'state=?, launchError=?', [state, error]);
        return true;
      });
    },
    /** Explicitly retire an attempt only when a known identity differs; unknown evidence is not proof of staleness. */
    stale(taskId: string, id: string, current: ReviewIdentity | null): boolean {
      if (!current || !validBinding(current.worker) || !Number.isInteger(current.planVersion) || current.planVersion < 1 || !current.brief || !current.patch || !current.patchId) return false;
      return run(() => {
        const a = get(taskId, id);
        if (!a || matches(a, current)) return false;
        if (a.state === 'stale') return true;
        if (!['launching', 'unconfirmed', 'reviewing', 'reported'].includes(a.state)) return false;
        update(taskId, id, "state='stale'", []);
        if (a.handoffMailId) db.run("UPDATE forge_mail SET state='canceled' WHERE id=? AND state='queued'", [a.handoffMailId]);
        return true;
      });
    },
    report(taskId: string, id: string, reviewer: ReviewBinding, findings: string, outcome: ReviewOutcome, current: ReviewIdentity | null): boolean {
      if (!validBinding(reviewer) || !findings || !['no_findings', 'changes_requested'].includes(outcome)) return false;
      return run(() => {
        const a = get(taskId, id);
        if (!a || !current || !a.reviewer || !bindingEquals(a.reviewer, reviewer)) return false;
        if (a.state === 'stale') {
          if (a.findings !== null) return a.findings === findings && a.outcome === outcome;
          if (!a.handoffMailId || !db.query("SELECT 1 FROM forge_mail WHERE id=? AND seat=? AND state='handed'").get(a.handoffMailId, a.reviewerSeat)) return false;
          update(taskId, id, 'findings=?, outcome=?', [findings, outcome]);
          return true;
        }
        if (!matches(a, current)) return false;
        if (a.state === 'reported') return a.findings === findings && a.outcome === outcome;
        if (a.state !== 'reviewing' || !a.handoffMailId || !db.query("SELECT 1 FROM forge_mail WHERE id=? AND seat=? AND state='handed'").get(a.handoffMailId, a.reviewerSeat)) return false;
        update(taskId, id, "state='reported', findings=?, outcome=?", [findings, outcome]);
        return true;
      });
    },
    /** Atomically route changes into the existing task queue and record the idempotency key. */
    routeFeedback(taskId: string, id: string, deliveryId: string, text: string, current: ReviewIdentity | null): boolean {
      if (!deliveryId || !text) return false;
      const tasks = taskQueue(db, project);
      return run(() => {
        const a = get(taskId, id);
        if (!a || a.state !== 'reported' || a.outcome !== 'changes_requested' || !matches(a, current)) return false;
        const d = delivery(taskId, id);
        if (d) return d.id === deliveryId && d.text === text && d.state === 'routed';
        if (db.query('SELECT 1 FROM forge_review_deliveries WHERE project=? AND id=?').get(project, deliveryId)) return false;
        const task = tasks.get(taskId);
        if (!task || task.worktreeId !== a.worker.worktreeId || task.paneKey !== a.worker.paneKey || !task.seat || !tasks.feedback(taskId, text)) return false;
        db.run("INSERT INTO forge_review_deliveries(project,taskId,reviewId,id,text,state) VALUES (?,?,?,?,?,'routed')", [project, taskId, id, deliveryId, text]);
        return true;
      });
    },
    /** The delivery ID is a durable idempotency key; the original worker is retained on the attempt. */
    queueFeedback(taskId: string, id: string, deliveryId: string, text: string, current: ReviewIdentity | null): boolean {
      if (!deliveryId || !text) return false;
      return run(() => {
        const a = get(taskId, id);
        if (!a || a.state !== 'reported' || a.outcome !== 'changes_requested' || !matches(a, current)) return false;
        const d = delivery(taskId, id);
        if (d) return d.id === deliveryId && d.text === text;
        if (db.query('SELECT 1 FROM forge_review_deliveries WHERE project=? AND id=?').get(project, deliveryId)) return false;
        db.run("INSERT INTO forge_review_deliveries(project,taskId,reviewId,id,text,state) VALUES (?,?,?,?,?,'queued')", [project, taskId, id, deliveryId, text]);
        return true;
      });
    },
    claimFeedback(taskId: string, id: string, current: ReviewIdentity | null): { id: string; text: string; worker: ReviewBinding } | null {
      return run(() => {
        const a = get(taskId, id); const d = delivery(taskId, id);
        if (!a || a.state !== 'reported' || !matches(a, current) || !d || d.state !== 'queued') return null;
        db.run("UPDATE forge_review_deliveries SET state='handing' WHERE project=? AND taskId=? AND reviewId=?", [project, taskId, id]);
        return { id: d.id, text: d.text, worker: a.worker };
      });
    },
    finishFeedback(taskId: string, id: string, deliveryId: string, receipt: string | null, current: ReviewIdentity | null): boolean {
      return run(() => {
        const a = get(taskId, id); const d = delivery(taskId, id);
        if (!a || a.state !== 'reported' || !matches(a, current) || !d || d.id !== deliveryId || receipt === '') return false;
        const state = receipt === null ? 'unconfirmed' : 'delivered';
        if (d.state === state) return d.receipt === receipt;
        if (d.state !== 'handing' && !(d.state === 'unconfirmed' && receipt !== null)) return false;
        db.run('UPDATE forge_review_deliveries SET state=?, receipt=? WHERE project=? AND taskId=? AND reviewId=?', [state, receipt, project, taskId, id]);
        return true;
      });
    },
  };
}
