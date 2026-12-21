import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reviewStore } from './reviews';
import { floorQueue, taskQueue } from './tasks';

const worker = { worktreeId: 'repo::worker', paneKey: 'worker-pane', sessionId: 'worker-session' };
const reviewer = { worktreeId: 'repo::reviewer', paneKey: 'review-pane', sessionId: 'review-seat' };
const identity = { planVersion: 2, brief: 'Approved brief', patch: 'diff --git a/a b/a\n+change', patchId: 'head-and-content-1', worker };
const revised = { ...identity, patch: 'diff --git a/a b/a\n+revised' };

function handed(db: Database, id: number) {
  db.run("UPDATE forge_mail SET state='handed' WHERE id=?", [id]);
}

test('assignment hands only the pinned snapshot to the assigned reviewer and gates reports', () => {
  const db = new Database(':memory:');
  try {
    taskQueue(db, 'repo');
    const store = reviewStore(db, 'repo');
    expect(store.begin('task', 'review-1', identity, null)).toBe(false);
    expect(store.begin('task', 'review-1', identity, identity)).toBe(true);
    expect(store.begin('task', 'review-1', identity, identity)).toBe(true);
    expect(store.begin('task', 'review-2', identity, identity)).toBe(false);
    expect(store.assign('task', 'review-1', reviewer, 'review-seat', revised)).toBe(false);
    expect(store.assign('task', 'review-1', reviewer, 'review-seat', identity)).toBe(true);
    expect(store.assign('task', 'review-1', reviewer, 'review-seat', identity)).toBe(true);
    expect(store.assign('task', 'review-1', { ...reviewer, sessionId: 'other' }, 'review-seat', identity)).toBe(false);
    const a = store.get('task', 'review-1')!;
    const mail = db.query<{ id: number; seat: string; text: string }, []>('SELECT id,seat,text FROM forge_mail').get()!;
    expect(a.handoffMailId).toBe(mail.id);
    expect(mail.seat).toBe('review-seat');
    expect(JSON.parse(mail.text)).toEqual({ reviewAttemptId: 'review-1', planVersion: 2, brief: identity.brief, patch: identity.patch,
      context: expect.stringContaining('patch-only review') });
    expect(mail.text).not.toContain(worker.sessionId);
    expect(store.report('task', 'review-1', reviewer, 'Fix the edge case', 'changes_requested', identity)).toBe(false);
    handed(db, mail.id);
    expect(store.report('task', 'review-1', { ...reviewer, sessionId: 'other' }, 'Fix the edge case', 'changes_requested', identity)).toBe(false);
    expect(store.report('task', 'review-1', reviewer, 'Fix the edge case', 'changes_requested', revised)).toBe(false);
    expect(store.report('task', 'review-1', reviewer, 'Fix the edge case', 'changes_requested', { ...identity, patchId: 'different-head' })).toBe(false);
    expect(store.report('task', 'review-1', reviewer, 'Fix the edge case', 'changes_requested', identity)).toBe(true);
    expect(store.report('task', 'review-1', reviewer, 'Fix the edge case', 'changes_requested', identity)).toBe(true);
    expect(store.begin('task', 'review-duplicate', identity, identity)).toBe(false);
    expect(store.stale('task', 'review-1', revised)).toBe(true);
    expect(store.get('task', 'review-1')).toMatchObject({state:'stale', findings:'Fix the edge case'});
    expect(store.begin('task', 'review-2', revised, revised)).toBe(true);
    const secondReviewer = {...reviewer, sessionId:'review-seat-2'};
    expect(store.assign('task', 'review-2', secondReviewer, 'review-seat-2', revised)).toBe(true);
    const second = store.get('task', 'review-2')!;
    handed(db, second.handoffMailId!);
    expect(store.stale('task', 'review-2', identity)).toBe(true);
    expect(store.report('task', 'review-2', secondReviewer, 'Late finding', 'changes_requested', identity)).toBe(true);
    expect(store.get('task', 'review-2')).toMatchObject({state:'stale', findings:'Late finding'});
    expect(store.report('task', 'review-1', reviewer, 'Different finding', 'changes_requested', identity)).toBe(false);
    expect(reviewStore(db, 'other').get('task', 'review-1')).toBeNull();
  } finally { db.close(); }
});

