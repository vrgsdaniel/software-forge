import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { taskQueue, taskUnits } from './tasks';

const databases: Database[] = [];
function database() { const db = new Database(':memory:'); databases.push(db); return db; }
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const worker = {worktreeId:'repo::/example/pilot',paneKey:'tab:leaf'};

test('no dispatch before approval; a requested revision invalidates stale approval and limits the reviser', () => {
  const db = database(); const queue = taskQueue(db, 'repo');
  const id = queue.save('Original title', 'Original plan', 'planner');
  expect(queue.claim(1)).toBeNull();
  expect(queue.requestRevision(id, 1, 'Cover leap day', 'other')).toBe(false);
  expect(queue.requestRevision(id, 1, 'Cover leap day', 'planner')).toBe(true);
  expect(queue.approve(id, 1)).toBe(false);
  expect(db.query<{seat:string}, []>('SELECT seat FROM forge_mail').get()?.seat).toBe('planner');
  expect(queue.revise(id, 1, 'Updated title', 'Updated plan', 'other')).toBe(false);
  expect(queue.revise(id, 1, 'Updated title', 'Updated plan', 'planner')).toBe(true);
  expect(queue.approve(id, 1)).toBe(false);
  expect(taskQueue(db, 'other').approve(id, 2)).toBe(false);
  expect(queue.approve(id, 2)).toBe(true);
  expect(queue.approve(id, 2)).toBe(false);
  expect(queue.claim(1)).toMatchObject({id, revision:2, brief:'Updated plan'});
  expect(queue.history().map(event => event.label)).toEqual([
    'Plan v2 approved', 'Plan v2', 'Changes requested on v1', 'Plan v1',
  ]);
});

test('capacity queues new tasks and follow-ups reuse the session and worktree without losing prior reports', () => {
  const db = database(); const queue = taskQueue(db, 'repo');
  const first = queue.save('First task', 'First brief', 'planner');
  const second = queue.save('Second task', 'Second brief', 'planner');
  expect(queue.approve(first, 1)).toBe(true);
  expect(queue.claim(1)?.id).toBe(first);
  queue.finish(first, worker);
  expect(queue.approve(second, 1)).toBe(true);
  expect(taskQueue(db, 'repo').claim(1)).toBeNull();
  expect(queue.capacity()).toEqual({active:1, queued:1});
  expect(queue.report(first, 'Too early')).toBe(false);
  db.run("UPDATE forge_mail SET state='handed' WHERE seat=?", [first]);
  expect(queue.report(first, 'Original test results')).toBe(true);
  expect(queue.claim(1)).toMatchObject({id:second, seat:null, worktreeId:null});
  queue.fail(second, 'No terminal receipt');
  expect(queue.feedback(first, 'Add a regression test')).toBe(true);
  expect(queue.claim(1)).toBeNull();
  expect(queue.close(second)).toBe(true);
  expect(queue.claim(1)).toMatchObject({id:first, seat:first, ...worker});
  queue.finish(first, {...worker, paneKey:'resumed:leaf'});
  expect(queue.get(first)).toMatchObject({seat:first, worktreeId:worker.worktreeId, paneKey:'resumed:leaf'});
  expect(db.query<{text:string}, [string]>('SELECT text FROM forge_mail WHERE seat=? ORDER BY id DESC LIMIT 1').get(first)?.text)
    .toContain('Add a regression test');
  db.run("UPDATE forge_mail SET state='handed' WHERE seat=?", [first]);
  expect(queue.report(first, 'New test results')).toBe(true);
  expect(queue.close(first)).toBe(true);
  expect(taskUnits(queue.list())).toEqual([]);
  expect(taskUnits(queue.list(), true)).toEqual([expect.objectContaining({id:first, worktreeId:worker.worktreeId})]);
  expect(queue.history().filter(event => event.label === 'Worker handoff').map(event => event.text)).toEqual(['New test results','Original test results']);
});

test('a stranded launch is not retried and stays inspectable', () => {
  const db = database(); const queue = taskQueue(db, 'repo');
  const id = queue.save('Example', 'Brief', '');
  queue.approve(id, 1); queue.claim(1);
  db.run('UPDATE forge_tasks SET approvedAt=0 WHERE id=?', [id]);
  expect(queue.claim(1)).toBeNull();
  expect(queue.get(id)?.state).toBe('unconfirmed');
  expect(queue.approve(id, 1)).toBe(false);
  expect(queue.close(id)).toBe(true);
});

test('previous handoffs migrate without assigning a new session or losing the old report', () => {
  const db = database();
  db.run('CREATE TABLE forge_tasks (id,project,title,brief,state,worktreeId,paneKey,outcome,createdAt)');
  db.run('INSERT INTO forge_tasks VALUES (?,?,?,?,?,?,?,?,?)', ['legacy','repo','Example','Brief','reported',worker.worktreeId,worker.paneKey,'Prior result',1]);
  const queue = taskQueue(db, 'repo');
  expect(queue.get('legacy')).toMatchObject({ state:'reported', outcome:'Prior result', seat:null, ...worker });
  expect(queue.feedback('legacy', 'Try again')).toBe(false);
});
