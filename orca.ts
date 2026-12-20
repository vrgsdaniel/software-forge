export type Unit = {
  id: string;
  label: string;
  role: string;
  lifetime: 'persistent' | 'task';
  worktreeId: string;
  paneKey: string;
};

export type Config = {
  orca: string;
  environment?: string;
  project: { id: string; label: string };
  units: Unit[];
};

type Worktree = { id: string; repoId: string; displayName: string; branch: string; isArchived: boolean };
type Agent = { agent: string; kind: string; state: string; worktreeId: string; paneKey: string };
type Terminal = {
  worktreeId: string; handle: string; tabId: string; leafId: string;
  agentIdentity: string; verdict: string; connected: boolean; orphaned: boolean;
};

type Status = 'idle' | 'working' | 'waiting' | 'unknown';
const states: Readonly<Record<string, Status>> = {
  working: 'working', done: 'idle', idle: 'idle', waiting: 'waiting', blocked: 'waiting', permission: 'waiting',
};

export type UnitView = Pick<Unit, 'id' | 'label' | 'role' | 'lifetime'> & {
  worktree: string | null;
  activity: Status;
  canOpenTerminal: boolean;
  canOpenDiff: boolean;
};

function livePane(unit: Unit, terminals: Terminal[]) {
  const matches = terminals.filter(t => t.worktreeId === unit.worktreeId && t.agentIdentity === 'omp' &&
    t.verdict === 'live' && t.connected && !t.orphaned && t.handle &&
    `${t.tabId}:${t.leafId}` === unit.paneKey);
  return matches.length === 1 ? matches[0] : undefined;
}

export function unitView(unit: Unit, worktree?: Worktree, agents: Agent[] = [], terminals: Terminal[] = []): UnitView {
  const pane = worktree && livePane(unit, terminals);
  const observed = pane && agents.filter(a => a.kind === 'terminal' && a.agent === 'omp' &&
    a.worktreeId === unit.worktreeId && a.paneKey === unit.paneKey);
  return {
    id: unit.id, label: unit.label, role: unit.role, lifetime: unit.lifetime,
    worktree: worktree?.displayName ?? null,
    activity: observed && observed.length === 1 && Object.hasOwn(states, observed[0].state)
      ? states[observed[0].state] : 'unknown',
    canOpenTerminal: Boolean(pane), canOpenDiff: Boolean(worktree),
  };
}

type Call = <T>(args: string[]) => Promise<T>;

export function orcaAdapter(config: Config, run: Call) {
  const call: Call = args => run([...args, '--environment', config.environment ?? 'local', '--json']);
  const worktrees = async () => (await call<{ worktrees: Worktree[] }>([
    'worktree', 'list', '--repo', `id:${config.project.id}`,
  ])).worktrees.filter(w => w.repoId === config.project.id && w.isArchived === false);
  const terminals = async (id: string) => (await call<{ terminals: Terminal[] }>([
    'terminal', 'list', '--worktree', `id:${id}`,
  ])).terminals;

  return {
    async snapshot() {
      const [treeRows, { agents }] = await Promise.all([worktrees(), call<{ agents: Agent[] }>(['agent', 'list'])]);
      const trees = new Map(treeRows.map(w => [w.id, w]));
      const ids = new Set(config.units.map(u => u.worktreeId).filter(id => trees.has(id)));
      const panes = new Map(await Promise.all([...ids].map(async id => [id, await terminals(id)] as const)));
      return config.units.map(u => unitView(u, trees.get(u.worktreeId), agents, panes.get(u.worktreeId)));
    },
    async open(unitId: string, action: 'terminal' | 'diff') {
      const unit = config.units.find(u => u.id === unitId);
      if (!unit) throw new Error('Unit not enrolled.');
      if (!(await worktrees()).some(w => w.id === unit.worktreeId)) throw new Error('Enrolled worktree is not available in Orca.');
      if (action === 'terminal') {
        const pane = livePane(unit, await terminals(unit.worktreeId));
        if (!pane) throw new Error('No exact live omp pane. Open it in Orca or update its binding.');
        const { focus } = await call<{ focus?: { handle: string; tabId: string; worktreeId: string; navigated: boolean } }>([
          'terminal', 'switch', '--terminal', pane.handle,
        ]);
        if (!focus?.navigated || focus.handle !== pane.handle || focus.tabId !== pane.tabId || focus.worktreeId !== unit.worktreeId) {
          throw new Error('Orca did not confirm focus on the enrolled terminal.');
        }
        return 'Opened the enrolled omp terminal in Orca.';
      }
      const selector = `id:${unit.worktreeId}`;
      const { opened, worktree } = await call<{ opened: { opened: boolean }[]; worktree: string }>([
        'file', 'open-changed', '--worktree', selector, '--mode', 'diff', '--focus',
      ]);
      if (worktree !== selector) throw new Error('Orca did not confirm the requested diff worktree.');
      const count = opened.filter(row => row.opened).length;
      return count ? `Orca opened ${count} changed-file ${count === 1 ? 'diff' : 'diffs'}.` : 'Orca opened no diffs in this worktree.';
    },
  };
}

export function orcaCommand(executable: string): Call {
  return async <T>(args: string[]) => {
    const process = Bun.spawn([executable, ...args], { stdout: 'pipe', stderr: 'ignore', timeout: 10_000 });
    const [exit, text] = await Promise.all([process.exited, new Response(process.stdout).text()]);
    if (exit !== 0) throw new Error(`Orca ${args.slice(0, 2).join(' ')} failed (exit ${exit}).`);
    const reply = JSON.parse(text) as { ok?: boolean; result?: T };
    if (reply.ok !== true || reply.result == null) throw new Error('Orca did not return a successful result.');
    return reply.result;
  };
}
