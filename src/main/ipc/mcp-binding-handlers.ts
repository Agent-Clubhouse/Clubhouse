/**
 * IPC handlers for MCP binding management.
 */

import { BrowserWindow } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { isReservedPanelBrowserTargetId } from '../../shared/panel-browser';
import { parseAgentAddress } from '../../shared/agent-address';
import { MCP_UNBIND_CANVAS_CLEANUP, type McpBindCause, type McpBindResult, type McpUnbindResult } from '../../shared/mcp-unbind';
import type { ConnectionSourceKind } from '../../shared/connection-sources';
import type { AddCardConnection } from '../../shared/remote-connections-parity';
import type { SaveConnectionGuidance } from '../../shared/connection-guidance';
import { createGrantAttentionNotifier } from '../services/grant-attention';
import { federationDirection } from '../services/dispatcher-federation-policy';
import { auditChanged } from '../services/settings-audit';
import { watchSessionQuota } from '../services/provider-quota';
import { bindingManager, bridgeServer } from '../services/clubhouse-mcp';
import type { BindingTargetKind } from '../services/clubhouse-mcp';
import { ensureMcpToolsRegistered, resetMcpToolsLoadedForTesting } from '../services/clubhouse-mcp/tools/loader';
import { registerWebview, unregisterWebview } from '../services/clubhouse-mcp/tools/browser-tools';
import { findMainWindow } from './window-handlers';
import { watchHelperStartRequests } from '../services/clubhouse-mcp/tools/helper-tools';
import { onDisposeRequestsChanged } from '../services/helper-dispose-requests';
import { onGrantRequestsChanged } from '../services/grant-requests';
import { agentRegistry } from '../services/agent-registry';
import { appLog } from '../services/log-service';
import { logFailure } from '../services/log-failure';
import {
  markBindingRemovedByUser,
  clearBindingRemovedByUser,
  keepHeldBinding,
  listSoleOwnedPairs,
} from '../services/persisted-bindings';
import { excludeMember, isMembershipManaged } from '../services/group-project-membership';
import { bindToGroupProject } from '../services/group-project-bind';
import { ORCHESTRATOR_CONNECTION_SOURCE_ID } from '../services/orchestrator-connections';
import { isRemovalUnsaved, listDispatcherLinksForUser } from '../services/dispatcher-connections';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { stringArg, objectArg, arrayArg, booleanArg } from './validation';
import { handle, handleNoArgs, handleWithEvent, type Handle } from './handle';
import { listConnectionSources, removeConnectionSource } from '../services/connection-sources';
import {
  applyConnectionTools, connectAcrossMachines, makeTwoWay, removeSourceAcrossMachines, setLocalWake, setToolsAcrossMachines,
} from '../services/connection-grants';
import { listConnectionDirectionsForInspection, reenableRemoteConnection } from '../services/connection-grants-store';
import { humanRoleWindow } from '../services/human-role-window';
import { addCardConnection, listConnectionPickerTargets } from '../services/connection-card';
import * as annexPeers from '../services/annex-peers';
import * as annexClient from '../services/annex-client';
import { ensureToolsLoaded, setMcpToolsLoader } from '../services/clubhouse-mcp/tool-registry';
import * as agentConfig from '../services/agent-config';
import { getConnectionGuidance, getConnectionGuidanceCatalog, previewConnectionGuidance, saveConnectionGuidance, startConnectionGuidance } from '../services/connection-guidance';
import { getDispatcherChatConfig, getDispatcherState } from '../services/dispatcher/dispatcher-service';
import { startConnectionRuntime, type ConnectionRuntime } from '../services/connection-runtime';

function federationEnd(id: string) {
  const parsed = parseAgentAddress(id);
  return { agentId: parsed.agentId, ...(parsed.machine && { machineId: parsed.machine }) };
}

/**
 * Target kinds the renderer may bind. 'plugin' is left out (#2082): plugins
 * share the main window's renderer, so any plugin could bind an agent to its
 * own or another plugin's tools. No app UI creates plugin bindings yet.
 */
