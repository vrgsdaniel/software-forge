import { expect, test } from 'bun:test';
import { orcaAdapter, unitView, type Config } from './orca';

const worktree = { id: 'repo::/example/pilot', repoId: 'repo', path: import.meta.dir, displayName: 'pilot', branch: 'refs/heads/pilot', isArchived: false };
const config: Config = {
  orca: 'orca.exe', environment: 'Ubuntu (WSL)', project: { id: 'repo', label: 'Pilot' }, units: [{
    id: 'worker', label: 'Worker', role: 'Builder', lifetime: 'task', worktreeId: worktree.id, paneKey: 'tab:leaf',
  }],
};
const unit = config.units[0];
const pane = { worktreeId: worktree.id, tabId: 'tab', leafId: 'leaf', handle: 'new-handle', agentIdentity: 'omp', verdict: 'live', connected: true, orphaned: false };
const agent = { agent: 'omp', kind: 'terminal', worktreeId: worktree.id, paneKey: 'tab:leaf', state: 'waiting' };

function runtime(terminalRows = [pane], receipt = { handle: pane.handle, tabId: pane.tabId, worktreeId: pane.worktreeId, navigated: true }) {
  const actions: string[][] = [];
  async function call<T>(args: string[]) {
    switch (args.slice(0, 2).join(' ')) {
      case 'worktree list': return { worktrees: [worktree] } as T;
      case 'terminal list': return { terminals: terminalRows } as T;
      case 'terminal switch': actions.push(args); return { focus: receipt } as T;
      default: throw new Error(`Unexpected operation ${args.join(' ')}`);
    }
  }
  return { actions, ...orcaAdapter(config, call) };
}

test('attention requires both a waiting report and that exact live omp pane', () => {
  expect(unitView(unit, worktree, [agent], [pane])).toMatchObject({ activity: 'waiting', canOpenTerminal: true });
  expect(unitView(unit, worktree, [agent], [{ ...pane, leafId: 'other-split' }])).toMatchObject({ activity: 'unknown', canOpenTerminal: false });
  expect(unitView(unit, worktree, [{ ...agent, state: 'done' }], [])).toMatchObject({ activity: 'unknown', canOpenTerminal: false });
  expect(unitView(unit, worktree, [], [pane])).toMatchObject({ activity: 'unknown', canOpenTerminal: true });
  expect(unitView(unit, worktree, [{ ...agent, state: 'done' }], [pane])).toMatchObject({ activity: 'idle' });
});

test('focus re-resolves a changed handle and refuses a different or ambiguous split', async () => {
  const exact = runtime();
  await exact.open('worker', 'terminal');
  expect(exact.actions).toEqual([['terminal', 'switch', '--terminal', 'new-handle', '--environment', 'Ubuntu (WSL)', '--json']]);
  for (const panes of [[{ ...pane, leafId: 'other-split' }], [pane, pane]]) {
    const mismatched = runtime(panes);
    await expect(mismatched.open('worker', 'terminal')).rejects.toThrow('No exact live omp pane');
    expect(mismatched.actions).toEqual([]);
  }
});

test('success requires Orca to confirm both focus and the target', async () => {
  const wrongTab = runtime([pane], { ...pane, tabId: 'other', navigated: true });
  const notNavigated = runtime([pane], { ...pane, navigated: false });
  await expect(wrongTab.open('worker', 'terminal')).rejects.toThrow('did not confirm focus');
  await expect(notNavigated.open('worker', 'terminal')).rejects.toThrow('did not confirm focus');
});

test('worktree confirmation requires one exact project checkout', async () => {
  const exact = runtime();
  await exact.confirmWorktree(worktree.id, worktree.path);
  await expect(exact.confirmWorktree(worktree.id, '/other')).rejects.toThrow('not confirmed');
  const duplicate = orcaAdapter(config, async <T>() => ({worktrees:[worktree, worktree]}) as T);
  await expect(duplicate.confirmWorktree(worktree.id, worktree.path)).rejects.toThrow('not confirmed');
});

test('only an unambiguous matching agent and live pane establish activity', () => {
  for (const invalid of [
    { ...pane, connected: false }, { ...pane, orphaned: true }, { ...pane, verdict: 'dead' },
    { ...pane, agentIdentity: 'other' }, { ...pane, handle: '' }, { ...pane, worktreeId: 'other' },
  ]) {
    expect(unitView(unit, worktree, [agent], [invalid])).toMatchObject({ activity: 'unknown', canOpenTerminal: false });
  }
  for (const agents of [
    [agent, agent], [{ ...agent, kind: 'chat' }], [{ ...agent, agent: 'other' }],
    [{ ...agent, paneKey: 'other' }], [{ ...agent, state: 'unrecognized' }],
  ]) {
    expect(unitView(unit, worktree, agents, [pane])).toMatchObject({ activity: 'unknown', canOpenTerminal: true });
  }
  expect(unitView(unit, undefined, [agent], [pane])).toMatchObject({
    worktree: null, activity: 'unknown', canOpenTerminal: false, canOpenDiff: false,
  });
  for (const state of ['blocked', 'permission']) {
    expect(unitView(unit, worktree, [{ ...agent, state }], [pane]).activity).toBe('waiting');
  }
});

