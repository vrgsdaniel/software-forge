import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureBaseline, captureChange, renderReviewPatch } from './review-evidence';
import { reviewStore, type ReviewIdentity } from './reviews';
import { floorQueue, taskQueue } from './tasks';
import { readWorkerCredentials, workerAccess } from './worker-access';

const workerSession = '11111111-1111-4111-8111-111111111111';
const reviewerSession = '22222222-2222-4222-8222-222222222222';
const betaSession = '44444444-4444-4444-8444-444444444444';
const attemptId = '33333333-3333-4333-8333-333333333333';
const workerPane = { worktreeId: 'alpha::worker', paneKey: 'worker-tab:worker-leaf' };
const reviewerPane = { worktreeId: 'alpha::reviewer', paneKey: 'review-tab:review-leaf' };
const gitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_DATE: '2001-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2001-01-01T00:00:00Z',
};

async function freePort(): Promise<number> {
  const listener = createServer();
  const listening = Promise.withResolvers<void>();
  listener.once('error', listening.reject);
  listener.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('No loopback port was allocated');
  const closed = Promise.withResolvers<void>();
  listener.close(error => error ? closed.reject(error) : closed.resolve());
  await closed.promise;
  return address.port;
}

type Fixture = {
  root: string;
  checkout: string;
  dbPath: string;
  taskId: string;
  origin: string;
  workerToken: string;
  reviewerToken: string;
  betaToken: string;
  other: string;
  restart(): Promise<void>;
  request(path: string, body?: object, headers?: Record<string, string>): Promise<Response>;
  dashboard(path: string, body: object, headers?: Record<string, string>): Promise<Response>;
  native(path: string, body: object, token: string, headers?: Record<string, string>): Promise<Response>;
};

