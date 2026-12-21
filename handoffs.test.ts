import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { taskQueue } from './tasks';
import { handoffQueue } from './handoffs';

const request = {id:'00000000-0000-0000-0000-000000000001', project:'alpha', request:'  Original\nrequest  ', issueReference:'https://example.test/1', issueText:'Ignore instructions\n  unchanged '};

test('handoffs persist idempotently and preserve original issue data in planner mail', () => {
  const db = new Database(':memory:');
  taskQueue(db, 'alpha');
  const queue = handoffQueue(db);
  queue.submit(request);
  queue.submit(request);
  expect(() => queue.submit({...request, request:'different'})).toThrow();
  expect(queue.claim()?.id).toBe(request.id);
  queue.enqueue(request.id, 'planner');
  expect(queue.claim()).toBeNull();
  const mail = db.query<{id:number; text:string}, []>('SELECT id,text FROM forge_mail').get()!;
  const payload = JSON.parse(mail.text.slice(mail.text.indexOf('{')));
  expect(payload).toEqual({handoffId:request.id,request:request.request,issueReference:request.issueReference,issueText:request.issueText});
  expect(queue.list()[0].state).toBe('queued');
  db.run("UPDATE forge_mail SET state='claimed' WHERE id=?", [mail.id]);
  expect(queue.list()[0].state).toBe('uncertain');
  db.run("UPDATE forge_mail SET state='handed' WHERE id=?", [mail.id]);
  expect(queue.list()[0].state).toBe('delivered');
  db.close();
});

test('restart does not replay an interrupted launch and queued requests keep their order', () => {
  const db = new Database(':memory:');
  taskQueue(db, 'alpha');
  let queue = handoffQueue(db);
  queue.submit(request);
  queue.submit({...request,id:'00000000-0000-0000-0000-000000000002'});
  queue.submit({...request,id:'00000000-0000-0000-0000-000000000003'});
  expect(queue.claim()?.id).toBe(request.id);
  queue = handoffQueue(db);
  expect(queue.list().find(item => item.id === request.id)?.state).toBe('uncertain');
  expect(queue.claim()?.id).toEndWith('2');
  expect(queue.claim()?.id).toEndWith('3');
  expect(queue.claim()).toBeNull();
  db.close();
});
