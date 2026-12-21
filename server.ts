import { Database } from 'bun:sqlite';
import { dirname, join, resolve } from 'node:path';
import { parseFloorConfig, type Enrollment } from './config';
import { orcaAdapter, orcaCommand, unitView, type Unit, type UnitView } from './orca';
import { floorQueue, taskQueue, taskUnits, workerName, type Task } from './tasks';
import { dispatchRuntime } from './dispatch';
import { workerAccess } from './worker-access';
import { handoffQueue } from './handoffs';
import { instructionQueue } from './instructions';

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
const orchestratorAccess = workerAccess(join(stateDir, 'orchestrator'), origin);
const token = crypto.randomUUID();
const files: Record<string, string> = { '/': 'floor.html', '/floor.css': 'floor.css', '/floor.js': 'floor.js' };
const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
};
const data = (body: object, status = 200) => Response.json(body, { status, headers });
db.run(`CREATE TABLE IF NOT EXISTS forge_native_launches (session TEXT PRIMARY KEY, state TEXT NOT NULL)`);

async function startManaged(session: string, start: () => Promise<{worktreeId:string; paneKey:string}>,
    tasks: {bind(id:string, pane:{worktreeId:string; paneKey:string}): void}) {
  if (!db.run("INSERT OR IGNORE INTO forge_native_launches(session,state) VALUES (?,'launching')", [session]).changes) {
    throw new Error('A previous native session launch is unconfirmed. Inspect the exact session and checkout in Orca before resolving it.');
  }
  try {
    const pane = await start();
    db.transaction(() => {
      tasks.bind(session, pane);
      db.run('DELETE FROM forge_native_launches WHERE session=?', [session]);
    }).immediate();
    return pane;
  } catch (error) {
    db.run("UPDATE forge_native_launches SET state='uncertain' WHERE session=?", [session]);
    throw error;
  }
}

