import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
  renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface WorkerCredentials {
  session: string;
  project: string;
  path: string;
  origin: string;
  token: string;
}

export interface WorkerAccess {
  prepare(session: string, project: string, path: string): string;
  authenticate(session: string, authorization: string | null): WorkerCredentials | null;
}

const isSession = (id: unknown): id is string => typeof id === 'string' && id.length === 36 &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id);
const isToken = (token: unknown): token is string => typeof token === 'string' && token.length === 43 &&
  /^[0-9A-Za-z_-]+$/.test(token);
const isBinding = (text: unknown): text is string => typeof text === 'string' && text.length > 0;
function isOrigin(origin: unknown): origin is string {
  if (typeof origin !== 'string') return false;
  const url = URL.parse(origin);
  return url !== null && url.origin === origin && url.protocol === 'http:' &&
    (url.hostname === '127.0.0.1' || url.hostname === '[::1]');
}

export function readWorkerCredentials(filename: string): WorkerCredentials {
  const fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077)) throw new Error('Worker inbox credentials must be private.');
    const saved: unknown = JSON.parse(readFileSync(fd, 'utf8'));
    if (typeof saved === 'object' && saved !== null && 'session' in saved && isSession(saved.session) &&
        'project' in saved && isBinding(saved.project) && 'path' in saved && isBinding(saved.path) &&
        'origin' in saved && isOrigin(saved.origin) && 'token' in saved && isToken(saved.token)) {
      return { session: saved.session, project: saved.project, path: saved.path, origin: saved.origin, token: saved.token };
    }
  } catch {
    throw new Error('Could not read private worker inbox credentials.');
  } finally { closeSync(fd); }
  throw new Error('Invalid worker inbox credentials.');
}

function hasCode(error: unknown, code: string) {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

function publish(filename: string, credentials: WorkerCredentials, replace = false) {
  // Publish only complete files; a parallel enrollment cannot overwrite the first token.
  const temporary = `${filename}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, 'wx', 0o600);
  let moved = false;
  try {
    try { writeFileSync(fd, JSON.stringify(credentials)); }
    finally { closeSync(fd); }
    if (replace) {
      renameSync(temporary, filename);
      moved = true;
    } else {
      linkSync(temporary, filename);
    }
    return true;
  } catch (error) {
    if (!replace && hasCode(error, 'EEXIST')) return false;
    throw error;
  } finally {
    if (!moved) unlinkSync(temporary);
  }
}

export function workerAccess(stateDir: string, origin: string): WorkerAccess {
  if (!isOrigin(origin)) throw new Error('Worker inbox origin must be a loopback HTTP origin.');
  const directory = resolve(stateDir, 'worker-seats');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || (stat.mode & 0o077)) throw new Error('Worker inbox directory must be private.');
  const file = (session: string) => join(directory, `${session}.json`);
  return {
    prepare(session, project, path) {
      if (!isSession(session) || !isBinding(project) || !isBinding(path)) throw new Error('Invalid worker inbox binding.');
      const filename = file(session);
      let saved: WorkerCredentials;
      try { saved = readWorkerCredentials(filename); }
      catch (error) {
        if (!hasCode(error, 'ENOENT')) throw error;
        if (publish(filename, { session, project, path, origin, token: randomBytes(32).toString('base64url') })) return filename;
        saved = readWorkerCredentials(filename);
      }
      if (saved.session !== session || saved.project !== project || saved.path !== path) {
        throw new Error('Worker inbox is bound to a different session, project or checkout.');
      }
      if (saved.origin !== origin) publish(filename, { ...saved, origin }, true);
      return filename;
    },
    authenticate(session, authorization) {
      if (!isSession(session) || !authorization || !/^Bearer /i.test(authorization)) return null;
      const token = authorization.slice(7);
      if (!isToken(token)) return null;
      try {
        const saved = readWorkerCredentials(file(session));
        return saved.session === session && saved.origin === origin && timingSafeEqual(Buffer.from(token), Buffer.from(saved.token))
          ? saved : null;
      } catch { return null; }
    },
  };
}