const VALID_TARGET_KINDS = new Set<BindingTargetKind>([
  'browser', 'agent', 'terminal', 'group-project',
]);

/** Validate that a targetKind string is a known BindingTargetKind. */
function assertValidTargetKind(kind: string): asserts kind is BindingTargetKind {
  if (!VALID_TARGET_KINDS.has(kind as BindingTargetKind)) {
    throw new Error(`Invalid targetKind "${kind}". Must be one of: ${[...VALID_TARGET_KINDS].join(', ')}`);
  }
}

/**
 * Reject a renderer change to an existing plugin binding (#2082): unbind,
 * instructions and disabled tools go through the same shared renderer as bind.
 */
function assertNotPluginBinding(agentId: string, targetId: string): void {
  const binding = bindingManager.getBindingsForAgent(agentId).find((b) => b.targetId === targetId);
  if (binding?.targetKind === 'plugin') {
    appLog('core:mcp', 'warn', 'Rejected MCP binding request for a plugin target', { meta: { agentId, targetId } });
    throw new Error('MCP binding operation rejected — plugin bindings cannot be changed from the renderer');
  }
}

/**
 * Verify the IPC caller is an application window, not a webview or detached WebContents.
 * Prevents webview-hosted content (e.g. browser plugin pages) from calling binding APIs.
 */
function assertCallerIsAppWindow(event: Electron.IpcMainInvokeEvent): void {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) {
    appLog('core:mcp', 'warn', 'Rejected MCP binding request — caller is not an application window');
    throw new Error('MCP binding operation rejected — unauthorized caller');
  }
}

/** `handle`, for what only an application window may ask. */
const fromWindow: Handle = (channel, args, run) => handleWithEvent(channel, args, (event, ...checked) => {
  assertCallerIsAppWindow(event);
  return run(...checked);
});

function broadcastBindingsChanged(): void {
  broadcastToAllWindows(IPC.MCP_BINDING.BINDINGS_CHANGED, bindingManager.getAllBindings());
}

let handlersRegistered = false;

const notifyGrantAttention = createGrantAttentionNotifier((agentId, payload) =>
  broadcastToAllWindows(IPC.APP.AGENT_ATTENTION, agentId, payload),
  async (request) => {
    const dispatcher = getDispatcherState().config;
    if (dispatcher?.id === request.agentId) return dispatcher.name;
    const chat = getDispatcherChatConfig();
    if (chat?.id === request.agentId) return chat.name;
    // Resolve on the originating host, including helpers in the Dispatcher's synthetic project.
    return (await agentConfig.getDurableConfig(request.projectPath, request.agentId))?.name;
  },
  (machine) => annexClient.machineAlias(machine) || annexPeers.listPeers().find((p) => p.fingerprint.toLowerCase() === machine)?.alias);

