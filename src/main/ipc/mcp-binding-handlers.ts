import { readActionsForRemoteCaller } from '../services/annex-actions-read';
import { createGrantAttentionNotifier } from '../services/grant-attention';
import { networkEnabled } from '../services/annex-settings';
import { startProjectLinksNetwork } from '../services/project-links-network';
import { startLinkedProjectStateNetwork } from '../services/linked-project-state-network';
import { startFederationControllerNetwork } from '../services/dispatcher-federation-network';
import type { ReplicaNetworkOptions } from '../services/replica-network';
import { startFederatedRequests } from '../services/dispatcher-federation-runtime';
import { federationReceiver, readForController } from '../services/dispatcher-federation-receiver';
import { GROUP_AGENT_CALL_ACTIVATED, nativeGroupCallReceiver } from '../services/annex-group-agent-calls';
import { nativeWakeGrantReceiver } from '../services/annex-agent-wake-grants';
/**
 * IPC handlers for MCP binding management.
 */

import { isReservedPanelBrowserTargetId } from '../../shared/panel-browser';
import { parseAgentAddress } from '../../shared/agent-address';
import { federationBindingSource, learnFederationController, localFederationController, watchFederation } from '../services/dispatcher-federation';
import { getDispatcherPresence, onDispatcherPresenceChanged, watchDispatcherPresence } from '../services/dispatcher-presence';
import { watchPeerPages } from '../services/dispatcher/dispatcher-peer-pages';
import { federationDirection } from '../services/dispatcher-federation-policy';
import { auditChanged } from '../services/settings-audit';
import { watchSessionQuota } from '../services/provider-quota';
import { BrowserWindow } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { watchMcpCallers } from '../services/orchestration-policy';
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
  registerPersistedBindingSource,
  rebuildPersistedBindings,
  markBindingRemovedByUser,
  clearBindingRemovedByUser,
  keepHeldBinding,
  listSoleOwnedPairs,
} from '../services/persisted-bindings';
import { canvasWireBindingSource } from '../services/canvas-wire-source';
import { setManagedGroupProjects } from '../services/managed-group-projects';
import { MCP_UNBIND_CANVAS_CLEANUP, type McpBindCause, type McpBindResult, type McpUnbindResult } from '../../shared/mcp-unbind';
import { watchGroupProjectDelivery } from '../services/group-project-delivery';
import { watchGroupProjectRoles } from '../services/group-project-roles';
import {
  beginAutoJoin, excludeMember, isMembershipManaged, managedGroupProjectIds, membershipBindingSource, watchGroupProjectMembership,
} from '../services/group-project-membership';
import { groupProjectHost } from '../services/group-project-host';
import { bindToGroupProject } from '../services/group-project-bind';
import { helperWireBindingSource, watchHelperWires } from '../services/helper-wire-source';
import { ORCHESTRATOR_CONNECTION_SOURCE_ID, orchestratorConnectionSource, watchOrchestratorConnections } from '../services/orchestrator-connections';
import { dispatcherWireBindingSource, watchDispatcherWires } from '../services/dispatcher-wire-source';
import { watchAgentCards } from '../services/dispatcher/dispatcher-agent-cards-watch';
import { dispatcherConnectionSource, isRemovalUnsaved, listDispatcherLinksForUser, watchDispatcherConnections } from '../services/dispatcher-connections';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { stringArg, objectArg, arrayArg, booleanArg } from './validation';
import { handle, handleNoArgs, handleWithEvent, type Handle } from './handle';
import { listConnectionSources, removeConnectionSource } from '../services/connection-sources';
import type { ConnectionSourceKind } from '../../shared/connection-sources';
import { migrateDispatcherLinkTools } from '../services/dispatcher-controls';
import {
  applyConnectionTools, connectAcrossMachines, makeTwoWay, migrateAutomaticConnectionTools, removeSourceAcrossMachines, setLocalWake, setToolsAcrossMachines, startConnectionGrants,
} from '../services/connection-grants';
import { listConnectionDirectionsForInspection, reenableRemoteConnection } from '../services/connection-grants-store';
import { humanRoleWindow } from '../services/human-role-window';
import { isNetworkComputer, startAgentCalls, syncLegacyFederationController } from '../services/annex-agent-calls';
import { savedPairingIncarnation } from '../services/annex-pairing-incarnation';
import { addCardConnection, listConnectionPickerTargets, startCardConnections } from '../services/connection-card';
import type { AddCardConnection } from '../../shared/remote-connections-parity';
import { startGroupProjectNetwork } from '../services/group-project-network';
import { createPeerReconnectScheduler } from '../services/peer-reconnect-scheduler';
import { groupProjectRemoteCreate } from '../services/group-project-remote-create';
import * as annexEventBus from '../services/annex-event-bus';
import { remoteGroupProjectGrantGate } from '../services/group-project-remote-grants';
import { purgeGroupProjectViews } from '../services/group-project-delete-service';
import { onMembershipChanged as onNetworkMembershipChanged, removedDevices } from '../services/annex-network-membership';
import { injectPtyMessage } from '../services/group-project-lifecycle';
import { authorizeQueuedAnnexCall, isConfigDispatcher, readConfigForRemoteCaller, readProjectsForRemoteCaller, reportAnnexDeliveryFailure } from '../services/annex-agent-call-host';
import { nativeHeldMessageRecipient } from '../services/annex-held-recipient';
import * as annexPeers from '../services/annex-peers';
import * as annexClient from '../services/annex-client';
import * as annexControl from '../services/annex-control';
import type { ControlFeature } from '../../shared/annex-control-protocol';
import { ensureToolsLoaded, runAgentToolForRemoteCaller, setMcpToolsLoader } from '../services/clubhouse-mcp/tool-registry';
import { mcpCallerKind } from '../services/clubhouse-mcp/mcp-call-gate';
import * as projectStore from '../services/project-store';
import * as agentConfig from '../services/agent-config';
import { getConnectionGuidance, getConnectionGuidanceCatalog, previewConnectionGuidance, saveConnectionGuidance, startConnectionGuidance } from '../services/connection-guidance';
import type { SaveConnectionGuidance } from '../../shared/connection-guidance';
import { dispatcherDisplayName, getDispatcherChatConfig, getDispatcherState, isDispatcherAgentId, isDispatcherChatAgentId, isDispatcherEnabled } from '../services/dispatcher/dispatcher-service';

