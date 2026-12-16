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
  DeleteResult,
  DurableAgentConfig,
  HelperCascadeResult,
  HelperDeleteChoice,
  HelperDisposeChecks,
  Project,
  RemoveDisposedManyResult,
} from '../../shared/types';
import type {
  HelperAccessResolution,
  OrchestrationOffChoice,
  TurnOffOrchestrationResult,
} from '../../shared/orchestration-policy';
import type { AgentGrantsView, GrantChange, GrantToolMap } from '../../shared/agent-grant-changes';
import { isDisposedAgent } from '../../shared/agent-helpers';
import {
  isValidFriendlySessionName,
  isValidGrantHistoryEntryId,
  isValidHelperProvider,
  isValidParityId,
  isValidParitySessionId,
} from '../../shared/remote-agent-parity';
import * as agentConfig from './agent-config';
import { readAgentGrants, resetAgentGrants, setAgentGrant, undoAgentGrantChange } from './agent-grants-service';
import { grantToolMap } from './clubhouse-mcp/tool-registry';
import { isDispatcherIdentityAgentId, isDispatcherPath } from './dispatcher/dispatcher-service';
import { removeDisposedHelpersOf } from './disposed-helper-cleanup';
import { listHelpersEverywhere, type HelperEntry } from './helper-index';
import { dispatcherFolderProject } from './mobile-dispatcher';
import * as orchestrationPolicy from './orchestration-policy';
import * as projectStore from './project-store';
import { redactDurableConfigForRemote } from './remote-durable-config-redaction';
import { redactSecretValues } from '../telemetry/diag-redaction';
import type { HelperInProjectWithOwnership, HelperOwnershipStatus } from '../../shared/helper-ownership';
import { helperOwnershipStatus } from './helper-ownership/helper-tap-watcher';
import { agentRegistry } from './agent-registry';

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
  getDurableConfig: (projectPath: string, agentId: string) => Promise<DurableAgentConfig | null>;
  deleteUnregister: (projectPath: string, agentId: string) => Promise<DeleteResult>;
  removeDisposedHelpersOf: (projectPath: string, orchestratorId: string) => Promise<number>;
  isDispatcherAgent: (projectPath: string, agentId: string) => boolean;
  turnOffOrchestration: (
    projectPath: string,
    agentId: string,
    choice: OrchestrationOffChoice,
    options?: { force?: boolean },
  ) => Promise<TurnOffOrchestrationResult>;
  updateSessionName: (projectPath: string, agentId: string, sessionId: string, friendlyName: string | null) => Promise<void>;
  setAgentGrant: (projectPath: string, agentId: string, change: Omit<GrantChange, 'by' | 'at'>) => Promise<AgentGrantsView>;
  resetAgentGrants: (projectPath: string, agentId: string) => Promise<AgentGrantsView>;
  undoAgentGrantChange?: (projectPath: string, agentId: string, historyEntryId: string) => Promise<AgentGrantsView>;
  restoreFromBackup: (projectPath: string) => Promise<{ restoredCount: number; agents: DurableAgentConfig[] }>;
  broadcastSnapshotRefresh: () => void;
  /** Helper ownership: a helper's state as the desktop's Helpers row shows it. */
  helperOwnership?: (agentId: string) => HelperOwnershipStatus;
}

const DEFAULT_DEPS: AnnexAgentParityDeps = {
  helperOwnership: (agentId) => helperOwnershipStatus(agentId, !!agentRegistry.get(agentId)),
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
  getDurableConfig: (projectPath, agentId) => agentConfig.getDurableConfig(projectPath, agentId),
  deleteUnregister: (projectPath, agentId) => agentConfig.deleteUnregister(projectPath, agentId),
  removeDisposedHelpersOf: (projectPath, orchestratorId) => removeDisposedHelpersOf(projectPath, orchestratorId),
  isDispatcherAgent: (projectPath, agentId) => isDispatcherPath(projectPath) || isDispatcherIdentityAgentId(agentId),
  turnOffOrchestration: (projectPath, agentId, choice, options) =>
    orchestrationPolicy.turnOffOrchestration(projectPath, agentId, choice, options),
  updateSessionName: (projectPath, agentId, sessionId, friendlyName) =>
    agentConfig.updateSessionName(projectPath, agentId, sessionId, friendlyName),
  setAgentGrant: (projectPath, agentId, change) => setAgentGrant(projectPath, agentId, change),
  resetAgentGrants: (projectPath, agentId) => resetAgentGrants(projectPath, agentId),
  undoAgentGrantChange: (projectPath, agentId, historyEntryId) => undoAgentGrantChange(projectPath, agentId, historyEntryId),
  restoreFromBackup: (projectPath) => agentConfig.restoreFromBackup(projectPath),
  broadcastSnapshotRefresh: () => {},
};

