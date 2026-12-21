import { join } from 'node:path';
import type { Config, TerminalReceipt, Unit } from './orca';
import type { WorkerAccess } from './worker-access';

type Binding = Pick<Unit, 'worktreeId' | 'paneKey'>;
interface OrcaDispatch {
  launchWorker(name: string, prepare: (path: string) => string): Promise<{worktreeId:string; terminal:TerminalReceipt}>;
  resumeTerminal(worktreeId: string, name: string, prepare: (path: string) => string): Promise<{worktreeId:string; terminal:TerminalReceipt}>;
  resolveWorker(worktreeId: string, terminal: TerminalReceipt): Promise<Binding | null>;
}
const shellArg = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

export function dispatchRuntime(config: Config, dbPath: string, orca: OrcaDispatch,
    seats: { seat(id: string, path: string): void; isReady(id: string): boolean },
    access?: Pick<WorkerAccess, 'prepare'>) {
  async function requireFree(session: string) {
    const process = Bun.spawn(['omp', 'session', 'lease', '--json', '--', session], {stdout:'pipe', stderr:'ignore', timeout:5000});
    const [exit, text] = await Promise.all([process.exited, new Response(process.stdout).text()]);
    if (exit !== 0) throw new Error('Could not verify the native omp session lease.');
    const {held, unknown} = JSON.parse(text);
    if (!Array.isArray(held) || !Array.isArray(unknown) || held.includes(session) || unknown.includes(session)) {
      throw new Error('This exact omp session is still held or cannot be verified. No replacement was launched.');
    }
  }
  async function start(role: 'planner' | 'worker' | 'orchestrator', session: string, name: string, existing?: string) {
    const worker = role !== 'planner' ? access : undefined;
    if (role !== 'planner' && !worker) throw new Error(`${role === 'worker' ? 'Worker inbox' : 'Orchestrator'} transport is not configured.`);
    if (existing) await requireFree(session);
    const script = join(import.meta.dir, `${role}.sh`);
    const prepare = (path: string) => {
      seats.seat(session, path);
      const args = worker
        ? [script, worker.prepare(session, config.project.id, path), session]
        : [script, dbPath, config.project.id, session];
      if (existing && role === 'worker') args.push('resume');
      return `cd -- ${shellArg(path)} && exec bash ${args.map(shellArg).join(' ')}`;
    };
    const issued = existing ? await orca.resumeTerminal(existing, name, prepare) : await orca.launchWorker(name, prepare);
    const deadline = Date.now() + 20_000;
    do {
      if (seats.isReady(session)) {
        const binding = await orca.resolveWorker(issued.worktreeId, issued.terminal);
        if (binding) return binding;
      }
      await Bun.sleep(350);
    } while (Date.now() < deadline);
    throw new Error('Orca did not confirm the exact omp pane and its inbox. Check the planner or worker session and checkout in Orca, then reopen it from Forge.');
  }
  return { start };
}
