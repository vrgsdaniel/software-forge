import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { floorQueue, taskQueue } from './tasks';
import { recordWorkerReport } from './worker-report';

const identity = {session:'worker', project:'project', path:'/checkout', origin:'http://127.0.0.1:4451', token:'token'};

test('only the assigned worker in its enrolled checkout can explicitly finish a handed task', () => {
  const db = new Database(':memory:');
  try {
    const tasks = taskQueue(db, identity.project);
    tasks.seat(identity.session, identity.path);
    const id = tasks.save('Task', 'Brief', '');
    tasks.approve(id, 1);
    floorQueue(db, [identity.project], 1).claim([identity.project]);
    db.run('UPDATE forge_tasks SET seat=? WHERE id=?', [identity.session,id]);
    tasks.finish(id, {worktreeId:'project::checkout', paneKey:'tab:leaf'});
    expect(recordWorkerReport(db, identity, id, 'Finished')).toBe(false);
    db.run("UPDATE forge_mail SET state='handed' WHERE seat=?", [identity.session]);
    for (const bad of [{...identity, session:'other'}, {...identity, path:'/other'}, {...identity, project:'other'}]) {
      expect(recordWorkerReport(db, bad, id, 'Finished')).toBe(false);
    }
    expect(recordWorkerReport(db, identity, id, 'Finished')).toBe(true);
    expect(recordWorkerReport(db, identity, id, 'Finished')).toBe(true);
    expect(recordWorkerReport(db, identity, id, 'Different')).toBe(false);
    expect(tasks.history().filter(event => event.label === 'Worker handoff')).toHaveLength(1);
  } finally { db.close(); }
});
