/** Another computer's connections and canvas navigation (#4664). */
import type { CanvasNavigationSnapshot, GroupProjectNavigationIndex } from '../../shared/canvas-index-types';
import type { NavigableCanvasTargetKind } from '../../shared/canvas-persistence';
import type { ConnectionGuidanceSnapshot, SaveConnectionGuidance } from '../../shared/connection-guidance';
import type { AddCardConnection, ConnectionPickerDirectory } from '../../shared/connection-picker';
import type { AgentConnectionSources, ConnectionSourceKind, RemoveConnectionSourceResult } from '../../shared/connection-sources';
import type { McpBindCause, McpBindResult, McpUnbindCause, McpUnbindResult } from '../../shared/mcp-unbind';
import * as wire from '../../shared/remote-connections-parity';
import type { DispatcherLink } from '../../shared/types';
import { need } from './annex-host-call';
import { needMachine, parityCall, type ParityRefusal, type ParityTransport } from './annex-parity-call';
import type { McpBinding } from './clubhouse-mcp';
import type { ConnectionToolCatalog } from './clubhouse-mcp/types';
import { isRecord } from '../../shared/records';

const { maxResponseBytes, maxGuidanceResponseBytes } = wire.CONNECTIONS_PARITY_LIMITS;
/** Room for the envelope around an answer of the largest size. */
const ENVELOPE_BYTES = 1024;
const WRITE_TIMEOUT_MS = 30_000;

/** A 409 carries that computer's own words, meant for the person. */
const conflict = ({ status, message }: ParityRefusal) => (
  status === 409 && typeof message === 'string' && message.length > 0 && message.length <= 500 ? message : undefined
);
const writeConflict = (refusal: ParityRefusal) => (
  refusal.status === 409 && refusal.committed === true ? 'connections_committed_connection_changed' : conflict(refusal)
);

const needAgent = (agentId: string) => need(wire.isValidConnectionId(agentId), 'agent id');
const needEndpoint = (agentId: string, targetId: string) => need(wire.isValidConnectionId(agentId) && wire.isValidConnectionAddress(targetId), 'connection endpoint');
const needBothAgents = (from: string, to: string) => need(wire.isValidConnectionId(from) && wire.isValidConnectionId(to), 'connection endpoint');
function needCanvasTarget(kind: NavigableCanvasTargetKind, targetId: string): void {
  if (!wire.isNavigableCanvasTargetKind(kind)) throw new Error('Unsupported Canvas target kind.');
  need(wire.isValidConnectionId(targetId), 'target id');
}