export function registerMcpBindingHandlers(): void {
  if (handlersRegistered) return; // Already registered — idempotent
  handlersRegistered = true;

  // Tools are loaded lazily in startMcpBridge() before the bridge listens;
  // direct tool-registry callers await the same loader if invoked earlier.
  setMcpToolsLoader(ensureMcpToolsRegistered);
  startConnectionGuidance();
  // Running chat sessions report plan limits between reads (#2671).
  watchSessionQuota({ backgroundSampling: true });
  // Held helper starts (#2234) go to the main window only, for Needs you.
  watchHelperStartRequests((channel, payload) => {
    findMainWindow()?.webContents.send(channel, payload);
  });
  // Permission requests (#2970) go to the main window only, for Needs you.
  onGrantRequestsChanged((change) => {
    void notifyGrantAttention(change);
    const win = findMainWindow();
    if (change.kind === 'added') win?.webContents.send(IPC.AGENT.GRANT_REQUEST, change.request);
    else win?.webContents.send(IPC.AGENT.GRANT_REQUESTS_CLOSED, change.requestIds);
  });
  // A dispose request answered from a paired phone (#159) leaves Needs you too.
  onDisposeRequestsChanged((change) => {
    if (change.kind === 'closed' && !change.replaced) findMainWindow()?.webContents.send(IPC.AGENT.HELPER_DISPOSE_REQUEST_CLOSED, change.helperId);
  });

  appLog('core:mcp', 'info', 'MCP binding handlers registered');

  // Subscribe to binding changes for renderer broadcast
  bindingManager.onChange(() => {
    broadcastBindingsChanged();
  });

  handleNoArgs(IPC.MCP_BINDING.GET_BINDINGS, () => bindingManager.getAllBindings());

  handleWithEvent(IPC.MCP_BINDING.BIND,
    [stringArg(), objectArg<{ targetId: string; targetKind: string; label: string; agentName?: string; targetName?: string; projectName?: string }>(), stringArg({ optional: true })],
    (event, agentId, target, cause): McpBindResult | Promise<McpBindResult> => {
      assertCallerIsAppWindow(event);
      const bindNow = (): void => {
        // Allow binding for sleeping (unregistered) durable agents — the binding
        // will be stored and used when the agent wakes up and connects to the MCP
        // bridge. This is essential for canvas wire creation: wires can be
        // created before agents are started.
        if (!agentRegistry.get(agentId)) {
          appLog('core:mcp', 'debug', 'Creating binding for sleeping agent', { meta: { agentId } });
        }
        assertValidTargetKind(target.targetKind);
        clearBindingRemovedByUser(agentId, target.targetId);
        const isNew = bindingManager.bind(agentId, target as { targetId: string; targetKind: BindingTargetKind; label: string; agentName?: string; targetName?: string; projectName?: string });
        if (!isNew) {
          // Duplicate binding — notifyChange was skipped by bind(), so the
          // renderer's mcpBindingStore won't receive a BINDINGS_CHANGED event.
          // Broadcast explicitly so the canvas wire reconciler can see the
          // binding and stop retrying.
          broadcastBindingsChanged();
        }
        appLog('core:mcp', isNew ? 'info' : 'debug', isNew ? 'Binding created' : 'Binding already present', {
          meta: {
            agentId,
            agentName: target.agentName,
            targetId: target.targetId,
            targetName: target.targetName,
            targetKind: target.targetKind,
          },
        });
      };
      if (target.targetKind !== 'group-project') { bindNow(); return undefined; }
      // Scope, exclusions and the membership record (#3355, #3357) decide; see group-project-bind.ts.
      // Joining makes no one lead: lead and admin are explicit grants (#3360).
      return bindToGroupProject(target.targetId, agentId, cause as McpBindCause | undefined, {
        bindNow,
        joined: () => {
          broadcastBindingsChanged();
        },
      });
    });

  fromWindow(IPC.MCP_BINDING.UNBIND,
    [stringArg(), stringArg(), stringArg({ optional: true })],
    (agentId, targetId, cause): McpUnbindResult | Promise<McpUnbindResult> => {
      assertNotPluginBinding(agentId, targetId);
      // Canvas cleanup (a card or canvas tab closed, a zone member left) only
      // hides a wire the canvas displays. A helper wire (#2225) stays: closing
      // a card must not cut orchestration. Deleting the wire itself sends no
      // cause and unbinds as before.
      if (cause === MCP_UNBIND_CANVAS_CLEANUP && keepHeldBinding(agentId, targetId)) {
        appLog('core:mcp', 'info', 'Binding kept on canvas cleanup: a persisted source still lists it', {
          meta: { agentId, targetId },
        });
        return { kept: true };
      }
      if (federationDirection(federationEnd(agentId), federationEnd(targetId))) return { kept: true };
      // Deleting a wire to a group project whose members come from its record
      // excludes the agent there (#3357), so it stays out across restarts.
      const bound = bindingManager.getBindingsForAgent(agentId).find((b) => b.targetId === targetId);
      const excluding = cause !== MCP_UNBIND_CANVAS_CLEANUP && bound?.targetKind === 'group-project'
        ? isMembershipManaged(targetId).then(async (managed): Promise<void> => { if (managed) await excludeMember(targetId, agentId); })
        : Promise.resolve();
      // Allow unbinding for sleeping/exited agents to support cleanup of stale
      // wire definitions without requiring the agent to be running.
      bindingManager.unbind(agentId, targetId);
      // A restore re-run (an MCP settings save) must not
      // bring this back from a store whose save hasn't landed yet.
      markBindingRemovedByUser(agentId, targetId);
      appLog('core:mcp', 'info', 'Binding removed', { meta: { agentId, targetId } });
      return excluding.then(() => isRemovalUnsaved({ agentId, targetId }))
        .then((removalNotSaved) => ({ kept: false, ...(removalNotSaved && { removalNotSaved }) }));
    });

  fromWindow(IPC.MCP_BINDING.LIST_CARD_TARGETS, [stringArg({ maxLength: 200 })], async (agentId) => listConnectionPickerTargets(agentId));
  fromWindow(IPC.MCP_BINDING.ADD_CARD_CONNECTION, [objectArg<AddCardConnection>()], async (request) => {
    await addCardConnection(request);
  });
  fromWindow(IPC.MCP_BINDING.REMOVE_REMOTE_SOURCE,
    [stringArg({ maxLength: 200 }), stringArg({ maxLength: 400 }), stringArg({ maxLength: 30 })],
    async (agentId, address, kind) => {
      if (kind !== 'user_link' && kind !== 'card_link' && kind !== 'tool_link') throw new Error('That connection source cannot be removed here.');
      await removeSourceAcrossMachines(agentId, address, kind);
    });

  fromWindow(IPC.MCP_BINDING.GET_TOOL_CONNECTIONS, [], () => listSoleOwnedPairs(ORCHESTRATOR_CONNECTION_SOURCE_ID));
  fromWindow(IPC.MCP_BINDING.GET_DISPATCHER_LINKS, [], () => listDispatcherLinksForUser({ strict: true }));

  // Agents across machines (#3064): the user connects an agent here with one on another machine.
  fromWindow(IPC.MCP_BINDING.CONNECT_ACROSS_MACHINES,
    [stringArg({ maxLength: 200 }), stringArg({ maxLength: 400 }), objectArg({ optional: true })],
    async (agentId, address, options) => {
      const o = (options ?? {}) as { twoWay?: unknown; name?: unknown };
      await connectAcrossMachines(agentId, address, {
        twoWay: o.twoWay === true,
        ...(typeof o.name === 'string' && o.name.length <= 200 && { name: o.name }),
      });
    });
  fromWindow(IPC.MCP_BINDING.SET_TOOLS_ACROSS_MACHINES,
    [stringArg({ maxLength: 200 }), stringArg({ maxLength: 400 }), booleanArg(), arrayArg(stringArg({ maxLength: 100 }), { maxLength: 50 })],
    async (agentId, address, outgoing, tools) => {
      await setToolsAcrossMachines(agentId, address, outgoing, tools);
    });
  // Only a person in this computer's own window turns a connection back on after its computer was removed or paired again.
  handleWithEvent(IPC.MCP_BINDING.REENABLE_ACROSS_MACHINES, [stringArg({ maxLength: 200 }), stringArg({ maxLength: 400 })], (event, agentId, address) => {
    assertCallerIsAppWindow(event);
    humanRoleWindow(event).current();
    const { agentId: remoteAgentId, machine } = parseAgentAddress(address);
    if (!machine) throw new Error('That connection is not with another computer.');
    reenableRemoteConnection(agentId, machine, remoteAgentId);
    void auditChanged('agent', 'agent.mcp_binding.link', agentId);
  });
  // Connection permissions (D129, #2972): the user's own surface.
  fromWindow(IPC.MCP_BINDING.GET_CONNECTION_GRANTS, [stringArg({ maxLength: 200 })], (agentId) => listConnectionDirectionsForInspection(agentId));
  fromWindow(IPC.MCP_BINDING.MAKE_TWO_WAY, [stringArg({ maxLength: 200 }), stringArg({ maxLength: 200 })], async (fromId, toId) => {
    void auditChanged('agent', 'agent.mcp_binding.link', fromId);
    await makeTwoWay(fromId, toId);
  });

  fromWindow(IPC.MCP_BINDING.SET_LOCAL_WAKE, [stringArg({ maxLength: 200 }), stringArg({ maxLength: 200 }), booleanArg()], async (fromId, toId, on) => {
    void auditChanged('agent', 'agent.mcp_binding.disabled_tools', fromId);
    await setLocalWake(fromId, toId, on);
  });

  // Connection sources (#2744): the user's own surface.
  fromWindow(IPC.MCP_BINDING.GET_CONNECTION_SOURCES, [stringArg({ maxLength: 200 })], (agentId) => listConnectionSources(agentId));
  fromWindow(IPC.MCP_BINDING.REMOVE_CONNECTION_SOURCE,
    [stringArg({ maxLength: 200 }), stringArg({ maxLength: 200 }), stringArg({ maxLength: 40 })],
    (agentId, targetId, kind) => removeConnectionSource(agentId, targetId, kind as ConnectionSourceKind));

  fromWindow(IPC.MCP_BINDING.SET_INSTRUCTIONS, [stringArg(), stringArg(), objectArg<Record<string, string>>()], (agentId, targetId, instructions) => {
    assertNotPluginBinding(agentId, targetId);
    void auditChanged('agent', 'agent.mcp_binding.instructions', agentId);
    // Allow setting instructions for sleeping (unregistered) durable agents.
    // Binding metadata is stored in memory and will be active when the agent
    // wakes up and connects to the MCP bridge. Blocking this for sleeping
    // agents causes race conditions during recovery when canvas wires are
    // restored before agents are spawned.
    if (!agentRegistry.get(agentId)) {
      appLog('core:mcp', 'debug', 'Setting instructions for sleeping agent binding', { meta: { agentId, targetId } });
    }
    // Canvas hydration cannot replace the shared editor's saved directional override.
    bindingManager.restoreInstructions(agentId, targetId, instructions);
    appLog('core:mcp', 'info', 'Binding instructions updated', { meta: { agentId, targetId } });
  });

  fromWindow(IPC.MCP_BINDING.GET_CONNECTION_GUIDANCE, [stringArg(), stringArg()], (agentId, targetId) => getConnectionGuidance(agentId, targetId));

  fromWindow(IPC.MCP_BINDING.SAVE_CONNECTION_GUIDANCE, [stringArg(), stringArg(), objectArg<SaveConnectionGuidance>()], (agentId, targetId, request) => {
    assertNotPluginBinding(agentId, targetId);
    return saveConnectionGuidance(agentId, targetId, request);
  });

  fromWindow(IPC.MCP_BINDING.PREVIEW_CONNECTION_GUIDANCE,
    [stringArg(), stringArg(), objectArg<Record<string, string>>()],
    async (agentId, targetId, instructions) => {
      await ensureToolsLoaded();
      return previewConnectionGuidance(agentId, targetId, instructions);
    });

  fromWindow(IPC.MCP_BINDING.GET_CONNECTION_TOOL_CATALOG, [stringArg(), stringArg()], async (agentId, targetId) => {
    await ensureToolsLoaded();
    return getConnectionGuidanceCatalog(agentId, targetId);
  });

  fromWindow(IPC.MCP_BINDING.SET_DISABLED_TOOLS,
    [stringArg(), stringArg(), arrayArg(stringArg()), objectArg<{ restore?: boolean; start?: boolean; turnOn?: string[] }>({ optional: true })],
    (agentId, targetId, disabledTools, options) => {
      assertNotPluginBinding(agentId, targetId);
      // Allow modifying disabled tools for sleeping agents (same rationale as
      // SET_INSTRUCTIONS above — binding metadata is just stored, not executed).
      if (!agentRegistry.get(agentId)) {
        appLog('core:mcp', 'debug', 'Setting disabled tools for sleeping agent binding', { meta: { agentId, targetId } });
      }
      // An agent-to-agent direction's tools live in the connection store (D129); a canvas wire
      // bound again only fills a store that has none (`restore`); a wire just drawn starts with wake on (`start`).
      const opts = options as { restore?: boolean; start?: boolean; turnOn?: unknown } | undefined;
      const turnOn = Array.isArray(opts?.turnOn) ? opts.turnOn.filter((tool): tool is string => typeof tool === 'string') : undefined;
      return applyConnectionTools(agentId, targetId, disabledTools, { restore: opts?.restore === true, start: opts?.start === true, ...(turnOn && { turnOn }) })
        .then(() => {
          // Audited once made: a failed or unknown change isn't recorded as one (#5089).
          void auditChanged('agent', 'agent.mcp_binding.disabled_tools', agentId);
          appLog('core:mcp', 'info', 'Binding disabled tools updated', { meta: { agentId, targetId, disabledTools } });
        });
    });

  fromWindow(IPC.MCP_BINDING.GET_AGENT_CONNECTION, [stringArg()], (agentId) => bridgeServer.getAgentConnection(agentId));

  handle(IPC.MCP_BINDING.REGISTER_WEBVIEW, [stringArg(), stringArg()], (widgetId, webContentsId) => {
    if (isReservedPanelBrowserTargetId(widgetId)) return false;
    return registerWebview(widgetId, parseInt(webContentsId, 10));
  });

  handle(IPC.MCP_BINDING.UNREGISTER_WEBVIEW, [stringArg()], (widgetId) => {
    if (isReservedPanelBrowserTargetId(widgetId)) return;
    unregisterWebview(widgetId);
  });
}

