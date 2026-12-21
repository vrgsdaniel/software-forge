import { Database } from 'bun:sqlite';
import { taskQueue } from './tasks';
import { readWorkerCredentials } from './worker-access';

// omp supplies these APIs at runtime; only declare what this extension uses.
interface InboxContext {
  agent: { kind: string };
  sessionManager: { getSessionId(): string };
  cwd: string;
  isIdle(): boolean;
  hasPendingMessages(): boolean;
  ui: { notify(message: string, level: 'warning'): void };
}
interface ZodString {
  min(length: number): this;
  max(length: number): this;
  optional(): unknown;
}
interface ZodNumber {
  int(): this;
  positive(): this;
  optional(): unknown;
}
interface InboxAPI {
  on(event: 'session_start' | 'session_shutdown',
    handler: (event: unknown, ctx: InboxContext) => void | Promise<void>): void;
  on(event: 'tool_call',
    handler: (event: { toolName: string }) => void | { block: true; reason: string }): void;
  setActiveTools(tools: string[]): void | Promise<void>;
  sendUserMessage(text: string, options: { deliverAs: 'followUp'; attribution: 'agent' }): void | Promise<void>;
  zod: {
    string(): ZodString;
    number(): ZodNumber;
    object(properties: Record<string, unknown>): unknown;
  };
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    parameters: unknown;
    execute(id: string, args: { title: string; brief: string; taskId?: string; version?: number; attemptId?: string; outcome?: string; findings?: string },
      signal: unknown, update: unknown, ctx: InboxContext): Promise<{
      content: { type: 'text'; text: string }[];
      details: Record<string, unknown>;
    }>;
  }): void;
}

const pollInterval = 2_000;
type WorkerMessage = { id: number; text: string };

function workerInbox(pi: InboxAPI, seat: string, file: string, endpoint = '/api/inbox') {
  let stop: (() => void) | undefined;
  pi.on('session_start', (_event, ctx) => {
    if (ctx.agent.kind !== 'main' || ctx.sessionManager.getSessionId() !== seat || stop) return;
    let credentials;
    try { credentials = readWorkerCredentials(file); }
    catch {
      ctx.ui.notify('Forge inbox: worker credentials could not be loaded.', 'warning');
      return;
    }
    const { session, path, origin, token } = credentials;
    if (session !== seat || ctx.cwd !== path) return;

    const controller = new AbortController();
    const bound = () => !controller.signal.aborted && ctx.agent.kind === 'main' &&
      ctx.sessionManager.getSessionId() === session && ctx.cwd === path;
    let delivering = false;
    const idle = () => !delivering && ctx.isIdle() && !ctx.hasPendingMessages();
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
    const post = (order: 'pull' | 'ack', fields: { ready: boolean } | { messageId: number }) =>
      fetch(`${origin}${endpoint}/${order}`, {
        method: 'POST', headers, redirect: 'error',
        body: JSON.stringify({ session, cwd: path, ...fields }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4_000)]),
      });

    async function handoff(message: WorkerMessage) {
      delivering = true;
      try {
        await pi.sendUserMessage(message.text, { deliverAs: 'followUp', attribution: 'agent' });
        if (!bound()) return;
        const ack = await post('ack', { messageId: message.id });
        if (!ack.ok) throw new Error('Worker inbox acknowledgment failed.');
      } catch {
        if (bound()) ctx.ui.notify('Forge inbox: worker delivery is unconfirmed.', 'warning');
      } finally { delivering = false; }
    }

    let pending: WorkerMessage | null = null;
    let running = false;
    let warned = false;
    async function poll() {
      if (running || !bound()) return;
      running = true;
      try {
        const ready = pending === null && idle();
        const response = await post('pull', { ready });
        if (!response.ok) throw new Error('Worker inbox pull failed.');
        const { message }: { message: WorkerMessage | null } = await response.json();
        if (message !== null && (!ready || !message || !Number.isSafeInteger(message.id) || typeof message.text !== 'string')) {
          throw new Error('Unexpected worker inbox response.');
        }
        pending ??= message;
        if (pending && bound() && idle()) {
          // A claim received just as the worker became busy waits locally, but is never replayed.
          const claimed = pending;
          pending = null;
          void handoff(claimed);
        }
        warned = false;
      } catch {
        if (bound() && !warned) {
          warned = true;
          ctx.ui.notify('Forge inbox: worker inbox communication failed; any delivery in flight is unconfirmed.', 'warning');
        }
      } finally { running = false; }
    }
    const timer = setInterval(() => { void poll(); }, pollInterval);
    timer.unref();
    stop = () => { clearInterval(timer); controller.abort(); };
    void poll();
  });
  pi.on('session_shutdown', (_event, ctx) => {
    if (ctx.agent.kind !== 'main') return;
    stop?.();
    stop = undefined;
  });
}

