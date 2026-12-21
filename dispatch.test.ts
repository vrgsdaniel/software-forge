import { expect, test } from 'bun:test';
import { dispatchRuntime } from './dispatch';
import type { Config } from './orca';

test('planner launch registers the checkout before issuing a shell-quoted command in that directory', async () => {
  const path = "/checkout/project's planner";
  const config: Config = {orca:'orca', project:{id:'alpha', label:'Alpha'}, units:[]};
  const calls: string[] = [];
  const runtime = dispatchRuntime(config, '/state/forge.sqlite', {
    async launchWorker(_name, prepare) {
      const command = prepare(path);
      calls.push(command);
      return {worktreeId:'alpha::tree', terminal:{handle:'handle', tabId:'tab'}};
    },
    async resumeTerminal() { throw new Error('unexpected resume'); },
    async resolveWorker() { return {worktreeId:'alpha::tree', paneKey:'tab:leaf'}; },
  }, {
    seat(id, checkout) { calls.push(`seat:${id}:${checkout}`); },
    isReady() { return true; },
  });
  expect(await runtime.start('planner', 'session', 'Planner')).toEqual({worktreeId:'alpha::tree', paneKey:'tab:leaf'});
  expect(calls[0]).toBe(`seat:session:${path}`);
  expect(calls[1]).toStartWith("cd -- '/checkout/project'\\''s planner' && exec bash ");
  expect(calls[1]).toContain(" '/state/forge.sqlite' 'alpha' 'session'");
});
