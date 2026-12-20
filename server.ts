import { Database } from 'bun:sqlite';
import { dirname, join, resolve } from 'node:path';
import { parseLocalConfig } from './config';
import { orcaAdapter, orcaCommand, unitView, type UnitView } from './orca';
import { taskQueue, taskUnits, workerName } from './tasks';
import { dispatchRuntime } from './dispatch';

const input = Bun.argv[2];
if (!input) {
  console.error('Usage: bun run server.ts /path/to/local-config.json');
  process.exit(1);
}
const config = parseLocalConfig(await Bun.file(input).json());
const limit = config.concurrency ?? 3;
if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('concurrency must be a positive integer.');
if (config.planner && (typeof config.planner.sessionId !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(config.planner.sessionId) ||
    !config.units.some(unit => unit.id === config.planner?.unitId && unit.lifetime === 'persistent'))) {
  throw new Error('planner must identify a persistent local unit and a native omp session UUID.');
}
const orca = orcaAdapter(config, orcaCommand(config.orca));
if (process.platform !== 'win32') process.umask(0o077);
const dbPath = resolve(join(dirname(input), 'forge.sqlite'));
const db = new Database(dbPath);
db.run('PRAGMA busy_timeout=1000');
const tasks = taskQueue(db, config.project.id);
const dispatch = dispatchRuntime(config, dbPath, orca, tasks);
const planner = config.planner;
const plannerUnit = config.units.find(u => u.id === planner?.unitId);
function enrolled(includeClosed = false) {
  const binding = planner && tasks.binding(planner.sessionId);
  const units = config.units.filter(unit => unit.id !== planner?.unitId);
  if (plannerUnit && binding) units.unshift({ ...plannerUnit, ...binding });
  return [...units, ...taskUnits(tasks.list(), includeClosed)];
}
let openingPlanner = false;
let draining = false;
let observation: { units: UnitView[]; observedAt: number } | null = null;
let source: 'connecting' | 'ready' | 'unavailable' = 'connecting';
const token = crypto.randomUUID();
const files: Record<string, string> = { '/': 'floor.html', '/floor.css': 'floor.css', '/floor.js': 'floor.js' };
const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
};
const data = (body: object, status = 200) => Response.json(body, { status, headers });
let acting = false;

