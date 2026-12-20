import { expect, test } from 'bun:test';
import { parseFloorConfig, parseLocalConfig } from './config';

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

const planner = {sessionId:'b03831ab-4b55-4e31-95b2-7f38e89500aa',worktreeId:'repo::/example'};
const second = {...planner, sessionId:'c03831ab-4b55-4e31-95b2-7f38e89500aa',worktreeId:'forge::/example'};
const capple = {id:'repo',label:'Capple',planner};
const forge = {id:'forge',label:'Software Forge',planner:second};

test('enrolls two projects with independent planner sessions and a single capacity limit', () => {
  const parsed = parseFloorConfig({orca:'orca',environment:'WSL',concurrency:5,projects:[capple, {...forge,environment:'local'}]});
  expect(parsed.concurrency).toBe(5);
  expect(parsed.projects.map(entry => [entry.orca.project.id, entry.orca.environment, entry.planner?.sessionId])).toEqual([
    ['repo','WSL',planner.sessionId], ['forge','local',second.sessionId],
  ]);
  expect(parseFloorConfig(config).projects[0]?.orca.project.id).toBe('repo');
});

test('rejects duplicate enrollment, cross-project bindings and shared planner sessions', () => {
  for (const projects of [
    [capple,capple], [capple,{...forge,planner}], [capple,{...forge,planner:{...second,sessionId:planner.sessionId}}],
    [capple,{...forge,units:[unit]}],
  ]) expect(() => parseFloorConfig({orca:'orca',projects})).toThrow();
  expect(() => parseFloorConfig({orca:'orca',concurrency:0,projects:[capple,forge]})).toThrow('concurrency');
});
