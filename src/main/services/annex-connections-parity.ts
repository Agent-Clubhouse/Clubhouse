/**
 * Host side of remote connection inventory & canvas navigation parity routes (#4664):
 * - GET /api/v1/connections/bindings
 * - GET /api/v1/connections/tool-connections
 * - GET /api/v1/connections/dispatcher-links
 * - GET /api/v1/connections/sources?agentId=...
 * - GET /api/v1/connections/card-targets?agentId=...
 * - GET /api/v1/connections/canvas-targets?kind=...&targetId=...
 * - GET /api/v1/connections/canvas-navigation?kind=...&targetId=...[&projectId=...]
 * - GET /api/v1/connections/agent-target?agentId=...
 *
 * Delegates to the same host services as local IPC handlers in
 * mcp-binding-handlers.ts and canvas-index-handlers.ts, rechecks authorization
 * before and after every await, and redacts any secret values before leaving the host.
 */
import * as os from 'os';
import { parseAgentAddress } from '../../shared/agent-address';
import type { AgentNavigationTarget, CanvasNavigationSnapshot, GroupProjectNavigationIndex } from '../../shared/canvas-index-types';
import type { NavigableCanvasTargetKind } from '../../shared/canvas-persistence';
import type { AddCardConnection } from '../../shared/connection-picker';
import { IPC } from '../../shared/ipc-channels';
import {
  MCP_UNBIND_CANVAS_CLEANUP,
  type McpUnbindResult,
} from '../../shared/mcp-unbind';
import {
  CONNECTIONS_PARITY_LIMITS,
  hasOnlyKeys,
  isNavigableCanvasTargetKind,
  isValidAddCardConnection,
  isValidBindCause,
  isValidBindTarget,
  isValidConnectionAddress,
  isValidConnectionId,
  isValidConnectionSourceKind,
  isValidInstructionsMap,
  isValidRemoteSourceKind,
  isValidSafeProjectId,
  isValidSaveGuidanceRequest,
  isValidToolNameList,
  isValidUnbindCause,
  SET_TOOLS_ENABLE_UNAVAILABLE,
  SET_TOOLS_ENABLE_UNAVAILABLE_MESSAGE,
  SET_TOOLS_KEPT_OFF_MESSAGE,
  SET_TOOLS_REFUSED,
  SET_TOOLS_UNCONFIRMED,
  SET_TOOLS_UNKNOWN_MESSAGE,
  type RemoteAgentNavigationConfig,
  type RemoteAgentNavigationProject,
  type RemoteAgentNavigationTarget,
  type RemoteBindTarget,
} from '../../shared/remote-connections-parity';
import type { DispatcherLink } from '../../shared/types';
import { createDiagRedactor } from '../telemetry/diag-redaction';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { bindingManager, type McpBinding } from './clubhouse-mcp';
import type { ConnectionToolCatalog } from './clubhouse-mcp/types';
import { ConnectionsAuthorizationRevokedError, isConnectionsAuthRevokedError } from './connection-auth-fence';
import { addCardConnection, listConnectionPickerTargets } from './connection-card';
import {
  applyConnectionTools,
  copyMemberToolState,
  MemberEnableUnavailableError,
  type CopyMemberToolState,
  makeTwoWay,
  removeSourceAcrossMachines,
  setLocalWake,
  setToolsAcrossMachines,
} from './connection-grants';
import type { ConnectionCommitPrecondition } from './connection-grants-store';
import {
  getConnectionGuidance,
  getConnectionGuidanceCatalog,
  previewConnectionGuidance,
  saveConnectionGuidance,
} from './connection-guidance';
import { listConnectionSources, removeConnectionSource } from './connection-sources';
import {
  readTargetCanvasForNavigation,
  resolveAgentNavigationTarget,
  resolveTargetCanvasIndex,
} from './connection-target-navigation';
import { isRemovalUnsaved, listDispatcherLinksForUser } from './dispatcher-connections';
import { federationDirection } from './dispatcher-federation-policy';
import { bindToGroupProject } from './group-project-bind';
import { GroupProjectHostError } from './group-project-host';
import { excludeMember, isMembershipManaged } from './group-project-membership';
import { appLog } from './log-service';
import { ORCHESTRATOR_CONNECTION_SOURCE_ID } from './orchestrator-connections';
import {
  clearBindingRemovedByUser,
  keepHeldBinding,
  listSoleOwnedPairs,
  markBindingRemovedByUser,
} from './persisted-bindings';
import { auditChanged } from './settings-audit';
import type { SettingsCommitPrecondition } from './settings-store';
import { isRecord } from '../../shared/records';
import { answerWith, refuse, revoked, whileAuthorized } from './annex-parity-access';
import { bodyFields, jsonBytes } from './annex-parity-input';
import type { ParityReply } from './annex-parity-routes';