export default function forgeInbox(pi: InboxAPI) {
  const { FORGE_SEAT: seat, FORGE_ROLE: role } = process.env;
  if (!seat) return;
  if (role === 'orchestrator' && process.env.FORGE_ORCHESTRATOR_CREDENTIALS) {
    workerInbox(pi, seat, process.env.FORGE_ORCHESTRATOR_CREDENTIALS, '/api/orchestrator/inbox');
    return;
  }
  if (role === 'reviewer') {
    const file = process.env.FORGE_WORKER_CREDENTIALS;
    if (!file) return;
    workerInbox(pi, seat, file);
    pi.on('tool_call', event => {
      if (event.toolName !== 'forge_review_report') return { block:true, reason:'Reviewers can only report findings.' };
    });
    const z = pi.zod;
    pi.registerTool({
      name:'forge_review_report', label:'Report review',
      description:'Record findings and outcome for the assigned review attempt.',
      parameters:z.object({attemptId:z.string().min(1), outcome:z.string().min(1).max(64), findings:z.string().min(1).max(8000)}),
      async execute(_id, args, _signal, _update, ctx) {
        const credentials = readWorkerCredentials(file);
        if (ctx.agent.kind !== 'main' || ctx.sessionManager.getSessionId() !== seat ||
            credentials.session !== seat || ctx.cwd !== credentials.path) throw new Error('Reviewer session or checkout does not match.');
        const response = await fetch(`${credentials.origin}/api/reviews/report`, {
          method:'POST', redirect:'error', signal:AbortSignal.timeout(10_000),
          headers:{'Content-Type':'application/json', Authorization:`Bearer ${credentials.token}`},
          body:JSON.stringify({session:seat, cwd:ctx.cwd, attemptId:args.attemptId, outcome:args.outcome, findings:args.findings}),
        });
        const result = await response.json() as {error?:string};
        if (!response.ok) throw new Error(result.error ?? 'Review report was not confirmed.');
        return {content:[{type:'text', text:'Review report recorded for this attempt.'}], details:{}};
      },
    });
    return;
  }
  if (role === 'worker') {
    const file = process.env.FORGE_WORKER_CREDENTIALS;
    if (!file) return;
    workerInbox(pi, seat, file);
    const z = pi.zod;
    pi.registerTool({
      name:'forge_worker_report', label:'Report task completion',
      description:'Report the outcome of your assigned task after completing your work.',
      parameters:z.object({taskId:z.string().min(1), outcome:z.string().min(1).max(4000)}),
      async execute(_id, args, _signal, _update, ctx) {
        const credentials = readWorkerCredentials(file);
        if (ctx.agent.kind !== 'main' || ctx.sessionManager.getSessionId() !== seat ||
            credentials.session !== seat || ctx.cwd !== credentials.path) throw new Error('Worker session or checkout does not match.');
        const response = await fetch(`${credentials.origin}/api/workers/report`, {
          method:'POST', redirect:'error', signal:AbortSignal.timeout(10_000),
          headers:{'Content-Type':'application/json', Authorization:`Bearer ${credentials.token}`},
          body:JSON.stringify({session:seat, cwd:ctx.cwd, taskId:args.taskId, outcome:args.outcome}),
        });
        const result = await response.json() as {error?:string};
        if (!response.ok) throw new Error(result.error ?? 'Worker report was not confirmed.');
        return {content:[{type:'text', text:'Worker report recorded for this task.'}], details:{}};
      },
    });
    return;
  }
  const { FORGE_DB: file, FORGE_PROJECT: project } = process.env;
  if (role !== 'planner' || !file || !project) return;
  const allowed = ['read', 'grep', 'glob', 'forge_plan', 'forge_revise'];
  let db: Database | undefined;
  let path: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  let running = false;
  function connect(ctx: InboxContext) {
    if (ctx.agent.kind !== 'main' || ctx.sessionManager.getSessionId() !== seat) {
      throw new Error('Forge planner session does not match its enrollment. Open the planner from the selected project in Forge.');
    }
    if (db && ctx.cwd === path) return db;
    if (db) throw new Error('Forge planner checkout changed. Reopen the planner from the selected project in Forge.');
    let connection: Database | undefined;
    try {
      connection = new Database(file, { readwrite: true, create: false });
      connection.run('PRAGMA busy_timeout=1000');
      if (!connection.query('SELECT 1 FROM forge_seats WHERE id=? AND project=? AND path=?').get(seat, project!, ctx.cwd)) {
        throw new Error('seat mismatch');
      }
    } catch {
      connection?.close();
      throw new Error('Forge planner enrollment could not be verified. Check the selected project, planner session and checkout, then reopen the planner from Forge.');
    }
    db = connection;
    path = ctx.cwd;
    return connection;
  }
  pi.on('tool_call', event => {
    if (!allowed.includes(event.toolName)) return { block: true, reason: 'Software Forge planners can inspect and propose plans, not implement them.' };
  });
  const z = pi.zod;
  pi.registerTool({
    name: 'forge_plan', label: 'Propose plan',
    description: 'Create a new plan for human approval. Do not include a task ID or version; use forge_revise for requested changes.',
    parameters: z.object({ title: z.string().min(1).max(80), brief: z.string().min(1).max(4000) }),
    async execute(_id, args, _signal, _update, ctx) {
      const connection = connect(ctx);
      const title = args.title.trim(), brief = args.brief.trim();
      if (!title || !brief) throw new Error('Title and brief are required.');
      taskQueue(connection, project).save(title, brief, seat);
      return { content: [{ type: 'text', text: 'Plan saved for approval in Factory Floor. No worker was started.' }], details: {} };
    },
  });
  pi.registerTool({
    name: 'forge_revise', label: 'Revise plan',
    description: 'Return a requested plan revision using the exact task ID and version supplied with the feedback.',
    parameters: z.object({ title: z.string().min(1).max(80), brief: z.string().min(1).max(4000),
      taskId: z.string().min(1), version: z.number().int().positive() }),
    async execute(_id, args, _signal, _update, ctx) {
      const connection = connect(ctx);
      const title = args.title.trim(), brief = args.brief.trim();
      if (!title || !brief) throw new Error('Title and brief are required.');
      if (!args.taskId || !args.version || !taskQueue(connection, project).revise(args.taskId, args.version, title, brief, seat)) {
        throw new Error('Revision no longer matches an outstanding request for this planner.');
      }
      return { content: [{ type: 'text', text: 'Revised plan saved for approval in Factory Floor. No worker was started.' }], details: {} };
    },
  });
  pi.on('session_start', async (_event, ctx) => {
    if (timer) return;
    let connection: Database;
    try {
      connection = connect(ctx);
      await pi.setActiveTools(allowed);
      const heartbeat = connection.query('UPDATE forge_seats SET heartbeat=? WHERE id=? AND project=? AND path=?');
      heartbeat.run(Date.now(), seat, project, path!);
    } catch {
      db?.close();
      db = undefined;
      path = undefined;
      ctx.ui.notify('Forge planner enrollment failed. Check the selected project, planner session and checkout, then reopen the planner from Forge.', 'warning');
      return;
    }
    const heartbeat = connection.query('UPDATE forge_seats SET heartbeat=? WHERE id=? AND project=? AND path=?');
    const claim = connection.query<{ id:number; text:string }, [string, string]>(`UPDATE forge_mail SET state='claimed'
      WHERE id=(SELECT id FROM forge_mail WHERE seat=? AND state='queued' ORDER BY id LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM forge_mail WHERE seat=? AND state='claimed') RETURNING id,text`);
    const received = connection.query("UPDATE forge_mail SET state='handed' WHERE id=? AND state='claimed'");
    timer = setInterval(async () => {
      if (ctx.agent.kind !== 'main' || ctx.sessionManager.getSessionId() !== seat || ctx.cwd !== path) return;
      try { heartbeat.run(Date.now(), seat, project, path!); } catch { return; }
      if (running || !ctx.isIdle() || ctx.hasPendingMessages()) return;
      running = true;
      try {
        const message = claim.get(seat, seat);
        if (!message) return;
        await pi.sendUserMessage(message.text, { deliverAs: 'followUp', attribution: 'agent' });
        if (db === connection) received.run(message.id);
      } catch (error) {
        if (db === connection) ctx.ui.notify(`Forge inbox: ${error instanceof Error ? error.message : 'unconfirmed delivery'}`, 'warning');
      } finally { running = false; }
    }, pollInterval);
    timer.unref();
  });
  pi.on('session_shutdown', (_event, ctx) => {
    if (ctx.agent.kind !== 'main') return;
    clearInterval(timer);
    db?.query('UPDATE forge_seats SET heartbeat=NULL WHERE id=? AND project=?').run(seat, project);
    db?.close();
    db = undefined;
    path = undefined;
    timer = undefined;
  });
}
