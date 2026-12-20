import { expect, test } from 'bun:test';
import { orcaAdapter, unitView, type Config } from './orca';

const worktree = { id: 'repo::/example/pilot', repoId: 'repo', displayName: 'pilot', branch: 'refs/heads/pilot', isArchived: false };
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