export function connectionCalls(request: ParityTransport) {
  const parsed = <T>(value: unknown): value is T => value !== undefined;
  const get = <T>(machine: string, path: string, what: string, limit: number = maxResponseBytes, accepts = parsed<T>) => parityCall<T>(request, machine, {
    method: 'GET', path, maxResponseBytes: limit + ENVELOPE_BYTES, refused: `reading ${what}`, result: `${what} response`, accepts, explain: conflict,
  });
  const list = async <T>(machine: string, path: string, what: string, name: string): Promise<T[]> => (
    await get(machine, path, what, undefined, (value): value is Record<string, T[]> => isRecord(value) && Array.isArray(value[name]))
  )[name];
  const post = <T>(machine: string, path: string, body: object, doing: string, limit: number = maxResponseBytes, result = `${doing} response`, accepts = parsed<T>) => parityCall<T>(request, machine, {
    method: 'POST', path, body: JSON.stringify(body), timeoutMs: WRITE_TIMEOUT_MS, maxResponseBytes: limit + ENVELOPE_BYTES, refused: doing, result, accepts, explain: writeConflict,
  });

  return {
    getBindings: (machine: string) => list<McpBinding>(machine, wire.remoteBindingsPath(), 'bindings', 'bindings'),
    getToolConnections: (machine: string) => list<{ agentId: string; targetId: string }>(machine, wire.remoteToolConnectionsPath(), 'tool connections', 'pairs'),
    getDispatcherLinks: (machine: string) => list<DispatcherLink>(machine, wire.remoteDispatcherLinksPath(), 'Dispatcher links', 'links'),
    getConnectionSources: async (machine: string, agentId: string): Promise<AgentConnectionSources> => {
      needAgent(agentId);
      return get(machine, wire.remoteConnectionSourcesPath(agentId), 'connection sources');
    },
    listCardTargets: async (machine: string, agentId: string): Promise<ConnectionPickerDirectory> => {
      needAgent(agentId);
      return get(machine, wire.remoteCardTargetsPath(agentId), 'connection targets');
    },
    getTargetCanvases: async (machine: string, kind: NavigableCanvasTargetKind, targetId: string): Promise<GroupProjectNavigationIndex> => {
      needCanvasTarget(kind, targetId);
      return get(machine, wire.remoteCanvasTargetsPath(kind, targetId), 'target canvases');
    },
    readForNavigation: async (machine: string, kind: NavigableCanvasTargetKind, targetId: string, projectId?: string): Promise<CanvasNavigationSnapshot> => {
      needCanvasTarget(kind, targetId);
      need(projectId === undefined || wire.isValidSafeProjectId(projectId), 'project id');
      return get(machine, wire.remoteCanvasNavigationPath(kind, targetId, projectId), 'canvas navigation');
    },
    resolveAgentTarget: async (machine: string, agentId: string): Promise<wire.RemoteAgentNavigationTarget> => {
      needAgent(agentId);
      return get(machine, wire.remoteAgentTargetPath(agentId), 'agent target');
    },
    getConnectionGuidance: async (machine: string, agentId: string, targetId: string): Promise<ConnectionGuidanceSnapshot> => {
      needEndpoint(agentId, targetId);
      return get(machine, wire.remoteConnectionGuidancePath(agentId, targetId), 'connection guidance', maxGuidanceResponseBytes);
    },
    getConnectionToolCatalog: async (machine: string, agentId: string, targetId: string): Promise<ConnectionToolCatalog> => {
      needEndpoint(agentId, targetId);
      return get(machine, wire.remoteConnectionToolCatalogPath(agentId, targetId), 'connection tool catalog');
    },
    previewConnectionGuidance: async (machine: string, agentId: string, targetId: string, instructions: Record<string, string>): Promise<Record<string, string>> => {
      needEndpoint(agentId, targetId);
      need(wire.isValidInstructionsMap(instructions), 'connection instructions');
      const preview = await post(machine, wire.remotePreviewConnectionGuidancePath(), { agentId, targetId, instructions }, 'previewing connection guidance', maxGuidanceResponseBytes,
        'connection guidance preview response', (value): value is { descriptions: Record<string, string> } => isRecord(value) && isRecord(value.descriptions));
      return preview.descriptions;
    },
    saveConnectionGuidance: async (machine: string, agentId: string, targetId: string, change: SaveConnectionGuidance): Promise<ConnectionGuidanceSnapshot> => {
      needEndpoint(agentId, targetId);
      need(wire.isValidSaveGuidanceRequest(change), 'connection guidance save request');
      return post(machine, wire.remoteSaveConnectionGuidancePath(), { agentId, targetId, request: change }, 'saving connection guidance', maxGuidanceResponseBytes);
    },
    setInstructions: async (machine: string, agentId: string, targetId: string, instructions: Record<string, string>): Promise<void> => {
      needEndpoint(agentId, targetId);
      need(wire.isValidInstructionsMap(instructions), 'connection instructions');
      await post(machine, wire.remoteSetInstructionsPath(), { agentId, targetId, instructions }, 'restoring wire instructions');
    },
    addCardConnection: async (machine: string, connection: AddCardConnection): Promise<void> => {
      need(wire.isValidAddCardConnection(connection), 'card connection request');
      await post(machine, wire.remoteAddCardConnectionPath(), connection, 'adding the connection');
    },
    makeTwoWay: async (machine: string, fromAgentId: string, toAgentId: string): Promise<void> => {
      needBothAgents(fromAgentId, toAgentId);
      await post(machine, wire.remoteMakeTwoWayPath(), { fromAgentId, toAgentId }, 'making the connection two-way');
    },
    setDisabledTools: async (machine: string, agentId: string, targetId: string, disabledTools: string[],
      options?: { restore?: boolean; start?: boolean; turnOn?: string[] }): Promise<wire.RemoteSetDisabledToolsReply> => {
      needEndpoint(agentId, targetId);
      need(wire.isValidToolNameList(disabledTools), 'disabled tools list');
      needMachine(machine);
      const limit = maxResponseBytes + ENVELOPE_BYTES;
      let response: Awaited<ReturnType<ParityTransport>>;
      try {
        response = await request(machine, {
          method: 'POST', path: wire.remoteSetDisabledToolsPath(), body: JSON.stringify({ agentId, targetId, disabledTools, options }),
          headers: { 'content-type': 'application/json' }, timeoutMs: WRITE_TIMEOUT_MS, maxResponseBytes: limit,
        });
      } catch {
        // telemetry-exempt: rethrown as an unknown outcome; it may have arrived, and is not sent again
        throw new wire.SetDisabledToolsError(wire.SET_TOOLS_UNKNOWN_MESSAGE, 'unknown');
      }
      // `waitingForHost` and `unconfirmed` mean not done: a caller must not show a tool in `disabledTools` as on.
      return wire.readSetDisabledToolsReply(response.status, response.body.byteLength <= limit ? response.body.toString('utf8') : '');
    },
    setLocalWake: async (machine: string, fromAgentId: string, toAgentId: string, on: boolean): Promise<void> => {
      needBothAgents(fromAgentId, toAgentId);
      need(typeof on === 'boolean', 'wake flag');
      await post(machine, wire.remoteSetLocalWakePath(), { fromAgentId, toAgentId, on }, 'updating local wake setting');
    },
    removeConnectionSource: async (machine: string, agentId: string, targetId: string, kind: ConnectionSourceKind): Promise<RemoveConnectionSourceResult> => {
      needEndpoint(agentId, targetId);
      need(wire.isValidConnectionSourceKind(kind), 'connection source kind');
      return post(machine, wire.remoteRemoveConnectionSourcePath(), { agentId, targetId, kind }, 'removing the connection source');
    },
    setToolsAcrossMachines: async (machine: string, agentId: string, address: string, outgoing: boolean, disabledTools: string[]): Promise<void> => {
      needEndpoint(agentId, address);
      need(typeof outgoing === 'boolean', 'connection direction');
      need(wire.isValidToolNameList(disabledTools, 50), 'disabled tools list');
      await post(machine, wire.remoteSetToolsAcrossMachinesPath(), { agentId, address, outgoing, disabledTools }, 'updating cross-computer connection tools');
    },
    removeRemoteSource: async (machine: string, agentId: string, address: string, kind: wire.RemoteSourceRemovalKind): Promise<void> => {
      needEndpoint(agentId, address);
      need(wire.isValidRemoteSourceKind(kind), 'remote source kind');
      await post(machine, wire.remoteRemoveRemoteSourcePath(), { agentId, address, kind }, 'removing the cross-computer connection source');
    },
    bind: async (machine: string, agentId: string, target: wire.RemoteBindTarget, cause?: McpBindCause): Promise<McpBindResult> => {
      needAgent(agentId);
      need(wire.isValidBindTarget(target), 'bind target');
      need(cause === undefined || wire.isValidBindCause(cause), 'bind cause');
      const bound = await post<{ result?: McpBindResult | null } | null>(machine, wire.remoteBindWirePath(), { agentId, target, cause }, 'binding the canvas wire');
      return bound?.result ?? undefined;
    },
    unbind: async (machine: string, agentId: string, targetId: string, cause?: McpUnbindCause): Promise<McpUnbindResult> => {
      needEndpoint(agentId, targetId);
      need(cause === undefined || wire.isValidUnbindCause(cause), 'unbind cause');
      return post(machine, wire.remoteUnbindWirePath(), { agentId, targetId, cause }, 'unbinding the canvas wire');
    },
  };
}
