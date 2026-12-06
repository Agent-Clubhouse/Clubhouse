/**
 * Host read handlers for remote agent parity (#4666): helper history and
 * cross-project listing, person-started dispose checks, delete-helpers dry-run
 * preview, helper launch access, saved grants, grant tool catalog and passive
 * agent-settings backup inspection.
 *
 * Every handler delegates to the exact same host service functions and checks
 * as the corresponding local IPC handler in src/main/ipc/agent-handlers.ts.
 */
import * as path from 'path';
import type {
  DurableAgentConfig,
  HelperCascadeResult,
  HelperDeleteChoice,
  HelperDisposeChecks,
  HelperInProject,
  Project,
} from '../../shared/types';
import type { HelperAccessResolution } from '../../shared/orchestration-policy';
import type { AgentGrantsView, GrantToolMap } from '../../shared/agent-grant-changes';
import { isValidHelperProvider, isValidParityId } from '../../shared/remote-agent-parity';
import * as agentConfig from './agent-config';
import { readAgentGrants } from './agent-grants-service';
import { grantToolMap } from './clubhouse-mcp/tool-registry';
import { listHelpersEverywhere, type HelperEntry } from './helper-index';
import { dispatcherFolderProject } from './mobile-dispatcher';
import * as orchestrationPolicy from './orchestration-policy';
import * as projectStore from './project-store';
import { redactDurableConfigForRemote } from './remote-durable-config-redaction';
import { redactSecretValues } from '../telemetry/diag-redaction';

export interface AgentParityReply {
  status: number;
  body: unknown;
}

export interface AnnexAgentParityDeps {
  listProjects: () => Promise<Project[]>;
  dispatcherFolderProject: (projectId: string) => Project | undefined;
  listHelpersEverywhere: (
    projectPath: string,
    agentId: string,
    options?: { recursive?: boolean; includeDisposed?: boolean },
  ) => Promise<HelperEntry[]>;
  getDisposeChecks: (projectPath: string, agentId: string) => Promise<HelperDisposeChecks>;
  resolveHelpersForDelete: (
    projectPath: string,
    agentId: string,
    choice: HelperDeleteChoice,
    options?: { force?: boolean; dryRun?: boolean },
  ) => Promise<HelperCascadeResult>;
  resolveHelperLaunchSettings: (
    projectPath: string,
    agentId: string,
    options?: { helperProvider?: string },
  ) => Promise<HelperAccessResolution>;
  readAgentGrants: (projectPath: string, agentId: string) => Promise<AgentGrantsView>;
  grantToolMap: () => GrantToolMap;
  getBackupInfo: (
    projectPath: string,
  ) => Promise<{ backupAgents: DurableAgentConfig[]; currentCount: number; recoveryRequired?: boolean } | null>;
}

const DEFAULT_DEPS: AnnexAgentParityDeps = {
  listProjects: () => projectStore.list(),
  dispatcherFolderProject: (id) => dispatcherFolderProject(id),
  listHelpersEverywhere: (projectPath, agentId, options) => listHelpersEverywhere(projectPath, agentId, options),
  getDisposeChecks: (projectPath, agentId) => agentConfig.getDisposeChecks(projectPath, agentId),
  resolveHelpersForDelete: (projectPath, agentId, choice, options) =>
    agentConfig.resolveHelpersForDelete(projectPath, agentId, choice, options),
  resolveHelperLaunchSettings: (projectPath, agentId, options) =>
    orchestrationPolicy.resolveHelperLaunchSettings(projectPath, agentId, options),
  readAgentGrants: (projectPath, agentId) => readAgentGrants(projectPath, agentId),
  grantToolMap: () => grantToolMap(),
  getBackupInfo: (projectPath) => agentConfig.getBackupInfo(projectPath),
};

const refuse = (status: number, error: string): AgentParityReply => ({ status, body: { error } });
const revoked = (): AgentParityReply => refuse(403, 'authorization_revoked');

export function decodeParityId(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    return isValidParityId(decoded) ? decoded : null;
  } catch {
    // telemetry-exempt: malformed percent-encoding is answered as invalid_id.
    return null;
  }
}

