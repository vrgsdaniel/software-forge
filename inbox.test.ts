import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import forgeInbox from './inbox';
import { taskQueue } from './tasks';

const original = { ...process.env };
const dirs: string[] = [];
afterEach(() => {
  for (const key of ['FORGE_SEAT', 'FORGE_ROLE', 'FORGE_DB', 'FORGE_PROJECT']) {
    if (original[key] === undefined) delete process.env[key];
    else process.env[key] = original[key];
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive:true, force:true });
});

function setup(project = 'alpha', enrolled = true) {
  const dir = mkdtempSync(join(tmpdir(), 'forge-planner-')); dirs.push(dir);
  const file = join(dir, 'forge.sqlite');
  const db = new Database(file);
  const queue = taskQueue(db, 'alpha');
  taskQueue(db, 'beta');
  if (enrolled) queue.seat('planner', '/checkout/alpha');
  Object.assign(process.env, { FORGE_SEAT:'planner', FORGE_ROLE:'planner', FORGE_DB:file, FORGE_PROJECT:project });
  const handlers: Record<string, (event: never, ctx: never) => unknown> = {};
  const tools: Record<string, { execute: (...args: never[]) => Promise<unknown> }> = {};
  const scalar = { min() { return this; }, max() { return this; }, int() { return this; }, positive() { return this; }, optional() { return this; } };
  const api = {
    on(event: string, handler: (event: never, ctx: never) => unknown) { handlers[event] = handler; },
    registerTool(value: { name:string; execute: (...args: never[]) => Promise<unknown> }) { tools[value.name] = value; },
    setActiveTools() {}, sendUserMessage() {},
    zod: { string:() => scalar, number:() => scalar, object:() => ({}) },
  };
  forgeInbox(api as unknown as Parameters<typeof forgeInbox>[0]);
  const warnings: string[] = [];
  const ctx = { agent:{kind:'main'}, sessionManager:{getSessionId:() => 'planner'}, cwd:'/checkout/alpha',
    isIdle:() => true, hasPendingMessages:() => false, ui:{notify:(message: string) => warnings.push(message)} };
  const start = () => handlers.session_start(undefined as never, ctx as never);
  const stop = () => handlers.session_shutdown(undefined as never, ctx as never);
  const save = (args: object, context = ctx) => tools.forge_plan.execute('call' as never, args as never, undefined as never, undefined as never, context as never);
  const revise = (args: object) => tools.forge_revise.execute('call' as never, args as never, undefined as never, undefined as never, ctx as never);
  return { db, queue, ctx, warnings, start, stop, save, revise, file, handlers };
}

test('enrolled planner saves to its project and revises only the requested version', async () => {
  const p = setup();
  try {
    await p.start();
    await p.save({title:'Plan', brief:'Acceptance criteria'});
    const task = p.queue.list()[0]!;
    expect(p.handlers.tool_call({toolName:'bash'} as never, p.ctx as never)).toMatchObject({block:true});
    expect(p.handlers.tool_call({toolName:'read'} as never, p.ctx as never)).toBeUndefined();
    expect(task).toMatchObject({title:'Plan', planner:'planner', revision:1});
    expect(taskQueue(p.db, 'beta').list()).toEqual([]);
    expect(p.queue.requestRevision(task.id, 1, 'Change it', 'planner')).toBe(true);
    await expect(p.revise({title:'New', brief:'Updated', taskId:task.id, version:2})).rejects.toThrow('Revision no longer matches');
    await expect(p.revise({title:'New', brief:'Updated', taskId:'wrong', version:1})).rejects.toThrow('Revision no longer matches');
    await p.revise({title:'New', brief:'Updated', taskId:task.id, version:1});
    expect(p.queue.get(task.id)).toMatchObject({title:'New', revision:2, state:'draft'});
    await p.save({title:'Another plan', brief:'New criteria', version:1});
    expect(p.queue.list().find(item => item.title === 'Another plan')).toMatchObject({state:'draft', revision:1});
  } finally { p.stop(); p.db.close(); }
});

test('tool verifies the seat even when startup has not initialized its connection', async () => {
  const p = setup();
  try {
    await p.save({title:'Plan', brief:'Brief'});
    expect(p.queue.list()).toHaveLength(1);
  } finally { p.stop(); p.db.close(); }
});

test('missing or mismatched enrollment and session cannot save across projects', async () => {
  for (const project of ['alpha', 'beta']) {
    const p = setup(project, project !== 'alpha');
    try {
      await p.start();
      expect(p.warnings[0]).toContain('Check the selected project');
      await expect(p.save({title:'Plan', brief:'Brief'})).rejects.toThrow('enrollment could not be verified');
      expect(p.queue.list()).toEqual([]);
      expect(taskQueue(p.db, 'beta').list()).toEqual([]);
    } finally { p.stop(); p.db.close(); }
  }
  const p = setup();
  try {
    await p.start();
    await expect(p.save({title:'Plan', brief:'Brief'}, {...p.ctx, cwd:'/checkout/beta'})).rejects.toThrow('checkout changed');
    await expect(p.save({title:'Plan', brief:'Brief'}, {...p.ctx, sessionManager:{getSessionId:() => 'other'}})).rejects.toThrow('session does not match');
    await expect(p.save({title:'Plan', brief:'Brief'}, {...p.ctx, agent:{kind:'subagent'}})).rejects.toThrow('session does not match');
    expect(p.queue.list()).toEqual([]);
  } finally { p.stop(); p.db.close(); }
});

test('database initialization failures explain recovery without exposing paths', async () => {
  const p = setup('beta');
  p.db.close();
  rmSync(p.file);
  try {
    await p.start();
    expect(p.warnings[0]).toContain('reopen the planner');
    expect(p.warnings[0]).not.toContain(p.file);
    await expect(p.save({title:'Plan', brief:'Brief'})).rejects.toThrow('enrollment could not be verified');
  } finally { p.stop(); }
});
