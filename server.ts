import { Database } from 'bun:sqlite';
import { dirname, join, resolve } from 'node:path';
import { parseFloorConfig, type Enrollment } from './config';
import { orcaAdapter, orcaCommand, unitView, type Unit, type UnitView } from './orca';
import { floorQueue, taskQueue, taskUnits, workerName, type Task } from './tasks';
import { dispatchRuntime } from './dispatch';
import { workerAccess } from './worker-access';

const input = Bun.argv[2];
if (!input) {
  console.error('Usage: bun run server.ts /path/to/local-config.json');
  process.exit(1);
}
const config = parseFloorConfig(await Bun.file(input).json());
const port = Number(process.env.PORT ?? 4451);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be a TCP port.');
const host = `127.0.0.1:${port}`;
const origin = `http://${host}`;
if (process.platform !== 'win32') process.umask(0o077);
const stateDir = resolve(dirname(input));
const dbPath = join(stateDir, 'forge.sqlite');
const db = new Database(dbPath);
db.run('PRAGMA busy_timeout=1000');
const access = workerAccess(stateDir, origin);
const token = crypto.randomUUID();
const files: Record<string, string> = { '/': 'floor.html', '/floor.css': 'floor.css', '/floor.js': 'floor.js' };
const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
};
const data = (body: object, status = 200) => Response.json(body, { status, headers });

function projectRuntime({orca: configuration, planner}: Enrollment) {
  const {id, label} = configuration.project;
  const orca = orcaAdapter(configuration, orcaCommand(configuration.orca));
  const tasks = taskQueue(db, id);
  const dispatch = dispatchRuntime(configuration, dbPath, orca, tasks, access);
  let openingPlanner = false;
  let observation: {units:UnitView[]; observedAt:number} | null = null;
  let source: 'connecting' | 'ready' | 'unavailable' = 'connecting';

  function enrolled(queue: Task[], includeClosed = false) {
    const units: Unit[] = [...configuration.units, ...taskUnits(queue, includeClosed)];
    const binding = planner && tasks.binding(planner.sessionId);
    if (planner && binding) units.unshift({ id:planner.id, label:planner.label, lifetime:'persistent',
      role:'Read-only project planner', ...binding });
    return units;
  }
  function fresh() {
    return observation && Date.now() - observation.observedAt <= 20_000 ? observation : null;
  }
  return {
    id,
    tasks,
    planner,
    ready: () => source === 'ready' && fresh() !== null,
    view() {
      const current = fresh();
      const queue = tasks.list();
      const confirmed = new Map(current?.units.map(unit => [unit.id, unit]));
      return {id, label, units:enrolled(queue).map(unit => confirmed.get(unit.id) ?? unitView(unit)),
        tasks:queue.map(({id, title, brief, state, outcome, revision, feedback, seat, paneKey, worktreeId}) => ({
          id, title, brief, state, outcome, revision, feedback, workspace:workerName(id),
          canRevise:!!planner, canFollowUp:!!seat && !!worktreeId, canInspect:!!paneKey && !!worktreeId,
          delivery:seat ? tasks.mailState(seat) : null,
        })),
        history:tasks.history(), planner:!!planner, source:current || source === 'connecting' ? source : 'unavailable'};
    },
    async collect() {
      try {
        observation = {units:await orca.snapshot(enrolled(tasks.list())), observedAt:Date.now()};
        source = 'ready';
      } catch (error) {
        if (source !== 'unavailable') console.warn(`Orca inventory unavailable for ${label}:`, error instanceof Error ? error.message : 'unknown error');
        observation = null;
        source = 'unavailable';
      }
    },
    async openPlanner() {
      if (!planner) return data({error:'Configure a managed planner first.'}, 409);
      if (openingPlanner) return data({error:'Planner is still opening.'}, 409);
      openingPlanner = true;
      try {
        const binding = tasks.binding(planner.sessionId);
        if (!binding || !tasks.isReady(planner.sessionId)) {
          tasks.bind(planner.sessionId, await dispatch.start('planner', planner.sessionId, planner.label, planner.worktreeId));
        }
        return data({message:await orca.open(planner.id, 'terminal', enrolled(tasks.list()))});
      } finally { openingPlanner = false; }
    },
    async open(unit: string, action: 'terminal' | 'diff') {
      const units = enrolled(tasks.list(), true);
      if (!units.some(member => member.id === unit)) return data({error:'Unit is not enrolled in this project.'}, 404);
      return data({message:await orca.open(unit, action, units)});
    },
    async start(task: Task) {
      const name = workerName(task.id);
      try {
        const target = task.seat && task.worktreeId && task.paneKey
          ? (tasks.isReady(task.seat) ? {worktreeId:task.worktreeId, paneKey:task.paneKey}
            : await dispatch.start('worker', task.seat, name, task.worktreeId))
          : await dispatch.start('worker', task.id, name);
        tasks.finish(task.id, target);
      } catch (error) {
        tasks.fail(task.id, error instanceof Error ? error.message : 'Worker handoff not confirmed.');
      }
    },
  };
}

const projects = new Map(config.projects.map(entry => [entry.orca.project.id, projectRuntime(entry)]));
const queue = floorQueue(db, [...projects.keys()], config.concurrency);
const orders = ['draft', 'approve', 'report', 'revise', 'feedback', 'close'];
let navigating = false;
let draining = false;

function bounded(value: unknown, length: number) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text && text.length <= length ? text : null;
}

