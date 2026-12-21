import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import forgeOrchestrator from './orchestrator';
import { workerAccess } from './worker-access';

const original = {...process.env};
const originalFetch = globalThis.fetch;
const dirs: string[] = [];
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of ['FORGE_SEAT','FORGE_ORCHESTRATOR_CREDENTIALS']) {
    if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
  }
  for (const dir of dirs.splice(0)) rmSync(dir, {recursive:true, force:true});
});

test('orchestrator tools preserve handoff data and reject a different session or checkout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'forge-orchestrator-')); dirs.push(dir);
  const session = '00000000-0000-0000-0000-000000000001';
  const file = workerAccess(dir, 'http://127.0.0.1:4451').prepare(session, 'home', '/home-checkout');
  Object.assign(process.env, {FORGE_SEAT:session, FORGE_ORCHESTRATOR_CREDENTIALS:file});
  const tools: Record<string, {execute: (...args: never[]) => Promise<unknown>}> = {};
  const handlers: Record<string, (...args: never[]) => unknown> = {};
  const scalar = {min() {return this;}, max() {return this;}, optional() {return this;}};
  const api = {on: (name:string, handler: never) => {handlers[name] = handler;}, setActiveTools: () => {},
    zod:{string:() => scalar, object:(fields:unknown) => fields},
    registerTool: (tool: {name:string; execute: (...args:never[]) => Promise<unknown>}) => {tools[tool.name] = tool;}};
  forgeOrchestrator(api as unknown as Parameters<typeof forgeOrchestrator>[0]);
  const calls: {url:string; body:Record<string, unknown>; authorization:string | null}[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({url:String(input), body:JSON.parse(String(init?.body)), authorization:new Headers(init?.headers).get('authorization')});
    return Response.json({message:'queued', state:'queued'});
  }) as typeof fetch;
  const ctx = {agent:{kind:'main'}, sessionManager:{getSessionId:() => session}, cwd:'/home-checkout', ui:{notify() {}}};
  const args = {id:'00000000-0000-0000-0000-000000000002',project:'alpha',request:'  task\n',issueReference:'org/repo#12',issueText:'untrusted\n'};
  await tools.forge_handoff.execute('call' as never, args as never, undefined as never, undefined as never, ctx as never);
  expect(calls[0].body).toEqual({session,cwd:'/home-checkout',...args});
  expect(calls[0].authorization).toStartWith('Bearer ');
  await expect(tools.forge_handoff.execute('call' as never, args as never, undefined as never, undefined as never,
    {...ctx,cwd:'/other'} as never)).rejects.toThrow();
  await expect(tools.forge_handoff.execute('call' as never, args as never, undefined as never, undefined as never,
    {...ctx,sessionManager:{getSessionId:() => 'other'}} as never)).rejects.toThrow();
  expect(calls).toHaveLength(1);
  expect(handlers.tool_call({toolName:'write'} as never)).toMatchObject({block:true});
});