export type ConnectionsParityReply = ParityReply;

export interface AnnexConnectionsParityDeps {
  getAllBindings: () => McpBinding[];
  getBindingsForAgent: (agentId: string) => McpBinding[];
  restoreInstructions: (agentId: string, targetId: string, instructions: Record<string, string>) => void;
  listToolConnections: () => Array<{ agentId: string; targetId: string }>;
  listDispatcherLinks: () => Promise<DispatcherLink[]>;
  listConnectionSources: typeof listConnectionSources;
  listConnectionPickerTargets: typeof listConnectionPickerTargets;
  resolveTargetCanvasIndex: typeof resolveTargetCanvasIndex;
  readTargetCanvasForNavigation: (kind: NavigableCanvasTargetKind, targetId: string, projectId?: string) => Promise<CanvasNavigationSnapshot>;
  resolveAgentNavigationTarget: typeof resolveAgentNavigationTarget;
  getConnectionGuidance: typeof getConnectionGuidance;
  getConnectionGuidanceCatalog: (agentId: string, targetId: string) => ConnectionToolCatalog;
  previewConnectionGuidance: (agentId: string, targetId: string, instructions: Record<string, string>) => Record<string, string>;
  saveConnectionGuidance: typeof saveConnectionGuidance;
  addCardConnection: (request: AddCardConnection, precondition?: ConnectionCommitPrecondition) => Promise<void>;
  makeTwoWay: typeof makeTwoWay;
  applyConnectionTools: typeof applyConnectionTools;
  copyMemberToolState: typeof copyMemberToolState;
  setLocalWake: typeof setLocalWake;
  removeConnectionSource: typeof removeConnectionSource;
  setToolsAcrossMachines: typeof setToolsAcrossMachines;
  removeSourceAcrossMachines: typeof removeSourceAcrossMachines;
  bindWire: (agentId: string, target: RemoteBindTarget) => boolean;
  unbindWire: (agentId: string, targetId: string) => void;
  clearBindingRemovedByUser: typeof clearBindingRemovedByUser;
  markBindingRemovedByUser: typeof markBindingRemovedByUser;
  keepHeldBinding: typeof keepHeldBinding;
  isFederationDirection: (agentId: string, targetId: string) => boolean;
  bindToGroupProject: typeof bindToGroupProject;
  isMembershipManaged: typeof isMembershipManaged;
  excludeMember: (groupProjectId: string, agentId: string, options: { precondition: SettingsCommitPrecondition }) => Promise<unknown>;
  isRemovalUnsaved: typeof isRemovalUnsaved;
  broadcastBindingsChanged: () => void;
  auditChanged: (scope: 'agent', key: string, agentId: string) => void;
}

function federationEnd(id: string) {
  const parsed = parseAgentAddress(id);
  return { agentId: parsed.agentId, ...(parsed.machine && { machineId: parsed.machine }) };
}

