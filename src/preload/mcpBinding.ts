import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { request } from './request';
import { subscription } from './subscription';
import type { ConnectionPickerDirectory } from '../shared/connection-picker';
import type { AddCardConnection } from '../shared/remote-connections-parity';
import type { AgentMcpConnection, DispatcherLink } from '../shared/types';
import type { McpBindCause, McpBindResult, McpUnbindCause, McpUnbindResult } from '../shared/mcp-unbind';
import type { AgentConnectionSources, ConnectionSourceKind, RemoveConnectionSourceResult } from '../shared/connection-sources';
import type { ConnectionDirection } from '../shared/connection-grants';
import type { ConnectionGuidanceSnapshot, SaveConnectionGuidance } from '../shared/connection-guidance';
import type { ConnectionToolCatalog } from '../main/services/clubhouse-mcp/types';

export const mcpBinding = {
  mcpBinding: {
  listCardTargets: request<[agentId: string], ConnectionPickerDirectory>(IPC.MCP_BINDING.LIST_CARD_TARGETS, 1),
  addCardConnection: request<[request: AddCardConnection], void>(IPC.MCP_BINDING.ADD_CARD_CONNECTION, 1),
  removeRemoteSource: request<[agentId: string, address: string, kind: 'user_link' | 'card_link' | 'tool_link'], void>(
    IPC.MCP_BINDING.REMOVE_REMOTE_SOURCE, 3),
  getBindings: request<[]>(IPC.MCP_BINDING.GET_BINDINGS, 0),
  bind: (agentId: string, target: { targetId: string; targetKind: string; label: string; agentName?: string; targetName?: string; projectName?: string }, cause?: McpBindCause): Promise<McpBindResult> =>
    cause
      ? ipcRenderer.invoke(IPC.MCP_BINDING.BIND, agentId, target, cause)
      : ipcRenderer.invoke(IPC.MCP_BINDING.BIND, agentId, target),
  unbind: (agentId: string, targetId: string, cause?: McpUnbindCause): Promise<McpUnbindResult | undefined> =>
    cause
      ? ipcRenderer.invoke(IPC.MCP_BINDING.UNBIND, agentId, targetId, cause)
      : ipcRenderer.invoke(IPC.MCP_BINDING.UNBIND, agentId, targetId),
  registerWebview: request<[widgetId: string, webContentsId: string]>(IPC.MCP_BINDING.REGISTER_WEBVIEW, 2),
  unregisterWebview: request<[widgetId: string]>(IPC.MCP_BINDING.UNREGISTER_WEBVIEW, 1),
  setInstructions: request<[agentId: string, targetId: string, instructions: Record<string, string>]>(IPC.MCP_BINDING.SET_INSTRUCTIONS, 3),
  getConnectionGuidance: request<[agentId: string, targetId: string], ConnectionGuidanceSnapshot>(IPC.MCP_BINDING.GET_CONNECTION_GUIDANCE, 2),
  saveConnectionGuidance: request<[agentId: string, targetId: string, request: SaveConnectionGuidance], ConnectionGuidanceSnapshot>(
    IPC.MCP_BINDING.SAVE_CONNECTION_GUIDANCE, 3),
  previewConnectionGuidance: request<[agentId: string, targetId: string, instructions: Record<string, string>], Record<string, string>>(
    IPC.MCP_BINDING.PREVIEW_CONNECTION_GUIDANCE, 3),
  getConnectionToolCatalog: request<[agentId: string, targetId: string], ConnectionToolCatalog>(IPC.MCP_BINDING.GET_CONNECTION_TOOL_CATALOG, 2),
  /**
   * One direction's disabled tools; agent-to-agent ones are saved in the connection store (D129).
   * `restore`: a canvas wire bound again. `start`: a wire just drawn, which starts with wake on too.
   */
  setDisabledTools: (agentId: string, targetId: string, disabledTools: string[], options?: { restore?: boolean; start?: boolean; turnOn?: string[] }) =>
    ipcRenderer.invoke(IPC.MCP_BINDING.SET_DISABLED_TOOLS, agentId, targetId, disabledTools, ...(options ? [options] : [])),
  /** Per-direction connection permissions touching an agent (D129, #2972). */
  getConnectionGrants: request<[agentId: string], ConnectionDirection[]>(IPC.MCP_BINDING.GET_CONNECTION_GRANTS, 1),
  /** One direction's saved tools changed (D129): a canvas updates its own copy of that wire. */
  onConnectionGrantsChanged: subscription<[from: string, to: string, disabledTools: string[]]>(IPC.MCP_BINDING.CONNECTION_GRANTS_CHANGED),
  /** Make a one-way connection two-way: the user's own link for the other direction (#2972). */
  makeTwoWay: request<[fromAgentId: string, toAgentId: string], void>(IPC.MCP_BINDING.MAKE_TWO_WAY, 2),
  /** Connect an agent here with one on another machine (`agentId@machine`), one way or both (#3064). */
  connectAcrossMachines: request<[agentId: string, address: string, options: { twoWay?: boolean; name?: string }], void>(
    IPC.MCP_BINDING.CONNECT_ACROSS_MACHINES, 3),
  /** Turn a connection with an agent on another computer (`agentId@machine`) back on after that computer was removed or paired again. */
  reenableAcrossMachines: request<[agentId: string, address: string], void>(IPC.MCP_BINDING.REENABLE_ACROSS_MACHINES, 2),
  /** Set the tools turned off on one direction with an agent on another machine: `outgoing` from this agent (#3064). */
  setToolsAcrossMachines: request<[agentId: string, address: string, outgoing: boolean, disabledTools: string[]], void>(
    IPC.MCP_BINDING.SET_TOOLS_ACROSS_MACHINES, 4),
  /** Turn Wake it on or off for one direction between two agents on this computer (#3215). */
  setLocalWake: request<[fromAgentId: string, toAgentId: string, on: boolean], void>(IPC.MCP_BINDING.SET_LOCAL_WAKE, 3),
  /** Wires the orchestrator connection tools made and alone own; the user may remove these (#2232). */
  getToolConnections: request<[], Array<{ agentId: string; targetId: string }>>(IPC.MCP_BINDING.GET_TOOL_CONNECTIONS, 0),
  /** Links the Dispatcher made that the user may remove, suspended ones included (#2661). */
  getDispatcherLinks: request<[], DispatcherLink[]>(IPC.MCP_BINDING.GET_DISPATCHER_LINKS, 0),
  /** The sources behind an agent's connections, both directions (#2744). */
  getConnectionSources: request<[agentId: string], AgentConnectionSources>(IPC.MCP_BINDING.GET_CONNECTION_SOURCES, 1),
  /** Remove one source of one connection; others stay (#2744). */
  removeConnectionSource: request<[agentId: string, targetId: string, kind: ConnectionSourceKind], RemoveConnectionSourceResult>(
    IPC.MCP_BINDING.REMOVE_CONNECTION_SOURCE, 3),
  getAgentConnection: request<[agentId: string], AgentMcpConnection | null>(IPC.MCP_BINDING.GET_AGENT_CONNECTION, 1),
  onAgentConnectionChanged: subscription<[agentId: string]>(IPC.MCP_BINDING.AGENT_CONNECTION_CHANGED),
  onBindingsChanged: subscription<[bindings: Array<{
    agentId: string;
    targetId: string;
    targetKind: 'browser' | 'agent' | 'terminal' | 'group-project' | 'plugin';
    label: string;
  }>]>(IPC.MCP_BINDING.BINDINGS_CHANGED),
  onToolActivity: subscription<[activity: {
    sourceAgentId: string;
    targetId: string;
    direction: 'forward' | 'reverse';
    toolSuffix: string;
    timestamp: number;
  }]>(IPC.MCP_BINDING.TOOL_ACTIVITY),
  },
};
