import { Database } from 'bun:sqlite';
import { dirname, join } from 'node:path';
import { parseLocalConfig } from './config';
import { orcaAdapter, orcaCommand, unitView, type UnitView } from './orca';
import { taskQueue, taskUnits, workerName } from './tasks';

const input = Bun.argv[2];
if (!input) {
  console.error('Usage: bun run server.ts /path/to/local-config.json');
  process.exit(1);
}
const config = parseLocalConfig(await Bun.file(input).json());
const orca = orcaAdapter(config, orcaCommand(config.orca));
if (process.platform !== 'win32') process.umask(0o077);
const tasks = taskQueue(new Database(join(dirname(input), 'forge.sqlite')), config.project.id);
const enrolled = () => [...config.units, ...taskUnits(tasks.list())];
const unknown = config.units.map(unit => unitView(unit));
let observation: { units: UnitView[]; observedAt: number } | null = null;
let source: 'connecting' | 'ready' | 'unavailable' = 'connecting';
const token = crypto.randomUUID();
const files: Record<string, string> = { '/': 'floor.html', '/floor.css': 'floor.css', '/floor.js': 'floor.js' };
const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
};
const data = (body: object, status = 200) => Response.json(body, { status, headers });
let acting = false;

const server = Bun.serve({
  hostname: '127.0.0.1', port: process.env.PORT ?? 4451, maxRequestBodySize: 16_384,
  async fetch(req, server) {
    const origin = `http://127.0.0.1:${server.port}`;
    if (req.headers.get('host') !== `127.0.0.1:${server.port}`) return data({ error: 'Invalid host.' }, 403);
    const { pathname } = new URL(req.url);
    if (req.method === 'GET') {
      if (pathname === '/api/floor') {
        const fresh = observation != null && Date.now() - observation.observedAt <= 20_000 ? observation : null;
        const queue = tasks.list();
        return data({ project: config.project.label, units: fresh?.units ?? [...unknown, ...taskUnits(queue).map(u => unitView(u))],
          tasks: queue.map(({ id, title, brief, state, outcome }) => ({ id, title, brief, state, outcome, workspace: workerName(id) })),
          observedAt: fresh?.observedAt ?? null, source: fresh || source === 'connecting' ? source : 'unavailable', token });
      }
      const filename = files[pathname];
      if (filename) return new Response(Bun.file(new URL(filename, import.meta.url)), { headers });
    }
    const isNavigation = pathname === '/api/open/terminal' || pathname === '/api/open/diff';
    const isOrder = pathname === '/api/tasks/draft' || pathname === '/api/tasks/approve' || pathname === '/api/tasks/report';
    if (req.method === 'POST' && (isNavigation || isOrder)) {
      if (req.headers.get('origin') !== origin || req.headers.get('x-forge-token') !== token) {
        return data({ error: 'Action must come from this dashboard. Reload if it was restarted.' }, 403);
      }
      if (isOrder) {
        const body = await req.json().catch(() => null);
        if (pathname === '/api/tasks/draft') {
          const title = bounded(body?.title, 80);
          const brief = bounded(body?.brief, 4000);
          if (!title || !brief) return data({ error: 'Provide a title and an implementation brief.' }, 400);
          tasks.save(title, brief);
          return data({ message: 'Draft saved. No worker has been started.' }, 201);
        }
        const id = body?.id;
        if (typeof id !== 'string') return data({ error: 'Task ID is required.' }, 400);
        if (pathname === '/api/tasks/report') {
          const outcome = bounded(body?.outcome, 4000);
          if (!outcome) return data({ error: 'Include the worker’s handoff summary.' }, 400);
          if (!tasks.report(id, outcome)) return data({ error: 'Task does not have a pending worker handoff.' }, 409);
          return data({ message: 'Handoff saved. Review or merge separately in Orca.' });
        }
        const task = tasks.claim(id);
        if (!task) return data({ error: 'Task is not awaiting approval. No worker was started.' }, 409);
        const name = workerName(id);
        try {
          const worker = await orca.launchWorker(name, [
            `Approved Software Forge task: ${task.title}`, task.brief,
            'Work only in this task checkout. Do not commit, push or merge. Report changed files, checks run, and open items in this session.',
          ].join('\n\n'));
          tasks.finish(id, worker);
          return data({ message: `Orca handed off the brief in ${name}.` });
        } catch (error) {
          tasks.finish(id, null);
          console.warn('Worker handoff unconfirmed:', error instanceof Error ? error.message : 'unknown error');
          return data({ error: `Handoff unconfirmed. Inspect ${name} in Orca before assigning new work. No automatic retry.` }, 502);
        }
      }
      const unit = new URL(req.url).searchParams.get('unit');
      const units = enrolled();
      if (!unit || !units.some(u => u.id === unit)) return data({ error: 'Unit not enrolled.' }, 404);
      if (acting) return data({ error: 'An Orca navigation request is already in progress.' }, 409);
      acting = true;
      try {
        const message = await orca.open(unit, pathname.endsWith('/terminal') ? 'terminal' : 'diff', units);
        return data({ message });
      } catch (error) {
        return data({ error: error instanceof Error ? error.message : 'Orca navigation failed.' }, 502);
      } finally { acting = false; }
    }
    return data({ error: 'Not found.' }, 404);
  },
});

function bounded(value: unknown, length: number) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text && text.length <= length ? text : null;
}

async function collect() {
  try {
    observation = { units: await orca.snapshot(enrolled()), observedAt: Date.now() };
    source = 'ready';
  } catch (error) {
    if (source !== 'unavailable') console.warn('Orca inventory unavailable:', error instanceof Error ? error.message : 'unknown error');
    observation = null;
    source = 'unavailable';
  } finally { setTimeout(collect, 3_000); }
}
console.log(`Software Forge: ${server.url}`);
void collect();