function getDefaultDeps(): AnnexConnectionsParityDeps {
  return {
    getAllBindings: () => bindingManager.getAllBindings(),
    getBindingsForAgent: (agentId) => bindingManager.getBindingsForAgent(agentId),
    restoreInstructions: (agentId, targetId, instructions) => bindingManager.restoreInstructions(agentId, targetId, instructions),
    listToolConnections: () => listSoleOwnedPairs(ORCHESTRATOR_CONNECTION_SOURCE_ID),
    listDispatcherLinks: () => listDispatcherLinksForUser({ strict: true }),
    listConnectionSources,
    listConnectionPickerTargets,
    resolveTargetCanvasIndex,
    readTargetCanvasForNavigation,
    resolveAgentNavigationTarget,
    getConnectionGuidance,
    getConnectionGuidanceCatalog,
    previewConnectionGuidance,
    saveConnectionGuidance,
    addCardConnection,
    makeTwoWay,
    applyConnectionTools,
    copyMemberToolState,
    setLocalWake,
    removeConnectionSource,
    setToolsAcrossMachines,
    removeSourceAcrossMachines,
    bindWire: (agentId, target) => bindingManager.bind(agentId, target),
    unbindWire: (agentId, targetId) => { bindingManager.unbind(agentId, targetId); },
    clearBindingRemovedByUser,
    markBindingRemovedByUser,
    keepHeldBinding,
    isFederationDirection: (agentId, targetId) => !!federationDirection(federationEnd(agentId), federationEnd(targetId)),
    bindToGroupProject,
    isMembershipManaged,
    excludeMember,
    isRemovalUnsaved,
    broadcastBindingsChanged: () => { broadcastToAllWindows(IPC.MCP_BINDING.BINDINGS_CHANGED, bindingManager.getAllBindings()); },
    auditChanged: (scope, key, agentId) => { void auditChanged(scope, key, agentId); },
  };
}

const COMMITTED_CHANGED: ParityReply = { status: 409, body: { error: 'connections_committed_connection_changed', committed: true } };

/** Fixed text per kind of failure; nothing the group project's computer wrote is passed on. */
const COPY_CHANGE_MESSAGES: Partial<Record<GroupProjectHostError['code'], string>> = {
  refused: 'The group project’s computer didn’t take this change.',
  read_only: 'This group project is read-only on that computer.',
  queue_full: 'Too many changes are already waiting for the group project’s computer.',
};

/**
 * A change from a copy that didn't answer: what is off now, and which change it
 * was. Only an error saying it wasn't saved is a refusal; any other leaves the
 * outcome unknown. `state` is missing when it couldn't be read, or the
 * connection is gone. `operationId`: the change, once it was saved to send.
 */
function copyChangeReply(err: unknown, state: CopyMemberToolState | undefined, operationId: string | undefined): ConnectionsParityReply {
  const code = err instanceof GroupProjectHostError ? err.code : undefined;
  const unknown = !code || code === 'outcome_unknown';
  // The unknown outcome's own text is this app's, saying what is and isn't known.
  const said = unknown
    ? code ? (err as Error).message : SET_TOOLS_UNKNOWN_MESSAGE
    : COPY_CHANGE_MESSAGES[code] ?? 'Could not update connection tools.';
  return {
    status: 409,
    body: {
      error: unknown ? SET_TOOLS_UNCONFIRMED : SET_TOOLS_REFUSED,
      message: state?.keptOff.length ? `${said} ${SET_TOOLS_KEPT_OFF_MESSAGE}` : said,
      ...(state && { disabledTools: state.disabledTools, keptOff: state.keptOff }),
      ...(operationId && { operationId }),
    },
  };
}

function redactText(input: string): string {
  return createDiagRedactor({ homeDir: os.homedir() }).text(input);
}

const ok = (body: unknown): ParityReply => ({ status: 200, body });
const DONE = ok({ ok: true });

const bounded = (body: unknown, maxBytes: number = CONNECTIONS_PARITY_LIMITS.maxResponseBytes): ParityReply => (
  jsonBytes(body) > maxBytes ? refuse(413, 'response_too_large') : ok(body)
);

/** The code for a failure, and what to say when the failure itself says nothing. */
type Failure = readonly [error: string, message: string];

const failedWith = ([error, message]: Failure, cause: unknown): ParityReply => refuse(409, error, cause instanceof Error ? redactText(cause.message) : message);

