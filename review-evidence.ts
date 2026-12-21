import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

export interface EvidenceFile {
  /** Repository-relative pathname, encoded as base64 to preserve arbitrary Git path bytes. */
  path: string;
  kind: 'file' | 'symlink' | 'missing';
  executable: boolean;
  /** Raw file bytes or symlink target, encoded as base64. */
  content: string;
}

export interface ReviewBaseline {
  commit: string;
  checkout: string;
  /** Opaque binding to the worktree and Git directories at capture time. */
  repository: string;
}

export interface ReviewEvidence {
  version: 1;
  checkout: string;
  repository: string;
  baseline: string;
  head: string;
  /** Binary-capable Git patches, encoded as base64. */
  committedPatch: string;
  stagedPatch: string;
  unstagedPatch: string;
  /** NUL-delimited `git ls-files --stage` output, encoded as base64. */
  index: string;
  /** All indexed paths and Git-visible untracked paths, including their raw worktree bytes. */
  files: EvidenceFile[];
  identity: string;
}

export interface ReviewText {
  encoding: 'utf8' | 'base64';
  content: string;
}

export interface ReviewPatch {
  version: 1;
  baseline: string;
  head: string;
  committedPatch: ReviewText;
  stagedPatch: ReviewText;
  unstagedPatch: ReviewText;
  files: { path: ReviewText; kind: EvidenceFile['kind']; executable: boolean; content: ReviewText }[];
  identity: string;
}

function evidencePayload(evidence: Omit<ReviewEvidence, 'identity'>): string {
  return JSON.stringify({
    version: evidence.version, checkout: evidence.checkout, repository: evidence.repository, baseline: evidence.baseline, head: evidence.head,
    committedPatch: evidence.committedPatch, stagedPatch: evidence.stagedPatch, unstagedPatch: evidence.unstagedPatch,
    index: evidence.index, files: evidence.files.map(({ path, kind, executable, content }) => ({ path, kind, executable, content })),
  });
}

function digest(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function reviewText(encoded: string): ReviewText {
  const buffer = Buffer.from(encoded, 'base64');
  if (!buffer.includes(0)) {
    try { return { encoding: 'utf8', content: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer) }; } catch { /* Binary data. */ }
  }
  return { encoding: 'base64', content: encoded };
}

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
Object.assign(env, {
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', LC_ALL: 'C',
});