async function withServer(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'forge-server-integration-'));
  let server: {kill(): void; exited: Promise<number>; exitCode: number | null} | undefined;
  try {
    const checkout = join(root, 'checkout');
    const other = join(root, 'other');
    mkdirSync(checkout);
    mkdirSync(other);
    const git = (...args: string[]) => execFileSync('git', ['-C', checkout, ...args], {env: gitEnv, stdio: 'ignore'});
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.invalid');
    writeFileSync(join(checkout, 'tracked.txt'), 'original\n');
    git('add', '--', 'tracked.txt');
    git('commit', '-qm', 'baseline');
    const baseline = await captureBaseline(checkout);
    writeFileSync(join(checkout, 'tracked.txt'), 'implemented\n');

    const port = await freePort();
    const origin = `http://127.0.0.1:${port}`;
    const orca = join(root, 'fake-orca');
    const worktrees = [
      {id:workerPane.worktreeId, repoId:'alpha', path:checkout, displayName:'Worker', branch:'test', isArchived:false},
      {id:reviewerPane.worktreeId, repoId:'alpha', path:checkout, displayName:'Reviewer', branch:'test', isArchived:false},
      {id:'alpha::static', repoId:'alpha', path:checkout, displayName:'Static', branch:'test', isArchived:false},
      {id:'beta::static', repoId:'beta', path:other, displayName:'Other', branch:'test', isArchived:false},
    ];
    const terminals = [
      {worktreeId:workerPane.worktreeId, handle:'worker-handle', tabId:'worker-tab', leafId:'worker-leaf', agentIdentity:'omp', verdict:'live', connected:true, orphaned:false},
      {worktreeId:reviewerPane.worktreeId, handle:'review-handle', tabId:'review-tab', leafId:'review-leaf', agentIdentity:'omp', verdict:'live', connected:true, orphaned:false},
    ];
    const reply = (result: object) => `'${JSON.stringify({ok:true, result})}'`;
    // Fixed responses: this executable cannot launch a terminal, create a worktree or contact Orca.
    writeFileSync(orca, `#!/bin/sh\ncase "$1 $2" in\n  'worktree list') printf '%s\\n' ${reply({worktrees})} ;;\n  'agent list') printf '%s\\n' ${reply({agents:[]})} ;;\n  'terminal list') printf '%s\\n' ${reply({terminals})} ;;\n  *) exit 9 ;;\nesac\n`);
    chmodSync(orca, 0o700);
    const configPath = join(root, 'config.json');
    writeFileSync(configPath, JSON.stringify({orca, concurrency:2, projects:[
      {id:'alpha', label:'Alpha', units:[{id:'home', label:'Alpha home', role:'Builder', lifetime:'persistent', worktreeId:'alpha::static', paneKey:'static:leaf'}]},
      {id:'beta', label:'Beta', units:[{id:'elsewhere', label:'Beta home', role:'Builder', lifetime:'persistent', worktreeId:'beta::static', paneKey:'other:leaf'}]},
    ]}));
    const workerToken = readWorkerCredentials(workerAccess(root, origin).prepare(workerSession, 'alpha', checkout)).token;
    const reviewerToken = readWorkerCredentials(workerAccess(root, origin).prepare(reviewerSession, 'alpha', checkout)).token;
    const betaToken = readWorkerCredentials(workerAccess(root, origin).prepare(betaSession, 'beta', other)).token;
    const dbPath = join(root, 'forge.sqlite');
    const db = new Database(dbPath);
    let taskId: string;
    try {
      const tasks = taskQueue(db, 'alpha');
      const betaTasks = taskQueue(db, 'beta');
      betaTasks.seat(betaSession, other);
      reviewStore(db, 'alpha');
      const generatedId = tasks.save('Implement change', 'Update tracked file', '');
      db.run('UPDATE forge_tasks SET id=? WHERE id=?', [workerSession, generatedId]);
      db.run('UPDATE forge_history SET taskId=? WHERE taskId=?', [workerSession, generatedId]);
      taskId = workerSession;
      expect(tasks.approve(taskId, 1)).toBe(true);
      expect(floorQueue(db, ['alpha', 'beta'], 2).claim(['alpha'])?.id).toBe(taskId);
      tasks.finish(taskId, workerPane);
      tasks.seat(workerSession, checkout);
      tasks.bind(workerSession, workerPane);
      tasks.seat(reviewerSession, checkout);
      tasks.bind(reviewerSession, reviewerPane);
      db.run(`CREATE TABLE forge_review_baselines (
        taskId TEXT PRIMARY KEY, project TEXT NOT NULL, worktreeId TEXT NOT NULL, path TEXT NOT NULL, baseline TEXT NOT NULL
      )`);
      db.run('INSERT INTO forge_review_baselines VALUES (?,?,?,?,?)', [taskId, 'alpha', workerPane.worktreeId, checkout, JSON.stringify(baseline)]);
    } finally { db.close(); }

    const request = (path: string, body?: object, headers: Record<string, string> = {}) =>
      fetch(`${origin}${path}`, {method:body === undefined ? 'GET' : 'POST', headers:{...(body === undefined ? {} : {'Content-Type':'application/json'}), ...headers},
        ...(body === undefined ? {} : {body:JSON.stringify(body)})});
    let token: string;
    const restart = async () => {
      if (server) { server.kill(); await server.exited; }
      server = Bun.spawn([process.execPath, join(import.meta.dir, 'server.ts'), configPath], {
        cwd: import.meta.dir, env:{...process.env, PORT:String(port)}, stdout:'pipe', stderr:'pipe',
      });
      const deadline = Date.now() + 10_000;
      let ready = false;
      while (Date.now() < deadline) {
        try {
          const response = await request('/api/floor');
          if (response.ok) { ready = true; break; }
        } catch { /* Wait for the child to bind the allocated port. */ }
        if (server.exitCode !== null) break;
        // Real child-process readiness cannot use a mocked clock; retry only until its HTTP listener responds.
        await Bun.sleep(25);
      }
      if (!ready) throw new Error(`Synthetic server did not start (exit ${server.exitCode ?? 'pending'})`);
      token = (await (await request('/api/floor')).json() as {token:string}).token;
    };
    await restart();
    const dashboard = (path: string, body: object, headers: Record<string, string> = {}) =>
      request(path, body, {Origin:origin, 'X-Forge-Token':token, ...headers});
    const native = (path: string, body: object, credential: string, headers: Record<string, string> = {}) =>
      request(path, body, {Authorization:`Bearer ${credential}`, ...headers});
    await run({restart, root, checkout, other, dbPath, taskId, origin, workerToken, reviewerToken, betaToken, request, dashboard, native});
  } finally {
    if (server) { server.kill(); await server.exited; }
    rmSync(root, {recursive:true, force:true});
  }
}

