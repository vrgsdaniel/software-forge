import { Database } from 'bun:sqlite';
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { taskQueue } from './tasks';

export default function forgeInbox(pi: ExtensionAPI) {
  const { FORGE_DB: file, FORGE_PROJECT: project, FORGE_SEAT: seat, FORGE_ROLE: role } = process.env;
  if (!file || !project || !seat || (role !== 'planner' && role !== 'worker')) return;
  const allowed = ['read', 'grep', 'glob', 'forge_plan'];
  let db: Database | undefined;
  let timer: NodeJS.Timeout | undefined;
  let running = false;
  if (role === 'planner') {
    pi.on('tool_call', event => {
      if (!allowed.includes(event.toolName)) return { block: true, reason: 'Software Forge planners can inspect and propose plans, not implement them.' };
    });
    const z = pi.zod;
    pi.registerTool({
      name: 'forge_plan', label: 'Propose plan',
      description: 'Save a title and brief with acceptance criteria for human approval. For revisions include the exact task ID and version from its feedback.',
      parameters: z.object({ title: z.string().min(1).max(80), brief: z.string().min(1).max(4000),
        taskId: z.string().optional(), version: z.number().int().positive().optional() }),
      async execute(_id, args, _signal, _update, ctx) {
        if (!db || ctx.sessionManager.getSessionId() !== seat) throw new Error('This conversation is not the enrolled planner.');
        const title = args.title.trim(), brief = args.brief.trim();
        if (!title || !brief) throw new Error('Title and brief are required.');
        const queue = taskQueue(db, project);
        if (args.taskId != null || args.version != null) {
          if (!args.taskId || !args.version || !queue.revise(args.taskId, args.version, title, brief, seat)) {
            throw new Error('Revision no longer matches an outstanding request for this planner.');
          }
        } else queue.save(title, brief, seat);
        return { content: [{ type: 'text', text: 'Plan saved for approval in Factory Floor. No worker was started.' }], details: {} };
      },
    });
  }
  pi.on('session_start', async (_event, ctx) => {
    if (ctx.agent.kind !== 'main' || ctx.sessionManager.getSessionId() !== seat || timer) return;
    if (role === 'planner') await pi.setActiveTools(allowed);
    const connection = new Database(file, { create: false });
    connection.run('PRAGMA busy_timeout=1000');
    const identity = connection.query('SELECT 1 FROM forge_seats WHERE id=? AND project=? AND path=?');
    if (!identity.get(seat, project, ctx.cwd)) { connection.close(); return; }
    db = connection;
    const heartbeat = connection.query('UPDATE forge_seats SET heartbeat=? WHERE id=? AND project=?');
    const claim = connection.query<{ id:number; text:string }, [string, string]>(`UPDATE forge_mail SET state='claimed'
      WHERE id=(SELECT id FROM forge_mail WHERE seat=? AND state='queued' ORDER BY id LIMIT 1)
      AND NOT EXISTS (SELECT 1 FROM forge_mail WHERE seat=? AND state='claimed') RETURNING id,text`);
    const received = connection.query("UPDATE forge_mail SET state='handed' WHERE id=? AND state='claimed'");
    heartbeat.run(Date.now(), seat, project);
    timer = setInterval(async () => {
      if (ctx.sessionManager.getSessionId() !== seat) return;
      try { heartbeat.run(Date.now(), seat, project); } catch { return; }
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
    }, 2000);
    timer.unref();
  });
  pi.on('session_shutdown', (_event, ctx) => {
    if (ctx.agent.kind !== 'main') return;
    clearInterval(timer);
    db?.query('UPDATE forge_seats SET heartbeat=NULL WHERE id=? AND project=?').run(seat, project);
    db?.close();
    db = undefined;
    timer = undefined;
  });
}