/** This value if it's right, or else this refusal. */
const valid = <T>(value: unknown, isValid: (value: unknown) => value is T, error: string): T => (isValid(value) ? value : answerWith(refuse(400, error)));
const optional = <T>(value: unknown, isValid: (value: unknown) => value is T, error: string): T | undefined => (value === undefined ? undefined : valid(value, isValid, error));
const agentIdFrom = (value: unknown): string => valid(value, isValidConnectionId, 'invalid_agent_id');
const targetIdFrom = (value: unknown): string => valid(value, isValidConnectionAddress, 'invalid_target_id');
const isFlag = (value: unknown): value is boolean => typeof value === 'boolean';

function toolOptionsFrom(raw: unknown): { restore: boolean; start: boolean; turnOn?: string[] } {
  if (raw === undefined) return { restore: false, start: false };
  const error = 'invalid_options';
  if (!isRecord(raw) || !hasOnlyKeys(raw, ['restore', 'start', 'turnOn'])) return answerWith(refuse(400, error));
  const turnOn = optional(raw.turnOn, isValidToolNameList, error);
  return { restore: optional(raw.restore, isFlag, error) === true, start: optional(raw.start, isFlag, error) === true, ...(turnOn && { turnOn }) };
}

function sanitizeTargetCanvasIndex(index: GroupProjectNavigationIndex): GroupProjectNavigationIndex {
  return {
    stores: index.stores.map((store) => ({ ...store, ...(store.error !== undefined && { error: redactText(store.error) }) })),
    ...(index.groupProjects !== undefined && { groupProjects: index.groupProjects }),
    ...(index.error !== undefined && { error: redactText(index.error) }),
  };
}

function sanitizeAgentTarget(target: AgentNavigationTarget): RemoteAgentNavigationTarget {
  if ('error' in target) {
    return { error: redactText(target.error) };
  }
  const project: RemoteAgentNavigationProject = {
    id: target.project.id,
    name: target.project.name,
    ...(target.project.displayName !== undefined && { displayName: target.project.displayName }),
  };
  if (target.config === undefined) {
    return { project };
  }
  const cfg = target.config;
  const config: RemoteAgentNavigationConfig = {
    id: cfg.id,
    name: cfg.name,
    color: cfg.color,
    ...(cfg.icon !== undefined && { icon: cfg.icon }),
    ...(cfg.emoji !== undefined && { emoji: cfg.emoji }),
    ...(cfg.orchestrator !== undefined && { orchestrator: cfg.orchestrator }),
    ...(cfg.model !== undefined && { model: cfg.model }),
    ...(cfg.parentAgentId !== undefined && { parentAgentId: cfg.parentAgentId }),
    ...(cfg.creation !== undefined && {
      creation: {
        state: cfg.creation.state,
        ...(cfg.creation.reason !== undefined && { reason: redactText(cfg.creation.reason) }),
      },
    }),
  };
  return { project, config };
}

type Authorized = () => boolean;

/** What a change is made with. */
interface Change {
  /** Goes with every save, so that nothing is saved once access has ended. */
  precondition: ConnectionCommitPrecondition;
  /** Says that something is changed. A save with `precondition` says so itself. */
  made: () => void;
  isMade: () => boolean;
  /** One part of the change, whose failure has an answer of its own. */
  step: <T>(work: () => T | Promise<T>, refusal?: (error: unknown) => ParityReply | undefined | Promise<ParityReply | undefined>) => Promise<T>;
}

/**
 * Makes a change for a caller while they may. One whose access ended hears whether anything was changed
 * by then. A failure is answered with `failure`, or thrown on without one.
 */
const changing = (authorized: Authorized, failure: Failure | undefined, make: (change: Change) => Promise<ParityReply>): Promise<ParityReply> => (
  whileAuthorized(authorized, (access) => {
    let changed = false;
    const made = (): void => { changed = true; };
    // Some services carry on after a failure, but never after this one.
    const check = (): void => { if (!authorized()) throw new ConnectionsAuthorizationRevokedError(); };
    const ended = (): ParityReply | undefined => (changed ? COMMITTED_CHANGED : undefined);
    const step: Change['step'] = (work, refusal) => (
      access.step(work, (error) => (isConnectionsAuthRevokedError(error) ? ended() ?? revoked() : refusal?.(error)), ended)
    );
    const precondition = { prepare: async () => check(), check, atomicCommitted: made, committed: made };
    return step(() => make({ precondition, made, isMade: () => changed, step }), failure && ((error) => failedWith(failure, error)));
  })
);