async function json(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const value: unknown = await req.json();
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

const server = Bun.serve({
  hostname:'127.0.0.1', port, maxRequestBodySize:16_384,
  async fetch(req) {
    if (req.headers.get('host') !== host) return data({error:'Invalid host.'}, 403);
    const {pathname, searchParams} = new URL(req.url);
    if (req.method === 'GET') {
      if (pathname === '/api/floor') return data({projects:[...projects.values()].map(project => project.view()), capacity:queue.capacity(), token});
      if (Object.hasOwn(files, pathname)) return new Response(Bun.file(new URL(files[pathname], import.meta.url)), {headers});
    }
    if (req.method !== 'POST') return data({error:'Not found.'}, 404);
    if (pathname === '/api/inbox/pull' || pathname === '/api/inbox/ack') {
      if (req.headers.has('origin')) return data({error:'Native worker request required.'}, 403);
      const body = await json(req);
      const identity = typeof body?.session === 'string' ? access.authenticate(body.session, req.headers.get('authorization')) : null;
      const project = identity && projects.get(identity.project);
      if (!identity || !project || body?.cwd !== identity.path) return data({error:'Worker is not enrolled in this checkout.'}, 403);
      if (pathname.endsWith('/pull')) {
        if (typeof body.ready !== 'boolean') return data({error:'Worker readiness is required.'}, 400);
        const message = project.tasks.pull(identity.session, identity.path, body.ready);
        return message === undefined ? data({error:'Worker seat is not enrolled.'}, 403) : data({message});
      }
      if (typeof body.messageId !== 'number' || !Number.isSafeInteger(body.messageId)) return data({error:'Message ID is required.'}, 400);
      return project.tasks.acknowledge(identity.session, identity.path, body.messageId)
        ? data({acknowledged:true}) : data({error:'Message is not claimed by this worker.'}, 409);
    }
    if (req.headers.get('origin') !== origin || req.headers.get('x-forge-token') !== token) {
      return data({error:'Action must come from this dashboard. Reload if it was restarted.'}, 403);
    }
    const action = pathname.split('/').pop();
    if (pathname === '/api/open/terminal' || pathname === '/api/open/diff') {
      const project = projects.get(searchParams.get('project') ?? '');
      const unit = searchParams.get('unit');
      if (!project || !unit) return data({error:'Choose an enrolled project and unit.'}, 404);
      if (navigating) return data({error:'An Orca navigation request is already in progress.'}, 409);
      navigating = true;
      try { return await project.open(unit, action === 'terminal' ? 'terminal' : 'diff'); }
      catch (error) { return data({error:error instanceof Error ? error.message : 'Orca navigation failed.'}, 502); }
      finally { navigating = false; }
    }
    if (pathname !== '/api/planner/open' && !(action && pathname === `/api/tasks/${action}` && orders.includes(action))) {
      return data({error:'Not found.'}, 404);
    }
    const body = await json(req);
    const project = typeof body?.project === 'string' && projects.get(body.project);
    if (!project || !body) return data({error:'Choose an enrolled project.'}, 404);
    const {tasks, planner} = project;
    if (pathname === '/api/planner/open') {
      try { return await project.openPlanner(); }
      catch (error) { return data({error:error instanceof Error ? error.message : 'Planner could not be opened.'}, 502); }
    }
    if (action === 'draft') {
      const title = bounded(body.title, 80);
      const brief = bounded(body.brief, 4000);
      if (!title || !brief) return data({error:'Provide a title and an implementation brief.'}, 400);
      tasks.save(title, brief, planner?.sessionId ?? '');
      return data({message:'Draft saved. No worker has been started.'}, 201);
    }
    const {id, revision} = body;
    if (typeof id !== 'string') return data({error:'Task ID is required.'}, 400);
    if (action === 'report') {
      const outcome = bounded(body.outcome, 4000);
      if (!outcome) return data({error:'Include the worker’s handoff summary.'}, 400);
      return tasks.report(id, outcome) ? data({message:'Handoff saved. Review or merge separately in Orca.'})
        : data({error:'Task does not have a pending worker handoff in this project.'}, 409);
    }
    if (action === 'close') {
      return tasks.close(id) ? data({message:'Task closed. Worker history and worktree are retained.'})
        : data({error:'This project’s task is not ready to close.'}, 409);
    }
    if (action === 'feedback' || action === 'revise') {
      const feedback = bounded(body.feedback, 4000);
      if (!feedback) return data({error:'Include the changes you want.'}, 400);
      if (action === 'feedback') {
        return tasks.feedback(id, feedback) ? data({message:'Feedback queued for the original worker and worktree.'})
          : data({error:'This project’s task cannot accept implementation feedback now.'}, 409);
      }
      if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return data({error:'A valid plan version is required.'}, 400);
      return planner && tasks.requestRevision(id, revision, feedback, planner.sessionId)
        ? data({message:'Revision queued for the same planner. Open the planner if it is stopped.'})
        : data({error:'This project’s plan version cannot be revised. Refresh Orders.'}, 409);
    }
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return data({error:'A valid plan version is required.'}, 400);
    return tasks.approve(id, revision) ? data({message:'Approved and queued for a fresh worker.'})
      : data({error:'That plan version is no longer awaiting approval in this project.'}, 409);
  },
});

async function drain() {
  if (draining) return;
  draining = true;
  try {
    while (true) {
      const ready = [...projects.values()].filter(project => project.ready()).map(project => project.id);
      const task = queue.claim(ready);
      if (!task) break;
      await projects.get(task.project)!.start(task);
    }
  } finally { draining = false; }
}

async function collect() {
  await Promise.all([...projects.values()].map(project => project.collect()));
  void drain().catch(error => console.warn('Forge queue paused:', error));
  setTimeout(collect, 3_000);
}
console.log(`Software Forge: ${server.url}`);
void collect();
