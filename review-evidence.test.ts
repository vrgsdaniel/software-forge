import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureBaseline, captureChange, renderReviewPatch, reviewEvidenceDetail, sameReviewEvidence } from './review-evidence';

let root: string;
const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], {
  encoding: 'utf8', env: {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_DATE: '2001-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2001-01-01T00:00:00Z',
  },
}).trim();
const bytes = (encoded: string) => Buffer.from(encoded, 'base64');

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'forge-evidence-'));
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  writeFileSync(join(root, 'tracked.txt'), 'original\n');
  git('add', '--', 'tracked.txt');
  git('commit', '-qm', 'baseline');
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

test('evidence diagnostics identify actionable failures without exposing raw errors', () => {
  expect(reviewEvidenceDetail(new Error('Unsupported index flags'))).toContain('visibility flags');
  expect(reviewEvidenceDetail(new Error('Baseline is not an ancestor of HEAD'))).toContain('original checkout history');
  expect(reviewEvidenceDetail(Object.assign(new Error('/private/path'), { code:'ENOENT' }))).not.toContain('/private/path');
  expect(reviewEvidenceDetail(new Error('git failed with /private/path and secret'))).toBe(
    'Git evidence could not be captured or verified. Inspect the original checkout and its baseline in Orca; do not infer a replacement baseline.');
});

test('pins committed, staged, unstaged, untracked, binary and symlink contents', async () => {
  const baseline = await captureBaseline(root);
  const original = await captureChange(root, baseline);
  writeFileSync(join(root, 'tracked.txt'), 'committed\n');
  git('add', '--', 'tracked.txt');
  git('commit', '-qm', 'change');
  const committed = await captureChange(root, baseline);
  expect(committed.head).not.toBe(baseline.commit);
  expect(committed.identity).not.toBe(original.identity);
  expect(bytes(committed.committedPatch).toString()).toContain('+committed');

  const binary = Buffer.from([0, 1, 2, 255]);
  writeFileSync(join(root, 'binary.dat'), binary);
  git('add', '--', 'binary.dat');
  writeFileSync(join(root, 'binary.dat'), Buffer.from([0, 8, 255]));
  writeFileSync(join(root, 'tracked.txt'), 'working\n');
  writeFileSync(join(root, 'note.txt'), 'new text\n');
  writeFileSync(join(root, 'odd\nname.bin'), binary);
  symlinkSync('tracked.txt', join(root, 'link'));
  const changed = await captureChange(root, baseline);
  expect(changed.identity).not.toBe(committed.identity);
  expect(bytes(changed.stagedPatch).toString()).toContain('GIT binary patch');
  expect(bytes(changed.unstagedPatch).toString()).toContain('+working');
  const files = new Map(changed.files.map(file => [bytes(file.path).toString(), file]));
  expect(bytes(files.get('binary.dat')!.content)).toEqual(Buffer.from([0, 8, 255]));
  expect(bytes(files.get('odd\nname.bin')!.content)).toEqual(binary);
  expect(files.get('link')!.kind).toBe('symlink');
  expect(bytes(files.get('link')!.content).toString()).toBe('tracked.txt');
  expect(sameReviewEvidence(changed, await captureChange(root, baseline))).toBe(true);
  writeFileSync(join(root, 'odd\nname.bin'), Buffer.from([0, 1, 3, 255]));
  expect(sameReviewEvidence(changed, await captureChange(root, baseline))).toBe(false);
  const patch = renderReviewPatch(changed);
  expect(patch.identity).toMatch(/^[0-9a-f]{64}$/);
  expect(patch.unstagedPatch.encoding).toBe('utf8');
  expect(patch.unstagedPatch.content).toContain('+working');
  expect(JSON.stringify(patch)).not.toContain(root);
  expect('index' in patch).toBe(false);
  const reviewFiles = new Map(patch.files.map(file => [file.path.content, file]));
  expect(reviewFiles.has('tracked.txt')).toBe(false);
  expect(reviewFiles.has('binary.dat')).toBe(false);
  expect(reviewFiles.get('note.txt')!.content).toEqual({ encoding: 'utf8', content: 'new text\n' });
  expect(reviewFiles.get('odd\nname.bin')!.content).toEqual({ encoding: 'base64', content: binary.toString('base64') });
  expect(() => renderReviewPatch({ ...changed, head: baseline.commit })).toThrow('Invalid evidence identity');
});

test('requires a clean baseline including untracked files and exact executable modes', async () => {
  const baseline = await captureBaseline(root);
  expect(baseline.commit).toBe(git('rev-parse', 'HEAD'));
  writeFileSync(join(root, 'new'), 'untracked');
  await expect(captureBaseline(root)).rejects.toThrow();
  git('add', '--', 'new');
  await expect(captureBaseline(root)).rejects.toThrow();
  git('reset', '-q', '--', 'new');
  rmSync(join(root, 'new'));
  writeFileSync(join(root, 'tracked.txt'), 'dirty');
  await expect(captureBaseline(root)).rejects.toThrow();
  writeFileSync(join(root, 'tracked.txt'), 'original\n');
  chmodSync(join(root, 'tracked.txt'), 0o755);
  await expect(captureBaseline(root)).rejects.toThrow();
});

test('rejects ambiguous baselines, other roots and hidden index changes', async () => {
  const baseline = await captureBaseline(root);
  mkdirSync(join(root, 'nested'));
  await expect(captureChange(join(root, 'nested'), baseline)).rejects.toThrow();
  await expect(captureChange(root, { ...baseline, commit: 'HEAD' })).rejects.toThrow();
  await expect(captureChange(root, { ...baseline, commit: '0'.repeat(baseline.commit.length) })).rejects.toThrow();
  git('update-index', '--assume-unchanged', 'tracked.txt');
  await expect(captureChange(root, baseline)).rejects.toThrow('Unsupported index flags');
});

test('captures deletions and changes to staged files independently', async () => {
  const baseline = await captureBaseline(root);
  git('rm', '-q', '--', 'tracked.txt');
  const deleted = await captureChange(root, baseline);
  expect(bytes(deleted.stagedPatch).toString()).toContain('deleted file mode');
  writeFileSync(join(root, 'tracked.txt'), 'replacement');
  const replaced = await captureChange(root, baseline);
  expect(replaced.identity).not.toBe(deleted.identity);
  expect(bytes(replaced.files[0].content).toString()).toBe('replacement');
});

test('rejects a replaced repository even when its baseline commit and checkout path are unchanged', async () => {
  const baseline = await captureBaseline(root);
  const backup = mkdtempSync(join(tmpdir(), 'forge-evidence-git-'));
  try {
    renameSync(join(root, '.git'), join(backup, 'git'));
    cpSync(join(backup, 'git'), join(root, '.git'), { recursive: true });
    await expect(captureChange(root, baseline)).rejects.toThrow('Repository does not match the baseline binding');
  } finally {
    rmSync(backup, { recursive: true, force: true });
  }
});