let bridgeState: 'idle' | 'starting' | 'started' = 'idle';

/** Start the MCP bridge server. It always runs; a failed start is retried on the next call. */
export function startMcpBridge(): void {
  if (bridgeState !== 'idle') return; // Already started or in progress
  bridgeState = 'starting';

  bridgeServer.start(ensureMcpToolsRegistered).then(() => {
    bridgeState = 'started';
  }).catch((err) => {
    // Close the dead server and drop its subscriptions, so the retry starts clean.
    bridgeServer.stop();
    bridgeState = 'idle'; // Allow retry on failure
    logFailure('core:mcp', 'Failed to start MCP bridge server', err, {}, 'error');
  });
}

/**
 * Make sure the bridge and its tools are up (ensureMcpBridge), for a spawn or
 * a helper start. startMcpBridge has the bridge's ready promise set when this
 * returns, so the caller can wait on it, and a bridge that failed to start at
 * app start is tried again. Bindings are restored only the first time: wires
 * don't change because an agent started.
 */
export function ensureMcpBridgeStarted(): void {
  const first = !handlersRegistered;
  registerMcpBindingHandlers();
  startMcpBridge();
  if (first) void restorePersistedBindings();
}

let connectionRuntime: ConnectionRuntime | null = null;

/**
 * Rebuild bindings from every persisted wire store (canvas wires, #1544,
 * orchestrator ↔ helper wires from the agent config, #2225, and connections
 * made with the orchestrator connection tools, #2230, and Dispatcher ↔
 * orchestrator wires from the orchestration policy, #2537) so tools and
 * group-project membership don't wait for a canvas to be opened. Runs once
 * the handlers are registered at app start, and again whenever a project's
 * helper wires change.
 * Idempotent: bindings that already exist are left alone, so calling it again
 * (or the canvas binding the same wires later) creates nothing twice.
 */
export function restorePersistedBindings(): Promise<void> {
  if (!handlersRegistered) return Promise.resolve();
  if (!connectionRuntime) {
    connectionRuntime = startConnectionRuntime();
  }
  return connectionRuntime.rebuild();
}

export function stopPeerNetworks(): void {
  connectionRuntime?.stopPeerNetworks();
}

/** For testing only: reset the registration guard so handlers can be re-registered. */
export function _resetHandlersForTesting(): void {
  handlersRegistered = false;
  connectionRuntime?.stop();
  connectionRuntime = null;
  bridgeState = 'idle';
  setMcpToolsLoader(null);
  resetMcpToolsLoadedForTesting();
}
