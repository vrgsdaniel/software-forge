import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { taskQueue, taskUnits, workerName } from './tasks';

const databases: Database[] = [];
function database() { const db = new Database(':memory:'); databases.push(db); return db; }
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const assignment = { worktreeId: 'repo::/example/pilot', paneKey: 'tab:leaf' };

test('only the first approval can claim a draft, even through another dashboard instance', () => {
  const db = database(); const queue = taskQueue(db, 'repo');
  const id = queue.save('Example patch', 'Implement and test the brief.');
  expect(taskUnits(queue.list())).toEqual([]);
  expect(taskQueue(db, 'other').claim(id)).toBeNull();
  expect(queue.claim(id)?.brief).toBe('Implement and test the brief.');
  expect(taskQueue(db, 'repo').claim(id)).toBeNull();
  queue.finish(id, assignment);
  expect(taskUnits(queue.list())[0]).toMatchObject({ id, ...assignment });
  expect(queue.claim(id)).toBeNull();
});

test('uncertain launch never enrolls a worker or dispatches again', () => {
  const queue = taskQueue(database(), 'repo'); const id = queue.save('Example', 'Brief');
  queue.claim(id); queue.finish(id, null);
  expect(queue.list()[0].state).toBe('unconfirmed');
  expect(taskUnits(queue.list())).toEqual([]);
  expect(queue.claim(id)).toBeNull();
  expect(workerName(id)).toMatch(/^forge-[a-f0-9-]+$/);
});

test('handoff attaches only to a delegated task and preserves its pane', () => {
  const queue = taskQueue(database(), 'repo'); const id = queue.save('Example', 'Brief');
  expect(queue.report(id, 'Premature')).toBe(false);
  queue.claim(id); queue.finish(id, assignment);
  expect(queue.report(id, 'Three focused tests passed.')).toBe(true);
  expect(queue.list()[0]).toMatchObject({ state: 'reported', outcome: 'Three focused tests passed.' });
  expect(taskUnits(queue.list())[0]).toMatchObject(assignment);
  expect(queue.report(id, 'Overwrite')).toBe(false);
});