test('snapshot scopes inventory to active project worktrees and queries each only once', async () => {
  const second = { ...unit, id: 'second', paneKey: 'other:leaf' };
  const missing = { ...unit, id: 'missing', worktreeId: 'repo::/missing' };
  const calls: string[][] = [];
  const adapter = orcaAdapter({ ...config, environment: undefined, units: [unit, second, missing] }, async <T>(args: string[]) => {
    calls.push(args);
    switch (args.slice(0, 2).join(' ')) {
      case 'worktree list': return { worktrees: [worktree, { ...worktree, id: missing.worktreeId, isArchived: true }] } as T;
      case 'agent list': return { agents: [agent] } as T;
      case 'terminal list': return { terminals: [pane] } as T;
      default: throw new Error(`Unexpected operation ${args.join(' ')}`);
    }
  });
  const rows = await adapter.snapshot();
  expect(rows.map(row => [row.id, row.activity, row.canOpenDiff])).toEqual([
    ['worker', 'waiting', true], ['second', 'unknown', true], ['missing', 'unknown', false],
  ]);
  expect(calls.filter(args => args[0] === 'terminal')).toEqual([
    ['terminal', 'list', '--worktree', `id:${worktree.id}`, '--environment', 'local', '--json'],
  ]);
  expect(calls).toContainEqual(['worktree', 'list', '--repo', 'id:repo', '--environment', 'local', '--json']);
});

test('open rejects unenrolled units and unavailable worktrees before navigating', async () => {
  const calls: string[][] = [];
  const adapter = orcaAdapter(config, async <T>(args: string[]) => {
    calls.push(args);
    return { worktrees: [{ ...worktree, repoId: 'other' }, { ...worktree, isArchived: true }] } as T;
  });
  await expect(adapter.open('stranger', 'diff')).rejects.toThrow('Unit not enrolled');
  expect(calls).toEqual([]);
  await expect(adapter.open('worker', 'terminal')).rejects.toThrow('worktree is not available');
  expect(calls.map(args => args.slice(0, 2))).toEqual([['worktree', 'list']]);
});

test('diff navigation verifies the worktree and reports only opened files', async () => {
  const calls: string[][] = [];
  let result = { worktree: `id:${worktree.id}`, opened: [{ opened: true }, { opened: false }, { opened: true }] };
  const adapter = orcaAdapter(config, async <T>(args: string[]) => {
    calls.push(args);
    if (args[0] === 'worktree') return { worktrees: [worktree] } as T;
    return result as T;
  });
  expect(await adapter.open('worker', 'diff')).toBe('Orca opened 2 changed-file diffs.');
  expect(calls[1]).toEqual(['file', 'open-changed', '--worktree', `id:${worktree.id}`, '--mode', 'diff', '--focus', '--environment', 'Ubuntu (WSL)', '--json']);
  result = { ...result, opened: [{ opened: true }] };
  expect(await adapter.open('worker', 'diff')).toBe('Orca opened 1 changed-file diff.');
  result = { ...result, opened: [{ opened: false }] };
  expect(await adapter.open('worker', 'diff')).toBe('Orca opened no diffs in this worktree.');
  result = { ...result, worktree: 'id:other' };
  await expect(adapter.open('worker', 'diff')).rejects.toThrow('did not confirm the requested diff worktree');
});

test('terminal focus rejects a receipt for a different handle or worktree', async () => {
  for (const receipt of [
    { ...pane, handle: 'old-handle', navigated: true },
    { ...pane, worktreeId: 'other', navigated: true },
  ]) {
    await expect(runtime([pane], receipt).open('worker', 'terminal')).rejects.toThrow('did not confirm focus');
  }
});

test('new work creates a checkout; resume opens only the original checkout and resolves the issued pane', async () => {
  const calls: string[][] = [];
  const adapter = orcaAdapter(config, async <T>(args: string[]) => {
    calls.push(args);
    switch (args.slice(0, 2).join(' ')) {
      case 'worktree create': return {worktree} as T;
      case 'worktree list': return {worktrees:[worktree]} as T;
      case 'terminal create': return {terminal:{...pane,leafId:null}} as T;
      case 'terminal list': return {terminals:[{...pane, handle:'other'},pane]} as T;
      default: throw new Error('Unexpected Orca command.');
    }
  });
  const created = await adapter.launchWorker('forge-example', path => {
    expect(path).toBe(worktree.path);
    return 'exec worker';
  });
  expect(calls.filter(args => args[0] === 'worktree' && args[1] === 'create')).toHaveLength(1);
  expect(await adapter.resolveWorker(created.worktreeId, created.terminal)).toEqual({worktreeId:worktree.id,paneKey:'tab:leaf'});
  calls.length = 0;
  const resumed = await adapter.resumeTerminal(worktree.id, 'forge-example', () => 'exec resume');
  expect(calls.map(args => args.slice(0, 2).join(' '))).toEqual(['worktree list','terminal create']);
  expect(resumed.worktreeId).toBe(created.worktreeId);
  expect(await adapter.resolveWorker(worktree.id, {...resumed.terminal, tabId:'wrong'})).toBeNull();
});