function parseOptionalBoolParam(query: URLSearchParams, name: string): boolean | undefined | 'invalid' {
  const values = query.getAll(name);
  if (values.length === 0) return undefined;
  if (values.length > 1) return 'invalid';
  if (values[0] === 'true') return true;
  if (values[0] === 'false') return false;
  return 'invalid';
}

function hasOnlyParams(query: URLSearchParams, allowed: ReadonlySet<string>): boolean {
  for (const key of query.keys()) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

function normalizeProjectKey(p: string): string {
  return process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
}

export function createAnnexAgentParityHost(deps: AnnexAgentParityDeps = DEFAULT_DEPS) {
  async function resolveProject(projectId: string, allowDispatcher: boolean): Promise<Project | null> {
    if (allowDispatcher) {
      const disp = deps.dispatcherFolderProject(projectId);
      if (disp) return disp;
    }
    const projects = await deps.listProjects();
    return projects.find((p) => p.id === projectId) ?? null;
  }

  async function readHelpers(
    projectIdRaw: string,
    agentIdRaw: string,
    query: URLSearchParams,
    authorized: () => boolean,
  ): Promise<AgentParityReply> {
    if (!authorized()) return revoked();
    const projectId = decodeParityId(projectIdRaw);
    const agentId = decodeParityId(agentIdRaw);
    if (!projectId || !agentId) return refuse(400, 'invalid_id');
    if (!hasOnlyParams(query, new Set(['recursive', 'includeDisposed']))) return refuse(400, 'invalid_query');
    const recursive = parseOptionalBoolParam(query, 'recursive');
    const includeDisposed = parseOptionalBoolParam(query, 'includeDisposed');
    if (recursive === 'invalid' || includeDisposed === 'invalid') return refuse(400, 'invalid_query');

    const project = await resolveProject(projectId, true);
    if (!authorized()) return revoked();
    if (!project) return refuse(404, 'project_not_found');

    const entries = await deps.listHelpersEverywhere(project.path, agentId, { recursive, includeDisposed });
    if (!authorized()) return revoked();
    if (entries.length === 0) return { status: 200, body: [] };

    const projects = await deps.listProjects().catch((): Project[] => []);
    if (!authorized()) return revoked();
    const ids = new Map(projects.map((p) => [normalizeProjectKey(p.path), p.id] as const));
    const body: HelperInProject[] = entries.map((e) => ({
      projectId: ids.get(normalizeProjectKey(e.projectPath)),
      projectPath: e.projectPath,
      config: redactDurableConfigForRemote(e.config),
    }));
    return { status: 200, body };
  }

  async function readDisposeChecks(
    projectIdRaw: string,
    agentIdRaw: string,
    authorized: () => boolean,
  ): Promise<AgentParityReply> {
    if (!authorized()) return revoked();
    const projectId = decodeParityId(projectIdRaw);
    const agentId = decodeParityId(agentIdRaw);
    if (!projectId || !agentId) return refuse(400, 'invalid_id');

    const project = await resolveProject(projectId, true);
    if (!authorized()) return revoked();
    if (!project) return refuse(404, 'project_not_found');

    const checks = await deps.getDisposeChecks(project.path, agentId);
    if (!authorized()) return revoked();
    const body: HelperDisposeChecks = checks.error !== undefined
      ? { ...checks, error: redactSecretValues(checks.error) }
      : checks;
    return { status: 200, body };
  }

  async function readDeleteHelpersPreview(
    projectIdRaw: string,
    agentIdRaw: string,
    query: URLSearchParams,
    authorized: () => boolean,
  ): Promise<AgentParityReply> {
    if (!authorized()) return revoked();
    const projectId = decodeParityId(projectIdRaw);
    const agentId = decodeParityId(agentIdRaw);
    if (!projectId || !agentId) return refuse(400, 'invalid_id');
    if (!hasOnlyParams(query, new Set(['choice']))) return refuse(400, 'invalid_query');
    const choices = query.getAll('choice');
    const choice = choices.length === 1 ? choices[0] : null;
    if (choice !== 'dispose' && choice !== 'keep') return refuse(400, 'invalid_query');

    const project = await resolveProject(projectId, true);
    if (!authorized()) return revoked();
    if (!project) return refuse(404, 'project_not_found');

    const preview = await deps.resolveHelpersForDelete(project.path, agentId, choice, { dryRun: true });
    if (!authorized()) return revoked();
    const body: HelperCascadeResult = {
      ...preview,
      message: redactSecretValues(preview.message),
      ...(preview.blocked && {
        blocked: preview.blocked.map((b) => ({
          ...b,
          checks: b.checks.error !== undefined ? { ...b.checks, error: redactSecretValues(b.checks.error) } : b.checks,
        })),
      }),
    };
    return { status: 200, body };
  }

  async function readHelperAccess(
    projectIdRaw: string,
    agentIdRaw: string,
    query: URLSearchParams,
    authorized: () => boolean,
  ): Promise<AgentParityReply> {
    if (!authorized()) return revoked();
    const projectId = decodeParityId(projectIdRaw);
    const agentId = decodeParityId(agentIdRaw);
    if (!projectId || !agentId) return refuse(400, 'invalid_id');
    if (!hasOnlyParams(query, new Set(['helperProvider']))) return refuse(400, 'invalid_query');
    const providers = query.getAll('helperProvider');
    if (providers.length > 1) return refuse(400, 'invalid_query');
    const helperProvider = providers.length === 1 ? providers[0] : undefined;
    if (helperProvider !== undefined && !isValidHelperProvider(helperProvider)) return refuse(400, 'invalid_query');

    const project = await resolveProject(projectId, true);
    if (!authorized()) return revoked();
    if (!project) return refuse(404, 'project_not_found');

    try {
      const resolution = await deps.resolveHelperLaunchSettings(project.path, agentId, { helperProvider });
      if (!authorized()) return revoked();
      return { status: 200, body: resolution };
    } catch (err) {
      if (!authorized()) return revoked();
      if (err instanceof Error && err.message === 'Orchestrator not found') return refuse(404, 'agent_not_found');
      throw err;
    }
  }

  async function readAgentGrantsRoute(
    projectIdRaw: string,
    agentIdRaw: string,
    authorized: () => boolean,
  ): Promise<AgentParityReply> {
    if (!authorized()) return revoked();
    const projectId = decodeParityId(projectIdRaw);
    const agentId = decodeParityId(agentIdRaw);
    if (!projectId || !agentId) return refuse(400, 'invalid_id');

    const project = await resolveProject(projectId, true);
    if (!authorized()) return revoked();
    if (!project) return refuse(404, 'project_not_found');

    try {
      const view = await deps.readAgentGrants(project.path, agentId);
      if (!authorized()) return revoked();
      return { status: 200, body: view };
    } catch (err) {
      if (!authorized()) return revoked();
      if (err instanceof Error && err.message === 'Agent not found') return refuse(404, 'agent_not_found');
      throw err;
    }
  }

  async function readGrantTools(authorized: () => boolean): Promise<AgentParityReply> {
    if (!authorized()) return revoked();
    const tools = deps.grantToolMap();
    if (!authorized()) return revoked();
    return { status: 200, body: tools };
  }

  async function readBackupInfo(projectIdRaw: string, authorized: () => boolean): Promise<AgentParityReply> {
    if (!authorized()) return revoked();
    const projectId = decodeParityId(projectIdRaw);
    if (!projectId) return refuse(400, 'invalid_id');

    const project = await resolveProject(projectId, false);
    if (!authorized()) return revoked();
    if (!project) return refuse(404, 'project_not_found');

    const info = await deps.getBackupInfo(project.path);
    if (!authorized()) return revoked();
    const body = info
      ? { ...info, backupAgents: info.backupAgents.map(redactDurableConfigForRemote) }
      : null;
    return { status: 200, body };
  }

  return {
    readHelpers,
    readDisposeChecks,
    readDeleteHelpersPreview,
    readHelperAccess,
    readAgentGrants: readAgentGrantsRoute,
    readGrantTools,
    readBackupInfo,
  };
}

export const annexAgentParity = createAnnexAgentParityHost();
