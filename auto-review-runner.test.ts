import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { autoReviewStore } from './auto-review';
import { advanceAutomaticReview } from './auto-review-runner';
import { floorQueue, taskQueue } from './tasks';
import { reviewStore, type ReviewIdentity } from './reviews';

test('one opted-in review routes findings once to the original worker and does not repeat after iteration', async () => {
  const db = new Database(':memory:');
  try {
    const tasks = taskQueue(db, 'repo');
    const reviews = reviewStore(db, 'repo');
    const automatic = autoReviewStore(db, 'repo');
    const floor = floorQueue(db, ['repo'], 1);
    const id = tasks.save('Task', 'Approved plan', '');
    tasks.approve(id, 1);
    floor.claim(['repo']);
    tasks.finish(id, {worktreeId:'repo::worker', paneKey:'worker:leaf'});
    automatic.setEnabled(id, true);
    let launches = 0;
    const identity: ReviewIdentity = {planVersion:1, brief:'Approved plan', patch:'pinned patch', patchId:'revision',
      worker:{worktreeId:'repo::worker', paneKey:'worker:leaf', sessionId:id}};
    const deps = {
      store:automatic, task:(taskId:string) => tasks.get(taskId),
      review:(taskId:string, attempt:string) => reviews.get(taskId, attempt),
      capacity:() => floor.capacity().active < 1,
      async verify() {},
      async launch(taskId:string, attempt:string) {
        launches++;
        expect(reviews.begin(taskId, attempt, identity, identity)).toBe(true);
        expect(reviews.assign(taskId, attempt, {worktreeId:'repo::reviewer', paneKey:'review:leaf', sessionId:attempt}, attempt, identity)).toBe(true);
      },
      async feedback(taskId:string, attempt:string) {
        db.transaction(() => {
          expect(reviews.routeFeedback(taskId, attempt, attempt, 'Fix the boundary', identity)).toBe(true);
          expect(automatic.transition(taskId, attempt, 'feedback', 'finished')).toBe(true);
        }).immediate();
      },
    };
    await advanceAutomaticReview(id, deps);
    expect(launches).toBe(0);
    db.run("UPDATE forge_mail SET state='handed' WHERE seat=?", [id]);
    expect(tasks.report(id, 'Worker completed')).toBe(true);
    await advanceAutomaticReview(id, deps);
    const attempt = automatic.get(id)!.attemptId!;
    expect(launches).toBe(1);
    expect(automatic.get(id)?.phase).toBe('waiting');
    await advanceAutomaticReview(id, {...deps, store:autoReviewStore(db, 'repo')});
    expect(launches).toBe(1);
    const review = reviews.get(id, attempt)!;
    db.run("UPDATE forge_mail SET state='handed' WHERE id=?", [review.handoffMailId!]);
    expect(reviews.report(id, attempt, review.reviewer!, 'Fix the boundary', 'changes_requested', identity)).toBe(true);
    await advanceAutomaticReview(id, deps);
    expect(automatic.get(id)?.phase).toBe('finished');
    expect(tasks.get(id)).toMatchObject({state:'queued', seat:id, feedback:'Fix the boundary'});
    expect(floor.claim(['repo'])).toMatchObject({id, seat:id, worktreeId:'repo::worker'});
    tasks.finish(id, {worktreeId:'repo::worker', paneKey:'worker:leaf'});
    db.run("UPDATE forge_mail SET state='handed' WHERE seat=?", [id]);
    expect(tasks.report(id, 'Iteration complete')).toBe(true);
    await advanceAutomaticReview(id, deps);
    expect(launches).toBe(1);
    expect(reviews.list(id)).toHaveLength(1);
    expect(tasks.history().filter(event => event.label === 'Implementation changes requested')).toHaveLength(1);
  } finally { db.close(); }
});

test('unconfirmed launches, changed evidence and opt-out never deliver feedback or duplicate sessions', async () => {
  const db = new Database(':memory:');
  try {
    const store = autoReviewStore(db, 'repo');
    store.setEnabled('task', true);
    let launches = 0;
    let available = false;
    let review: {state:'unconfirmed'; outcome:null; launchError:string} | null = null;
    const deps = {store, task:() => ({state:'reported'}), review:() => review, capacity:() => available,
      async launch() { launches++; review = {state:'unconfirmed', outcome:null, launchError:'Launch uncertain'}; },
      async verify() {},
      async feedback() { throw new Error('must not send'); }};
    await advanceAutomaticReview('task', deps);
    expect(launches).toBe(0);
    available = true;
    await advanceAutomaticReview('task', deps);
    expect(store.get('task')).toMatchObject({phase:'blocked', reason:'Launch uncertain'});
    store.setEnabled('task', false);
    store.setEnabled('task', true);
    await advanceAutomaticReview('task', deps);
    expect(launches).toBe(1);
  } finally { db.close(); }
});

test('changed evidence blocks automatic feedback and disabling pauses the round', async () => {
  const db = new Database(':memory:');
  try {
    const store = autoReviewStore(db, 'repo');
    store.setEnabled('task', true);
    const attempt = store.begin('task')!.attemptId!;
    store.transition('task', attempt, 'pending', 'launching');
    store.transition('task', attempt, 'launching', 'waiting');
    let deliveries = 0;
    const deps = {store, task:() => ({state:'reported'}),
      review:() => ({state:'reported' as const, outcome:'changes_requested' as const, launchError:null}),
      capacity:() => true, async launch() { throw new Error('must not launch'); },
      async verify() {},
      async feedback() { deliveries++; throw new Error('Change identity no longer matches.'); }};
    store.setEnabled('task', false);
    await advanceAutomaticReview('task', deps);
    expect(deliveries).toBe(0);
    store.setEnabled('task', true);
    await advanceAutomaticReview('task', deps);
    expect(deliveries).toBe(1);
    expect(store.get('task')).toMatchObject({phase:'blocked', reason:'Change identity no longer matches.'});
    await advanceAutomaticReview('task', deps);
    expect(deliveries).toBe(1);
  } finally { db.close(); }
});

test('a no-findings result is completed only after current evidence is confirmed', async () => {
  const db = new Database(':memory:');
  try {
    const store = autoReviewStore(db, 'repo');
    for (const id of ['valid', 'unknown']) {
      store.setEnabled(id, true);
      const attempt = store.begin(id)!.attemptId!;
      store.transition(id, attempt, 'pending', 'launching');
      store.transition(id, attempt, 'launching', 'waiting');
    }
    const deps = {store, task:() => ({state:'reported'}),
      review:() => ({state:'reported' as const, outcome:'no_findings' as const, launchError:null}),
      capacity:() => true, async launch() { throw new Error('must not launch'); },
      async verify(id:string) { if (id === 'unknown') throw new Error('Evidence unavailable.'); },
      async feedback() { throw new Error('must not send'); }};
    await advanceAutomaticReview('valid', deps);
    await advanceAutomaticReview('unknown', deps);
    expect(store.get('valid')?.phase).toBe('finished');
    expect(store.get('unknown')).toMatchObject({phase:'blocked', reason:'Evidence unavailable.'});
  } finally { db.close(); }
});
