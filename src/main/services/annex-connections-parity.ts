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
  type RemoteBindTarget,
  type RemoteSourceRemovalKind,
} from '../../shared/remote-connections-parity';
import type { DispatcherLink } from '../../shared/types';
import { redactSecretValues } from '../telemetry/diag-redaction';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { bindingManager, type McpBinding } from './clubhouse-mcp';
import type { ConnectionToolCatalog } from './clubhouse-mcp/types';
import { addCardConnection, listConnectionPickerTargets } from './connection-card';
import {
  applyConnectionTools,
  makeTwoWay,
  removeSourceAcrossMachines,
  setLocalWake,
  setToolsAcrossMachines,
} from './connection-grants';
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
import { excludeMember, isMembershipManaged } from './group-project-membership';
import { ORCHESTRATOR_CONNECTION_SOURCE_ID } from './orchestrator-connections';
import {
  clearBindingRemovedByUser,
  keepHeldBinding,
  listSoleOwnedPairs,
  markBindingRemovedByUser,
} from './persisted-bindings';
import { redactDurableConfigForRemote } from './remote-durable-config-redaction';
import { auditChanged } from './settings-audit';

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
  saveConnectionGuidance: (agentId: string, targetId: string, request: SaveConnectionGuidance) => Promise<ConnectionGuidanceSnapshot>;
  addCardConnection: (request: AddCardConnection) => Promise<void>;
  makeTwoWay: (fromAgentId: string, toAgentId: string) => Promise<void>;
  applyConnectionTools: (
    agentId: string,
    targetId: string,
    disabledTools: string[],
    options: { restore?: boolean; start?: boolean },
  ) => Promise<string[]>;
  setLocalWake: (fromAgentId: string, toAgentId: string, on: boolean) => Promise<void>;
  removeConnectionSource: (agentId: string, targetId: string, kind: ConnectionSourceKind) => Promise<RemoveConnectionSourceResult>;
  setToolsAcrossMachines: (agentId: string, address: string, outgoing: boolean, disabledTools: string[]) => Promise<void>;
  removeSourceAcrossMachines: (agentId: string, address: string, kind: RemoteSourceRemovalKind) => Promise<void>;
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
    hooks: { bindNow: () => void; joined: () => void },
  ) => Promise<McpBindResult>;
  isMembershipManaged: (groupProjectId: string) => Promise<boolean>;
  excludeMember: (groupProjectId: string, agentId: string) => Promise<void>;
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
    saveConnectionGuidance: (agentId, targetId, request) => saveConnectionGuidance(agentId, targetId, request),
    addCardConnection: (request) => addCardConnection(request),
    makeTwoWay: (fromAgentId, toAgentId) => makeTwoWay(fromAgentId, toAgentId),
    applyConnectionTools: (agentId, targetId, disabledTools, options) => applyConnectionTools(agentId, targetId, disabledTools, options),
    setLocalWake: (fromAgentId, toAgentId, on) => setLocalWake(fromAgentId, toAgentId, on),
    removeConnectionSource: (agentId, targetId, kind) => removeConnectionSource(agentId, targetId, kind),
    setToolsAcrossMachines: (agentId, address, outgoing, disabledTools) => setToolsAcrossMachines(agentId, address, outgoing, disabledTools),
    removeSourceAcrossMachines: (agentId, address, kind) => removeSourceAcrossMachines(agentId, address, kind),
    bindWire: (agentId, target) => bindingManager.bind(agentId, target),
    unbindWire: (agentId, targetId) => { bindingManager.unbind(agentId, targetId); },
    clearBindingRemovedByUser: (agentId, targetId) => { clearBindingRemovedByUser(agentId, targetId); },
    markBindingRemovedByUser: (agentId, targetId) => { markBindingRemovedByUser(agentId, targetId); },
    keepHeldBinding: (agentId, targetId) => keepHeldBinding(agentId, targetId),
    isFederationDirection: (agentId, targetId) => !!federationDirection(federationEnd(agentId), federationEnd(targetId)),
    bindToGroupProject: (groupProjectId, agentId, cause, hooks) => bindToGroupProject(groupProjectId, agentId, cause, hooks),
    isMembershipManaged: (groupProjectId) => isMembershipManaged(groupProjectId),
    excludeMember: async (groupProjectId, agentId) => { await excludeMember(groupProjectId, agentId); },
    isRemovalUnsaved: (pair) => isRemovalUnsaved(pair),
    broadcastBindingsChanged: () => { broadcastToAllWindows(IPC.MCP_BINDING.BINDINGS_CHANGED, bindingManager.getAllBindings()); },
    auditChanged: (scope, key, agentId) => { void auditChanged(scope, key, agentId); },
  };
}