function federationEnd(id: string) {
  const parsed = parseAgentAddress(id);
  return { agentId: parsed.agentId, ...(parsed.machine && { machineId: parsed.machine }) };
}

/** An agent's name and project here, for another machine's view of a call or connection (#3064). */
async function describeAgentHere(agentId: string): Promise<{ name: string; projectName?: string } | undefined> {
  const dispatcher = getDispatcherState().config;
  if (dispatcher?.id === agentId) return { name: dispatcher.name };
  const chat = getDispatcherChatConfig();
  if (chat?.id === agentId) return { name: chat.name };
  if (mcpCallerKind(agentId) === 'quick' && agentRegistry.get(agentId)) return { name: agentId };
  for (const project of await projectStore.peekProjects()) {
    const agent = (await agentConfig.peekDurableConfigs(project.path)).find((a) => a.id === agentId);
    if (agent) return { name: agent.name, projectName: project.displayName || project.name };
  }
  return undefined;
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

let persistedSourcesRegistered = false;
/** What restorePersistedBindings started: talking to other computers, and everything else it watches. */
const peerNetworks: Array<() => void> = [];
const watches: Array<() => void> = [];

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
  if (!persistedSourcesRegistered) {
    persistedSourcesRegistered = true;
    // A group project whose members come from its record (#3357) isn't held by canvas wires.
    setManagedGroupProjects(managedGroupProjectIds);
    registerPersistedBindingSource(canvasWireBindingSource);
    registerPersistedBindingSource(helperWireBindingSource);
    watches.push(watchHelperWires(() => restorePersistedBindings()));
    registerPersistedBindingSource(orchestratorConnectionSource);
    watches.push(watchOrchestratorConnections(() => restorePersistedBindings()));
    registerPersistedBindingSource(dispatcherWireBindingSource);
    watches.push(watchDispatcherWires(() => restorePersistedBindings()));
    // Cards are asked for on connect and on a setup change (#3041), once the agent has its wire.
    watches.push(watchAgentCards());
    // After the canvas source, so a pair the user also drew stays the user's.
    registerPersistedBindingSource(dispatcherConnectionSource);
    watches.push(watchDispatcherConnections(() => restorePersistedBindings()));
    // Group project members (#3357): the membership record, not canvas wires.
    registerPersistedBindingSource(membershipBindingSource);
    watchGroupProjectMembership();
    // Members hear about posts as notices (#3362).
    watchGroupProjectDelivery();
    // Lead and admin as grants; today's admins get them once (#3360).
    watchGroupProjectRoles();
    // Connection permissions (D129): the store sets each direction's tools, and the user's links are a source.
    startConnectionGrants({
      notify: (from, to, disabledTools) => broadcastToAllWindows(IPC.MCP_BINDING.CONNECTION_GRANTS_CHANGED, from, to, disabledTools),
    });
    watches.push(watchMcpCallers());
    watches.push(startCardConnections());
    // Agents across machines (#3064): calls to and from other machines' agents, and the connections between them.
    registerPersistedBindingSource(federationBindingSource);
    watches.push(watchFederation(() => {
      void restorePersistedBindings();
    }, (machine) => annexClient.canReachMachine(machine)));
    let handoffsCancelled = false;
    watches.push(() => { handoffsCancelled = true; });
    void import(/* webpackChunkName: "handoff" */ '../services/handoff-host')
      .then(({ startHandoffs }) => {
        if (!handoffsCancelled) startHandoffs();
      })
      .catch((err) => {
        logFailure('core:handoff', 'Failed to start handoffs', err, {}, 'error');
      });
    // Other computers' Dispatchers (#3349): one read-only snapshot, recomputed when its sources change.
    watches.push(watchDispatcherPresence((machine) => annexClient.canReachMachine(machine), (machine) => annexClient.lastConfirmedConnectivity(machine)));
    // And its memory pages for them, keyed by machine-qualified address.
    watches.push(watchPeerPages({ remotes: () => getDispatcherPresence().remotes, enabled: isDispatcherEnabled, onChanged: onDispatcherPresenceChanged }));
    const onConnected = (listener: (machine: string) => void) => annexClient.onMachineReachable(listener);
    // Read from the open control connection each time (#5526); without one, callers ask over HTTP as before.
    const peerAgreedFeature = (machine: string, feature: ControlFeature) => annexControl.peerAgreedFeature(machine, feature);
    const reconnect = createPeerReconnectScheduler(onConnected);
    peerNetworks.push(() => reconnect.stop());
    peerNetworks.push(startAgentCalls({
      reconnect,
      ...(GROUP_AGENT_CALL_ACTIVATED && { groupReceiver: nativeGroupCallReceiver }),
      wakeReceiver: nativeWakeGrantReceiver,
      remoteDispatcher: federationReceiver,
      federation: {
        local: localFederationController, learn: learnFederationController,
      },
      transport: {
        connected: (machine) => annexClient.canReachMachine(machine),
        post: (machine, urlPath, body) => annexClient.postToMachine(machine, urlPath, body),
        postDirectionReplica: (machine, urlPath, body) => annexClient.postToMachine(machine, urlPath, body, { maxResponseBytes: 1024 * 1024 }),
        readProjectCatalog: (machine, query, options) => annexClient.requestAgentProjectCatalog(machine, query, options),
        readActionsCatalog: (machine, query, options) => annexClient.requestAgentActionsCatalog(machine, query, options),
        readDispatcher: (machine, query, options) => annexClient.requestDispatcherRead(machine, query, options),
        supportsDurableDelivery: (machine) => annexClient.supportsDurableDelivery(machine),
        supportsGroupCalls: (machine) => annexClient.supportsGroupAgentCalls(machine),
        supportsWakeGrants: (machine) => annexClient.supportsAgentWakeGrants(machine),
        supportsHeldMessages: (machine) => annexClient.supportsHeldAgentMessages(machine),
        checkHeldMessage: (machine, query) => annexClient.requestHeldMessageCheck(machine, query),
        readDeliveryReceipt: (machine, query) => annexClient.requestDirectCallReceipt(machine, query),
        connectionGeneration: (machine) => annexClient.getSatellite(machine)?.connectionGeneration,
        lastHeardAt: (machine) => annexClient.getSatellite(machine)?.snapshotAt,
        machineName: (machine) => annexClient.machineAlias(machine),
        onConnected,
      },
      runTool: runAgentToolForRemoteCaller,
      configReader: { isDispatcher: isConfigDispatcher, read: readConfigForRemoteCaller },
      projectReader: readProjectsForRemoteCaller,
      actionsReader: readActionsForRemoteCaller,
      dispatcherReader: readForController,
      describeLocalAgent: describeAgentHere,
      nameOfLocalSender: (id) => isDispatcherAgentId(id) ? dispatcherDisplayName()
        : isDispatcherChatAgentId(id) ? dispatcherDisplayName() : undefined,
      authorizeQueuedCall: authorizeQueuedAnnexCall,
      heldRecipient: nativeHeldMessageRecipient,
      onDeliveryFailure: reportAnnexDeliveryFailure,
    }));
    watches.push(startFederatedRequests());
    const computerMembers = () => annexPeers.listPeers().map((p) => p.fingerprint.toLowerCase()).filter(isNetworkComputer);
    const replicaOptions: ReplicaNetworkOptions = {
      reconnect,
      transport: {
        connected: (machine) => annexClient.canReachMachine(machine),
        post: (machine, urlPath, body) => annexClient.postToMachine(machine, urlPath, body, { maxResponseBytes: 1024 * 1024 }),
        onConnected,
        peerAgreedFeature,
      },
      isMember: (machine) => networkEnabled() && isNetworkComputer(machine),
      members: () => networkEnabled() ? computerMembers() : [],
      pairing: (machine) => { const peer = annexPeers.getPeer(machine); return peer && JSON.stringify([peer.tlsCertificateFingerprint, peer.pairingId]); },
      onMembershipChanged: (listener) => onNetworkMembershipChanged(listener),
    };
    peerNetworks.push(startProjectLinksNetwork({ ...replicaOptions, removedComputers: () => removedDevices() }));
    // Pin and Mark inactive of linked copies, on the same members and transport.
    peerNetworks.push(startLinkedProjectStateNetwork(replicaOptions));
    peerNetworks.push(startFederationControllerNetwork({
      ...replicaOptions,
      // Pausing direction sync still allows a paired desktop to exchange Dispatcher presence.
      isMember: isNetworkComputer,
      members: computerMembers,
      pairing: (machine) => {
        const peer = annexPeers.getPeer(machine);
        return peer && JSON.stringify([peer.tlsCertificateFingerprint, peer.pairingId, savedPairingIncarnation(peer)]);
      },
      onLegacyPeer: syncLegacyFederationController,
    }));
    // Network group projects (#3363): copies of other computers' group projects, and writes to their hosts.
    peerNetworks.push(startGroupProjectNetwork({
      reconnect,
      transport: {
        connected: (machine) => annexClient.canReachMachine(machine),
        post: (machine, urlPath, body, options) => annexClient.postToMachine(machine, urlPath, body, options),
        onConnected,
        peerAgreedFeature,
        machineName: (machine) => annexClient.machineAlias(machine) || annexPeers.listPeers().find((p) => p.fingerprint.toLowerCase() === machine.toLowerCase())?.alias,
      },
      isMember: (machine) => isNetworkComputer(machine),
      members: () => annexPeers.listPeers().map((p) => p.fingerprint.toLowerCase()).filter((fp) => isNetworkComputer(fp)),
      onMembershipChanged: (listener) => onNetworkMembershipChanged(listener),
      notifyAgent: (agentId, text) => injectPtyMessage(agentId, text),
      purgeViews: (id) => purgeGroupProjectViews(id),
    }));
    // The host checks other computers' agents' writes against #3360's grants.
    groupProjectHost.setRemoteWriteGate(remoteGroupProjectGrantGate);
    // Creates other computers ask for wait for a person's approval here, on the Dispatcher's Needs you row (#3547).
    groupProjectRemoteCreate.setHostDeps({
      approvalPlace: () => {
        const dispatcher = getDispatcherState();
        if (!dispatcher.enabled || !dispatcher.agentId || !dispatcher.chatAgentId || !dispatcher.path) return null;
        return { agentId: dispatcher.agentId, agentName: dispatcher.config?.name ?? dispatcherDisplayName(), projectPath: dispatcher.path };
      },
      afterCreate: async (project) => {
        await beginAutoJoin(project.id);
        annexEventBus.emitGroupProjectChanged('created', project);
      },
    });
  }
  return rebuildPersistedBindings().then(async (): Promise<void> => {
    // Once, after a rebuild has read every source: Dispatcher links from before #3215 get the new defaults.
    await migrateDispatcherLinkTools().catch((err) => {
      // telemetry-exempt: logged; it runs again after the next rebuild until it's done
      logFailure('core:mcp', 'Could not give older Dispatcher links the new connection defaults', err);
    });
    // Bound members of project-scoped group projects become explicit, once, so scope only decides new joins (#3355).
    await groupProjectHost.recordScopedWireMembers().catch((err) => {
      // telemetry-exempt: logged; it runs again after the next rebuild until each group project is marked
      logFailure('core:group-project', 'Could not record current group project members before scope checks', err);
    });
    // And connections from before the 2026-11-09 defaults keep the tools they now start with (#3214).
    await migrateAutomaticConnectionTools(
      [helperWireBindingSource.id, dispatcherWireBindingSource.id, orchestratorConnectionSource.id],
      [canvasWireBindingSource.id],
    ).catch((err) => {
      // telemetry-exempt: logged; it runs again after the next rebuild until it's done
      logFailure('core:mcp', 'Could not save the starting tools of older helper and Dispatcher links', err);
    });
  }, (err): void => {
    logFailure('core:mcp', 'Persisted binding rebuild failed', err, {}, 'error');
  });
}

export function stopPeerNetworks(): void {
  for (const stop of peerNetworks.splice(0)) stop();
}

/** For testing only: reset the registration guard so handlers can be re-registered. */
export function _resetHandlersForTesting(): void {
  handlersRegistered = false;
  persistedSourcesRegistered = false;
  stopPeerNetworks();
  for (const stop of watches.splice(0)) stop();
  bridgeState = 'idle';
  setMcpToolsLoader(null);
  resetMcpToolsLoadedForTesting();
}
