import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';

// Probe a free loopback port before starting the built distribution; never touch a live Forge database.
const listener = createServer();
const listening = Promise.withResolvers<number>();
listener.once('error', listening.reject);
listener.listen(0, '127.0.0.1', () => {
  const address = listener.address();
  if (!address || typeof address === 'string') return listening.reject(new Error('No TCP port assigned'));
  listening.resolve(address.port);
});
const port = await listening.promise;
const closed = Promise.withResolvers<void>();
listener.close(error => error ? closed.reject(error) : closed.resolve());
await closed.promise;
const dir = mkdtempSync(join(tmpdir(), 'forge-build-smoke-'));
const config = join(dir, 'config.json');
writeFileSync(config, JSON.stringify({ orca:Bun.which('false') ?? '/bin/false', projects:[{ id:'smoke', label:'Smoke' }] }));
const child = Bun.spawn(['bun', 'dist/server.js', config], {
  env:{...process.env, PORT:String(port)}, stdout:'pipe', stderr:'pipe',
});
try {
  const base = `http://127.0.0.1:${port}`;
  let response: Response | undefined;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error(`Built server exited: ${child.exitCode}`);
    try { response = await fetch(`${base}/api/floor`); break; }
    catch { await Bun.sleep(50); }
  }
  assert.ok(response, 'Built server did not start');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).projects[0].label, 'Smoke');
  for (const [route, source] of [['/', 'floor.html'], ['/floor.css', 'floor.css'], ['/floor.js', 'floor.js']] as const) {
    const asset = await fetch(`${base}${route}`);
    assert.equal(asset.status, 200, `${route} missing from built distribution`);
    assert.equal(await asset.text(), await Bun.file(source).text(), `${route} differs from source`);
  }
  console.log('Built server and dashboard assets: OK');
} finally {
  child.kill();
  await child.exited;
  rmSync(dir, {recursive:true, force:true});
}
