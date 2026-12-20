import { expect, test } from 'bun:test';
import { parseLocalConfig } from './config';

const unit = { id: 'worker', label: 'Worker', role: 'Builder', lifetime: 'task', worktreeId: 'repo::/worktree', paneKey: 'tab:leaf' };
const config = { orca: 'orca', project: { id: 'repo', label: 'Project' }, units: [unit] };
const error = 'Invalid local config. Start from config.example.json; bind unique units to this Orca repo.';

test('accepts valid local configuration without changing its values', () => {
  const valid = { ...config, environment: 'WSL', units: [unit, { ...unit, id: 'planner', paneKey: 'other:leaf', lifetime: 'persistent' }] };
  expect<unknown>(parseLocalConfig(valid)).toEqual(valid);
  expect<unknown>(parseLocalConfig(config)).toEqual(config);
  expect<unknown>(parseLocalConfig({ ...config, environment: null })).toEqual({ ...config, environment: null });
});

test('rejects malformed configuration with the local config error', () => {
  const invalid = [
    null, [], 'config', {},
    { ...config, orca: '  ' }, { ...config, orca: 1 },
    { ...config, environment: '' }, { ...config, environment: 1 },
    { ...config, project: null }, { ...config, project: [] },
    { ...config, project: { id: '', label: 'Project' } },
    { ...config, project: { id: 'repo', label: ' ' } },
    { ...config, units: null }, { ...config, units: [] },
    { ...config, units: [null] }, { ...config, units: [1] }, { ...config, units: [[]] },
    ...['id', 'label', 'role', 'worktreeId', 'paneKey'].map(key => ({ ...config, units: [{ ...unit, [key]: ' ' }] })),
    { ...config, units: [{ ...unit, lifetime: 'temporary' }] },
    { ...config, units: [{ ...unit, lifetime: ['task'] }] },
    { ...config, units: [{ ...unit, worktreeId: 'other::/worktree' }] },
    { ...config, units: [unit, { ...unit, paneKey: 'other:leaf' }] },
    { ...config, units: [unit, { ...unit, id: 'other' }] },
  ];
  for (const value of invalid) expect(() => parseLocalConfig(value)).toThrow(error);
});
