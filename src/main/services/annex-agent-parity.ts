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
import { answerWith, refuse, whileAuthorized, type ParityAccess } from './annex-parity-access';
import type { ParityReply } from './annex-parity-routes';
import { AgentNotFoundError, OrchestratorNotFoundError } from './agent-errors';
import { GrantUndoError, readAgentGrants, resetAgentGrants, setAgentGrant, undoAgentGrantChange } from './agent-grants-service';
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
import { isPlainRecord } from '../../shared/records';

export type AgentParityReply = ParityReply;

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

/** A refusal in the host's own words, without anything secret in them. */
const refuseSaying = (status: number, error: string, message: string): ParityReply => refuse(status, error, redactSecretValues(message));

const MAX_REMOVE_DISPOSED_MANY = 5000;

function decodeId(raw: string, isValid: (id: string) => boolean): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    return isValid(decoded) ? decoded : null;
  } catch {
    // telemetry-exempt: malformed percent-encoding is answered as invalid_id.
    return null;
  }
}

export const decodeParityId = (raw: string): string | null => decodeId(raw, isValidParityId);

/** The id in a path or body, or `invalid_id`. */
function idFrom(raw: string, isValid: (id: string) => boolean = isValidParityId): string {
  return decodeId(raw, isValid) ?? answerWith(refuse(400, 'invalid_id'));
}

/** A body with no fields but these, or `invalid_body`. */
function bodyFields(raw: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!isPlainRecord(raw) || !Object.keys(raw).every((key) => allowed.includes(key))) return invalidBody();
  return raw;
}

function emptyBody(raw: unknown): void {
  if (raw !== undefined) bodyFields(raw, []);
}

const invalidBody = (): never => answerWith(refuse(400, 'invalid_body'));
const invalidQuery = (): never => answerWith(refuse(400, 'invalid_query'));

/** The one value given for each of these, and `invalid_query` for any other name or a second value. */
function queryValues<Name extends string>(query: URLSearchParams, names: readonly Name[]): Partial<Record<Name, string>> {
  const values: Partial<Record<Name, string>> = {};
  for (const [key, value] of query) {
    if (!names.includes(key as Name) || key in values) return invalidQuery();
    values[key as Name] = value;
  }
  return values;
}

function optionalFlag(value: string | undefined): boolean | undefined {
  if (value === undefined || value === 'true' || value === 'false') return value === undefined ? undefined : value === 'true';
  return invalidQuery();
}

function normalizeProjectKey(p: string): string {
  return process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
}

function sanitizeDisposeChecks(checks: HelperDisposeChecks): HelperDisposeChecks {
  return {
    ...checks,
    ...(checks.error !== undefined && { error: redactSecretValues(checks.error) }),
    ...(checks.unpushedCommits?.length && {
      unpushedCommits: checks.unpushedCommits.map((c) => ({ ...c, subject: redactSecretValues(c.subject) })),
    }),
  };
}

const sanitizeBlocked = <B extends { checks: HelperDisposeChecks }>(blocked: B[]): B[] =>
  blocked.map((b) => ({ ...b, checks: sanitizeDisposeChecks(b.checks) }));

const agentMissing = (err: unknown): ParityReply | undefined =>
  err instanceof AgentNotFoundError || err instanceof OrchestratorNotFoundError ? refuse(404, 'agent_not_found') : undefined;

/** One of the host's own messages as it is, and a fixed one for any other. */
function refusedSaying(status: number, code: string, known: ReadonlySet<string>, otherwise: string) {
  return (err: unknown): ParityReply | undefined =>
    err instanceof Error ? refuseSaying(status, code, known.has(err.message) ? err.message : otherwise) : undefined;
}
const grantRefused = refusedSaying(400, 'grant_refused', KNOWN_GRANT_REFUSAL_MESSAGES, 'Grant change was refused.');
const restoreRefused = refusedSaying(409, 'restore_refused', KNOWN_RESTORE_REFUSAL_MESSAGES, 'Could not restore agent settings from backup.');

