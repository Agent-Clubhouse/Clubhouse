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
import type { AddCardConnection, ConnectionPickerDirectory } from '../../shared/connection-picker';
import type { AgentConnectionSources, ConnectionSourceKind, RemoveConnectionSourceResult } from '../../shared/connection-sources';
import type { ConnectionGuidanceSnapshot, SaveConnectionGuidance } from '../../shared/connection-guidance';
import { IPC } from '../../shared/ipc-channels';
import {
  MCP_UNBIND_CANVAS_CLEANUP,
  type McpBindCause,
  type McpBindResult,
  type McpUnbindCause,
  type McpUnbindResult,
} from '../../shared/mcp-unbind';
import {
  CONNECTIONS_PARITY_LIMITS,
  hasOnlyKeys,
  isNavigableCanvasTargetKind,
  isPlainObject,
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
  type RemoteSourceRemovalKind,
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

export interface ConnectionsParityReply {
  status: number;
  body: unknown;
}

export interface AnnexConnectionsParityDeps {
  getAllBindings: () => McpBinding[];
  getBindingsForAgent: (agentId: string) => McpBinding[];
  restoreInstructions: (agentId: string, targetId: string, instructions: Record<string, string>) => void;
  listToolConnections: () => Array<{ agentId: string; targetId: string }>;
  listDispatcherLinks: () => Promise<DispatcherLink[]>;
  listConnectionSources: (agentId: string) => Promise<AgentConnectionSources>;
  listConnectionPickerTargets: (agentId: string) => Promise<ConnectionPickerDirectory>;
  resolveTargetCanvasIndex: (kind: NavigableCanvasTargetKind, targetId: string) => Promise<GroupProjectNavigationIndex>;
  readTargetCanvasForNavigation: (
    kind: NavigableCanvasTargetKind,
    targetId: string,
    projectId?: string,
  ) => Promise<CanvasNavigationSnapshot>;
  resolveAgentNavigationTarget: (agentId: string) => Promise<AgentNavigationTarget>;
  getConnectionGuidance: (agentId: string, targetId: string) => Promise<ConnectionGuidanceSnapshot>;
  getConnectionGuidanceCatalog: (agentId: string, targetId: string) => ConnectionToolCatalog;
  previewConnectionGuidance: (agentId: string, targetId: string, instructions: Record<string, string>) => Record<string, string>;
  saveConnectionGuidance: (
    agentId: string,
    targetId: string,
    request: SaveConnectionGuidance,
    precondition?: SettingsCommitPrecondition,
  ) => Promise<ConnectionGuidanceSnapshot>;
  addCardConnection: (request: AddCardConnection, precondition?: ConnectionCommitPrecondition) => Promise<void>;
  makeTwoWay: (fromAgentId: string, toAgentId: string, precondition?: ConnectionCommitPrecondition) => Promise<void>;
  applyConnectionTools: (
    agentId: string,
    targetId: string,
    disabledTools: string[],
    options: { restore?: boolean; start?: boolean; precondition?: ConnectionCommitPrecondition; turnOn?: string[]; refuseUnappliedEnable?: boolean; queuedAs?: (operationId: string) => void },
  ) => Promise<string[]>;
  copyMemberToolState: typeof copyMemberToolState;
  setLocalWake: (fromAgentId: string, toAgentId: string, on: boolean, precondition?: ConnectionCommitPrecondition) => Promise<void>;
  removeConnectionSource: (
    agentId: string,
    targetId: string,
    kind: ConnectionSourceKind,
    precondition?: ConnectionCommitPrecondition,
  ) => Promise<RemoveConnectionSourceResult>;
  setToolsAcrossMachines: (
    agentId: string,
    address: string,
    outgoing: boolean,
    disabledTools: string[],
    precondition?: ConnectionCommitPrecondition,
  ) => Promise<void>;
  removeSourceAcrossMachines: (
    agentId: string,
    address: string,
    kind: RemoteSourceRemovalKind,
    precondition?: ConnectionCommitPrecondition,
  ) => Promise<void>;
  bindWire: (agentId: string, target: RemoteBindTarget) => boolean;
  unbindWire: (agentId: string, targetId: string) => void;
  clearBindingRemovedByUser: (agentId: string, targetId: string) => void;
  markBindingRemovedByUser: (agentId: string, targetId: string) => void;
  keepHeldBinding: (agentId: string, targetId: string) => boolean;
  isFederationDirection: (agentId: string, targetId: string) => boolean;
  bindToGroupProject: (
    groupProjectId: string,
    agentId: string,
    cause: McpBindCause | undefined,
    hooks: { bindNow: () => void; joined: () => void; precondition?: SettingsCommitPrecondition },
  ) => Promise<McpBindResult>;
  isMembershipManaged: (groupProjectId: string) => Promise<boolean>;
  excludeMember: (
    groupProjectId: string,
    agentId: string,
    options?: { precondition?: SettingsCommitPrecondition },
  ) => Promise<void>;
  isRemovalUnsaved: (pair: { agentId: string; targetId: string }) => Promise<boolean>;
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
    listConnectionSources: (agentId) => listConnectionSources(agentId),
    listConnectionPickerTargets: (agentId) => listConnectionPickerTargets(agentId),
    resolveTargetCanvasIndex: (kind, targetId) => resolveTargetCanvasIndex(kind, targetId),
    readTargetCanvasForNavigation: (kind, targetId, projectId) => (
      projectId === undefined
        ? readTargetCanvasForNavigation(kind, targetId)
        : readTargetCanvasForNavigation(kind, targetId, projectId)
    ),
    resolveAgentNavigationTarget: (agentId) => resolveAgentNavigationTarget(agentId),
    getConnectionGuidance: (agentId, targetId) => getConnectionGuidance(agentId, targetId),
    getConnectionGuidanceCatalog: (agentId, targetId) => getConnectionGuidanceCatalog(agentId, targetId),
    previewConnectionGuidance: (agentId, targetId, instructions) => previewConnectionGuidance(agentId, targetId, instructions),
    saveConnectionGuidance: (agentId, targetId, request, precondition) => (
      precondition ? saveConnectionGuidance(agentId, targetId, request, precondition) : saveConnectionGuidance(agentId, targetId, request)
    ),
    addCardConnection: (request, precondition) => (
      precondition ? addCardConnection(request, precondition) : addCardConnection(request)
    ),
    makeTwoWay: (fromAgentId, toAgentId, precondition) => (
      precondition ? makeTwoWay(fromAgentId, toAgentId, precondition) : makeTwoWay(fromAgentId, toAgentId)
    ),
    applyConnectionTools: (agentId, targetId, disabledTools, options) => applyConnectionTools(agentId, targetId, disabledTools, options),
    copyMemberToolState: (agentId, targetId) => copyMemberToolState(agentId, targetId),
    setLocalWake: (fromAgentId, toAgentId, on, precondition) => (
      precondition ? setLocalWake(fromAgentId, toAgentId, on, precondition) : setLocalWake(fromAgentId, toAgentId, on)
    ),
    removeConnectionSource: (agentId, targetId, kind, precondition) => (
      precondition ? removeConnectionSource(agentId, targetId, kind, precondition) : removeConnectionSource(agentId, targetId, kind)
    ),
    setToolsAcrossMachines: (agentId, address, outgoing, disabledTools, precondition) => (
      precondition
        ? setToolsAcrossMachines(agentId, address, outgoing, disabledTools, precondition)
        : setToolsAcrossMachines(agentId, address, outgoing, disabledTools)
    ),
    removeSourceAcrossMachines: (agentId, address, kind, precondition) => (
      precondition
        ? removeSourceAcrossMachines(agentId, address, kind, precondition)
        : removeSourceAcrossMachines(agentId, address, kind)
    ),
    bindWire: (agentId, target) => bindingManager.bind(agentId, target),
    unbindWire: (agentId, targetId) => { bindingManager.unbind(agentId, targetId); },
    clearBindingRemovedByUser: (agentId, targetId) => { clearBindingRemovedByUser(agentId, targetId); },
    markBindingRemovedByUser: (agentId, targetId) => { markBindingRemovedByUser(agentId, targetId); },
    keepHeldBinding: (agentId, targetId) => keepHeldBinding(agentId, targetId),
    isFederationDirection: (agentId, targetId) => !!federationDirection(federationEnd(agentId), federationEnd(targetId)),
    bindToGroupProject: (groupProjectId, agentId, cause, hooks) => bindToGroupProject(groupProjectId, agentId, cause, hooks),
    isMembershipManaged: (groupProjectId) => isMembershipManaged(groupProjectId),
    excludeMember: async (groupProjectId, agentId, options) => {
      if (options?.precondition) await excludeMember(groupProjectId, agentId, { precondition: options.precondition });
      else await excludeMember(groupProjectId, agentId);
    },
    isRemovalUnsaved: (pair) => isRemovalUnsaved(pair),
    broadcastBindingsChanged: () => { broadcastToAllWindows(IPC.MCP_BINDING.BINDINGS_CHANGED, bindingManager.getAllBindings()); },
    auditChanged: (scope, key, agentId) => { void auditChanged(scope, key, agentId); },
  };
}