function git(checkout: string, ...args: string[]): Buffer {
  return execFileSync('git', ['-C', checkout, '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args], {
    env, encoding: 'buffer', maxBuffer: 1024 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function line(output: Buffer): string {
  const text = output.toString('utf8');
  if (!text.endsWith('\n') || text.slice(0, -1).includes('\n')) throw new Error('Ambiguous Git output');
  return text.slice(0, -1);
}

function records(output: Buffer): Buffer[] {
  if (!output.length) return [];
  if (output[output.length - 1] !== 0) throw new Error('Incomplete Git output');
  const result: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < output.length; i++) {
    if (output[i] === 0) { result.push(output.subarray(start, i)); start = i + 1; }
  }
  return result;
}

function missing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

function sameStat(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function file(checkout: string, path: Buffer): EvidenceFile {
  const parts: Buffer[] = [];
  let start = 0;
  for (let i = 0; i <= path.length; i++) {
    if (i === path.length || path[i] === 47) {
      const part = path.subarray(start, i);
      if (!part.length || part.equals(Buffer.from('.')) || part.equals(Buffer.from('..'))) throw new Error('Unsafe Git path');
      parts.push(part); start = i + 1;
    }
  }
  let current = Buffer.from(checkout);
  const absent = (): EvidenceFile => ({ path: path.toString('base64'), kind: 'missing', executable: false, content: '' });
  for (let i = 0; i < parts.length; i++) {
    current = Buffer.concat([current, Buffer.from('/'), parts[i]]);
    let before: Stats;
    try { before = lstatSync(current); } catch (error) { if (missing(error)) return absent(); throw error; }
    if (i < parts.length - 1) {
      if (before.isSymbolicLink()) throw new Error('Symlink in Git path');
      if (!before.isDirectory()) return absent();
      continue;
    }
    if (before.isSymbolicLink()) {
      const target = readlinkSync(current, { encoding: 'buffer' });
      if (!sameStat(before, lstatSync(current))) throw new Error('Worktree changed during capture');
      return { path: path.toString('base64'), kind: 'symlink', executable: false, content: target.toString('base64') };
    }
    if (!before.isFile()) throw new Error('Unsupported worktree entry');
    const fd = openSync(current, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      if (!sameStat(before, opened)) throw new Error('Worktree changed during capture');
      const content = readFileSync(fd);
      if (!sameStat(opened, fstatSync(fd)) || !sameStat(opened, lstatSync(current))) throw new Error('Worktree changed during capture');
      return { path: path.toString('base64'), kind: 'file', executable: !!(opened.mode & 0o111), content: content.toString('base64') };
    } finally { closeSync(fd); }
  }
  throw new Error('Empty Git path');
}

function sample(checkout: string, baseline: string) {
  const root = realpathSync(line(git(checkout, 'rev-parse', '--show-toplevel')));
  if (root !== checkout) throw new Error('Checkout is not the repository root');
  const gitDir = realpathSync(line(git(checkout, 'rev-parse', '--absolute-git-dir')));
  const commonDir = realpathSync(resolve(checkout, line(git(checkout, 'rev-parse', '--git-common-dir'))));
  const rootStat = statSync(root, { bigint: true });
  const gitStat = statSync(gitDir, { bigint: true });
  const commonStat = statSync(commonDir, { bigint: true });
  const repository = JSON.stringify([
    root, String(rootStat.dev), String(rootStat.ino), gitDir, String(gitStat.dev), String(gitStat.ino),
    commonDir, String(commonStat.dev), String(commonStat.ino),
  ]);
  const head = line(git(checkout, 'rev-parse', '--verify', 'HEAD^{commit}'));
  const base = line(git(checkout, 'rev-parse', '--verify', `${baseline}^{commit}`));
  if (base !== baseline || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head) || head.length !== baseline.length) {
    throw new Error('Baseline must be an exact commit object ID');
  }
  try { git(checkout, 'merge-base', '--is-ancestor', baseline, head); }
  catch (error) {
    if (typeof error === 'object' && error !== null && 'status' in error && error.status === 1) throw new Error('Baseline is not an ancestor of HEAD');
    throw error;
  }
  for (const commit of [baseline, head]) {
    if (records(git(checkout, 'ls-tree', '-r', '-z', commit)).some(entry => entry.subarray(0, 7).toString() === '160000 ')) {
      throw new Error('Submodules are not supported');
    }
  }
  const index = git(checkout, 'ls-files', '--stage', '-z');
  const paths = new Map<string, Buffer>();
  for (const entry of records(index)) {
    const tab = entry.indexOf(9);
    const header = entry.subarray(0, tab).toString('ascii');
    if (tab < 0 || !/^(100644|100755|120000) [0-9a-f]+ 0$/.test(header)) throw new Error('Unsupported or unmerged index entry');
    const path = entry.subarray(tab + 1);
    paths.set(path.toString('base64'), path);
  }
  for (const entry of records(git(checkout, 'ls-files', '-v', '-z'))) {
    if (entry[0] !== 72 || entry[1] !== 32) throw new Error('Unsupported index flags');
  }
  for (const path of records(git(checkout, 'ls-files', '--others', '--exclude-standard', '-z'))) paths.set(path.toString('base64'), path);
  const diff = ['diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=none'];
  const committedPatch = git(checkout, ...diff, baseline, head, '--').toString('base64');
  const stagedPatch = git(checkout, ...diff, '--cached', head, '--').toString('base64');
  const unstagedPatch = git(checkout, ...diff, '--').toString('base64');
  const files = [...paths.values()].sort(Buffer.compare).map(path => file(checkout, path));
  return { repository, head, committedPatch, stagedPatch, unstagedPatch, index: index.toString('base64'), files };
}

/** Capture a stable checkout against an explicitly supplied full baseline commit ID.
 * Ignored files are excluded, as in Git's standard untracked-file reporting.
 * Submodules, unmerged indexes and index visibility flags fail closed.
 */
function captureReviewEvidence(checkoutPath: string, baseline: string): ReviewEvidence {
  if (!isAbsolute(checkoutPath) || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(baseline)) {
    throw new Error('An absolute checkout path and full baseline commit ID are required');
  }
  const checkout = realpathSync(resolve(checkoutPath));
  const first = sample(checkout, baseline);
  const second = sample(checkout, baseline);
  if (JSON.stringify(first) !== JSON.stringify(second) || realpathSync(resolve(checkoutPath)) !== checkout) {
    throw new Error('Repository changed during capture');
  }
  const evidence = {
    version: 1 as const, checkout, repository: first.repository, baseline, head: first.head,
    committedPatch: first.committedPatch, stagedPatch: first.stagedPatch, unstagedPatch: first.unstagedPatch,
    index: first.index, files: first.files,
  };
  const identity = digest(evidencePayload(evidence));
  return { ...evidence, identity };
}

/** Capture the initial commit only when the Git-visible checkout is exactly clean. */
export async function captureBaseline(checkoutPath: string): Promise<ReviewBaseline> {
  if (!isAbsolute(checkoutPath)) throw new Error('An absolute checkout path is required');
  const checkout = realpathSync(resolve(checkoutPath));
  const head = line(git(checkout, 'rev-parse', '--verify', 'HEAD^{commit}'));
  const evidence = captureReviewEvidence(checkoutPath, head);
  if (evidence.head !== head || evidence.committedPatch || evidence.stagedPatch || evidence.unstagedPatch) {
    throw new Error('Baseline checkout is not clean');
  }
  const indexed = new Map<string, { mode: string; oid: string }>();
  for (const entry of records(Buffer.from(evidence.index, 'base64'))) {
    const tab = entry.indexOf(9);
    const [mode, oid] = entry.subarray(0, tab).toString('ascii').split(' ');
    indexed.set(entry.subarray(tab + 1).toString('base64'), { mode, oid });
  }
  if (indexed.size !== evidence.files.length) throw new Error('Baseline checkout has untracked files');
  for (const entry of evidence.files) {
    const indexEntry = indexed.get(entry.path);
    if (!indexEntry || entry.kind !== (indexEntry.mode === '120000' ? 'symlink' : 'file') ||
        entry.executable !== (indexEntry.mode === '100755') ||
        !Buffer.from(entry.content, 'base64').equals(git(checkout, 'cat-file', 'blob', indexEntry.oid))) {
      throw new Error('Baseline checkout is not clean');
    }
  }
  // Blob reads above must not turn a clean baseline into an unchecked moving target.
  if (!sameReviewEvidence(evidence, captureReviewEvidence(checkoutPath, head))) {
    throw new Error('Repository changed during baseline capture');
  }
  return { commit: head, checkout: evidence.checkout, repository: evidence.repository };
}

/** Capture the current checkout against the commit saved at worker launch. */
export async function captureChange(checkoutPath: string, baseline: ReviewBaseline): Promise<ReviewEvidence> {
  if (!baseline || typeof baseline.commit !== 'string' || typeof baseline.checkout !== 'string' ||
      typeof baseline.repository !== 'string' || !baseline.repository) throw new Error('A bound baseline is required');
  const evidence = captureReviewEvidence(checkoutPath, baseline.commit);
  if (evidence.checkout !== baseline.checkout || evidence.repository !== baseline.repository) {
    throw new Error('Repository does not match the baseline binding');
  }
  return evidence;
}

/** Describe capture failures without exposing paths, command output, or repository contents. */
export function reviewEvidenceDetail(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  const details: Record<string, string> = {
    'Baseline is not an ancestor of HEAD': 'The pinned baseline is not an ancestor of the current commit. Inspect the original checkout history in Orca; do not replace the baseline.',
    'Repository does not match the baseline binding': 'The checkout no longer matches its pinned baseline binding. Inspect the original worktree in Orca; do not substitute another checkout.',
    'Submodules are not supported': 'The checkout contains submodules, which review evidence cannot capture. Inspect the changes in Orca.',
    'Unsupported or unmerged index entry': 'The Git index contains unmerged or unsupported entries. Resolve conflicts or inspect the index in the original checkout, then capture evidence again.',
    'Unsupported index flags': 'The Git index contains unsupported visibility flags. Inspect and clear those flags in the original checkout, then capture evidence again.',
    'Worktree changed during capture': 'The worktree changed while evidence was captured. Wait for writes to finish, then capture evidence again.',
    'Repository changed during capture': 'The repository changed while evidence was captured. Wait for writes to finish, then capture evidence again.',
    'Unsupported worktree entry': 'The checkout contains an unsupported file type. Inspect the original checkout in Orca.',
    'Symlink in Git path': 'A tracked path traverses a symlink and cannot be captured safely. Inspect the original checkout in Orca.',
    'A bound baseline is required': 'The saved baseline binding is invalid. Inspect the original task and checkout in Orca; do not infer a replacement baseline.',
  };
  if (Object.hasOwn(details, message)) return details[message];
  if (typeof error === 'object' && error !== null && 'code' in error &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
    return 'A checkout, Git executable, or required file is unavailable. Inspect the original checkout and Git installation, then capture evidence again.';
  }
  return 'Git evidence could not be captured or verified. Inspect the original checkout and its baseline in Orca; do not infer a replacement baseline.';
}

/** Compare the complete captured evidence rather than trusting a supplied identity alone. */
export function sameReviewEvidence(a: ReviewEvidence, b: ReviewEvidence): boolean {
  const payload = evidencePayload(a);
  return a.identity === b.identity && payload === evidencePayload(b) && a.identity === digest(payload);
}

/** Strip local bindings and index internals while preserving the complete pinned patch and worktree contents. */
export function renderReviewPatch(evidence: ReviewEvidence): ReviewPatch {
  if (evidence.identity !== digest(evidencePayload(evidence))) throw new Error('Invalid evidence identity');
  const indexed = new Set(records(Buffer.from(evidence.index, 'base64')).map(entry => {
    const tab = entry.indexOf(9);
    if (tab < 0) throw new Error('Invalid captured index');
    return entry.subarray(tab + 1).toString('base64');
  }));
  const patch = {
    version: 1 as const,
    baseline: evidence.baseline,
    head: evidence.head,
    committedPatch: reviewText(evidence.committedPatch),
    stagedPatch: reviewText(evidence.stagedPatch),
    unstagedPatch: reviewText(evidence.unstagedPatch),
    files: evidence.files.filter(file => !indexed.has(file.path)).map(({ path, kind, executable, content }) => ({
      path: reviewText(path), kind, executable, content: reviewText(content),
    })),
  };
  return { ...patch, identity: digest(JSON.stringify(patch)) };
}