function projectRuntime({orca: configuration, planner, repository}: Enrollment) {
  const {id, label} = configuration.project;
  const orca = orcaAdapter(configuration, orcaCommand(configuration.orca));
  const tasks = taskQueue(db, id);
  const dispatch = dispatchRuntime(configuration, dbPath, orca, tasks, access);
  let openingPlanner: Promise<void> | undefined;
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
    label,
    repository,
    orca,
    dispatch,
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
    async ensurePlanner() {
      if (!planner) throw new Error('Configure a managed planner first.');
      if (!openingPlanner) {
        openingPlanner = (async () => {
          let binding = tasks.binding(planner.sessionId);
          if (binding && binding.worktreeId !== planner.worktreeId) throw new Error('Stored planner binding differs from the configured worktree.');
          if (!binding || !tasks.isReady(planner.sessionId)) {
            binding = await startManaged(planner.sessionId,
              () => dispatch.start('planner', planner.sessionId, planner.label, planner.worktreeId), tasks);
          }
          const unit: Unit = {id:planner.id, label:planner.label, lifetime:'persistent', role:'Read-only project planner', ...binding};
          const [view] = await orca.snapshot([unit]);
          if (!view?.canOpenTerminal) throw new Error('The exact planner destination is not confirmed in Orca.');
        })().finally(() => { openingPlanner = undefined; });
      }
      return openingPlanner;
    },
    async openPlanner() {
      await this.ensurePlanner();
      return data({message:await orca.open(planner!.id, 'terminal', enrolled(tasks.list()))});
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
const handoffs = handoffQueue(db);
const home = config.orchestrator && projects.get(config.orchestrator.projectId);
const orchestratorDispatch = home && config.orchestrator && dispatchRuntime(
  config.projects.find(entry => entry.orca.project.id === config.orchestrator!.projectId)!.orca,
  dbPath, home.orca, home.tasks, orchestratorAccess);
const instructions = config.orchestrator && instructionQueue(db, config.orchestrator.sessionId);
let instructionLaunchError = '';
let openingOrchestrator: Promise<void> | undefined;
let handingOff = false;

async function ensureOrchestrator() {
  const binding = config.orchestrator;
  if (!binding || !home || !orchestratorDispatch) throw new Error('Configure a global orchestrator first.');
  if (!openingOrchestrator) {
    openingOrchestrator = (async () => {
      let pane = home.tasks.binding(binding.sessionId);
      if (pane && pane.worktreeId !== binding.worktreeId) throw new Error('Stored orchestrator binding differs from the configured worktree.');
      if (!pane || !home.tasks.isReady(binding.sessionId)) {
        pane = await startManaged(binding.sessionId,
          () => orchestratorDispatch.start('orchestrator', binding.sessionId, 'Global orchestrator', binding.worktreeId), home.tasks);
      }
      instructionLaunchError = '';
    })().finally(() => { openingOrchestrator = undefined; });
  }
  await openingOrchestrator;
}

async function openOrchestrator() {
  await ensureOrchestrator();
  const binding = config.orchestrator!;
  const pane = home!.tasks.binding(binding.sessionId)!;
  const unit: Unit = {id:'orchestrator', label:'Global orchestrator', role:'Global orchestrator', lifetime:'persistent', ...pane};
  await home!.orca.open(unit.id, 'terminal', [unit]);
}

async function drainHandoffs() {
  if (handingOff) return;
  handingOff = true;
  try {
    for (;;) {
      const item = handoffs.claim();
      if (!item) break;
      const project = projects.get(item.project);
      try {
        if (!project?.planner) {
          handoffs.fail(item.id, 'The destination planner is no longer configured.');
          continue;
        }
        await project.ensurePlanner();
        handoffs.enqueue(item.id, project.planner.sessionId);
      } catch (error) {
        handoffs.uncertain(item.id, error instanceof Error ? error.message : 'Planner delivery is unconfirmed.');
      }
    }
  } finally { handingOff = false; }
}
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
  hostname:'127.0.0.1', port, maxRequestBodySize:100_000,
  async fetch(req) {
    if (req.headers.get('host') !== host) return data({error:'Invalid host.'}, 403);
    const {pathname, searchParams} = new URL(req.url);
    if (req.method === 'GET') {
      if (pathname === '/api/floor') return data({projects:[...projects.values()].map(project => project.view()), capacity:queue.capacity(), token,
        orchestrator:{configured:!!config.orchestrator, instructions:instructions?.list() ?? [], instructionLaunchError, handoffs:handoffs.list().map(item => ({...item, label:projects.get(item.project)?.label ?? 'Not enrolled'}))}});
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
    if (['/api/orchestrator/heartbeat', '/api/orchestrator/list', '/api/orchestrator/handoff', '/api/orchestrator/inbox/pull', '/api/orchestrator/inbox/ack'].includes(pathname)) {
      if (req.headers.has('origin')) return data({error:'Native orchestrator request required.'}, 403);
      const body = await json(req);
      const identity = typeof body?.session === 'string' ? orchestratorAccess.authenticate(body.session, req.headers.get('authorization')) : null;
      const binding = config.orchestrator;
      if (!identity || !binding || !home || identity.session !== binding.sessionId ||
          identity.project !== binding.projectId || body?.cwd !== identity.path ||
          !db.query('SELECT 1 FROM forge_seats WHERE id=? AND project=? AND path=?').get(identity.session, identity.project, identity.path)) {
        return data({error:'Orchestrator session is not enrolled in this checkout.'}, 403);
      }
      if (pathname.endsWith('/inbox/pull')) {
        if (typeof body.ready !== 'boolean') return data({error:'Orchestrator readiness is required.'}, 400);
        const message = home.tasks.pull(identity.session, identity.path, body.ready);
        return data({message:message ?? null});
      }
      if (pathname.endsWith('/inbox/ack')) {
        if (typeof body.messageId !== 'number' || !Number.isSafeInteger(body.messageId)) return data({error:'Message ID is required.'}, 400);
        return home.tasks.acknowledge(identity.session, identity.path, body.messageId)
          ? data({acknowledged:true}) : data({error:'Message is not claimed by this orchestrator.'}, 409);
      }
      if (pathname.endsWith('/heartbeat')) {
        db.run('UPDATE forge_seats SET heartbeat=? WHERE id=? AND project=? AND path=?', [Date.now(),identity.session,identity.project,identity.path]);
        return data({ready:true});
      }
      if (pathname.endsWith('/list')) return data({projects:[...projects.values()].map(project => ({id:project.id,label:project.label,repository:project.repository ?? null,planner:!!project.planner}))});
      const {id, project:projectId, request, issueReference = '', issueText = ''} = body;
      if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) ||
          typeof projectId !== 'string' || projectId.length > 512 || typeof request !== 'string' || !request.trim() || request.length > 8000 ||
          typeof issueReference !== 'string' || issueReference.length > 1000 || typeof issueText !== 'string' || issueText.length > 4000) {
        return data({error:'A stable handoff UUID, enrolled project and bounded original request are required.'}, 400);
      }
      const destination = projects.get(projectId);
      if (!destination) return data({error:'Project is not enrolled. Ask the user to choose an enrolled project.'}, 404);
      if (!destination.planner) return data({error:'This project has no configured planner. Ask the operator to configure it.'}, 409);
      try {
        handoffs.submit({id,project:projectId,request,issueReference,issueText});
        const state = handoffs.list().find(item => item.id === id)!.state;
        void drainHandoffs().catch(error => console.warn('Planner handoff queue paused:', error));
        return data({id,project:projectId,state,message:`${destination.label}: handoff ${state}. Open this project's read-only planner in Orders. Delivery is not a plan, approval, or implementation.`});
      } catch (error) { return data({error:error instanceof Error ? error.message : 'Handoff could not be saved.'}, 409); }
    }
    if (req.headers.get('origin') !== origin || req.headers.get('x-forge-token') !== token) {
      return data({error:'Action must come from this dashboard. Reload if it was restarted.'}, 403);
    }
    if (pathname === '/api/orchestrator/instruct') {
      if (!instructions) return data({error:'Configure a global orchestrator first.'}, 409);
      const body = await json(req);
      const text = bounded(body?.text, 8000);
      const id = body?.id;
      if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) || !text) {
        return data({error:'An instruction and stable request ID are required.'}, 400);
      }
      try {
        instructions.submit(id, text);
        void ensureOrchestrator().catch(error => {
          instructionLaunchError = error instanceof Error ? error.message : 'Orchestrator launch could not be confirmed.';
        });
        return data({message:'Instruction queued. Open the orchestrator to see its response.'});
      } catch (error) {
        return data({error:error instanceof Error ? error.message : 'Instruction could not be saved.'}, 409);
      }
    }
    if (pathname === '/api/orchestrator/open') {
      try { await openOrchestrator(); return data({message:'Opened the global orchestrator in Orca.'}); }
      catch (error) { return data({error:error instanceof Error ? error.message : 'Orchestrator could not be opened.'}, 502); }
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
    if (pathname !== '/api/planner/open' && pathname !== '/api/planner/request' && !(action && pathname === `/api/tasks/${action}` && orders.includes(action))) {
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
    if (pathname === '/api/planner/request') {
      const title = bounded(body.title, 80);
      const criteria = bounded(body.criteria, 4000);
      const id = body.id;
      if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) || !title || !criteria) {
        return data({error:'A task title, acceptance criteria and stable request ID are required.'}, 400);
      }
      if (!planner) return data({error:'This project has no configured planner.'}, 409);
      try {
        handoffs.submit({id, project:project.id, request:JSON.stringify({title, acceptanceCriteria:criteria}), issueReference:'', issueText:''});
        void drainHandoffs().catch(error => console.warn('Planner handoff queue paused:', error));
        return data({message:'Planning request queued. The plan will appear in Orders for review.'});
      } catch (error) {
        return data({error:error instanceof Error ? error.message : 'Planning request could not be saved.'}, 409);
      }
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
      if (!planner) return data({error:'This project has no configured planner.'}, 409);
      try { await project.ensurePlanner(); }
      catch (error) { return data({error:error instanceof Error ? error.message : 'Planner could not be started.'}, 502); }
      return tasks.requestRevision(id, revision, feedback, planner.sessionId)
        ? data({message:'Revision queued for the same planner.'})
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
  void drainHandoffs().catch(error => console.warn('Planner handoff queue paused:', error));
  void drain().catch(error => console.warn('Forge queue paused:', error));
  setTimeout(collect, 3_000);
}
console.log(`Software Forge: ${server.url}`);
void collect();