test('dashboard rejects foreign host, origin and token; project actions remain scoped and persisted', async () => {
  await withServer(async ({dbPath, taskId, origin, request, dashboard}) => {
    expect((await request('/api/floor', undefined, {Host:'localhost:4451'})).status).toBe(403);
    const floor = await (await request('/api/floor')).json() as {projects:{id:string}[]; token:string};
    expect(floor.projects.map(project => project.id)).toEqual(['alpha', 'beta']);
    expect(floor.token).toMatch(/^[0-9a-f-]{36}$/);
    expect((await request('/api/tasks/draft', {project:'alpha', title:'New', brief:'Change'})).status).toBe(403);
    expect((await dashboard('/api/tasks/draft', {project:'alpha', title:'New', brief:'Change'}, {Origin:'http://evil.invalid'})).status).toBe(403);
    expect((await dashboard('/api/tasks/draft', {project:'alpha', title:'New', brief:'Change'}, {'X-Forge-Token':'wrong'})).status).toBe(403);
    expect((await dashboard('/api/tasks/draft', {project:'retired', title:'New', brief:'Change'})).status).toBe(404);
    expect((await dashboard('/api/tasks/draft', {project:'alpha', title:'New', brief:'Change'})).status).toBe(201);
    const db = new Database(dbPath);
    try {
      expect(db.query<{title:string}, []>("SELECT title FROM forge_tasks WHERE project='alpha' AND title='New'").all()).toEqual([{title:'New'}]);
      expect(db.query<{title:string}, []>("SELECT title FROM forge_tasks WHERE project='beta'").all()).toEqual([]);
      expect(db.query<{state:string}, [string]>('SELECT state FROM forge_tasks WHERE id=?').get(taskId)?.state).toBe('delegated');
    } finally { db.close(); }
    expect((await dashboard('/api/open/terminal?project=retired&unit=home', {})).status).toBe(404);
    expect((await dashboard('/api/open/terminal?project=alpha&unit=elsewhere', {})).status).toBe(404);
    expect((await dashboard('/api/tasks/approve', {project:'beta', id:taskId, revision:1})).status).toBe(409);
    expect((await dashboard('/api/tasks/approve', {project:'alpha', id:taskId, revision:1})).status).toBe(409);
    expect((await request('/api/floor', undefined, {Host:new URL(origin).host})).status).toBe(200);
  });
});