const refuse = (status: number, error: string): ConnectionsParityReply => ({ status, body: { error } });
const revoked = (): ConnectionsParityReply => refuse(403, 'authorization_revoked');
const committedChanged = (): ConnectionsParityReply => ({
  status: 409,
  body: { error: 'connections_committed_connection_changed', committed: true },
});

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

function boundedReply(
  body: unknown,
  maxBytes: number = CONNECTIONS_PARITY_LIMITS.maxResponseBytes,
): ConnectionsParityReply {
  if (Buffer.byteLength(JSON.stringify(body), 'utf8') > maxBytes) {
    return refuse(413, 'response_too_large');
  }
  return { status: 200, body };
}

function makeAuthPrecondition(
  authorized: () => boolean,
  onCommitted: () => void,
): ConnectionCommitPrecondition {
  const assertAuthorized = (): void => {
    if (!authorized()) throw new ConnectionsAuthorizationRevokedError();
  };
  return {
    prepare: async () => { assertAuthorized(); },
    check: () => { assertAuthorized(); },
    atomicCommitted: () => { onCommitted(); },
    committed: () => { onCommitted(); },
  };
}

function sanitizeTargetCanvasIndex(index: GroupProjectNavigationIndex): GroupProjectNavigationIndex {
  return {
    stores: index.stores.map((store) => ({
      ...store,
      hits: store.hits.map((hit) => ({ ...hit })),
      ...(store.error !== undefined && { error: redactText(store.error) }),
    })),
    ...(index.groupProjects !== undefined && { groupProjects: structuredClone(index.groupProjects) }),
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

export function createAnnexConnectionsParityHost(deps: AnnexConnectionsParityDeps = getDefaultDeps()) {
  async function readBindings(authorized: () => boolean): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    const bindings = structuredClone(deps.getAllBindings());
    if (!authorized()) return revoked();
    return boundedReply({ bindings });
  }

  async function readToolConnections(authorized: () => boolean): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    const pairs = structuredClone(deps.listToolConnections());
    if (!authorized()) return revoked();
    return boundedReply({ pairs });
  }

  async function readDispatcherLinks(authorized: () => boolean): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    try {
      const links = await deps.listDispatcherLinks();
      if (!authorized()) return revoked();
      return boundedReply({ links: structuredClone(links) });
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (!authorized()) return revoked();
      const message = err instanceof Error ? redactText(err.message) : 'Dispatcher links could not be read.';
      return { status: 409, body: { error: 'dispatcher_links_unreadable', message } };
    }
  }

  async function readConnectionSources(agentId: unknown, authorized: () => boolean): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    if (!isValidConnectionId(agentId)) return refuse(400, 'invalid_agent_id');
    try {
      const sources = await deps.listConnectionSources(agentId);
      if (!authorized()) return revoked();
      return boundedReply(structuredClone(sources));
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (!authorized()) return revoked();
      const message = err instanceof Error ? redactText(err.message) : 'Connection sources could not be read.';
      return { status: 409, body: { error: 'connection_sources_unreadable', message } };
    }
  }

  async function readCardTargets(agentId: unknown, authorized: () => boolean): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    if (!isValidConnectionId(agentId)) return refuse(400, 'invalid_agent_id');
    try {
      const directory = await deps.listConnectionPickerTargets(agentId);
      if (!authorized()) return revoked();
      return boundedReply(structuredClone(directory));
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (!authorized()) return revoked();
      const message = err instanceof Error ? redactText(err.message) : 'Connection targets could not be read.';
      return { status: 409, body: { error: 'card_targets_unreadable', message } };
    }
  }

  async function readTargetCanvases(
    kind: unknown,
    targetId: unknown,
    authorized: () => boolean,
  ): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    if (!isNavigableCanvasTargetKind(kind)) return refuse(400, 'invalid_target_kind');
    if (!isValidConnectionId(targetId)) return refuse(400, 'invalid_target_id');
    try {
      const index = await deps.resolveTargetCanvasIndex(kind, targetId);
      if (!authorized()) return revoked();
      return boundedReply(sanitizeTargetCanvasIndex(index));
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (!authorized()) return revoked();
      const message = err instanceof Error ? redactText(err.message) : 'Target canvases could not be read.';
      return { status: 409, body: { error: 'target_canvases_unreadable', message } };
    }
  }

  async function readCanvasNavigation(
    kind: unknown,
    targetId: unknown,
    projectId: unknown,
    authorized: () => boolean,
  ): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    if (!isNavigableCanvasTargetKind(kind)) return refuse(400, 'invalid_target_kind');
    if (!isValidConnectionId(targetId)) return refuse(400, 'invalid_target_id');
    let validProjectId: string | undefined;
    if (projectId !== undefined) {
      if (!isValidSafeProjectId(projectId)) return refuse(400, 'invalid_project_id');
      validProjectId = projectId;
    }
    try {
      const snapshot = validProjectId === undefined
        ? await deps.readTargetCanvasForNavigation(kind, targetId)
        : await deps.readTargetCanvasForNavigation(kind, targetId, validProjectId);
      if (!authorized()) return revoked();
      return boundedReply(structuredClone(snapshot));
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (!authorized()) return revoked();
      const message = err instanceof Error ? redactText(err.message) : 'Canvas navigation data could not be read.';
      return { status: 409, body: { error: 'canvas_navigation_unavailable', message } };
    }
  }

  async function readAgentTarget(agentId: unknown, authorized: () => boolean): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    if (!isValidConnectionId(agentId)) return refuse(400, 'invalid_agent_id');
    try {
      const target = await deps.resolveAgentNavigationTarget(agentId);
      if (!authorized()) return revoked();
      return boundedReply(sanitizeAgentTarget(target));
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (!authorized()) return revoked();
      const message = err instanceof Error ? redactText(err.message) : 'Agent target could not be resolved.';
      return { status: 409, body: { error: 'agent_target_unreadable', message } };
    }
  }

  function isPluginBinding(agentId: string, targetId: string): boolean {
    return deps.getBindingsForAgent(agentId).some((b) => b.targetId === targetId && b.targetKind === 'plugin');
  }

  async function readConnectionGuidance(
    agentId: unknown,
    targetId: unknown,
    authorized: () => boolean,
  ): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    if (!isValidConnectionId(agentId)) return refuse(400, 'invalid_agent_id');
    if (!isValidConnectionAddress(targetId)) return refuse(400, 'invalid_target_id');
    try {
      const snapshot = await deps.getConnectionGuidance(agentId, targetId);
      if (!authorized()) return revoked();
      return boundedReply(structuredClone(snapshot), CONNECTIONS_PARITY_LIMITS.maxGuidanceResponseBytes);
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (!authorized()) return revoked();
      const message = err instanceof Error ? redactText(err.message) : 'Connection guidance could not be read.';
      return { status: 409, body: { error: 'connection_guidance_unavailable', message } };
    }
  }

  async function readConnectionToolCatalog(
    agentId: unknown,
    targetId: unknown,
    authorized: () => boolean,
  ): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    if (!isValidConnectionId(agentId)) return refuse(400, 'invalid_agent_id');
    if (!isValidConnectionAddress(targetId)) return refuse(400, 'invalid_target_id');
    try {
      const catalog = deps.getConnectionGuidanceCatalog(agentId, targetId);
      if (!authorized()) return revoked();
      return boundedReply(structuredClone(catalog));
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (!authorized()) return revoked();
      const message = err instanceof Error ? redactText(err.message) : 'Connection tool catalog could not be read.';
      return { status: 409, body: { error: 'connection_tool_catalog_unavailable', message } };
    }
  }

  async function previewConnectionGuidanceForRemote(
    body: unknown,
    authorized: () => boolean,
  ): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainObject(body) || !hasOnlyKeys(body, ['agentId', 'targetId', 'instructions'])) return refuse(400, 'invalid_body');
    if (!isValidConnectionId(body.agentId)) return refuse(400, 'invalid_agent_id');
    if (!isValidConnectionAddress(body.targetId)) return refuse(400, 'invalid_target_id');
    if (!isValidInstructionsMap(body.instructions)) return refuse(400, 'invalid_instructions');
    try {
      const descriptions = deps.previewConnectionGuidance(body.agentId, body.targetId, body.instructions);
      if (!authorized()) return revoked();
      return boundedReply({ descriptions: structuredClone(descriptions) }, CONNECTIONS_PARITY_LIMITS.maxGuidanceResponseBytes);
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (!authorized()) return revoked();
      const message = err instanceof Error ? redactText(err.message) : 'Connection guidance preview failed.';
      return { status: 409, body: { error: 'connection_guidance_preview_unavailable', message } };
    }
  }

  async function saveConnectionGuidanceForRemote(
    body: unknown,
    authorized: () => boolean,
  ): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainObject(body) || !hasOnlyKeys(body, ['agentId', 'targetId', 'request'])) return refuse(400, 'invalid_body');
    if (!isValidConnectionId(body.agentId)) return refuse(400, 'invalid_agent_id');
    if (!isValidConnectionAddress(body.targetId)) return refuse(400, 'invalid_target_id');
    if (!isValidSaveGuidanceRequest(body.request)) return refuse(400, 'invalid_guidance_request');
    if (isPluginBinding(body.agentId, body.targetId)) return refuse(403, 'plugin_binding_forbidden');
    if (!authorized()) return revoked();
    let committed = false;
    const precondition = makeAuthPrecondition(authorized, () => { committed = true; });
    try {
      const snapshot = await deps.saveConnectionGuidance(body.agentId, body.targetId, body.request, precondition);
      committed = true;
      if (!authorized()) return committedChanged();
      return boundedReply(structuredClone(snapshot), CONNECTIONS_PARITY_LIMITS.maxGuidanceResponseBytes);
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (isConnectionsAuthRevokedError(err) || !authorized()) {
        return committed ? committedChanged() : revoked();
      }
      const message = err instanceof Error ? redactText(err.message) : 'Connection guidance could not be saved.';
      return { status: 409, body: { error: 'connection_guidance_save_refused', message } };
    }
  }

  async function setWireInstructionsForRemote(
    body: unknown,
    authorized: () => boolean,
  ): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainObject(body) || !hasOnlyKeys(body, ['agentId', 'targetId', 'instructions'])) return refuse(400, 'invalid_body');
    if (!isValidConnectionId(body.agentId)) return refuse(400, 'invalid_agent_id');
    if (!isValidConnectionAddress(body.targetId)) return refuse(400, 'invalid_target_id');
    if (!isValidInstructionsMap(body.instructions)) return refuse(400, 'invalid_instructions');
    if (isPluginBinding(body.agentId, body.targetId)) return refuse(403, 'plugin_binding_forbidden');
    if (!authorized()) return revoked();
    deps.auditChanged('agent', 'agent.mcp_binding.instructions', body.agentId);
    deps.restoreInstructions(body.agentId, body.targetId, body.instructions);
    if (!authorized()) return committedChanged();
    return { status: 200, body: { ok: true } };
  }

  async function addCardConnectionForRemote(
    body: unknown,
    authorized: () => boolean,
  ): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    if (!isValidAddCardConnection(body)) return refuse(400, 'invalid_card_connection');
    let committed = false;
    const precondition = makeAuthPrecondition(authorized, () => { committed = true; });
    try {
      const directory = await deps.listConnectionPickerTargets(body.agentId);
      if (!authorized()) return revoked();
      const matched = directory.targets.find((target) => (
        target.id === body.targetId && target.kind === body.targetKind && target.machineId === body.machineId
      ));
      if (matched?.controllerOf && matched.machineId) {
        return { status: 409, body: { error: 'remote_controller_diagnostic_only', message: 'Remote controllers are shown for diagnostics only.' } };
      }
      if (!authorized()) return revoked();
      await deps.addCardConnection(body, precondition);
      committed = true;
      if (!authorized()) return committedChanged();
      return { status: 200, body: { ok: true } };
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (isConnectionsAuthRevokedError(err) || !authorized()) {
        return committed ? committedChanged() : revoked();
      }
      const message = err instanceof Error ? redactText(err.message) : 'Could not add the connection.';
      return { status: 409, body: { error: 'card_connection_refused', message } };
    }
  }

  async function makeTwoWayForRemote(
    body: unknown,
    authorized: () => boolean,
  ): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainObject(body) || !hasOnlyKeys(body, ['fromAgentId', 'toAgentId'])) return refuse(400, 'invalid_body');
    if (!isValidConnectionId(body.fromAgentId) || !isValidConnectionId(body.toAgentId)) return refuse(400, 'invalid_agent_id');
    if (!authorized()) return revoked();
    let committed = false;
    const precondition = makeAuthPrecondition(authorized, () => { committed = true; });
    try {
      deps.auditChanged('agent', 'agent.mcp_binding.link', body.fromAgentId);
      await deps.makeTwoWay(body.fromAgentId, body.toAgentId, precondition);
      committed = true;
      if (!authorized()) return committedChanged();
      return { status: 200, body: { ok: true } };
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (isConnectionsAuthRevokedError(err) || !authorized()) {
        return committed ? committedChanged() : revoked();
      }
      const message = err instanceof Error ? redactText(err.message) : 'Could not make the connection two-way.';
      return { status: 409, body: { error: 'make_two_way_refused', message } };
    }
  }

  async function setDisabledToolsForRemote(
    body: unknown,
    authorized: () => boolean,
  ): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainObject(body) || !hasOnlyKeys(body, ['agentId', 'targetId', 'disabledTools', 'options'])) return refuse(400, 'invalid_body');
    if (!isValidConnectionId(body.agentId)) return refuse(400, 'invalid_agent_id');
    if (!isValidConnectionAddress(body.targetId)) return refuse(400, 'invalid_target_id');
    if (!isValidToolNameList(body.disabledTools)) return refuse(400, 'invalid_disabled_tools');
    let opts: { restore?: boolean; start?: boolean; turnOn?: string[] } = {};
    if (body.options !== undefined) {
      if (!isPlainObject(body.options) || !hasOnlyKeys(body.options, ['restore', 'start', 'turnOn'])) return refuse(400, 'invalid_options');
      if (body.options.restore !== undefined && typeof body.options.restore !== 'boolean') return refuse(400, 'invalid_options');
      if (body.options.start !== undefined && typeof body.options.start !== 'boolean') return refuse(400, 'invalid_options');
      const turnOn = body.options.turnOn;
      if (turnOn !== undefined && !isValidToolNameList(turnOn)) return refuse(400, 'invalid_options');
      opts = { restore: body.options.restore === true, start: body.options.start === true, ...(isValidToolNameList(turnOn) && { turnOn }) };
    }
    if (isPluginBinding(body.agentId, body.targetId)) return refuse(403, 'plugin_binding_forbidden');
    if (!authorized()) return revoked();
    let committed = false;
    const precondition = makeAuthPrecondition(authorized, () => { committed = true; });
    const agentId = body.agentId;
    // Audited once made: a refused or unknown change isn't recorded as one (#5089).
    let audited = false;
    const audit = () => {
      if (audited) return;
      audited = true;
      deps.auditChanged('agent', 'agent.mcp_binding.disabled_tools', agentId);
    };
    const targetId = body.targetId;
    const memberState = async (): Promise<CopyMemberToolState | 'unreadable' | undefined> => {
      try {
        return await deps.copyMemberToolState(agentId, targetId);
      } catch (err) {
        // telemetry-exempt: logged; the reply then claims nothing it couldn't read
        appLog('core:annex', 'warn', 'Could not read a member’s tool switches for a reply', { meta: { agentId, error: err instanceof Error ? err.message : String(err) } });
        return 'unreadable';
      }
    };
    // This request's change, if it now waits for a copy's host. Said even if the connection is gone since.
    let queuedId: string | undefined;
    const pending = () => (queuedId ? { waitingForHost: true as const, operationId: queuedId } : {});
    try {
      await deps.applyConnectionTools(agentId, targetId, body.disabledTools, {
        restore: opts.restore === true,
        start: opts.start === true,
        precondition,
        refuseUnappliedEnable: true,
        queuedAs: (operationId) => { queuedId = operationId; },
        ...(opts.turnOn && { turnOn: opts.turnOn }),
      });
      committed = true;
      audit();
      if (!authorized()) return committedChanged();
      const state = await memberState();
      if (!authorized()) return committedChanged();
      if (state === 'unreadable') return { status: 200, body: { ok: true, unconfirmed: true, ...pending() } };
      if (!state) return { status: 200, body: { ok: true, ...pending() } };
      const { keptOff: _kept, ...reply } = state;
      return { status: 200, body: { ok: true, ...reply, ...pending() } };
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (committed) audit();
      if (isConnectionsAuthRevokedError(err) || !authorized()) {
        return committed ? committedChanged() : revoked();
      }
      if (err instanceof MemberEnableUnavailableError) {
        return { status: 409, body: { error: SET_TOOLS_ENABLE_UNAVAILABLE, message: SET_TOOLS_ENABLE_UNAVAILABLE_MESSAGE } };
      }
      const state = await memberState();
      if (!authorized()) return committed ? committedChanged() : revoked();
      // By the error and the change it names, never by whether the connection is still there.
      const operationId = (err as { operationId?: string } | undefined)?.operationId ?? queuedId;
      if (operationId || state || (err instanceof GroupProjectHostError && err.code === 'outcome_unknown')) {
        return copyChangeReply(err, state === 'unreadable' ? undefined : state, operationId);
      }
      const message = err instanceof Error ? redactText(err.message) : 'Could not update connection tools.';
      return { status: 409, body: { error: SET_TOOLS_REFUSED, message } };
    }
  }

  async function setLocalWakeForRemote(
    body: unknown,
    authorized: () => boolean,
  ): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainObject(body) || !hasOnlyKeys(body, ['fromAgentId', 'toAgentId', 'on'])) return refuse(400, 'invalid_body');
    if (!isValidConnectionId(body.fromAgentId) || !isValidConnectionId(body.toAgentId)) return refuse(400, 'invalid_agent_id');
    if (typeof body.on !== 'boolean') return refuse(400, 'invalid_wake_flag');
    if (!authorized()) return revoked();
    let committed = false;
    const precondition = makeAuthPrecondition(authorized, () => { committed = true; });
    try {
      deps.auditChanged('agent', 'agent.mcp_binding.disabled_tools', body.fromAgentId);
      await deps.setLocalWake(body.fromAgentId, body.toAgentId, body.on, precondition);
      committed = true;
      if (!authorized()) return committedChanged();
      return { status: 200, body: { ok: true } };
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (isConnectionsAuthRevokedError(err) || !authorized()) {
        return committed ? committedChanged() : revoked();
      }
      const message = err instanceof Error ? redactText(err.message) : 'Could not update local wake setting.';
      return { status: 409, body: { error: 'set_local_wake_refused', message } };
    }
  }

  async function removeConnectionSourceForRemote(
    body: unknown,
    authorized: () => boolean,
  ): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainObject(body) || !hasOnlyKeys(body, ['agentId', 'targetId', 'kind'])) return refuse(400, 'invalid_body');
    if (!isValidConnectionId(body.agentId)) return refuse(400, 'invalid_agent_id');
    if (!isValidConnectionAddress(body.targetId)) return refuse(400, 'invalid_target_id');
    if (!isValidConnectionSourceKind(body.kind)) return refuse(400, 'invalid_source_kind');
    if (!authorized()) return revoked();
    let committed = false;
    const precondition = makeAuthPrecondition(authorized, () => { committed = true; });
    try {
      const result = await deps.removeConnectionSource(body.agentId, body.targetId, body.kind, precondition);
      if (result.ok) committed = true;
      if (!authorized()) {
        return committed ? committedChanged() : revoked();
      }
      if ('error' in result) {
        return { status: 200, body: { ok: false as const, error: redactText(result.error) } };
      }
      return { status: 200, body: structuredClone(result) };
    } catch (err) {
      // telemetry-exempt: structured refusal or revocation returned to the authenticated caller.
      if (isConnectionsAuthRevokedError(err) || !authorized()) {
        return committed ? committedChanged() : revoked();
      }
      const message = err instanceof Error ? redactText(err.message) : 'Could not remove the connection source.';
      return { status: 409, body: { error: 'remove_connection_source_refused', message } };
    }
  }

  async function setToolsAcrossMachinesForRemote(
    body: unknown,
    authorized: () => boolean,
  ): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainObject(body) || !hasOnlyKeys(body, ['agentId', 'address', 'outgoing', 'disabledTools'])) return refuse(400, 'invalid_body');
    if (!isValidConnectionId(body.agentId)) return refuse(400, 'invalid_agent_id');
    if (!isValidConnectionAddress(body.address)) return refuse(400, 'invalid_address');
    if (typeof body.outgoing !== 'boolean') return refuse(400, 'invalid_direction');
    if (!isValidToolNameList(body.disabledTools, 50)) return refuse(400, 'invalid_disabled_tools');
    if (!authorized()) return revoked();
    let committed = false;
    const precondition = makeAuthPrecondition(authorized, () => { committed = true; });
    try {
      await deps.setToolsAcrossMachines(body.agentId, body.address, body.outgoing, body.disabledTools, precondition);
      committed = true;
      if (!authorized()) return committedChanged();
      return { status: 200, body: { ok: true } };
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (isConnectionsAuthRevokedError(err) || !authorized()) {
        return committed ? committedChanged() : revoked();
      }
      const message = err instanceof Error ? redactText(err.message) : 'Could not update cross-computer connection tools.';
      return { status: 409, body: { error: 'set_remote_tools_refused', message } };
    }
  }

  async function removeRemoteSourceForRemote(
    body: unknown,
    authorized: () => boolean,
  ): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainObject(body) || !hasOnlyKeys(body, ['agentId', 'address', 'kind'])) return refuse(400, 'invalid_body');
    if (!isValidConnectionId(body.agentId)) return refuse(400, 'invalid_agent_id');
    if (!isValidConnectionAddress(body.address)) return refuse(400, 'invalid_address');
    if (!isValidRemoteSourceKind(body.kind)) return refuse(400, 'invalid_remote_source_kind');
    if (!authorized()) return revoked();
    let committed = false;
    const precondition = makeAuthPrecondition(authorized, () => { committed = true; });
    try {
      await deps.removeSourceAcrossMachines(body.agentId, body.address, body.kind, precondition);
      committed = true;
      if (!authorized()) return committedChanged();
      return { status: 200, body: { ok: true } };
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (isConnectionsAuthRevokedError(err) || !authorized()) {
        return committed ? committedChanged() : revoked();
      }
      const message = err instanceof Error ? redactText(err.message) : 'Could not remove cross-computer connection source.';
      return { status: 409, body: { error: 'remove_remote_source_refused', message } };
    }
  }

  async function bindWireForRemote(
    body: unknown,
    authorized: () => boolean,
  ): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainObject(body) || !hasOnlyKeys(body, ['agentId', 'target', 'cause'])) return refuse(400, 'invalid_body');
    if (!isValidConnectionId(body.agentId)) return refuse(400, 'invalid_agent_id');
    if (isPlainObject(body.target) && body.target.targetKind === 'plugin') return refuse(403, 'plugin_binding_forbidden');
    if (!isValidBindTarget(body.target)) return refuse(400, 'invalid_bind_target');
    let cause: McpBindCause | undefined;
    if (body.cause !== undefined) {
      if (!isValidBindCause(body.cause)) return refuse(400, 'invalid_bind_cause');
      cause = body.cause;
    }
    const target = body.target;
    let committed = false;
    const precondition = makeAuthPrecondition(authorized, () => { committed = true; });
    const bindNow = (): void => {
      if (!authorized()) throw new ConnectionsAuthorizationRevokedError();
      deps.clearBindingRemovedByUser(body.agentId as string, target.targetId);
      const isNew = deps.bindWire(body.agentId as string, target);
      committed = true;
      if (!isNew) deps.broadcastBindingsChanged();
    };
    if (target.targetKind !== 'group-project') {
      if (!authorized()) return revoked();
      bindNow();
      if (!authorized()) return committedChanged();
      return { status: 200, body: { result: null } };
    }
    if (!authorized()) return revoked();
    try {
      const result = await deps.bindToGroupProject(target.targetId, body.agentId, cause, {
        bindNow,
        joined: () => {
          committed = true;
          deps.broadcastBindingsChanged();
        },
        precondition,
      });
      if (!authorized()) {
        return committed ? committedChanged() : revoked();
      }
      return { status: 200, body: { result: result ?? null } };
    } catch (err) {
      // telemetry-exempt: structured refusal or revocation returned to the authenticated caller.
      if (isConnectionsAuthRevokedError(err) || !authorized()) {
        return committed ? committedChanged() : revoked();
      }
      const message = err instanceof Error ? redactText(err.message) : 'Could not bind to group project.';
      return { status: 409, body: { error: 'bind_wire_refused', message } };
    }
  }

  async function unbindWireForRemote(
    body: unknown,
    authorized: () => boolean,
  ): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainObject(body) || !hasOnlyKeys(body, ['agentId', 'targetId', 'cause'])) return refuse(400, 'invalid_body');
    if (!isValidConnectionId(body.agentId)) return refuse(400, 'invalid_agent_id');
    if (!isValidConnectionAddress(body.targetId)) return refuse(400, 'invalid_target_id');
    let cause: McpUnbindCause | undefined;
    if (body.cause !== undefined) {
      if (!isValidUnbindCause(body.cause)) return refuse(400, 'invalid_unbind_cause');
      cause = body.cause;
    }
    if (isPluginBinding(body.agentId, body.targetId)) return refuse(403, 'plugin_binding_forbidden');
    if (cause === MCP_UNBIND_CANVAS_CLEANUP && deps.keepHeldBinding(body.agentId, body.targetId)) {
      return { status: 200, body: { kept: true } satisfies McpUnbindResult };
    }
    if (deps.isFederationDirection(body.agentId, body.targetId)) {
      return { status: 200, body: { kept: true } satisfies McpUnbindResult };
    }
    const bound = deps.getBindingsForAgent(body.agentId).find((b) => b.targetId === body.targetId);
    if (!authorized()) return revoked();
    // Match local IPC (mcp-binding-handlers.ts): unbind and mark removed even if group exclusion fails.
    deps.unbindWire(body.agentId, body.targetId);
    deps.markBindingRemovedByUser(body.agentId, body.targetId);
    let committed = true;
    if (cause !== MCP_UNBIND_CANVAS_CLEANUP && bound?.targetKind === 'group-project') {
      const precondition = makeAuthPrecondition(authorized, () => { committed = true; });
      try {
        const managed = await deps.isMembershipManaged(body.targetId);
        if (!authorized()) return committedChanged();
        if (managed) {
          await deps.excludeMember(body.targetId, body.agentId, { precondition });
        }
      } catch (err) {
        // telemetry-exempt: structured 409 refusal returned to the authenticated caller; wire unbind already committed.
        if (isConnectionsAuthRevokedError(err) || !authorized()) {
          return committed ? committedChanged() : revoked();
        }
        const message = err instanceof Error ? redactText(err.message) : 'Could not exclude agent from group project.';
        return { status: 409, body: { error: 'unbind_group_exclude_failed', message, unbound: true } };
      }
    }
    if (!authorized()) return committedChanged();
    const removalNotSaved = await deps.isRemovalUnsaved({ agentId: body.agentId, targetId: body.targetId });
    if (!authorized()) return committedChanged();
    const result: McpUnbindResult = { kept: false, ...(removalNotSaved && { removalNotSaved }) };
    return { status: 200, body: result };
  }

  return {
    readBindings,
    readToolConnections,
    readDispatcherLinks,
    readConnectionSources,
    readCardTargets,
    readTargetCanvases,
    readCanvasNavigation,
    readAgentTarget,
    readConnectionGuidance,
    readConnectionToolCatalog,
    previewConnectionGuidanceForRemote,
    saveConnectionGuidanceForRemote,
    setWireInstructionsForRemote,
    addCardConnectionForRemote,
    makeTwoWayForRemote,
    setDisabledToolsForRemote,
    setLocalWakeForRemote,
    removeConnectionSourceForRemote,
    setToolsAcrossMachinesForRemote,
    removeRemoteSourceForRemote,
    bindWireForRemote,
    unbindWireForRemote,
  };
}

export function createDefaultAnnexConnectionsParityHost() {
  return createAnnexConnectionsParityHost(getDefaultDeps());
}
