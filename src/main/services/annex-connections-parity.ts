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
import type { AgentNavigationTarget, CanvasNavigationSnapshot, GroupProjectNavigationIndex } from '../../shared/canvas-index-types';
import type { NavigableCanvasTargetKind } from '../../shared/canvas-persistence';
import type { ConnectionPickerDirectory } from '../../shared/connection-picker';
import type { AgentConnectionSources } from '../../shared/connection-sources';
import {
  isNavigableCanvasTargetKind,
  isValidConnectionId,
  isValidSafeProjectId,
} from '../../shared/remote-connections-parity';
import type { DispatcherLink } from '../../shared/types';
import { redactSecretValues } from '../telemetry/diag-redaction';
import { bindingManager, type McpBinding } from './clubhouse-mcp';
import { listConnectionPickerTargets } from './connection-card';
import { listConnectionSources } from './connection-sources';
import {
  readTargetCanvasForNavigation,
  resolveAgentNavigationTarget,
  resolveTargetCanvasIndex,
} from './connection-target-navigation';
import { listDispatcherLinksForUser } from './dispatcher-connections';
import { ORCHESTRATOR_CONNECTION_SOURCE_ID } from './orchestrator-connections';
import { listSoleOwnedPairs } from './persisted-bindings';
import { redactDurableConfigForRemote } from './remote-durable-config-redaction';

export interface ConnectionsParityReply {
  status: number;
  body: unknown;
}

export interface AnnexConnectionsParityDeps {
  getAllBindings: () => McpBinding[];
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
}

function getDefaultDeps(): AnnexConnectionsParityDeps {
  return {
    getAllBindings: () => bindingManager.getAllBindings(),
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

  return {
    readBindings,
    readToolConnections,
    readDispatcherLinks,
    readConnectionSources,
    readCardTargets,
    readTargetCanvases,
    readCanvasNavigation,
    readAgentTarget,
  };
}

export function createDefaultAnnexConnectionsParityHost() {
  return createAnnexConnectionsParityHost(getDefaultDeps());
}
