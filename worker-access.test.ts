import { afterEach, beforeEach, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readWorkerCredentials, workerAccess } from './worker-access';

const origin = 'http://127.0.0.1:4451';
const seat = 'b03831ab-4b55-4e31-95b2-7f38e89500aa';
const otherSeat = 'c03831ab-4b55-4e31-95b2-7f38e89500aa';
let state: string;
beforeEach(() => { state = mkdtempSync(join(tmpdir(), 'forge-worker-access-')); });
afterEach(() => { rmSync(state, { recursive: true, force: true }); });

test('resumes with the same credential and rejects cross-seat or changed checkout bindings', () => {
  const access = workerAccess(state, origin);
  const filename = access.prepare(seat, 'forge', '/worktrees/forge');
  const { token } = readWorkerCredentials(filename);
  access.prepare(otherSeat, 'capple', '/worktrees/capple');
  const resumed = workerAccess(state, origin);
  expect(resumed.prepare(seat, 'forge', '/worktrees/forge')).toBe(filename);
  expect(resumed.authenticate(seat, `Bearer ${token}`)).toEqual({
    session: seat, project: 'forge', path: '/worktrees/forge', origin, token,
  });
  expect(resumed.authenticate(otherSeat, `Bearer ${token}`)).toBeNull();
  expect(() => resumed.prepare(seat, 'capple', '/worktrees/forge')).toThrow('different session, project or checkout');
  expect(() => resumed.prepare(seat, 'forge', '/worktrees/capple')).toThrow('different session, project or checkout');
});

test('rejects unsafe credentials and traversal IDs', () => {
  const access = workerAccess(state, origin);
  const filename = access.prepare(seat, 'forge', '/worktrees/forge');
  const { token } = readWorkerCredentials(filename);
  expect(statSync(dirname(filename)).mode & 0o077).toBe(0);
  expect(statSync(filename).mode & 0o077).toBe(0);
  expect(access.authenticate(seat, `Bearer ${token}\n`)).toBeNull();
  expect(access.authenticate(`../worker-seats/${seat}`, `Bearer ${token}`)).toBeNull();
  expect(() => access.prepare(`../worker-seats/${seat}`, 'forge', '/worktrees/forge')).toThrow('Invalid worker inbox binding');
  chmodSync(filename, 0o644);
  expect(access.authenticate(seat, `Bearer ${token}`)).toBeNull();
});
