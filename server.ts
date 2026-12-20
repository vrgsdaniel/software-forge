import { orcaAdapter, orcaCommand, unitView, type Config, type Unit, type UnitView } from './orca';

const input = Bun.argv[2];
if (!input) {
  console.error('Usage: bun run server.ts /path/to/local-config.json');
  process.exit(1);
}
const raw = await Bun.file(input).json();
function nonempty(s: unknown): s is string { return typeof s === 'string' && s.trim().length > 0; }
function validUnit(u: Unit, project: string) {
  return u && [u.id, u.label, u.role, u.worktreeId, u.paneKey].every(nonempty) &&
    ['persistent', 'task'].includes(u.lifetime) && u.worktreeId.startsWith(`${project}::`);
}
if (!nonempty(raw?.orca) || (raw.environment != null && !nonempty(raw.environment)) ||
    !nonempty(raw.project?.id) || !nonempty(raw.project?.label) || !Array.isArray(raw.units) || !raw.units.length ||
    !raw.units.every((u: Unit) => validUnit(u, raw.project.id)) ||
    new Set(raw.units.map((u: Unit) => u.id)).size !== raw.units.length ||
    new Set(raw.units.map((u: Unit) => u.paneKey)).size !== raw.units.length) {
  throw new Error('Invalid local config. Start from config.example.json; bind unique units to this Orca repo.');
}
const config = raw as Config;
const orca = orcaAdapter(config, orcaCommand(config.orca));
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
  hostname: '127.0.0.1', port: process.env.PORT ?? 4451,
  async fetch(req, server) {
    const origin = `http://127.0.0.1:${server.port}`;
    if (req.headers.get('host') !== `127.0.0.1:${server.port}`) return data({ error: 'Invalid host.' }, 403);
    const { pathname } = new URL(req.url);
    if (req.method === 'GET') {
      if (pathname === '/api/floor') {
        const fresh = observation != null && Date.now() - observation.observedAt <= 20_000;
        return data({ project: config.project.label, units: fresh ? observation!.units : unknown,
          observedAt: observation?.observedAt ?? null, source: fresh || source === 'connecting' ? source : 'unavailable', token });
      }
      const filename = files[pathname];
      if (filename) return new Response(Bun.file(new URL(filename, import.meta.url)), { headers });
    }
    if (req.method === 'POST' && (pathname === '/api/open/terminal' || pathname === '/api/open/diff')) {
      if (req.headers.get('origin') !== origin || req.headers.get('x-forge-token') !== token) {
        return data({ error: 'Action must come from this dashboard. Reload if it was restarted.' }, 403);
      }
      const unit = new URL(req.url).searchParams.get('unit');
      if (!unit || !config.units.some(u => u.id === unit)) return data({ error: 'Unit not enrolled.' }, 404);
      if (acting) return data({ error: 'An Orca navigation request is already in progress.' }, 409);
      acting = true;
      try {
        const message = await orca.open(unit, pathname.endsWith('/terminal') ? 'terminal' : 'diff');
        return data({ message });
      } catch (error) {
        return data({ error: error instanceof Error ? error.message : 'Orca navigation failed.' }, 502);
      } finally { acting = false; }
    }
    return data({ error: 'Not found.' }, 404);
  },
});

async function collect() {
  try {
    observation = { units: await orca.snapshot(), observedAt: Date.now() };
    source = 'ready';
  } catch (error) {
    if (source !== 'unavailable') console.warn('Orca inventory unavailable:', error instanceof Error ? error.message : 'unknown error');
    observation = null;
    source = 'unavailable';
  } finally { setTimeout(collect, 3_000); }
}
console.log(`Software Forge: ${server.url}`);
void collect();
