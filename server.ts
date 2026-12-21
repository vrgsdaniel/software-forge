import { Database } from 'bun:sqlite';
import { dirname, join, resolve } from 'node:path';
import { parseFloorConfig, type Enrollment } from './config';
import { orcaAdapter, orcaCommand, unitView, type Unit, type UnitView } from './orca';
import { floorQueue, taskQueue, taskUnits, workerName, type Task } from './tasks';
import { dispatchRuntime } from './dispatch';
import { workerAccess } from './worker-access';
import { handoffQueue } from './handoffs';
import { instructionQueue } from './instructions';
import { captureBaseline, captureChange, renderReviewPatch, reviewEvidenceDetail, type ReviewBaseline } from './review-evidence';
import { reviewStore, type ReviewIdentity, type ReviewOutcome } from './reviews';
import { autoReviewStore } from './auto-review';
import { recordWorkerReport } from './worker-report';
import { advanceAutomaticReview } from './auto-review-runner';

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
db.run(`CREATE TABLE IF NOT EXISTS forge_review_baselines (
  taskId TEXT PRIMARY KEY, project TEXT NOT NULL, worktreeId TEXT NOT NULL, path TEXT NOT NULL, baseline TEXT NOT NULL
)`);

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

class ReviewIdentityError extends Error {}