const KNOWN_GRANT_REFUSAL_MESSAGES = new Set([
  'Not a Clubhouse permission: an action, a target, and off, ask or allow',
  'This permission is always on.',
  'Scribes are observe-only and can hold only agent.observe and agent.read permissions.',
  'A wider permission for this allows it. Change that one instead.',
  'To stop it starting or removing helpers, turn off Let this agent orchestrate.',
  'Removing helpers asks first, which asks before starting them too. Set Delete agents and remove helpers to Allow first.',
  'Saved grants unavailable.',
  'Only a person can undo permission changes.',
  'Invalid permission change id.',
  'Permission change not found.',
  'This permission change was already undone.',
]);

const KNOWN_RESTORE_REFUSAL_MESSAGES = new Set([
  'Agent settings have unsaved changes. Wait for them to save before restoring the backup.',
  'No valid backup is available. Repair .clubhouse/agents.json before starting an agent.',
]);

const GENERIC_GRANT_REFUSAL = 'Grant change was refused.';
const GENERIC_RESTORE_REFUSAL = 'Could not restore agent settings from backup.';

const refuse = (status: number, error: string, message?: string): AgentParityReply => ({
  status,
  body: message !== undefined ? { error, message: redactSecretValues(message) } : { error },
});
const revoked = (): AgentParityReply => refuse(403, 'authorization_revoked');

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_REMOVE_DISPOSED_MANY = 5000;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOnlyBodyKeys(body: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(body).every((k) => allowed.has(k) && !FORBIDDEN_KEYS.has(k));
}