const UNDO_STATUS: Partial<Record<GrantUndoError['code'], number>> = { grant_change_not_found: 404, grant_change_already_undone: 409 };
function undoRefused(err: unknown): ParityReply | undefined {
  if (err instanceof GrantUndoError) {
    if (err.code === 'agent_not_found') return refuse(404, 'agent_not_found');
    const status = UNDO_STATUS[err.code];
    if (status) return refuseSaying(status, err.code, err.message);
  }
  return grantRefused(err);
}

/** One agent a request names, in a project of this computer's. */
interface AgentRequest extends ParityAccess {
  projectPath: string;
  agentId: string;
}

export function createAnnexAgentParityHost(deps: AnnexAgentParityDeps = DEFAULT_DEPS) {
  async function findProject(projectId: string, allowDispatcher = true): Promise<Project | undefined> {
    const dispatcher = allowDispatcher ? deps.dispatcherFolderProject(projectId) : undefined;
    return dispatcher ?? (await deps.listProjects()).find((p) => p.id === projectId);
  }

  async function projectPathOf({ step }: ParityAccess, projectId: string, allowDispatcher?: boolean): Promise<string> {
    const project = await step(() => findProject(projectId, allowDispatcher));
    return project ? project.path : answerWith(refuse(404, 'project_not_found'));
  }

  /** A route about one agent. `parse` reads the query or body, before the project is looked up. */
  function aboutAgent<Raw, Input>(parse: (raw: Raw) => Input, run: (request: AgentRequest, input: Input) => Promise<unknown>) {
    return (projectIdRaw: string, agentIdRaw: string, raw: Raw, authorized: () => boolean): Promise<ParityReply> =>
      whileAuthorized(authorized, async (access) => {
        const projectId = idFrom(projectIdRaw);
        const agentId = idFrom(agentIdRaw);
        const input = parse(raw);
        const projectPath = await projectPathOf(access, projectId);
        return { status: 200, body: await run({ ...access, projectPath, agentId }, input) };
      });
  }

  /** The same, for a route with nothing to read but the path. */
  function readAgent(run: (request: AgentRequest) => Promise<unknown>) {
    const route = aboutAgent((_raw: undefined): undefined => undefined, run);
    return (projectIdRaw: string, agentIdRaw: string, authorized: () => boolean): Promise<ParityReply> =>
      route(projectIdRaw, agentIdRaw, undefined, authorized);
  }

  const readHelpers = aboutAgent((query: URLSearchParams) => {
    const { recursive, includeDisposed } = queryValues(query, ['recursive', 'includeDisposed']);
    return { recursive: optionalFlag(recursive), includeDisposed: optionalFlag(includeDisposed) };
  }, async ({ step, projectPath, agentId }, options): Promise<HelperInProjectWithOwnership[]> => {
    const entries = await step(() => deps.listHelpersEverywhere(projectPath, agentId, options));
    if (entries.length === 0) return [];
    const projects = await step(() => deps.listProjects().catch((): Project[] => []));
    const ids = new Map(projects.map((p) => [normalizeProjectKey(p.path), p.id] as const));
    return entries.map((e) => ({
      projectId: ids.get(normalizeProjectKey(e.projectPath)),
      projectPath: e.projectPath,
      config: redactDurableConfigForRemote(e.config),
      ...(deps.helperOwnership && !isDisposedAgent(e.config) && { ownership: deps.helperOwnership(e.config.id) }),
    }));
  });

  const readDisposeChecks = readAgent(async ({ step, projectPath, agentId }) =>
    sanitizeDisposeChecks(await step(() => deps.getDisposeChecks(projectPath, agentId))));

  const readDeleteHelpersPreview = aboutAgent((query: URLSearchParams): HelperDeleteChoice => {
    const { choice } = queryValues(query, ['choice']);
    return choice === 'dispose' || choice === 'keep' ? choice : invalidQuery();
  }, async ({ step, projectPath, agentId }, choice): Promise<HelperCascadeResult> => {
    const preview = await step(() => deps.resolveHelpersForDelete(projectPath, agentId, choice, { dryRun: true }));
    return {
      ...preview,
      message: redactSecretValues(preview.message),
      ...(preview.blocked && { blocked: sanitizeBlocked(preview.blocked) }),
    };
  });

  const readHelperAccess = aboutAgent((query: URLSearchParams) => {
    const { helperProvider } = queryValues(query, ['helperProvider']);
    return helperProvider === undefined || isValidHelperProvider(helperProvider) ? { helperProvider } : invalidQuery();
  }, ({ step, projectPath, agentId }, options) =>
    step(() => deps.resolveHelperLaunchSettings(projectPath, agentId, options), agentMissing));

  const readAgentGrantsRoute = readAgent(({ step, projectPath, agentId }) =>
    step(() => deps.readAgentGrants(projectPath, agentId), agentMissing));

  const readGrantTools = (authorized: () => boolean): Promise<ParityReply> =>
    whileAuthorized(authorized, async ({ step }) => ({ status: 200, body: await step(() => deps.grantToolMap()) }));

  const readBackupInfo = (projectIdRaw: string, authorized: () => boolean): Promise<ParityReply> =>
    whileAuthorized(authorized, async (access) => {
      const projectPath = await projectPathOf(access, idFrom(projectIdRaw), false);
      const info = await access.step(() => deps.getBackupInfo(projectPath));
      return { status: 200, body: info ? { ...info, backupAgents: info.backupAgents.map(redactDurableConfigForRemote) } : null };
    });

  /** Forgets a deleted agent and its deleted helpers. Null when it is already gone. */
  async function forgetDisposed({ step }: ParityAccess, projectPath: string, agentId: string): Promise<{ ok: boolean; message: string } | null> {
    const config = await step(() => deps.getDurableConfig(projectPath, agentId));
    if (!config) return null;
    if (!isDisposedAgent(config)) return { ok: false, message: redactSecretValues(`${config.name} isn't deleted`) };
    // From here on it is finished, even if access ends halfway.
    const result = await deps.deleteUnregister(projectPath, agentId);
    if (result.ok) await deps.removeDisposedHelpersOf(projectPath, agentId);
    return { ok: result.ok, message: redactSecretValues(result.message) };
  }

  const removeDisposed = aboutAgent(emptyBody, async (request) => {
    const result = await forgetDisposed(request, request.projectPath, request.agentId);
    if (result?.ok) deps.broadcastSnapshotRefresh();
    request.check();
    return result ?? { ok: true, message: 'Already removed' };
  });

  const removeDisposedMany = (rawBody: unknown, authorized: () => boolean): Promise<ParityReply> =>
    whileAuthorized(authorized, async (access) => {
      const { entries } = bodyFields(rawBody, ['entries']);
      if (!Array.isArray(entries) || entries.length > MAX_REMOVE_DISPOSED_MANY) return invalidBody();
      const named = entries.map((item) => {
        const { projectId, agentId } = bodyFields(item, ['projectId', 'agentId']);
        if (typeof projectId !== 'string' || typeof agentId !== 'string') return invalidBody();
        if (!isValidParityId(projectId) || !isValidParityId(agentId)) return answerWith(refuse(400, 'invalid_id'));
        return { projectId, agentId };
      });

      const done: RemoveDisposedManyResult = { removed: 0, failed: [] };
      try {
        for (const { projectId, agentId } of named) {
          access.check();
          const project = await access.step(() => findProject(projectId));
          const result = project ? await forgetDisposed(access, project.path, agentId) : { ok: false, message: 'Project not found' };
          if (result?.ok) done.removed++;
          else if (result) done.failed.push({ agentId, message: result.message });
        }
      } finally {
        // Also when it stops halfway: what was removed is gone from every list.
        if (done.removed > 0) deps.broadcastSnapshotRefresh();
      }
      access.check();
      return { status: 200, body: done };
    });

  const turnOffOrchestrationRoute = aboutAgent((raw: unknown) => {
    const { choice, force } = bodyFields(raw, ['choice', 'force']);
    if (choice !== 'keep' && choice !== 'dispose' && choice !== 'cancel') return invalidBody();
    if (force !== undefined && typeof force !== 'boolean') return invalidBody();
    return { choice: choice as OrchestrationOffChoice, force: force as boolean | undefined };
  }, async ({ step, projectPath, agentId }, { choice, force }): Promise<TurnOffOrchestrationResult> => {
    if (deps.isDispatcherAgent(projectPath, agentId)) {
      answerWith(refuse(400, 'dispatcher_not_allowed', "The Dispatcher can't be given orchestration settings."));
    }
    const { disposedAgents: _localPaths, ...result } = await step(async () => {
      const turnedOff = await deps.turnOffOrchestration(projectPath, agentId, choice, { force });
      if (turnedOff.ok && !turnedOff.cancelled) deps.broadcastSnapshotRefresh();
      return turnedOff;
    });
    return {
      ...result,
      message: redactSecretValues(result.message),
      ...(result.blocked && { blocked: sanitizeBlocked(result.blocked) }),
      ...(result.failed && { failed: result.failed.map((f) => ({ ...f, reason: redactSecretValues(f.reason) })) }),
    };
  });

  const updateSessionNameRoute = (agentIdRaw: string, sessionIdRaw: string, rawBody: unknown, authorized: () => boolean): Promise<ParityReply> =>
    whileAuthorized(authorized, async (access) => {
      const agentId = idFrom(agentIdRaw);
      const sessionId = idFrom(sessionIdRaw, isValidParitySessionId);
      const { projectId, friendlyName } = bodyFields(rawBody, ['projectId', 'friendlyName']);
      if (typeof projectId !== 'string') return invalidBody();
      if (!isValidParityId(projectId)) return refuse(400, 'invalid_id');
      if (!isValidFriendlySessionName(friendlyName)) return invalidBody();
      const projectPath = await projectPathOf(access, projectId);
      await access.step(() => deps.updateSessionName(projectPath, agentId, sessionId, friendlyName));
      return { status: 200, body: { ok: true } };
    });

  const setAgentGrantRoute = aboutAgent(
    (raw: unknown) => bodyFields(raw, ['action', 'target', 'mode']),
    ({ step, projectPath, agentId }, { action, target, mode }) =>
      step(() => deps.setAgentGrant(projectPath, agentId, { action, target, mode } as Omit<GrantChange, 'by' | 'at'>),
        (err) => agentMissing(err) ?? grantRefused(err)),
  );

  const resetAgentGrantsRoute = aboutAgent(emptyBody, ({ step, projectPath, agentId }) =>
    step(() => deps.resetAgentGrants(projectPath, agentId), agentMissing));

  const undoAgentGrantChangeRoute = aboutAgent((raw: unknown) => {
    const { historyEntryId } = bodyFields(raw, ['historyEntryId']);
    return isValidGrantHistoryEntryId(historyEntryId) ? historyEntryId : invalidBody();
  }, ({ step, projectPath, agentId }, historyEntryId) =>
    step(() => (deps.undoAgentGrantChange ?? undoAgentGrantChange)(projectPath, agentId, historyEntryId), undoRefused));

  const restoreFromBackupRoute = (projectIdRaw: string, rawBody: unknown, authorized: () => boolean): Promise<ParityReply> =>
    whileAuthorized(authorized, async (access) => {
      const projectId = idFrom(projectIdRaw);
      emptyBody(rawBody);
      const projectPath = await projectPathOf(access, projectId, false);
      const { restoredCount, agents } = await access.step(async () => {
        const result = await deps.restoreFromBackup(projectPath);
        if (result.restoredCount > 0) deps.broadcastSnapshotRefresh();
        return result;
      }, restoreRefused);
      return { status: 200, body: { restoredCount, agents: agents.map(redactDurableConfigForRemote) } };
    });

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
