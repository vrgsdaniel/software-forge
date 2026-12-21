import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { autoReviewStore } from './auto-review';

test('one automatic round survives restart, duplicate actions and opt-out', () => {
  const dir = mkdtempSync(join(tmpdir(), 'forge-auto-review-'));
  const path = join(dir, 'forge.sqlite');
  let db = new Database(path);
  try {
    let store = autoReviewStore(db, 'repo');
    expect(store.get('task')).toBeNull();
    expect(store.begin('task')).toBeNull();
    expect(store.setEnabled('task', true)).toMatchObject({ enabled: true, phase: 'pending', attemptId: null });
    const id = store.begin('task')!.attemptId!;
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(store.begin('task')!.attemptId).toBe(id);
    expect(store.transition('task', id, 'pending', 'launching')).toBe(true);
    expect(store.transition('task', id, 'pending', 'launching')).toBe(true);
    db.close();
    db = new Database(path);
    store = autoReviewStore(db, 'repo');
    expect(store.get('task')).toMatchObject({ attemptId: id, phase: 'launching' });
    store.setEnabled('task', false);
    expect(store.begin('task')).toBeNull();
    expect(store.transition('task', id, 'launching', 'waiting')).toBe(false);
    expect(store.setEnabled('task', true)).toMatchObject({ attemptId: id, phase: 'launching' });
    expect(store.transition('task', 'wrong', 'launching', 'waiting')).toBe(false);
    expect(store.transition('task', id, 'launching', 'waiting')).toBe(true);
    expect(store.transition('task', id, 'waiting', 'feedback')).toBe(true);
    store.setEnabled('task', false);
    expect(store.transition('task', id, 'feedback', 'finished')).toBe(false);
    store.setEnabled('task', true);
    expect(store.transition('task', id, 'feedback', 'finished')).toBe(true);
    expect(store.transition('task', id, 'feedback', 'finished')).toBe(true);
    expect(store.transition('task', id, 'pending', 'launching')).toBe(false);
    store.setEnabled('task', false);
    store.setEnabled('task', true);
    expect(store.begin('task')).toMatchObject({ attemptId: id, phase: 'finished' });
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('blocked rounds retain their reason and projects and tasks are isolated', () => {
  const db = new Database(':memory:');
  try {
    const repo = autoReviewStore(db, 'repo');
    const other = autoReviewStore(db, 'other');
    repo.setEnabled('a', true);
    repo.setEnabled('b', true);
    other.setEnabled('a', true);
    const a = repo.begin('a')!.attemptId!;
    const b = repo.begin('b')!.attemptId!;
    const otherA = other.begin('a')!.attemptId!;
    expect(new Set([a, b, otherA]).size).toBe(3);
    expect(repo.transition('a', a, 'pending', 'blocked')).toBe(false);
    expect(repo.transition('a', a, 'pending', 'blocked', 'Identity unavailable')).toBe(true);
    expect(repo.transition('a', a, 'pending', 'blocked', 'Identity unavailable')).toBe(true);
    expect(repo.transition('a', a, 'pending', 'blocked', 'Different reason')).toBe(false);
    repo.setEnabled('a', false);
    repo.setEnabled('a', true);
    expect(repo.begin('a')).toMatchObject({ attemptId: a, phase: 'blocked', reason: 'Identity unavailable' });
    expect(repo.transition('a', a, 'pending', 'launching')).toBe(false);
    expect(repo.list().map(row => row.taskId)).toEqual(['a', 'b']);
    expect(other.list()).toHaveLength(1);
    expect(repo.get('b')).toMatchObject({ attemptId: b, phase: 'pending', reason: null });
    expect(other.get('a')).toMatchObject({ attemptId: otherA, phase: 'pending', reason: null });
    expect(other.transition('a', a, 'pending', 'launching')).toBe(false);
  } finally { db.close(); }
});
