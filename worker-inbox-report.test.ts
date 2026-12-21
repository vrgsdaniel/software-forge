import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import forgeInbox from './inbox';

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;
const dirs: string[] = [];
afterEach(() => {
  for (const key of ['FORGE_SEAT', 'FORGE_ROLE', 'FORGE_WORKER_CREDENTIALS']) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
  globalThis.fetch = originalFetch;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive:true, force:true });
});

const session = '12345678-1234-1234-1234-123456789abc';
const credentials = { session, project:'project', path:'/checkout/project', origin:'http://127.0.0.1:1234', token:'a'.repeat(43) };

function setup(saved = credentials) {
  const dir = mkdtempSync(join(tmpdir(), 'forge-worker-report-')); dirs.push(dir);
  const file = join(dir, 'credentials.json');
  writeFileSync(file, JSON.stringify(saved), { mode:0o600 });
  Object.assign(process.env, { FORGE_SEAT:session, FORGE_ROLE:'worker', FORGE_WORKER_CREDENTIALS:file });
  const tools: Record<string, { execute: (...args: never[]) => Promise<unknown> }> = {};
  const events: string[] = [];
  const scalar = { min() { return this; }, max() { return this; } };
  const api = {
    on(event: string) { events.push(event); },
    registerTool(tool: { name: string; execute: (...args: never[]) => Promise<unknown> }) { tools[tool.name] = tool; },
    zod: { string:() => scalar, object:(properties: unknown) => properties },
  };
  forgeInbox(api as unknown as Parameters<typeof forgeInbox>[0]);
  const ctx = { agent:{kind:'main'}, sessionManager:{getSessionId:() => session}, cwd:credentials.path };
  const report = (context = ctx) => tools.forge_worker_report.execute('call' as never,
    {taskId:'task-1', outcome:'Completed'} as never, undefined as never, undefined as never, context as never);
  return { ctx, report, events };
}

test('worker reports completion using scoped credentials without restricting tools', async () => {
  const { report, events } = setup();
  let request: { url: string; options: RequestInit } | undefined;
  globalThis.fetch = (async (url: string | URL | Request, options?: RequestInit) => {
    request = { url:String(url), options:options! };
    return Response.json({ ok:true });
  }) as typeof fetch;
  const result = await report();
  expect(request?.url).toBe(`${credentials.origin}/api/workers/report`);
  expect(request?.options.method).toBe('POST');
  expect(request?.options.redirect).toBe('error');
  expect(request?.options.headers).toEqual({ 'Content-Type':'application/json', Authorization:`Bearer ${credentials.token}` });
  expect(JSON.parse(request!.options.body as string)).toEqual({ session, cwd:credentials.path, taskId:'task-1', outcome:'Completed' });
  expect(result).toEqual({ content:[{type:'text', text:'Worker report recorded for this task.'}], details:{} });
  expect(events).not.toContain('tool_call');
});

test('worker rejects mismatched agent, session, credential session, or checkout before posting', async () => {
  const { ctx, report } = setup();
  let called = false;
  globalThis.fetch = (async () => { called = true; return Response.json({}); }) as unknown as typeof fetch;
  for (const context of [
    { ...ctx, agent:{kind:'subagent'} },
    { ...ctx, sessionManager:{getSessionId:() => 'other'} },
    { ...ctx, cwd:'/checkout/other' },
  ]) await expect(report(context)).rejects.toThrow('Worker session or checkout does not match.');
  const other = setup({ ...credentials, session:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' });
  await expect(other.report()).rejects.toThrow('Worker session or checkout does not match.');
  expect(called).toBe(false);
});

test('worker does not claim delivery when the report endpoint fails', async () => {
  const { report } = setup();
  globalThis.fetch = (async () => Response.json({ error:'Task is not assigned' }, { status:403 })) as unknown as typeof fetch;
  await expect(report()).rejects.toThrow('Task is not assigned');
  globalThis.fetch = (async () => { throw new Error('Network failed'); }) as unknown as typeof fetch;
  await expect(report()).rejects.toThrow('Network failed');
});