/** Makes a change that is made once the service is done, and has nothing to show for it. */
const changingAll = (authorized: Authorized, failure: Failure, make: (precondition: ConnectionCommitPrecondition) => Promise<unknown>): Promise<ParityReply> => (
  changing(authorized, failure, async ({ precondition, made }) => {
    await make(precondition);
    made();
    return DONE;
  })
);

/** Reads something for a caller. `load` first checks what they asked for. */
const reading = (authorized: Authorized, load: () => unknown, failure?: Failure, maxBytes?: number): Promise<ParityReply> => (
  whileAuthorized(authorized, async ({ step }) => bounded(await step(load, failure && ((error) => failedWith(failure, error))), maxBytes))
);

export function createAnnexConnectionsParityHost(deps: AnnexConnectionsParityDeps = getDefaultDeps()) {
  const { maxGuidanceResponseBytes } = CONNECTIONS_PARITY_LIMITS;

  function refusePlugin(agentId: string, targetId: string): void {
    if (deps.getBindingsForAgent(agentId).some((b) => b.targetId === targetId && b.targetKind === 'plugin')) answerWith(refuse(403, 'plugin_binding_forbidden'));
  }

  const setDisabledToolsForRemote = (body: unknown, authorized: Authorized): Promise<ParityReply> => (
    changing(authorized, [SET_TOOLS_REFUSED, 'Could not update connection tools.'], async ({ precondition, made, isMade, step }) => {
      const asked = bodyFields(body, ['agentId', 'targetId', 'disabledTools', 'options']);
      const agentId = agentIdFrom(asked.agentId);
      const targetId = targetIdFrom(asked.targetId);
      const disabledTools = valid(asked.disabledTools, isValidToolNameList, 'invalid_disabled_tools');
      const options = toolOptionsFrom(asked.options);
      refusePlugin(agentId, targetId);

      // This request's change, if it now waits for a copy's host. Said even if the connection is gone since.
      let queuedId: string | undefined;
      const memberState = async (): Promise<CopyMemberToolState | 'unreadable' | undefined> => {
        try {
          return await deps.copyMemberToolState(agentId, targetId);
        } catch (err) {
          // telemetry-exempt: logged; the reply then claims nothing it couldn't read
          appLog('core:annex', 'warn', 'Could not read a member’s tool switches for a reply', { meta: { agentId, error: err instanceof Error ? err.message : String(err) } });
          return 'unreadable';
        } finally {
          precondition.check();
        }
      };

      await step(async () => {
        try {
          await deps.applyConnectionTools(agentId, targetId, disabledTools, {
            ...options, precondition, refuseUnappliedEnable: true, queuedAs: (operationId) => { queuedId = operationId; },
          });
          made();
        } finally {
          // Audited once made: a refused or unknown change isn't recorded as one (#5089).
          if (isMade()) deps.auditChanged('agent', 'agent.mcp_binding.disabled_tools', agentId);
        }
      }, async (err) => {
        if (err instanceof MemberEnableUnavailableError) return refuse(409, SET_TOOLS_ENABLE_UNAVAILABLE, SET_TOOLS_ENABLE_UNAVAILABLE_MESSAGE);
        const state = await memberState();
        // By the error and the change it names, never by whether the connection is still there.
        const operationId = (err as { operationId?: string } | undefined)?.operationId ?? queuedId;
        const isCopyChange = operationId || state || (err instanceof GroupProjectHostError && err.code === 'outcome_unknown');
        return isCopyChange ? copyChangeReply(err, state === 'unreadable' ? undefined : state, operationId) : undefined;
      });
      const state = await memberState();
      const { keptOff: _kept, ...shown }: Partial<CopyMemberToolState> = state === 'unreadable' ? { unconfirmed: true } : state ?? {};
      return ok({ ok: true, ...shown, ...(queuedId && { waitingForHost: true, operationId: queuedId }) });
    })
  );

  const bindWireForRemote = (body: unknown, authorized: Authorized): Promise<ParityReply> => (
    changing(authorized, ['bind_wire_refused', 'Could not bind to group project.'], async ({ precondition, made }) => {
      const asked = bodyFields(body, ['agentId', 'target', 'cause']);
      const agentId = agentIdFrom(asked.agentId);
      if (isRecord(asked.target) && asked.target.targetKind === 'plugin') return refuse(403, 'plugin_binding_forbidden');
      const target = valid(asked.target, isValidBindTarget, 'invalid_bind_target');
      const cause = optional(asked.cause, isValidBindCause, 'invalid_bind_cause');
      const bindNow = (): void => {
        precondition.check();
        deps.clearBindingRemovedByUser(agentId, target.targetId);
        const isNew = deps.bindWire(agentId, target);
        made();
        if (!isNew) deps.broadcastBindingsChanged();
      };
      if (target.targetKind !== 'group-project') {
        bindNow();
        return ok({ result: null });
      }
      const joined = (): void => {
        made();
        deps.broadcastBindingsChanged();
      };
      return ok({ result: (await deps.bindToGroupProject(target.targetId, agentId, cause, { bindNow, joined, precondition })) ?? null });
    })
  );

  const unbindWireForRemote = (body: unknown, authorized: Authorized): Promise<ParityReply> => (
    changing(authorized, undefined, async ({ precondition, made, step }) => {
      const asked = bodyFields(body, ['agentId', 'targetId', 'cause']);
      const agentId = agentIdFrom(asked.agentId);
      const targetId = targetIdFrom(asked.targetId);
      const cause = optional(asked.cause, isValidUnbindCause, 'invalid_unbind_cause');
      refusePlugin(agentId, targetId);
      const isCleanup = cause === MCP_UNBIND_CANVAS_CLEANUP;
      if ((isCleanup && deps.keepHeldBinding(agentId, targetId)) || deps.isFederationDirection(agentId, targetId)) return ok({ kept: true } satisfies McpUnbindResult);
      const bound = deps.getBindingsForAgent(agentId).find((b) => b.targetId === targetId);
      // Match local IPC (mcp-binding-handlers.ts): unbind and mark removed even if group exclusion fails.
      deps.unbindWire(agentId, targetId);
      deps.markBindingRemovedByUser(agentId, targetId);
      made();
      if (!isCleanup && bound?.targetKind === 'group-project') {
        await step(async () => {
          const managed = await deps.isMembershipManaged(targetId);
          precondition.check();
          if (managed) await deps.excludeMember(targetId, agentId, { precondition });
        }, (error) => {
          const { status, body: said } = failedWith(['unbind_group_exclude_failed', 'Could not exclude agent from group project.'], error);
          return { status, body: { ...said as object, unbound: true } };
        });
      }
      const removalNotSaved = await deps.isRemovalUnsaved({ agentId, targetId });
      return ok({ kept: false, ...(removalNotSaved && { removalNotSaved }) } satisfies McpUnbindResult);
    })
  );

  return {
    readBindings: (authorized: Authorized) => reading(authorized, () => ({ bindings: deps.getAllBindings() })),
    readToolConnections: (authorized: Authorized) => reading(authorized, () => ({ pairs: deps.listToolConnections() })),
    readDispatcherLinks: (authorized: Authorized) => (
      reading(authorized, async () => ({ links: await deps.listDispatcherLinks() }), ['dispatcher_links_unreadable', 'Dispatcher links could not be read.'])
    ),
    readConnectionSources: (agentId: unknown, authorized: Authorized) => (
      reading(authorized, () => deps.listConnectionSources(agentIdFrom(agentId)), ['connection_sources_unreadable', 'Connection sources could not be read.'])
    ),
    readCardTargets: (agentId: unknown, authorized: Authorized) => (
      reading(authorized, () => deps.listConnectionPickerTargets(agentIdFrom(agentId)), ['card_targets_unreadable', 'Connection targets could not be read.'])
    ),
    readTargetCanvases: (kind: unknown, targetId: unknown, authorized: Authorized) => reading(authorized, async () => sanitizeTargetCanvasIndex(
      await deps.resolveTargetCanvasIndex(valid(kind, isNavigableCanvasTargetKind, 'invalid_target_kind'), valid(targetId, isValidConnectionId, 'invalid_target_id')),
    ), ['target_canvases_unreadable', 'Target canvases could not be read.']),
    readCanvasNavigation: (kind: unknown, targetId: unknown, projectId: unknown, authorized: Authorized) => reading(authorized, () => deps.readTargetCanvasForNavigation(
      valid(kind, isNavigableCanvasTargetKind, 'invalid_target_kind'),
      valid(targetId, isValidConnectionId, 'invalid_target_id'),
      ...(projectId === undefined ? [] : [valid(projectId, isValidSafeProjectId, 'invalid_project_id')]),
    ), ['canvas_navigation_unavailable', 'Canvas navigation data could not be read.']),
    readAgentTarget: (agentId: unknown, authorized: Authorized) => reading(authorized, async () => (
      sanitizeAgentTarget(await deps.resolveAgentNavigationTarget(agentIdFrom(agentId)))
    ), ['agent_target_unreadable', 'Agent target could not be resolved.']),
    readConnectionGuidance: (agentId: unknown, targetId: unknown, authorized: Authorized) => reading(authorized, () => (
      deps.getConnectionGuidance(agentIdFrom(agentId), targetIdFrom(targetId))
    ), ['connection_guidance_unavailable', 'Connection guidance could not be read.'], maxGuidanceResponseBytes),
    readConnectionToolCatalog: (agentId: unknown, targetId: unknown, authorized: Authorized) => reading(authorized, () => (
      deps.getConnectionGuidanceCatalog(agentIdFrom(agentId), targetIdFrom(targetId))
    ), ['connection_tool_catalog_unavailable', 'Connection tool catalog could not be read.']),
    previewConnectionGuidanceForRemote: (body: unknown, authorized: Authorized) => reading(authorized, () => {
      const { agentId, targetId, instructions } = bodyFields(body, ['agentId', 'targetId', 'instructions']);
      return { descriptions: deps.previewConnectionGuidance(agentIdFrom(agentId), targetIdFrom(targetId), valid(instructions, isValidInstructionsMap, 'invalid_instructions')) };
    }, ['connection_guidance_preview_unavailable', 'Connection guidance preview failed.'], maxGuidanceResponseBytes),

    saveConnectionGuidanceForRemote: (body: unknown, authorized: Authorized) => (
      changing(authorized, ['connection_guidance_save_refused', 'Connection guidance could not be saved.'], async ({ precondition, made }) => {
        const asked = bodyFields(body, ['agentId', 'targetId', 'request']);
        const agentId = agentIdFrom(asked.agentId);
        const targetId = targetIdFrom(asked.targetId);
        const request = valid(asked.request, isValidSaveGuidanceRequest, 'invalid_guidance_request');
        refusePlugin(agentId, targetId);
        const snapshot = await deps.saveConnectionGuidance(agentId, targetId, request, precondition);
        made();
        return bounded(snapshot, maxGuidanceResponseBytes);
      })
    ),
    setWireInstructionsForRemote: (body: unknown, authorized: Authorized) => changing(authorized, undefined, async ({ made }) => {
      const asked = bodyFields(body, ['agentId', 'targetId', 'instructions']);
      const agentId = agentIdFrom(asked.agentId);
      const targetId = targetIdFrom(asked.targetId);
      const instructions = valid(asked.instructions, isValidInstructionsMap, 'invalid_instructions');
      refusePlugin(agentId, targetId);
      deps.auditChanged('agent', 'agent.mcp_binding.instructions', agentId);
      deps.restoreInstructions(agentId, targetId, instructions);
      made();
      return DONE;
    }),
    addCardConnectionForRemote: (body: unknown, authorized: Authorized) => (
      changingAll(authorized, ['card_connection_refused', 'Could not add the connection.'], async (precondition) => {
        const card = valid(body, isValidAddCardConnection, 'invalid_card_connection');
        const { targets } = await deps.listConnectionPickerTargets(card.agentId);
        precondition.check();
        const target = targets.find(({ id, kind, machineId }) => id === card.targetId && kind === card.targetKind && machineId === card.machineId);
        if (target?.controllerOf && target.machineId) answerWith(refuse(409, 'remote_controller_diagnostic_only', 'Remote controllers are shown for diagnostics only.'));
        await deps.addCardConnection(card, precondition);
      })
    ),
    makeTwoWayForRemote: (body: unknown, authorized: Authorized) => (
      changingAll(authorized, ['make_two_way_refused', 'Could not make the connection two-way.'], async (precondition) => {
        const asked = bodyFields(body, ['fromAgentId', 'toAgentId']);
        const from = agentIdFrom(asked.fromAgentId);
        const to = agentIdFrom(asked.toAgentId);
        deps.auditChanged('agent', 'agent.mcp_binding.link', from);
        await deps.makeTwoWay(from, to, precondition);
      })
    ),
    setDisabledToolsForRemote,
    setLocalWakeForRemote: (body: unknown, authorized: Authorized) => (
      changingAll(authorized, ['set_local_wake_refused', 'Could not update local wake setting.'], async (precondition) => {
        const asked = bodyFields(body, ['fromAgentId', 'toAgentId', 'on']);
        const from = agentIdFrom(asked.fromAgentId);
        const to = agentIdFrom(asked.toAgentId);
        const on = valid(asked.on, isFlag, 'invalid_wake_flag');
        deps.auditChanged('agent', 'agent.mcp_binding.disabled_tools', from);
        await deps.setLocalWake(from, to, on, precondition);
      })
    ),
    removeConnectionSourceForRemote: (body: unknown, authorized: Authorized) => (
      changing(authorized, ['remove_connection_source_refused', 'Could not remove the connection source.'], async ({ precondition, made }) => {
        const { agentId, targetId, kind } = bodyFields(body, ['agentId', 'targetId', 'kind']);
        const result = await deps.removeConnectionSource(agentIdFrom(agentId), targetIdFrom(targetId), valid(kind, isValidConnectionSourceKind, 'invalid_source_kind'), precondition);
        if (result.ok) made();
        return ok('error' in result ? { ok: false, error: redactText(result.error) } : result);
      })
    ),
    setToolsAcrossMachinesForRemote: (body: unknown, authorized: Authorized) => (
      changingAll(authorized, ['set_remote_tools_refused', 'Could not update cross-computer connection tools.'], async (precondition) => {
        const { agentId, address, outgoing, disabledTools } = bodyFields(body, ['agentId', 'address', 'outgoing', 'disabledTools']);
        await deps.setToolsAcrossMachines(
          agentIdFrom(agentId),
          valid(address, isValidConnectionAddress, 'invalid_address'),
          valid(outgoing, isFlag, 'invalid_direction'),
          valid(disabledTools, (tools): tools is string[] => isValidToolNameList(tools, 50), 'invalid_disabled_tools'),
          precondition,
        );
      })
    ),
    removeRemoteSourceForRemote: (body: unknown, authorized: Authorized) => (
      changingAll(authorized, ['remove_remote_source_refused', 'Could not remove cross-computer connection source.'], async (precondition) => {
        const { agentId, address, kind } = bodyFields(body, ['agentId', 'address', 'kind']);
        await deps.removeSourceAcrossMachines(
          agentIdFrom(agentId), valid(address, isValidConnectionAddress, 'invalid_address'), valid(kind, isValidRemoteSourceKind, 'invalid_remote_source_kind'), precondition,
        );
      })
    ),
    bindWireForRemote,
    unbindWireForRemote,
  };
}

export const createDefaultAnnexConnectionsParityHost = () => createAnnexConnectionsParityHost(getDefaultDeps());
