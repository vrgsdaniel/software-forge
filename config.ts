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

export type PlannerBinding = { sessionId: string; worktreeId: string; id: string; label: string };
export type Enrollment = { orca: Config; planner?: PlannerBinding; repository?: string };
export type OrchestratorBinding = { projectId: string; worktreeId: string; sessionId: string };
export type FloorConfig = { projects: Enrollment[]; concurrency: number; orchestrator?: OrchestratorBinding };

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function withOrchestrator(raw: Record<string, unknown>, floor: FloorConfig): FloorConfig {
  if (raw.orchestrator === undefined) return floor;
  const value = raw.orchestrator;
  if (!record(value) || !nonempty(value.projectId) ||
      !floor.projects.some(entry => entry.orca.project.id === value.projectId) ||
      !nonempty(value.worktreeId) || !value.worktreeId.startsWith(`${value.projectId}::`) ||
      !nonempty(value.sessionId) || !uuid.test(value.sessionId) ||
      floor.projects.some(entry => entry.planner?.sessionId === value.sessionId)) {
    throw new Error('Invalid or duplicate global orchestrator binding.');
  }
  return {...floor, orchestrator:{projectId:value.projectId, worktreeId:value.worktreeId, sessionId:value.sessionId}};
}

export function parseFloorConfig(raw: unknown): FloorConfig {
  if (!record(raw) || !nonempty(raw.orca)) throw new Error(invalidConfig);
  const concurrency = raw.concurrency ?? 3;
  if (typeof concurrency !== 'number' || !Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error('concurrency must be a positive integer.');
  }
  if (raw.projects === undefined) {
    const config = parseLocalConfig(raw);
    const repository = record(raw.project) ? raw.project.repository : undefined;
    if (repository !== undefined && !nonempty(repository)) throw new Error(invalidConfig);
    if (!config.planner) return withOrchestrator(raw, {concurrency, projects:[{orca:config, ...(repository === undefined ? {} : {repository})}]});
    const member = config.units.find(unit => unit.id === config.planner?.unitId && unit.lifetime === 'persistent');
    if (!member || typeof config.planner.sessionId !== 'string' || !uuid.test(config.planner.sessionId)) {
      throw new Error('Invalid managed planner binding.');
    }
    return withOrchestrator(raw, {concurrency, projects:[{
      orca:{...config, units:config.units.filter(unit => unit !== member)},
      ...(repository === undefined ? {} : {repository}),
      planner:{id:member.id, worktreeId:member.worktreeId, label:member.label, sessionId:config.planner.sessionId},
    }]});
  }
  if (raw.project !== undefined || raw.planner !== undefined || raw.units !== undefined ||
      !Array.isArray(raw.projects) || !raw.projects.length) throw new Error(invalidConfig);
  const ids = new Set<string>();
  const sessions = new Set<string>();
  const projects = raw.projects.map((entry: unknown): Enrollment => {
    if (!record(entry) || !nonempty(entry.id) || !nonempty(entry.label) || ids.has(entry.id) ||
        (entry.repository !== undefined && !nonempty(entry.repository))) throw new Error(invalidConfig);
    const {id, label} = entry;
    const environment = entry.environment ?? raw.environment;
    const units = entry.units ?? [];
    if ((environment != null && !nonempty(environment)) || !Array.isArray(units) ||
        !units.every(unit => validUnit(unit, id)) ||
        new Set(units.map(unit => unit.id)).size !== units.length ||
        new Set(units.map(unit => unit.paneKey)).size !== units.length) throw new Error(invalidConfig);
    ids.add(id);
    let planner: PlannerBinding | undefined;
    if (entry.planner !== undefined) {
      const value = entry.planner;
      if (!record(value) || !nonempty(value.sessionId) || !uuid.test(value.sessionId) || sessions.has(value.sessionId) ||
          !nonempty(value.worktreeId) || !value.worktreeId.startsWith(`${id}::`) || units.some(unit => unit.id === 'planner')) {
        throw new Error('Invalid or duplicate managed planner binding.');
      }
      sessions.add(value.sessionId);
      planner = {id:'planner', label:`${label} planner`, worktreeId:value.worktreeId, sessionId:value.sessionId};
    }
    return {orca:{orca:raw.orca as string, environment:environment ?? undefined, project:{id,label}, units}, planner,
      ...(entry.repository === undefined ? {} : {repository:entry.repository as string})};
  });
  return withOrchestrator(raw, {projects, concurrency});
}
