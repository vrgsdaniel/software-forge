import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { floorQueue, taskQueue, taskUnits } from './tasks';

const databases: Database[] = [];
function database() { const db = new Database(':memory:'); databases.push(db); return db; }
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const worker = {worktreeId:'repo::/example/pilot',paneKey:'tab:leaf'};
const ready = ['repo'];

test('no dispatch before approval; a requested revision invalidates stale approval and limits the reviser', () => {
  const db = database(); const queue = taskQueue(db, 'repo');
  const floor = floorQueue(db, ready, 1);
  const id = queue.save('Original title', 'Original plan', 'planner');
  expect(floor.claim(ready)).toBeNull();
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
  expect(floor.claim(ready)).toMatchObject({id, revision:2, brief:'Updated plan'});
  expect(queue.history().map(event => event.label)).toEqual([
    'Plan v2 approved', 'Plan v2', 'Changes requested on v1', 'Plan v1',
  ]);
});

test('capacity queues new tasks and follow-ups reuse the session and worktree without losing prior reports', () => {
  const db = database(); const queue = taskQueue(db, 'repo');
  const floor = floorQueue(db, ready, 1);
  const first = queue.save('First task', 'First brief', 'planner');
  const second = queue.save('Second task', 'Second brief', 'planner');
  expect(queue.approve(first, 1)).toBe(true);
  expect(floor.claim(ready)?.id).toBe(first);
  queue.finish(first, worker);
  expect(db.query<{text:string}, [string]>('SELECT text FROM forge_mail WHERE seat=?').get(first)?.text)
    .toContain(`forge_worker_report with taskId ${first}`);
  const instructions = db.query<{text:string}, [string]>('SELECT text FROM forge_mail WHERE seat=?').get(first)?.text;
  expect(instructions).toContain('configured native omp subagents');
  expect(instructions).toContain('Keep concurrent delegates read-only and serialize writes');
  expect(instructions).toContain('Wait for all delegated work to settle');
  expect(instructions).toContain('Self-review is not the independent Forge acceptance review.');
  expect(queue.approve(second, 1)).toBe(true);
  expect(floorQueue(db, ready, 1).claim(ready)).toBeNull();
  expect(floor.capacity()).toEqual({active:1, queued:1, limit:1});
  expect(queue.report(first, 'Too early')).toBe(false);
  db.run("UPDATE forge_mail SET state='handed' WHERE seat=?", [first]);
  expect(queue.report(first, 'Original test results')).toBe(true);
  expect(floor.claim(ready)).toMatchObject({id:second, seat:null, worktreeId:null});
  queue.fail(second, 'No terminal receipt');
  expect(queue.feedback(first, 'Add a regression test')).toBe(true);
  expect(floor.claim(ready)).toBeNull();
  expect(queue.close(second)).toBe(true);
  expect(floor.claim(ready)).toMatchObject({id:first, seat:first, ...worker});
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
  const floor = floorQueue(db, ready, 1);
  const id = queue.save('Example', 'Brief', '');
  queue.approve(id, 1); floor.claim(ready);
  db.run('UPDATE forge_tasks SET approvedAt=0 WHERE id=?', [id]);
  expect(floor.claim(ready)).toBeNull();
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

test('one slot covers both projects, skips unavailable projects and excludes retired registrations', () => {
  const db = database();
  const capple = taskQueue(db, 'capple');
  const forge = taskQueue(db, 'forge');
  const retired = taskQueue(db, 'old');
  const abandoned = retired.save('Retired', 'Old registration', '');
  retired.approve(abandoned, 1);
  floorQueue(db, ['old'], 1).claim(['old']);
  const first = capple.save('Capple first', 'Capple plan', 'capple-planner');
  const second = forge.save('Forge next', 'Forge plan', 'forge-planner');
  capple.approve(first, 1);
  forge.approve(second, 1);
  const floor = floorQueue(db, ['capple', 'forge'], 1);
  expect(floor.claim(['old'])).toBeNull();
  expect(floor.claim(['forge'])).toMatchObject({id:second, project:'forge'});
  expect(floor.claim(['capple', 'forge'])).toBeNull();
  expect(floor.capacity()).toEqual({active:1, queued:1, limit:1});
  expect(capple.get(second)).toBeNull();
  expect(capple.history().every(event => event.taskId === first)).toBe(true);
  forge.fail(second, 'No launch receipt');
  expect(floor.claim(['capple'])).toBeNull();
  forge.close(second);
  expect(floor.claim(['capple','forge'])).toMatchObject({id:first, project:'capple'});
});

test('native worker inbox claims only a ready bound seat, and never replays an unacked claim', () => {
  const db = database();
  const capple = taskQueue(db, 'repo');
  const forge = taskQueue(db, 'forge');
  const id = capple.save('Capple task', 'Only for Capple', '');
  const path = '/example/carried';
  capple.seat(id, path);
  expect(() => forge.seat(id, path)).toThrow('another checkout');
  expect(() => capple.seat(id, '/other')).toThrow('another checkout');
  capple.approve(id, 1);
  floorQueue(db, ready, 1).claim(ready);
  capple.finish(id, worker);
  expect(forge.pull(id, path, true)).toBeUndefined();
  expect(capple.pull(id, '/other', true)).toBeUndefined();
  expect(capple.pull(id, path, false)).toBeNull();
  expect(capple.isReady(id)).toBe(true);
  const message = capple.pull(id, path, true);
  expect(message?.text).toContain('Only for Capple');
  expect(capple.pull(id, path, true)).toBeNull();
  expect(forge.acknowledge(id, path, message!.id)).toBe(false);
  expect(capple.acknowledge(id, '/other', message!.id)).toBe(false);
  expect(capple.acknowledge(id, path, message!.id)).toBe(true);
  expect(capple.report(id, 'Done')).toBe(true);
});