test('feedback is bound to the original worker, claimed once, and survives restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'forge-review-'));
  const path = join(dir, 'forge.sqlite');
  let db = new Database(path);
  try {
    taskQueue(db, 'repo');
    let store = reviewStore(db, 'repo');
    expect(store.begin('task', 'review-1', identity, identity)).toBe(true);
    expect(store.assign('task', 'review-1', reviewer, 'review-seat', identity)).toBe(true);
    handed(db, store.get('task', 'review-1')!.handoffMailId!);
    expect(store.report('task', 'review-1', reviewer, 'Fix tests', 'changes_requested', identity)).toBe(true);
    expect(store.queueFeedback('task', 'review-1', 'delivery-1', 'Fix tests', identity)).toBe(true);
    expect(store.queueFeedback('task', 'review-1', 'delivery-1', 'Fix tests', identity)).toBe(true);
    expect(store.queueFeedback('task', 'review-1', 'delivery-2', 'Fix tests', identity)).toBe(false);
    expect(store.claimFeedback('task', 'review-1', revised)).toBeNull();
    expect(store.claimFeedback('task', 'review-1', identity)).toEqual({ id: 'delivery-1', text: 'Fix tests', worker });
    db.close();
    db = new Database(path);
    store = reviewStore(db, 'repo');
    expect(store.claimFeedback('task', 'review-1', identity)).toBeNull();
    expect(store.finishFeedback('task', 'review-1', 'delivery-1', null, identity)).toBe(true);
    expect(store.claimFeedback('task', 'review-1', identity)).toBeNull();
    expect(store.finishFeedback('task', 'review-1', 'delivery-1', 'receipt', revised)).toBe(false);
    expect(store.finishFeedback('task', 'review-1', 'delivery-1', 'receipt', identity)).toBe(true);
    expect(store.delivery('task', 'review-1')).toMatchObject({ state: 'delivered', receipt: 'receipt' });
    expect(store.stale('task', 'review-1', null)).toBe(false);
    expect(store.stale('task', 'review-1', revised)).toBe(true);
    expect(store.begin('task', 'review-2', revised, revised)).toBe(true);
    expect(store.get('task', 'review-1')).toMatchObject({ state: 'stale', findings: 'Fix tests', outcome: 'changes_requested', worker, reviewer });
    expect(store.list('task').map(a => a.id)).toEqual(['review-2', 'review-1']);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('interrupted launches remain uncertain and assignment failure rolls back', () => {
  const db = new Database(':memory:');
  try {
    const store = reviewStore(db, 'repo');
    expect(store.begin('task', 'review-1', identity, identity)).toBe(true);
    expect(() => store.assign('task', 'review-1', reviewer, 'review-seat', identity)).toThrow();
    expect(store.get('task', 'review-1')).toMatchObject({ state: 'launching', reviewer: null, handoffMailId: null });
    expect(reviewStore(db, 'repo').recoverLaunching()).toBe(1);
    expect(store.get('task', 'review-1')?.state).toBe('unconfirmed');
    expect(store.begin('task', 'review-2', identity, identity)).toBe(false);
    taskQueue(db, 'repo');
    expect(store.assign('task', 'review-1', reviewer, 'review-seat', identity)).toBe(true);
    expect(store.stale('task', 'review-1', revised)).toBe(true);
    expect(db.query<{state: string}, []>("SELECT state FROM forge_mail").get()?.state).toBe('canceled');
    expect(store.begin('task', 'review-2', revised, revised)).toBe(true);
    expect(store.launchFailed('task', 'review-2', 'No process started', false, revised)).toBe(true);
    expect(store.begin('task', 'review-3', revised, revised)).toBe(true);
  } finally { db.close(); }
});

test('feedback routing updates the original task and records its idempotency key atomically', () => {
  const db = new Database(':memory:');
  try {
    const tasks = taskQueue(db, 'repo');
    const id = tasks.save('Task', 'Approved brief', 'planner');
    expect(tasks.approve(id, 1)).toBe(true);
    expect(floorQueue(db, ['repo'], 1).claim(['repo'])?.id).toBe(id);
    tasks.finish(id, worker);
    db.run("UPDATE forge_mail SET state='handed' WHERE seat=?", [id]);
    expect(tasks.report(id, 'Worker report')).toBe(true);
    const store = reviewStore(db, 'repo');
    expect(store.begin(id, 'review', identity, identity)).toBe(true);
    expect(store.assign(id, 'review', reviewer, 'review-seat', identity)).toBe(true);
    handed(db, store.get(id, 'review')!.handoffMailId!);
    expect(store.report(id, 'review', reviewer, 'Please fix', 'changes_requested', identity)).toBe(true);
    expect(store.routeFeedback(id, 'review', 'delivery', 'Please fix', revised)).toBe(false);
    expect(store.routeFeedback(id, 'review', 'delivery', 'Please fix', identity)).toBe(true);
    expect(store.routeFeedback(id, 'review', 'delivery', 'Please fix', identity)).toBe(true);
    expect(store.routeFeedback(id, 'review', 'other', 'Please fix', identity)).toBe(false);
    expect(tasks.get(id)).toMatchObject({ state: 'queued', feedback: 'Please fix', seat: id, worktreeId: worker.worktreeId });
    expect(store.delivery(id, 'review')).toMatchObject({ id: 'delivery', state: 'routed' });
  } finally { db.close(); }
});