function projectRuntime({orca: configuration, planner, repository}: Enrollment) {
  const {id, label} = configuration.project;
  const orca = orcaAdapter(configuration, orcaCommand(configuration.orca));
  const tasks = taskQueue(db, id);
  const dispatch = dispatchRuntime(configuration, dbPath, orca, tasks, access);
  const reviews = reviewStore(db, id);
  const automatic = autoReviewStore(db, id);
  reviews.recoverLaunching();
  const evidence = new Map<string, {identity:ReviewIdentity | null; detail:string; observedAt:number}>();
  async function currentIdentity(task: Task): Promise<ReviewIdentity> {
    if (!task.seat || !task.worktreeId || !task.paneKey) throw new ReviewIdentityError('The original worker session or worktree is not confirmed. Inspect the task in Orca.');
    const base = db.query<{path:string; worktreeId:string; baseline:string}, [string, string]>(
      'SELECT path,worktreeId,baseline FROM forge_review_baselines WHERE project=? AND taskId=?').get(id, task.id);
    const seat = db.query<{path:string}, [string, string]>('SELECT path FROM forge_seats WHERE project=? AND id=?').get(id, task.seat);
    if (!base) throw new ReviewIdentityError('No pinned baseline was saved for this task. Inspect the original task in Orca; do not infer a replacement baseline.');
    if (!seat || base.path !== seat.path || base.worktreeId !== task.worktreeId) throw new ReviewIdentityError('The original checkout does not match the saved baseline. Inspect the original worktree in Orca.');
    try { await orca.confirmWorktree(task.worktreeId, seat.path); }
    catch { throw new ReviewIdentityError('Orca could not confirm the original worktree. Inspect the task and worktree in Orca.'); }
    let worker;
    try {
      [worker] = await orca.snapshot([{id:task.id, label:task.title, role:'Builder', lifetime:'task',
        worktreeId:task.worktreeId, paneKey:task.paneKey}]);
    } catch { throw new ReviewIdentityError('Orca could not confirm the original worker session. Inspect the task in Orca.'); }
    if (!worker?.canOpenTerminal) throw new ReviewIdentityError('The exact original worker session is not confirmed in Orca. Inspect the task session in Orca.');
    let captured;
    try { captured = await captureChange(seat.path, JSON.parse(base.baseline) as ReviewBaseline); }
    catch (error) { throw new ReviewIdentityError(reviewEvidenceDetail(error)); }
    return {planVersion:task.revision, brief:`${task.title}\n\n${task.brief}`,
      patch:JSON.stringify(renderReviewPatch(captured)), patchId:captured.identity,
      worker:{worktreeId:task.worktreeId, paneKey:task.paneKey, sessionId:task.seat}};
  }
  let openingPlanner: Promise<void> | undefined;
  let observation: {units:UnitView[]; observedAt:number} | null = null;
  let source: 'connecting' | 'ready' | 'unavailable' = 'connecting';

  function enrolled(queue: Task[], includeClosed = false) {
    const units: Unit[] = [...configuration.units, ...taskUnits(queue, includeClosed)];
    for (const task of queue) for (const review of reviews.list(task.id)) {
      if (review.reviewer) units.push({id:`review-${review.id}`, label:`Review: ${task.title}`,
        role:'Reviewer', lifetime:'task', worktreeId:review.reviewer.worktreeId, paneKey:review.reviewer.paneKey});
    }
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
    reviews,
    automatic,
    currentIdentity,
    planner,
    ready: () => source === 'ready' && fresh() !== null,
    view() {
      const current = fresh();
      const queue = tasks.list();
      const confirmed = new Map(current?.units.map(unit => [unit.id, unit]));
      return {id, label, units:enrolled(queue).map(unit => confirmed.get(unit.id) ?? unitView(unit)),
        tasks:queue.map(({id, title, brief, state, outcome, revision, feedback, seat, paneKey, worktreeId}) => {
          const observed = evidence.get(id);
          const recent = current && observed && Date.now() - observed.observedAt <= 20_000 ? observed : null;
          return {id, title, brief, state, outcome, revision, feedback, workspace:workerName(id),
            canRevise:!!planner, canFollowUp:!!seat && !!worktreeId, canInspect:!!paneKey && !!worktreeId,
            delivery:seat ? tasks.mailState(seat) : null,
            autoReview:automatic.get(id),
            reviewEvidence:recent?.identity ? 'current' : 'unknown',
            reviewDetail:recent?.detail ?? (current ? 'Change evidence has not been confirmed. Inspect the original task and checkout in Orca.' : 'Orca inventory is unavailable or out of date. Restore the Orca connection and inspect the original task.'),
            reviews:reviews.list(id).map(review => ({id:review.id, state:review.state, outcome:review.outcome,
              findings:review.findings, detail:review.launchError, canOpen:!!review.reviewer,
              delivery:review.handoffMailId ? db.query<{state:string}, [number]>('SELECT state FROM forge_mail WHERE id=?').get(review.handoffMailId)?.state ?? 'unknown' : null,
              session:review.reviewer && confirmed.get(`review-${review.id}`)?.canOpenTerminal ? 'confirmed' : 'unknown',
              evidence:review.state === 'stale' ? 'stale' : recent?.identity && review.patchId === recent.identity.patchId &&
                review.planVersion === recent.identity.planVersion && review.brief === recent.identity.brief ? 'current' : 'unknown'})),
          };
        }),
        history:tasks.history(), planner:!!planner, source:current || source === 'connecting' ? source : 'unavailable'};
    },
    async collect() {
      try {
        observation = {units:await orca.snapshot(enrolled(tasks.list())), observedAt:Date.now()};
        source = 'ready';
        await Promise.all(tasks.list().filter(task => task.state === 'reported' || reviews.list(task.id).length).map(async task => {
          try {
            const identity = await currentIdentity(task);
            for (const review of reviews.list(task.id)) {
              if (review.state === 'reviewing' || review.state === 'reported') {
                if (reviews.stale(task.id, review.id, identity) && review.handoffMailId &&
                    db.query("SELECT 1 FROM forge_mail WHERE id=? AND state='canceled'").get(review.handoffMailId)) {
                  db.run('DELETE FROM forge_review_slots WHERE id=? AND project=?', [review.id,id]);
                }
              }
            }
            evidence.set(task.id, {identity, detail:'', observedAt:Date.now()});
          } catch (error) {
            evidence.set(task.id, {identity:null, detail:error instanceof ReviewIdentityError ? error.message : 'Change evidence could not be verified. Inspect the original task and checkout in Orca.', observedAt:Date.now()});
          }
        }));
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
    async requestReview(taskId: string, attemptId: string, automaticRequest = false) {
      const task = tasks.get(taskId);
      if (!task || task.state !== 'reported') throw new Error('A recorded worker handoff is required.');
      const existing = reviews.get(taskId, attemptId);
      if (existing) return `Review attempt is ${existing.state}; it will not be launched again.`;
      const snapshot = await currentIdentity(task);
      db.transaction(() => {
        if (automaticRequest && !automatic.get(taskId)?.enabled) throw new Error('Automatic review is disabled.');
        const latest = tasks.get(taskId);
        if (!latest || latest.state !== 'reported' || latest.revision !== task.revision ||
            latest.seat !== task.seat || latest.worktreeId !== task.worktreeId || latest.paneKey !== task.paneKey) {
          throw new Error('Worker handoff changed during capture.');
        }
        if (queue.capacity().active >= config.concurrency) throw new Error('No review capacity is available.');
        if (!reviews.begin(taskId, attemptId, snapshot, snapshot)) throw new Error('Another review attempt is already active.');
        db.run('INSERT INTO forge_review_slots(id,project) VALUES (?,?)', [attemptId,id]);
      }).immediate();
      try {
        const pane = await startManaged(attemptId, () => dispatch.start('reviewer', attemptId, `review-${attemptId.slice(0, 13)}`), tasks);
        const current = await currentIdentity(tasks.get(taskId)!);
        if (automaticRequest && !automatic.get(taskId)?.enabled) throw new Error('Automatic review was disabled before delivery; inspect the reviewer session.');
        if (!reviews.assign(taskId, attemptId, {...pane, sessionId:attemptId}, attemptId, current)) {
          throw new Error('The review identity changed before handoff; inspect the reviewer session.');
        }
        return 'Review handoff queued to the exact reviewer session.';
      } catch (error) {
        const detail = error instanceof Error ? error.message : 'Reviewer launch was not confirmed.';
        reviews.launchFailed(taskId, attemptId, detail, true, snapshot);
        throw new Error(detail);
      }
    },
    async start(task: Task) {
      const name = workerName(task.id);
      try {
        const target = task.seat && task.worktreeId && task.paneKey
          ? (tasks.isReady(task.seat) ? {worktreeId:task.worktreeId, paneKey:task.paneKey}
            : await dispatch.start('worker', task.seat, name, task.worktreeId))
          : await dispatch.start('worker', task.id, name);
        if (!task.seat) {
          const seat = db.query<{path:string}, [string, string]>('SELECT path FROM forge_seats WHERE id=? AND project=?').get(task.id, id);
          if (seat) {
            try {
              await orca.confirmWorktree(target.worktreeId, seat.path);
              const baseline = await captureBaseline(seat.path);
              db.run('INSERT INTO forge_review_baselines(taskId,project,worktreeId,path,baseline) VALUES (?,?,?,?,?)',
                [task.id,id,target.worktreeId,seat.path,JSON.stringify(baseline)]);
            } catch (error) {
              console.warn('Review baseline unavailable:', error instanceof Error ? error.message : 'unconfirmed checkout');
            }
          }
        }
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
const orders = ['draft', 'approve', 'report', 'revise', 'feedback', 'close', 'review', 'review-feedback', 'auto-review'];
let navigating = false;
let draining = false;
let drainingAutomatic = false;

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
    if (pathname === '/api/workers/report') {
      if (req.headers.has('origin')) return data({error:'Native worker request required.'}, 403);
      const body = await json(req);
      const identity = typeof body?.session === 'string' ? access.authenticate(body.session, req.headers.get('authorization')) : null;
      const project = identity && projects.get(identity.project);
      const outcome = bounded(body?.outcome, 4000);
      if (!identity || !project || body?.cwd !== identity.path || typeof body.taskId !== 'string' || !outcome) {
        return data({error:'Invalid worker report or session.'}, 403);
      }
      return recordWorkerReport(db, identity, body.taskId, outcome)
        ? data({saved:true}) : data({error:'The assigned worker, checkout, or delivered task is not confirmed.'}, 409);
    }
    if (pathname === '/api/reviews/report') {
      if (req.headers.has('origin')) return data({error:'Native reviewer request required.'}, 403);
      const body = await json(req);
      const identity = typeof body?.session === 'string' ? access.authenticate(body.session, req.headers.get('authorization')) : null;
      const project = identity && projects.get(identity.project);
      const attemptId = body?.attemptId;
      const findings = bounded(body?.findings, 8000);
      const outcome = body?.outcome;
      if (!identity || !project || body?.cwd !== identity.path || typeof attemptId !== 'string' || !findings ||
          (outcome !== 'no_findings' && outcome !== 'changes_requested')) return data({error:'Invalid reviewer report or session.'}, 403);
      const row = db.query<{taskId:string}, [string, string, string]>(
        'SELECT taskId FROM forge_review_attempts WHERE project=? AND id=? AND reviewerSeat=?').get(project.id, attemptId, identity.session);
      const attempt = row && project.reviews.get(row.taskId, attemptId);
      const task = row && project.tasks.get(row.taskId);
      const binding = project.tasks.binding(identity.session);
      if (!attempt?.reviewer || !task || !binding || binding.worktreeId !== attempt.reviewer.worktreeId ||
          binding.paneKey !== attempt.reviewer.paneKey ||
          !db.query('SELECT 1 FROM forge_seats WHERE id=? AND project=? AND path=?').get(identity.session, identity.project, identity.path)) {
        return data({error:'The assigned reviewer session or checkout is not confirmed.'}, 409);
      }
      try {
        await project.orca.confirmWorktree(binding.worktreeId, identity.path);
        const [view] = await project.orca.snapshot([{id:`review-${attemptId}`, label:'Reviewer', role:'Reviewer', lifetime:'task', ...binding}]);
        if (!view?.canOpenTerminal) throw new Error('The reviewer pane is not confirmed.');
        const current = await project.currentIdentity(task);
        const saved = db.transaction(() => {
          project.reviews.stale(task.id, attemptId, current);
          if (!project.reviews.report(task.id, attemptId, attempt.reviewer!, findings, outcome as ReviewOutcome, current)) return false;
          db.run('DELETE FROM forge_review_slots WHERE id=? AND project=?', [attemptId, project.id]);
          return true;
        }).immediate();
        return saved ? data({saved:true}) : data({error:'Review, delivery, or change identity no longer matches.'}, 409);
      } catch (error) {
        return data({error:error instanceof Error ? error.message : 'Review evidence is unavailable.'}, 409);
      }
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
    if (action === 'auto-review') {
      if (typeof body.enabled !== 'boolean') return data({error:'Choose whether automatic review is enabled.'}, 400);
      const task = tasks.get(id);
      if (!task || task.state === 'closed') return data({error:'Task is not available in this project.'}, 409);
      const setting = project.automatic.setEnabled(id, body.enabled);
      return data({message:body.enabled ? 'One automatic review round enabled.' : 'Automatic review disabled.', setting});
    }
    if (action === 'review' || action === 'review-feedback') {
      const attemptId = body.attemptId;
      if (typeof attemptId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(attemptId)) {
        return data({error:'A stable review attempt ID is required.'}, 400);
      }
      try {
        if (action === 'review') return data({message:await project.requestReview(id, attemptId)});
        const task = tasks.get(id);
        const review = project.reviews.get(id, attemptId);
        if (!task || !review?.findings) return data({error:'Review findings are unavailable.'}, 409);
        const current = await project.currentIdentity(task);
        return project.reviews.routeFeedback(id, attemptId, attemptId, review.findings, current)
          ? data({message:'Review findings queued for the original worker and checkout.'})
          : data({error:'Review, worker or change identity no longer matches.'}, 409);
      } catch (error) { return data({error:error instanceof Error ? error.message : 'Review evidence unavailable.'}, 409); }
    }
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

async function drainAutomatic() {
  if (drainingAutomatic) return;
  drainingAutomatic = true;
  try {
    for (const project of projects.values()) {
      if (!project.ready()) continue;
      for (const setting of project.automatic.list()) {
        await advanceAutomaticReview(setting.taskId, {
          store:project.automatic,
          task:id => project.tasks.get(id),
          review:(id, attempt) => project.reviews.get(id, attempt),
          capacity:() => queue.capacity().active < config.concurrency,
          async launch(id, attempt) { await project.requestReview(id, attempt, true); },
          async verify(id, attempt) {
            const task = project.tasks.get(id);
            if (!task) throw new Error('Original worker is unavailable.');
            const current = await project.currentIdentity(task);
            if (project.reviews.get(id, attempt)?.state !== 'reported' || !project.reviews.current(id, attempt, current)) {
              throw new Error('Review or change identity no longer matches.');
            }
          },
          async feedback(id, attempt) {
            if (project.reviews.delivery(id, attempt)?.state === 'routed') {
              project.automatic.transition(id, attempt, 'feedback', 'finished');
              return;
            }
            const task = project.tasks.get(id);
            const review = project.reviews.get(id, attempt);
            if (!task || !review?.findings) throw new Error('Review findings or original worker are unavailable.');
            const current = await project.currentIdentity(task);
            db.transaction(() => {
              if (!project.automatic.get(id)?.enabled) throw new Error('Automatic review is disabled.');
              if (!project.reviews.routeFeedback(id, attempt, attempt, review.findings!, current)) {
                throw new Error('Review, worker or change identity no longer matches.');
              }
              if (!project.automatic.transition(id, attempt, 'feedback', 'finished')) {
                throw new Error('Automatic review state changed before feedback was recorded.');
              }
            }).immediate();
          },
        });
      }
    }
  } finally { drainingAutomatic = false; }
}

async function collect() {
  await Promise.all([...projects.values()].map(project => project.collect()));
  void drainHandoffs().catch(error => console.warn('Planner handoff queue paused:', error));
  void drainAutomatic().catch(error => console.warn('Automatic review queue paused:', error));
  void drain().catch(error => console.warn('Forge queue paused:', error));
  setTimeout(collect, 3_000);
}
console.log(`Software Forge: ${server.url}`);
void collect();