const server = Bun.serve({
  hostname: '127.0.0.1', port: process.env.PORT ?? 4451, maxRequestBodySize: 16_384,
  async fetch(req, server) {
    const origin = `http://127.0.0.1:${server.port}`;
    if (req.headers.get('host') !== `127.0.0.1:${server.port}`) return data({ error: 'Invalid host.' }, 403);
    const { pathname } = new URL(req.url);
    if (req.method === 'GET') {
      if (pathname === '/api/floor') {
        const fresh = observation != null && Date.now() - observation.observedAt <= 20_000 ? observation : null;
        const queue = tasks.list();
        const current = enrolled();
        const confirmed = new Map(fresh?.units.map(unit => [unit.id, unit]));
        return data({ project: config.project.label, units: current.map(unit => confirmed.get(unit.id) ?? unitView(unit)),
          tasks: queue.map(({ id, title, brief, state, outcome, revision, feedback, seat, paneKey, worktreeId }) => ({
            id, title, brief, state, outcome, revision, feedback, workspace: workerName(id),
            canRevise: !!planner, canFollowUp: !!seat && !!worktreeId, canInspect: !!paneKey && !!worktreeId,
            delivery: seat ? tasks.mailState(seat) : null,
          })),
          history: tasks.history(), planner: !!planner, capacity: {...tasks.capacity(), limit},
          observedAt: fresh?.observedAt ?? null, source: fresh || source === 'connecting' ? source : 'unavailable', token });
      }
      const filename = files[pathname];
      if (filename) return new Response(Bun.file(new URL(filename, import.meta.url)), { headers });
    }
    const isNavigation = pathname === '/api/open/terminal' || pathname === '/api/open/diff';
    const order = pathname.startsWith('/api/tasks/') ? pathname.slice('/api/tasks/'.length) : null;
    const isOrder = order !== null && ['draft','approve','report','revise','feedback','close'].includes(order);
    const isPlanner = pathname === '/api/planner/open';
    if (req.method === 'POST' && (isNavigation || isOrder || isPlanner)) {
      if (req.headers.get('origin') !== origin || req.headers.get('x-forge-token') !== token) {
        return data({ error: 'Action must come from this dashboard. Reload if it was restarted.' }, 403);
      }
      if (isPlanner) {
        if (!planner || !plannerUnit) return data({error:'Configure a managed planner first.'}, 409);
        if (openingPlanner) return data({error:'Planner is still opening.'}, 409);
        openingPlanner = true;
        try {
          const binding = tasks.binding(planner.sessionId);
          if (!binding || !tasks.isReady(planner.sessionId)) {
            tasks.bind(planner.sessionId, await dispatch.start('planner', planner.sessionId, plannerUnit.label, plannerUnit.worktreeId));
          }
          return data({message:await orca.open(plannerUnit.id, 'terminal', enrolled())});
        } catch (error) {
          return data({error:error instanceof Error ? error.message : 'Planner could not be opened.'}, 502);
        } finally { openingPlanner = false; }
      }
      if (isOrder) {
        const body = await req.json().catch(() => null);
        if (pathname === '/api/tasks/draft') {
          const title = bounded(body?.title, 80);
          const brief = bounded(body?.brief, 4000);
          if (!title || !brief) return data({ error: 'Provide a title and an implementation brief.' }, 400);
          tasks.save(title, brief, planner?.sessionId ?? '');
          return data({ message: 'Draft saved. No worker has been started.' }, 201);
        }
        const id = body?.id;
        if (typeof id !== 'string') return data({ error: 'Task ID is required.' }, 400);
        if (pathname === '/api/tasks/report') {
          const outcome = bounded(body?.outcome, 4000);
          if (!outcome) return data({ error: 'Include the worker’s handoff summary.' }, 400);
          if (!tasks.report(id, outcome)) return data({ error: 'Task does not have a pending worker handoff.' }, 409);
          return data({ message: 'Handoff saved. Review or merge separately in Orca.' });
        }
        if (order === 'close') {
          return tasks.close(id) ? data({message:'Task closed. The worker history and worktree are retained.'})
            : data({error:'The task is not ready to close.'}, 409);
        }
        if ((order === 'approve' || order === 'revise') &&
            (!Number.isSafeInteger(body?.revision) || body.revision < 1)) {
          return data({error:'A valid plan version is required.'}, 400);
        }
        if (order === 'feedback' || order === 'revise') {
          const feedback = bounded(body?.feedback, 4000);
          if (!feedback) return data({error:'Include the changes you want.'}, 400);
          if (order === 'feedback') {
            if (!tasks.feedback(id, feedback)) return data({error:'This task cannot accept implementation feedback now.'}, 409);
            return data({message:'Feedback queued for the original worker and worktree.'});
          }
          if (!planner || !tasks.requestRevision(id, body?.revision, feedback, planner.sessionId)) {
            return data({error:'This plan version cannot be revised. Refresh Orders.'}, 409);
          }
          return data({message:'Revision queued for the same planner. Open the planner if it is stopped.'});
        }
        if (!tasks.approve(id, body?.revision)) return data({error:'That plan version is no longer awaiting approval.'}, 409);
        return data({message:'Approved and queued for a fresh worker.'});
      }
      const unit = new URL(req.url).searchParams.get('unit');
      const units = enrolled(true);
      if (!unit || !units.some(u => u.id === unit)) return data({ error: 'Unit not enrolled.' }, 404);
      if (acting) return data({ error: 'An Orca navigation request is already in progress.' }, 409);
      acting = true;
      try {
        const message = await orca.open(unit, pathname.endsWith('/terminal') ? 'terminal' : 'diff', units);
        return data({ message });
      } catch (error) {
        return data({ error: error instanceof Error ? error.message : 'Orca navigation failed.' }, 502);
      } finally { acting = false; }
    }
    return data({ error: 'Not found.' }, 404);
  },
});

function bounded(value: unknown, length: number) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text && text.length <= length ? text : null;
}

async function drain() {
  if (draining || source !== 'ready') return;
  draining = true;
  try {
    for (let task = tasks.claim(limit); task; task = tasks.claim(limit)) {
      try {
        const name = workerName(task.id);
        const target = task.seat && task.worktreeId && task.paneKey
          ? (tasks.isReady(task.seat) ? {worktreeId:task.worktreeId, paneKey:task.paneKey}
             : await dispatch.start('worker', task.seat, name, task.worktreeId))
          : await dispatch.start('worker', task.id, name);
        tasks.finish(task.id, target);
      } catch (error) {
        tasks.fail(task.id, error instanceof Error ? error.message : 'Worker handoff not confirmed.');
      }
    }
  } finally { draining = false; }
}

async function collect() {
  try {
    observation = { units: await orca.snapshot(enrolled()), observedAt: Date.now() };
    source = 'ready';
  } catch (error) {
    if (source !== 'unavailable') console.warn('Orca inventory unavailable:', error instanceof Error ? error.message : 'unknown error');
    observation = null;
    source = 'unavailable';
  } finally {
    void drain().catch(error => console.warn('Forge queue paused:', error));
    setTimeout(collect, 3_000);
  }
}
console.log(`Software Forge: ${server.url}`);
void collect();
