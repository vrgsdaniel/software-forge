import type { Config, Unit } from './orca';

const invalidConfig = 'Invalid local config. Start from config.example.json; bind unique units to this Orca repo.';

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validUnit(value: unknown, project: string): value is Unit {
  return record(value) && nonempty(value.id) && nonempty(value.label) && nonempty(value.role) &&
    nonempty(value.worktreeId) && nonempty(value.paneKey) &&
    (value.lifetime === 'persistent' || value.lifetime === 'task') &&
    value.worktreeId.startsWith(`${project}::`);
}

export function parseLocalConfig(raw: unknown): Config {
  const projectId = record(raw) && record(raw.project) ? raw.project.id : undefined;
  if (!record(raw) || !nonempty(raw.orca) || (raw.environment != null && !nonempty(raw.environment)) ||
      !record(raw.project) || !nonempty(projectId) || !nonempty(raw.project.label) ||
      !Array.isArray(raw.units) || !raw.units.length ||
      !raw.units.every(unit => validUnit(unit, projectId)) ||
      new Set(raw.units.map(unit => unit.id)).size !== raw.units.length ||
      new Set(raw.units.map(unit => unit.paneKey)).size !== raw.units.length) {
    throw new Error(invalidConfig);
  }
  return raw as Config;
}