const refuse = (status: number, error: string): ConnectionsParityReply => ({ status, body: { error } });
const revoked = (): ConnectionsParityReply => refuse(403, 'authorization_revoked');

function sanitizeTargetCanvasIndex(index: GroupProjectNavigationIndex): GroupProjectNavigationIndex {
  return {
    stores: index.stores.map((store) => ({
      ...store,
      hits: store.hits.map((hit) => ({ ...hit })),
      ...(store.error !== undefined && { error: redactSecretValues(store.error) }),
    })),
    ...(index.groupProjects !== undefined && { groupProjects: structuredClone(index.groupProjects) }),
    ...(index.error !== undefined && { error: redactSecretValues(index.error) }),
  };
}

function sanitizeAgentTarget(target: AgentNavigationTarget): AgentNavigationTarget {
  if ('error' in target) {
    return { error: redactSecretValues(target.error) };
  }
  return {
    project: structuredClone(target.project),
    ...(target.config !== undefined && { config: redactDurableConfigForRemote(target.config) }),
  };
}

export function createAnnexConnectionsParityHost(deps: AnnexConnectionsParityDeps = getDefaultDeps()) {
  async function readBindings(authorized: () => boolean): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    const bindings = structuredClone(deps.getAllBindings());
    if (!authorized()) return revoked();
    return { status: 200, body: { bindings } };
  }

  async function readToolConnections(authorized: () => boolean): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    const pairs = structuredClone(deps.listToolConnections());
    if (!authorized()) return revoked();
    return { status: 200, body: { pairs } };
  }

  async function readDispatcherLinks(authorized: () => boolean): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    try {
      const links = await deps.listDispatcherLinks();
      if (!authorized()) return revoked();
      return { status: 200, body: { links: structuredClone(links) } };
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (!authorized()) return revoked();
      const message = err instanceof Error ? redactSecretValues(err.message) : 'Dispatcher links could not be read.';
      return { status: 409, body: { error: 'dispatcher_links_unreadable', message } };
    }
  }

  async function readConnectionSources(agentId: unknown, authorized: () => boolean): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    if (!isValidConnectionId(agentId)) return refuse(400, 'invalid_agent_id');
    const sources = await deps.listConnectionSources(agentId);
    if (!authorized()) return revoked();
    return { status: 200, body: structuredClone(sources) };
  }

  async function readCardTargets(agentId: unknown, authorized: () => boolean): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    if (!isValidConnectionId(agentId)) return refuse(400, 'invalid_agent_id');
    try {
      const directory = await deps.listConnectionPickerTargets(agentId);
      if (!authorized()) return revoked();
      return { status: 200, body: structuredClone(directory) };
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (!authorized()) return revoked();
      const message = err instanceof Error ? redactSecretValues(err.message) : 'Connection targets could not be read.';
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
    const index = await deps.resolveTargetCanvasIndex(kind, targetId);
    if (!authorized()) return revoked();
    return { status: 200, body: sanitizeTargetCanvasIndex(index) };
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
      return { status: 200, body: structuredClone(snapshot) };
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (!authorized()) return revoked();
      const message = err instanceof Error ? redactSecretValues(err.message) : 'Canvas navigation data could not be read.';
      return { status: 409, body: { error: 'canvas_navigation_unavailable', message } };
    }
  }

  async function readAgentTarget(agentId: unknown, authorized: () => boolean): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    if (!isValidConnectionId(agentId)) return refuse(400, 'invalid_agent_id');
    const target = await deps.resolveAgentNavigationTarget(agentId);
    if (!authorized()) return revoked();
    return { status: 200, body: sanitizeAgentTarget(target) };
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
      return { status: 200, body: structuredClone(snapshot) };
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (!authorized()) return revoked();
      const message = err instanceof Error ? redactSecretValues(err.message) : 'Connection guidance could not be read.';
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
      return { status: 200, body: structuredClone(catalog) };
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (!authorized()) return revoked();
      const message = err instanceof Error ? redactSecretValues(err.message) : 'Connection tool catalog could not be read.';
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
      return { status: 200, body: { descriptions: structuredClone(descriptions) } };
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (!authorized()) return revoked();
      const message = err instanceof Error ? redactSecretValues(err.message) : 'Connection guidance preview failed.';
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
    try {
      const snapshot = await deps.saveConnectionGuidance(body.agentId, body.targetId, body.request);
      if (!authorized()) {
        return { status: 409, body: { error: 'connections_committed_connection_changed', committed: true } };
      }
      return { status: 200, body: structuredClone(snapshot) };
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (!authorized()) return revoked();
      const message = err instanceof Error ? redactSecretValues(err.message) : 'Connection guidance could not be saved.';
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
    if (!authorized()) {
      return { status: 409, body: { error: 'connections_committed_connection_changed', committed: true } };
    }
    return { status: 200, body: { ok: true } };
  }

  async function addCardConnectionForRemote(
    body: unknown,
    authorized: () => boolean,
  ): Promise<ConnectionsParityReply> {
    if (!authorized()) return revoked();
    if (!isValidAddCardConnection(body)) return refuse(400, 'invalid_card_connection');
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
      await deps.addCardConnection(body);
      if (!authorized()) {
        return { status: 409, body: { error: 'connections_committed_connection_changed', committed: true } };
      }
      return { status: 200, body: { ok: true } };
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (!authorized()) return revoked();
      const message = err instanceof Error ? redactSecretValues(err.message) : 'Could not add the connection.';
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
    try {
      deps.auditChanged('agent', 'agent.mcp_binding.link', body.fromAgentId);
      await deps.makeTwoWay(body.fromAgentId, body.toAgentId);
      if (!authorized()) {
        return { status: 409, body: { error: 'connections_committed_connection_changed', committed: true } };
      }
      return { status: 200, body: { ok: true } };
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (!authorized()) return revoked();
      const message = err instanceof Error ? redactSecretValues(err.message) : 'Could not make the connection two-way.';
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
    let opts: { restore?: boolean; start?: boolean } = {};
    if (body.options !== undefined) {
      if (!isPlainObject(body.options) || !hasOnlyKeys(body.options, ['restore', 'start'])) return refuse(400, 'invalid_options');
      if (body.options.restore !== undefined && typeof body.options.restore !== 'boolean') return refuse(400, 'invalid_options');
      if (body.options.start !== undefined && typeof body.options.start !== 'boolean') return refuse(400, 'invalid_options');
      opts = { restore: body.options.restore === true, start: body.options.start === true };
    }
    if (isPluginBinding(body.agentId, body.targetId)) return refuse(403, 'plugin_binding_forbidden');
    if (!authorized()) return revoked();
    try {
      deps.auditChanged('agent', 'agent.mcp_binding.disabled_tools', body.agentId);
      await deps.applyConnectionTools(body.agentId, body.targetId, body.disabledTools, {
        restore: opts.restore === true,
        start: opts.start === true,
      });
      if (!authorized()) {
        return { status: 409, body: { error: 'connections_committed_connection_changed', committed: true } };
      }
      return { status: 200, body: { ok: true } };
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (!authorized()) return revoked();
      const message = err instanceof Error ? redactSecretValues(err.message) : 'Could not update connection tools.';
      return { status: 409, body: { error: 'set_disabled_tools_refused', message } };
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
    try {
      deps.auditChanged('agent', 'agent.mcp_binding.disabled_tools', body.fromAgentId);
      await deps.setLocalWake(body.fromAgentId, body.toAgentId, body.on);
      if (!authorized()) {
        return { status: 409, body: { error: 'connections_committed_connection_changed', committed: true } };
      }
      return { status: 200, body: { ok: true } };
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (!authorized()) return revoked();
      const message = err instanceof Error ? redactSecretValues(err.message) : 'Could not update local wake setting.';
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
    const result = await deps.removeConnectionSource(body.agentId, body.targetId, body.kind);
    if (!authorized()) {
      if (result.ok) {
        return { status: 409, body: { error: 'connections_committed_connection_changed', committed: true } };
      }
      return revoked();
    }
    return { status: 200, body: structuredClone(result) };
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
    try {
      await deps.setToolsAcrossMachines(body.agentId, body.address, body.outgoing, body.disabledTools);
      if (!authorized()) {
        return { status: 409, body: { error: 'connections_committed_connection_changed', committed: true } };
      }
      return { status: 200, body: { ok: true } };
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (!authorized()) return revoked();
      const message = err instanceof Error ? redactSecretValues(err.message) : 'Could not update cross-computer connection tools.';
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
    try {
      await deps.removeSourceAcrossMachines(body.agentId, body.address, body.kind);
      if (!authorized()) {
        return { status: 409, body: { error: 'connections_committed_connection_changed', committed: true } };
      }
      return { status: 200, body: { ok: true } };
    } catch (err) {
      // telemetry-exempt: structured 409 refusal returned to the authenticated caller.
      if (!authorized()) return revoked();
      const message = err instanceof Error ? redactSecretValues(err.message) : 'Could not remove cross-computer connection source.';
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
    const bindNow = (): void => {
      if (!authorized()) throw new Error('authorization_revoked');
      deps.clearBindingRemovedByUser(body.agentId as string, target.targetId);
      const isNew = deps.bindWire(body.agentId as string, target);
      committed = true;
      if (!isNew) deps.broadcastBindingsChanged();
    };
    if (target.targetKind !== 'group-project') {
      if (!authorized()) return revoked();
      bindNow();
      if (!authorized()) {
        return { status: 409, body: { error: 'connections_committed_connection_changed', committed: true } };
      }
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
      });
      if (!authorized()) {
        return committed
          ? { status: 409, body: { error: 'connections_committed_connection_changed', committed: true } }
          : revoked();
      }
      return { status: 200, body: { result: result ?? null } };
    } catch (err) {
      // telemetry-exempt: structured refusal or revocation returned to the authenticated caller.
      if (!authorized()) {
        return committed
          ? { status: 409, body: { error: 'connections_committed_connection_changed', committed: true } }
          : revoked();
      }
      const message = err instanceof Error ? redactSecretValues(err.message) : 'Could not bind to group project.';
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
    let committed = false;
    if (cause !== MCP_UNBIND_CANVAS_CLEANUP && bound?.targetKind === 'group-project') {
      const managed = await deps.isMembershipManaged(body.targetId);
      if (!authorized()) return revoked();
      if (managed) {
        await deps.excludeMember(body.targetId, body.agentId);
        committed = true;
      }
    }
    if (!authorized()) {
      return committed
        ? { status: 409, body: { error: 'connections_committed_connection_changed', committed: true } }
        : revoked();
    }
    deps.unbindWire(body.agentId, body.targetId);
    deps.markBindingRemovedByUser(body.agentId, body.targetId);
    committed = true;
    const removalNotSaved = await deps.isRemovalUnsaved({ agentId: body.agentId, targetId: body.targetId });
    if (!authorized()) {
      return { status: 409, body: { error: 'connections_committed_connection_changed', committed: true } };
    }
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