function decodeParitySessionId(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    return isValidParitySessionId(decoded) ? decoded : null;
  } catch {
    // telemetry-exempt: malformed percent-encoding is answered as invalid_id.
    return null;
  }
}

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
    const body: HelperInProjectWithOwnership[] = entries.map((e) => ({
      projectId: ids.get(normalizeProjectKey(e.projectPath)),
      projectPath: e.projectPath,
      config: redactDurableConfigForRemote(e.config),
      ...(deps.helperOwnership && !isDisposedAgent(e.config) && { ownership: deps.helperOwnership(e.config.id) }),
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

  async function undoAgentGrantChangeRoute(
    projectIdRaw: string,
    agentIdRaw: string,
    rawBody: unknown,
    authorized: () => boolean,
  ): Promise<AgentParityReply> {
    if (!authorized()) return revoked();
    const projectId = decodeParityId(projectIdRaw);
    const agentId = decodeParityId(agentIdRaw);
    if (!projectId || !agentId) return refuse(400, 'invalid_id');
    if (!isPlainRecord(rawBody) || !hasOnlyBodyKeys(rawBody, new Set(['historyEntryId'])) || !isValidGrantHistoryEntryId(rawBody.historyEntryId)) {
      return refuse(400, 'invalid_body');
    }

    const project = await resolveProject(projectId, true);
    if (!authorized()) return revoked();
    if (!project) return refuse(404, 'project_not_found');

    try {
      const undo = deps.undoAgentGrantChange ?? undoAgentGrantChange;
      const view = await undo(project.path, agentId, rawBody.historyEntryId);
      if (!authorized()) return revoked();
      return { status: 200, body: view };
    } catch (err) {
      if (!authorized()) return revoked();
      if (err instanceof Error) {
        if (err.message === 'Agent not found') return refuse(404, 'agent_not_found');
        if (err.message === 'Permission change not found.') return refuse(404, 'grant_change_not_found', err.message);
        if (err.message === 'This permission change was already undone.') return refuse(409, 'grant_change_already_undone', err.message);
        const message = KNOWN_GRANT_REFUSAL_MESSAGES.has(err.message) ? err.message : GENERIC_GRANT_REFUSAL;
        return refuse(400, 'grant_refused', message);
      }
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

  async function removeDisposed(
    projectIdRaw: string,
    agentIdRaw: string,
    rawBody: unknown,
    authorized: () => boolean,
  ): Promise<AgentParityReply> {
    if (!authorized()) return revoked();
    const projectId = decodeParityId(projectIdRaw);
    const agentId = decodeParityId(agentIdRaw);
    if (!projectId || !agentId) return refuse(400, 'invalid_id');
    if (rawBody !== undefined && (!isPlainRecord(rawBody) || Object.keys(rawBody).length > 0)) {
      return refuse(400, 'invalid_body');
    }

    const project = await resolveProject(projectId, true);
    if (!authorized()) return revoked();
    if (!project) return refuse(404, 'project_not_found');

    const config = await deps.getDurableConfig(project.path, agentId);
    if (!authorized()) return revoked();
    if (!config) return { status: 200, body: { ok: true, message: 'Already removed' } };
    if (!isDisposedAgent(config)) {
      return { status: 200, body: { ok: false, message: redactSecretValues(`${config.name} isn't deleted`) } };
    }
    const result = await deps.deleteUnregister(project.path, agentId);
    if (result.ok) {
      await deps.removeDisposedHelpersOf(project.path, agentId);
      deps.broadcastSnapshotRefresh();
    }
    if (!authorized()) return revoked();
    return { status: 200, body: { ok: result.ok, message: redactSecretValues(result.message) } };
  }

  async function removeDisposedMany(
    rawBody: unknown,
    authorized: () => boolean,
  ): Promise<AgentParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || !hasOnlyBodyKeys(rawBody, new Set(['entries'])) || !Array.isArray(rawBody.entries)) {
      return refuse(400, 'invalid_body');
    }
    if (rawBody.entries.length > MAX_REMOVE_DISPOSED_MANY) return refuse(400, 'invalid_body');

    const parsed: Array<{ projectId: string; agentId: string }> = [];
    for (const item of rawBody.entries) {
      if (!isPlainRecord(item) || !hasOnlyBodyKeys(item, new Set(['projectId', 'agentId']))
        || typeof item.projectId !== 'string' || typeof item.agentId !== 'string') {
        return refuse(400, 'invalid_body');
      }
      if (!isValidParityId(item.projectId) || !isValidParityId(item.agentId)) {
        return refuse(400, 'invalid_id');
      }
      parsed.push({ projectId: item.projectId, agentId: item.agentId });
    }

    let removed = 0;
    const failed: RemoveDisposedManyResult['failed'] = [];
    for (const { projectId, agentId } of parsed) {
      if (!authorized()) return revoked();
      const project = await resolveProject(projectId, true);
      if (!authorized()) return revoked();
      if (!project) {
        failed.push({ agentId, message: 'Project not found' });
        continue;
      }
      const config = await deps.getDurableConfig(project.path, agentId);
      if (!config) continue;
      if (!isDisposedAgent(config)) {
        failed.push({ agentId, message: redactSecretValues(`${config.name} isn't deleted`) });
        continue;
      }
      const result = await deps.deleteUnregister(project.path, agentId);
      if (!result.ok) {
        failed.push({ agentId, message: redactSecretValues(result.message) });
        continue;
      }
      removed++;
      await deps.removeDisposedHelpersOf(project.path, agentId);
    }
    if (removed > 0) deps.broadcastSnapshotRefresh();
    if (!authorized()) return revoked();
    return { status: 200, body: { removed, failed } satisfies RemoveDisposedManyResult };
  }

  async function turnOffOrchestrationRoute(
    projectIdRaw: string,
    agentIdRaw: string,
    rawBody: unknown,
    authorized: () => boolean,
  ): Promise<AgentParityReply> {
    if (!authorized()) return revoked();
    const projectId = decodeParityId(projectIdRaw);
    const agentId = decodeParityId(agentIdRaw);
    if (!projectId || !agentId) return refuse(400, 'invalid_id');
    if (!isPlainRecord(rawBody) || !hasOnlyBodyKeys(rawBody, new Set(['choice', 'force']))) {
      return refuse(400, 'invalid_body');
    }
    const { choice, force } = rawBody;
    if (choice !== 'keep' && choice !== 'dispose' && choice !== 'cancel') {
      return refuse(400, 'invalid_body');
    }
    if (force !== undefined && typeof force !== 'boolean') {
      return refuse(400, 'invalid_body');
    }
    const forceOpt = typeof force === 'boolean' ? force : undefined;

    const project = await resolveProject(projectId, true);
    if (!authorized()) return revoked();
    if (!project) return refuse(404, 'project_not_found');

    if (deps.isDispatcherAgent(project.path, agentId)) {
      return refuse(400, 'dispatcher_not_allowed', "The Dispatcher can't be given orchestration settings.");
    }

    const result = await deps.turnOffOrchestration(project.path, agentId, choice, { force: forceOpt });
    if (result.ok && !result.cancelled) deps.broadcastSnapshotRefresh();
    if (!authorized()) return revoked();
    const body: TurnOffOrchestrationResult = {
      ...result,
      message: redactSecretValues(result.message),
      ...(result.blocked && {
        blocked: result.blocked.map((b) => ({
          ...b,
          checks: b.checks.error !== undefined ? { ...b.checks, error: redactSecretValues(b.checks.error) } : b.checks,
        })),
      }),
      ...(result.failed && {
        failed: result.failed.map((f) => ({
          ...f,
          reason: redactSecretValues(f.reason),
        })),
      }),
    };
    return { status: 200, body };
  }

  async function updateSessionNameRoute(
    agentIdRaw: string,
    sessionIdRaw: string,
    rawBody: unknown,
    authorized: () => boolean,
  ): Promise<AgentParityReply> {
    if (!authorized()) return revoked();
    const agentId = decodeParityId(agentIdRaw);
    const sessionId = decodeParitySessionId(sessionIdRaw);
    if (!agentId || !sessionId) return refuse(400, 'invalid_id');
    if (!isPlainRecord(rawBody) || !hasOnlyBodyKeys(rawBody, new Set(['projectId', 'friendlyName']))) {
      return refuse(400, 'invalid_body');
    }
    if (typeof rawBody.projectId !== 'string') return refuse(400, 'invalid_body');
    if (!isValidParityId(rawBody.projectId)) return refuse(400, 'invalid_id');
    if (!isValidFriendlySessionName(rawBody.friendlyName)) return refuse(400, 'invalid_body');

    const project = await resolveProject(rawBody.projectId, true);
    if (!authorized()) return revoked();
    if (!project) return refuse(404, 'project_not_found');

    await deps.updateSessionName(project.path, agentId, sessionId, rawBody.friendlyName);
    if (!authorized()) return revoked();
    return { status: 200, body: { ok: true } };
  }

  async function setAgentGrantRoute(
    projectIdRaw: string,
    agentIdRaw: string,
    rawBody: unknown,
    authorized: () => boolean,
  ): Promise<AgentParityReply> {
    if (!authorized()) return revoked();
    const projectId = decodeParityId(projectIdRaw);
    const agentId = decodeParityId(agentIdRaw);
    if (!projectId || !agentId) return refuse(400, 'invalid_id');
    if (!isPlainRecord(rawBody) || !hasOnlyBodyKeys(rawBody, new Set(['action', 'target', 'mode']))) {
      return refuse(400, 'invalid_body');
    }

    const project = await resolveProject(projectId, true);
    if (!authorized()) return revoked();
    if (!project) return refuse(404, 'project_not_found');

    try {
      const view = await deps.setAgentGrant(
        project.path,
        agentId,
        {
          action: rawBody.action,
          target: rawBody.target,
          mode: rawBody.mode,
        } as Omit<GrantChange, 'by' | 'at'>,
      );
      if (!authorized()) return revoked();
      return { status: 200, body: view };
    } catch (err) {
      if (!authorized()) return revoked();
      if (err instanceof Error) {
        if (err.message === 'Agent not found') return refuse(404, 'agent_not_found');
        const message = KNOWN_GRANT_REFUSAL_MESSAGES.has(err.message) ? err.message : GENERIC_GRANT_REFUSAL;
        return refuse(400, 'grant_refused', message);
      }
      throw err;
    }
  }

  async function resetAgentGrantsRoute(
    projectIdRaw: string,
    agentIdRaw: string,
    rawBody: unknown,
    authorized: () => boolean,
  ): Promise<AgentParityReply> {
    if (!authorized()) return revoked();
    const projectId = decodeParityId(projectIdRaw);
    const agentId = decodeParityId(agentIdRaw);
    if (!projectId || !agentId) return refuse(400, 'invalid_id');
    if (rawBody !== undefined && (!isPlainRecord(rawBody) || Object.keys(rawBody).length > 0)) {
      return refuse(400, 'invalid_body');
    }

    const project = await resolveProject(projectId, true);
    if (!authorized()) return revoked();
    if (!project) return refuse(404, 'project_not_found');

    try {
      const view = await deps.resetAgentGrants(project.path, agentId);
      if (!authorized()) return revoked();
      return { status: 200, body: view };
    } catch (err) {
      if (!authorized()) return revoked();
      if (err instanceof Error && err.message === 'Agent not found') return refuse(404, 'agent_not_found');
      throw err;
    }
  }

  async function undoAgentGrantChangeRoute(
    projectIdRaw: string,
    agentIdRaw: string,
    rawBody: unknown,
    authorized: () => boolean,
  ): Promise<AgentParityReply> {
    if (!authorized()) return revoked();
    const projectId = decodeParityId(projectIdRaw);
    const agentId = decodeParityId(agentIdRaw);
    if (!projectId || !agentId) return refuse(400, 'invalid_id');
    if (!isPlainRecord(rawBody) || !hasOnlyBodyKeys(rawBody, new Set(['historyEntryId'])) || !isValidGrantHistoryEntryId(rawBody.historyEntryId)) {
      return refuse(400, 'invalid_body');
    }

    const project = await resolveProject(projectId, true);
    if (!authorized()) return revoked();
    if (!project) return refuse(404, 'project_not_found');

    try {
      const undo = deps.undoAgentGrantChange ?? undoAgentGrantChange;
      const view = await undo(project.path, agentId, rawBody.historyEntryId);
      if (!authorized()) return revoked();
      return { status: 200, body: view };
    } catch (err) {
      if (!authorized()) return revoked();
      if (err instanceof Error) {
        if (err.message === 'Agent not found') return refuse(404, 'agent_not_found');
        if (err.message === 'Permission change not found.') return refuse(404, 'grant_change_not_found', err.message);
        if (err.message === 'This permission change was already undone.') return refuse(409, 'grant_change_already_undone', err.message);
        const message = KNOWN_GRANT_REFUSAL_MESSAGES.has(err.message) ? err.message : GENERIC_GRANT_REFUSAL;
        return refuse(400, 'grant_refused', message);
      }
      throw err;
    }
  }

  async function restoreFromBackupRoute(
    projectIdRaw: string,
    rawBody: unknown,
    authorized: () => boolean,
  ): Promise<AgentParityReply> {
    if (!authorized()) return revoked();
    const projectId = decodeParityId(projectIdRaw);
    if (!projectId) return refuse(400, 'invalid_id');
    if (rawBody !== undefined && (!isPlainRecord(rawBody) || Object.keys(rawBody).length > 0)) {
      return refuse(400, 'invalid_body');
    }

    const project = await resolveProject(projectId, false);
    if (!authorized()) return revoked();
    if (!project) return refuse(404, 'project_not_found');

    try {
      const result = await deps.restoreFromBackup(project.path);
      if (result.restoredCount > 0) deps.broadcastSnapshotRefresh();
      if (!authorized()) return revoked();
      return {
        status: 200,
        body: {
          restoredCount: result.restoredCount,
          agents: result.agents.map(redactDurableConfigForRemote),
        },
      };
    } catch (err) {
      if (!authorized()) return revoked();
      if (err instanceof Error) {
        const message = KNOWN_RESTORE_REFUSAL_MESSAGES.has(err.message) ? err.message : GENERIC_RESTORE_REFUSAL;
        return refuse(409, 'restore_refused', message);
      }
      throw err;
    }
  }

  return {
    readHelpers,
    readDisposeChecks,
    readDeleteHelpersPreview,
    readHelperAccess,
    readAgentGrants: readAgentGrantsRoute,
    readGrantTools,
    readBackupInfo,
    removeDisposed,
    removeDisposedMany,
    turnOffOrchestration: turnOffOrchestrationRoute,
    updateSessionName: updateSessionNameRoute,
    setAgentGrant: setAgentGrantRoute,
    resetAgentGrants: resetAgentGrantsRoute,
    undoAgentGrantChange: undoAgentGrantChangeRoute,
    restoreFromBackup: restoreFromBackupRoute,
  };
}

export function createDefaultAnnexAgentParityHost(broadcastSnapshotRefresh: () => void) {
  return createAnnexAgentParityHost({ ...DEFAULT_DEPS, broadcastSnapshotRefresh });
}

export const annexAgentParity = createAnnexAgentParityHost();