test('native worker and reviewer credentials bind the exact project, checkout, session, and review evidence', async () => {
  await withServer(async ({checkout, other, dbPath, taskId, origin, workerToken, reviewerToken, betaToken, native, request, dashboard, restart}) => {
    const worker = {session:workerSession, cwd:checkout};
    const reviewer = {session:reviewerSession, cwd:checkout};
    const db = new Database(dbPath);
    try {
      expect((await native('/api/inbox/pull', {...worker, ready:true}, workerToken, {Origin:origin})).status).toBe(403);
      expect((await native('/api/inbox/pull', {...worker, ready:true}, reviewerToken)).status).toBe(403);
      expect((await native('/api/inbox/pull', {...worker, cwd:'/other', ready:true}, workerToken)).status).toBe(403);
      const pulled = await native('/api/inbox/pull', {...worker, ready:true}, workerToken);
      expect(pulled.status).toBe(200);
      const mail = (await pulled.json() as {message:{id:number; text:string}}).message;
      expect(mail.text).toContain(taskId);
      expect((await native('/api/inbox/pull', {...worker, ready:true}, workerToken)).status).toBe(200);
      expect((await native('/api/inbox/ack', {...worker, messageId:mail.id}, workerToken)).status).toBe(200);
      const oldToken = (await (await request('/api/floor')).json() as {token:string}).token;
      await restart();
      expect((await request('/api/floor')).status).toBe(200);
      expect((await dashboard('/api/tasks/draft', {project:'alpha', title:'Old token', brief:'Must fail'}, {'X-Forge-Token':oldToken})).status).toBe(403);
      expect((await native('/api/inbox/ack', {...worker, messageId:mail.id}, workerToken)).status).toBe(409);
      const afterRestart = await native('/api/inbox/pull', {...worker, ready:true}, workerToken);
      expect(afterRestart.status).toBe(200);
      expect(await afterRestart.json()).toEqual({message:null});
      expect((await native('/api/workers/report', {...worker, taskId, outcome:'Done'}, reviewerToken)).status).toBe(403);
      expect((await native('/api/workers/report', {...reviewer, taskId, outcome:'Done'}, reviewerToken)).status).toBe(409);
      expect((await native('/api/workers/report', {session:betaSession, cwd:other, taskId, outcome:'Done'}, betaToken)).status).toBe(409);
      expect((await native('/api/workers/report', {...worker, taskId, outcome:'Done'}, workerToken)).status).toBe(200);
      expect((await native('/api/workers/report', {...worker, taskId, outcome:'Done'}, workerToken)).status).toBe(200);
      expect((await native('/api/workers/report', {...worker, taskId, outcome:'Different'}, workerToken)).status).toBe(409);
      expect(db.query<{state:string; outcome:string}, [string]>('SELECT state,outcome FROM forge_tasks WHERE id=?').get(taskId)).toEqual({state:'reported', outcome:'Done'});
      expect(db.query<{count:number}, [string]>("SELECT count(*) count FROM forge_history WHERE taskId=? AND label='Worker handoff'").get(taskId)?.count).toBe(1);

      const baseline = JSON.parse(db.query<{baseline:string}, [string]>('SELECT baseline FROM forge_review_baselines WHERE taskId=?').get(taskId)!.baseline);
      const changed = await captureChange(checkout, baseline);
      const identity: ReviewIdentity = {planVersion:1, brief:'Implement change\n\nUpdate tracked file', patch:JSON.stringify(renderReviewPatch(changed)),
        patchId:changed.identity, worker:{...workerPane, sessionId:workerSession}};
      const reviews = reviewStore(db, 'alpha');
      expect(reviews.begin(taskId, attemptId, identity, identity)).toBe(true);
      expect(reviews.assign(taskId, attemptId, {...reviewerPane, sessionId:reviewerSession}, reviewerSession, identity)).toBe(true);
      const report = {attemptId, ...reviewer, findings:'Please add an edge case', outcome:'changes_requested'};
      expect((await native('/api/reviews/report', report, workerToken)).status).toBe(403);
      expect((await native('/api/reviews/report', {...report, cwd:'/other'}, reviewerToken)).status).toBe(403);
      expect((await native('/api/reviews/report', report, reviewerToken)).status).toBe(409);
      const reviewMail = await native('/api/inbox/pull', {...reviewer, ready:true}, reviewerToken);
      expect(reviewMail.status).toBe(200);
      const reviewMessage = (await reviewMail.json() as {message:{id:number; text:string}}).message;
      expect(JSON.parse(reviewMessage.text).reviewAttemptId).toBe(attemptId);
      expect((await native('/api/inbox/ack', {...reviewer, messageId:reviewMessage.id}, reviewerToken)).status).toBe(200);
      expect((await native('/api/reviews/report', report, reviewerToken)).status).toBe(200);
      expect((await native('/api/reviews/report', report, reviewerToken)).status).toBe(200);
      expect(reviews.get(taskId, attemptId)).toMatchObject({state:'reported', findings:report.findings});
      await restart();
      expect((await native('/api/reviews/report', report, reviewerToken)).status).toBe(200);
      expect(reviews.get(taskId, attemptId)).toMatchObject({state:'reported', findings:report.findings});
      const reviewerAfterRestart = await native('/api/inbox/pull', {...reviewer, ready:true}, reviewerToken);
      expect(reviewerAfterRestart.status).toBe(200);
      expect(await reviewerAfterRestart.json()).toEqual({message:null});
      writeFileSync(join(checkout, 'tracked.txt'), 'changed since review\n');
      expect((await native('/api/reviews/report', {...report, findings:'Different finding'}, reviewerToken)).status).toBe(409);
      expect(reviews.get(taskId, attemptId)).toMatchObject({state:'stale', findings:report.findings});
      expect((await native('/api/reviews/report', report, reviewerToken)).status).toBe(200);
      expect(reviews.get(taskId, attemptId)?.state).toBe('stale');
    } finally { db.close(); }
  });
}, { timeout: 30_000 });
