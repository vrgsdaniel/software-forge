import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { instructionQueue } from './instructions';
import { taskQueue } from './tasks';

test('instructions are deduplicated and report the native inbox delivery state', () => {
  const db = new Database(':memory:');
  try {
    const tasks = taskQueue(db, 'home');
    const instructions = instructionQueue(db, 'orchestrator');
    tasks.seat('orchestrator', '/checkout');
    instructions.submit('request', 'Plan a task');
    instructions.submit('request', 'Plan a task');
    expect(() => instructions.submit('request', 'Different')).toThrow();
    expect(instructions.list()).toEqual([{id:'request', text:'Plan a task', state:'queued'}]);
    expect(tasks.pull('orchestrator', '/checkout', false)).toBeNull();
    const message = tasks.pull('orchestrator', '/checkout', true)!;
    expect(message.text).toBe('Plan a task');
    expect(instructions.list()[0]?.state).toBe('uncertain');
    expect(tasks.pull('orchestrator', '/checkout', true)).toBeNull();
    expect(tasks.acknowledge('orchestrator', '/other', message.id)).toBe(false);
    expect(tasks.acknowledge('orchestrator', '/checkout', message.id)).toBe(true);
    expect(instructions.list()[0]?.state).toBe('delivered');
  } finally { db.close(); }
});
