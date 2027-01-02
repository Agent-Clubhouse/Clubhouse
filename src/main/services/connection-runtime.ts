/**
 * Connection and network runtime composition root (#4440).
 *
 * Owns the one-time startup of persisted binding sources, local/cross-machine
 * watchers, the shared Annex transport adapter, peer networks, and group-project
 * host hooks — plus atomic reverse-order rollback on synchronous startup failure
 * and idempotent reverse-order shutdown.
 */

import { IPC } from '../../shared/ipc-channels';
import type { ControlFeature } from '../../shared/annex-control-protocol';
import { errorText } from '../../shared/error-text';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { appLog } from './log-service';
import { logFailure } from './log-failure';
import {
  registerPersistedBindingSource,
  rebuildPersistedBindings,
} from './persisted-bindings';
import { canvasWireBindingSource } from './canvas-wire-source';
import { setManagedGroupProjects } from './managed-group-projects';
import { watchGroupProjectDelivery } from './group-project-delivery';
import { watchGroupProjectRoles } from './group-project-roles';
import {
  beginAutoJoin,
  managedGroupProjectIds,
  membershipBindingSource,
  watchGroupProjectMembership,
} from './group-project-membership';
import { groupProjectHost } from './group-project-host';
import { helperWireBindingSource, watchHelperWires } from './helper-wire-source';
import { orchestratorConnectionSource, watchOrchestratorConnections } from './orchestrator-connections';
import { dispatcherWireBindingSource, watchDispatcherWires } from './dispatcher-wire-source';
import { watchAgentCards } from './dispatcher/dispatcher-agent-cards-watch';
import { dispatcherConnectionSource, watchDispatcherConnections } from './dispatcher-connections';
import { migrateDispatcherLinkTools } from './dispatcher-controls';
import { migrateAutomaticConnectionTools, startConnectionGrants } from './connection-grants';
import { watchMcpCallers } from './orchestration-policy';
import { startCardConnections } from './connection-card';
import {
  federationBindingSource,
  learnFederationController,
  localFederationController,
  watchFederation,
} from './dispatcher-federation';
import {
  getDispatcherPresence,
  onDispatcherPresenceChanged,
  watchDispatcherPresence,
} from './dispatcher-presence';
import { watchPeerPages } from './dispatcher/dispatcher-peer-pages';
import { createPeerReconnectScheduler } from './peer-reconnect-scheduler';
import {
  isNetworkComputer,
  startAgentCalls,
  syncLegacyFederationController,
  type AgentCallTransport,
} from './annex-agent-calls';
import { GROUP_AGENT_CALL_ACTIVATED, nativeGroupCallReceiver } from './annex-group-agent-calls';
import { nativeWakeGrantReceiver } from './annex-agent-wake-grants';
import { federationReceiver, readForController } from './dispatcher-federation-receiver';
import { startFederatedRequests } from './dispatcher-federation-runtime';
import { readActionsForRemoteCaller } from './annex-actions-read';
import {
  authorizeQueuedAnnexCall,
  isConfigDispatcher,
  readConfigForRemoteCaller,
  readProjectsForRemoteCaller,
  reportAnnexDeliveryFailure,
} from './annex-agent-call-host';
import { nativeHeldMessageRecipient } from './annex-held-recipient';
import { runAgentToolForRemoteCaller } from './clubhouse-mcp/tool-registry';
import * as callerGate from './clubhouse-mcp/mcp-call-gate';
import { agentRegistry } from './agent-registry';
import * as projectStore from './project-store';
import * as agentConfig from './agent-config';
import * as dispatcherService from './dispatcher/dispatcher-service';
import * as annexSettings from './annex-settings';
import * as annexPeers from './annex-peers';
import * as annexClient from './annex-client';
import * as annexControl from './annex-control';
import { savedPairingIncarnation } from './annex-pairing-incarnation';
import { onMembershipChanged as onNetworkMembershipChanged, removedDevices } from './annex-network-membership';
import type { ReplicaNetworkOptions } from './replica-network';
import { startProjectLinksNetwork } from './project-links-network';
import { startLinkedProjectStateNetwork } from './linked-project-state-network';
import { startFederationControllerNetwork } from './dispatcher-federation-network';
import { startGroupProjectNetwork, type GroupProjectNetworkTransport } from './group-project-network';
import { injectPtyMessage } from './group-project-lifecycle';
import { purgeGroupProjectViews } from './group-project-delete-service';
import { remoteGroupProjectGrantGate } from './group-project-remote-grants';
import { groupProjectRemoteCreate } from './group-project-remote-create';
import * as annexEventBus from './annex-event-bus';

const REPLICA_MAX_RESPONSE_BYTES = 1024 * 1024;

export interface ConnectionRuntime {
  rebuild(): Promise<void>;
  stop(): void;
  /** Stop only peer-network handles (used by app shutdown before Stage 5 full runtime wiring). */
  stopPeerNetworks(): void;
}

export interface HandoffModule {
  startHandoffs(): void;
  stopHandoffs?(): Promise<void>;
}

export interface SharedAnnexTransport extends AgentCallTransport {
  connected(machine: string): boolean;
  post(
    machine: string,
    urlPath: string,
    body: Record<string, unknown>,
    options?: { maxResponseBytes?: number },
  ): Promise<{ status: number; body: unknown }>;
  postDirectionReplica(
    machine: string,
    urlPath: string,
    body: Record<string, unknown>,
  ): Promise<{ status: number; body: unknown }>;
  onConnected(listener: (machine: string) => void): () => void;
  peerAgreedFeature(machine: string, feature: ControlFeature): boolean;
  machineName(machine: string): string | undefined;
  /** Group-project host labels fall back to saved peer records when the machine is offline. */
  groupProjectMachineName(machine: string): string | undefined;
}

export interface AnnexTransportDeps {
  annexClient: Pick<
    typeof annexClient,
    | 'canReachMachine'
    | 'postToMachine'
    | 'requestAgentProjectCatalog'
    | 'requestAgentActionsCatalog'
    | 'requestDispatcherRead'
    | 'supportsDurableDelivery'
    | 'supportsGroupAgentCalls'
    | 'supportsAgentWakeGrants'
    | 'supportsHeldAgentMessages'
    | 'requestHeldMessageCheck'
    | 'requestDirectCallReceipt'
    | 'getSatellite'
    | 'machineAlias'
    | 'onMachineReachable'
    | 'lastConfirmedConnectivity'
  >;
  annexControl: Pick<typeof annexControl, 'peerAgreedFeature'>;
  annexPeers: Pick<typeof annexPeers, 'listPeers' | 'getPeer'>;
}

export interface ConnectionRuntimeDeps extends AnnexTransportDeps {
  appLog: typeof appLog;
  logFailure: typeof logFailure;
  broadcastToAllWindows: typeof broadcastToAllWindows;
  setManagedGroupProjects: typeof setManagedGroupProjects;
  managedGroupProjectIds: typeof managedGroupProjectIds;
  registerPersistedBindingSource: typeof registerPersistedBindingSource;
  rebuildPersistedBindings: typeof rebuildPersistedBindings;
  canvasWireBindingSource: typeof canvasWireBindingSource;
  helperWireBindingSource: typeof helperWireBindingSource;
  watchHelperWires: typeof watchHelperWires;
  orchestratorConnectionSource: typeof orchestratorConnectionSource;
  watchOrchestratorConnections: typeof watchOrchestratorConnections;
  dispatcherWireBindingSource: typeof dispatcherWireBindingSource;
  watchDispatcherWires: typeof watchDispatcherWires;
  watchAgentCards: typeof watchAgentCards;
  dispatcherConnectionSource: typeof dispatcherConnectionSource;
  watchDispatcherConnections: typeof watchDispatcherConnections;
  membershipBindingSource: typeof membershipBindingSource;
  watchGroupProjectMembership: typeof watchGroupProjectMembership;
  watchGroupProjectDelivery: typeof watchGroupProjectDelivery;
  watchGroupProjectRoles: typeof watchGroupProjectRoles;
  startConnectionGrants: typeof startConnectionGrants;
  watchMcpCallers: typeof watchMcpCallers;
  startCardConnections: typeof startCardConnections;
  federationBindingSource: typeof federationBindingSource;
  watchFederation: typeof watchFederation;
  loadHandoffs: () => Promise<HandoffModule>;
  watchDispatcherPresence: typeof watchDispatcherPresence;
  watchPeerPages: typeof watchPeerPages;
  getDispatcherPresence: typeof getDispatcherPresence;
  onDispatcherPresenceChanged: typeof onDispatcherPresenceChanged;
  createPeerReconnectScheduler: typeof createPeerReconnectScheduler;
  startAgentCalls: typeof startAgentCalls;
  groupAgentCallActivated: boolean;
  nativeGroupCallReceiver: typeof nativeGroupCallReceiver;
  nativeWakeGrantReceiver: typeof nativeWakeGrantReceiver;
  federationReceiver: typeof federationReceiver;
  localFederationController: typeof localFederationController;
  learnFederationController: typeof learnFederationController;
  runAgentToolForRemoteCaller: typeof runAgentToolForRemoteCaller;
  isConfigDispatcher: typeof isConfigDispatcher;
  readConfigForRemoteCaller: typeof readConfigForRemoteCaller;
  readProjectsForRemoteCaller: typeof readProjectsForRemoteCaller;
  readActionsForRemoteCaller: typeof readActionsForRemoteCaller;
  readForController: typeof readForController;
  authorizeQueuedAnnexCall: typeof authorizeQueuedAnnexCall;
  nativeHeldMessageRecipient: typeof nativeHeldMessageRecipient;
  reportAnnexDeliveryFailure: typeof reportAnnexDeliveryFailure;
  startFederatedRequests: typeof startFederatedRequests;
  annexSettings: Pick<typeof annexSettings, 'networkEnabled'>;
  isNetworkComputer: typeof isNetworkComputer;
  savedPairingIncarnation: typeof savedPairingIncarnation;
  onNetworkMembershipChanged: typeof onNetworkMembershipChanged;
  removedDevices: typeof removedDevices;
  startProjectLinksNetwork: typeof startProjectLinksNetwork;
  startLinkedProjectStateNetwork: typeof startLinkedProjectStateNetwork;
  startFederationControllerNetwork: typeof startFederationControllerNetwork;
  syncLegacyFederationController: typeof syncLegacyFederationController;
  startGroupProjectNetwork: typeof startGroupProjectNetwork;
  injectPtyMessage: typeof injectPtyMessage;
  purgeGroupProjectViews: typeof purgeGroupProjectViews;
  groupProjectHost: Pick<typeof groupProjectHost, 'setRemoteWriteGate' | 'recordScopedWireMembers'>;
  remoteGroupProjectGrantGate: typeof remoteGroupProjectGrantGate;
  groupProjectRemoteCreate: Pick<typeof groupProjectRemoteCreate, 'setHostDeps'>;
  beginAutoJoin: typeof beginAutoJoin;
  annexEventBus: Pick<typeof annexEventBus, 'emitGroupProjectChanged'>;
  dispatcherService: Pick<
    typeof dispatcherService,
    'dispatcherDisplayName' | 'getDispatcherChatConfig' | 'getDispatcherState' | 'isDispatcherAgentId' | 'isDispatcherChatAgentId' | 'isDispatcherEnabled'
  >;
  callerGate: Pick<typeof callerGate, 'mcpCallerKind'>;
  agentRegistry: Pick<typeof agentRegistry, 'get'>;
  projectStore: Pick<typeof projectStore, 'peekProjects'>;
  agentConfig: Pick<typeof agentConfig, 'peekDurableConfigs'>;
  migrateDispatcherLinkTools: typeof migrateDispatcherLinkTools;
  migrateAutomaticConnectionTools: typeof migrateAutomaticConnectionTools;
}

interface HandleEntry {
  name: string;
  stop: () => void;
  stopped: boolean;
  peerNetwork: boolean;
}

function createDefaultDeps(): ConnectionRuntimeDeps {
  return {
    appLog,
    logFailure,
    broadcastToAllWindows,
    setManagedGroupProjects,
    managedGroupProjectIds,
    registerPersistedBindingSource,
    rebuildPersistedBindings,
    canvasWireBindingSource,
    helperWireBindingSource,
    watchHelperWires,
    orchestratorConnectionSource,
    watchOrchestratorConnections,
    dispatcherWireBindingSource,
    watchDispatcherWires,
    watchAgentCards,
    dispatcherConnectionSource,
    watchDispatcherConnections,
    membershipBindingSource,
    watchGroupProjectMembership,
    watchGroupProjectDelivery,
    watchGroupProjectRoles,
    startConnectionGrants,
    watchMcpCallers,
    startCardConnections,
    federationBindingSource,
    watchFederation,
    loadHandoffs: () => import(/* webpackChunkName: "handoff" */ './handoff-host'),
    watchDispatcherPresence,
    watchPeerPages,
    getDispatcherPresence,
    onDispatcherPresenceChanged,
    createPeerReconnectScheduler,
    startAgentCalls,
    groupAgentCallActivated: GROUP_AGENT_CALL_ACTIVATED,
    nativeGroupCallReceiver,
    nativeWakeGrantReceiver,
    federationReceiver,
    localFederationController,
    learnFederationController,
    runAgentToolForRemoteCaller,
    isConfigDispatcher,
    readConfigForRemoteCaller,
    readProjectsForRemoteCaller,
    readActionsForRemoteCaller,
    readForController,
    authorizeQueuedAnnexCall,
    nativeHeldMessageRecipient,
    reportAnnexDeliveryFailure,
    startFederatedRequests,
    annexSettings,
    isNetworkComputer,
    savedPairingIncarnation,
    onNetworkMembershipChanged,
    removedDevices,
    startProjectLinksNetwork,
    startLinkedProjectStateNetwork,
    startFederationControllerNetwork,
    syncLegacyFederationController,
    startGroupProjectNetwork,
    injectPtyMessage,
    purgeGroupProjectViews,
    groupProjectHost,
    remoteGroupProjectGrantGate,
    groupProjectRemoteCreate,
    beginAutoJoin,
    annexEventBus,
    dispatcherService,
    callerGate,
    agentRegistry,
    projectStore,
    agentConfig,
    annexClient,
    annexControl,
    annexPeers,
    migrateDispatcherLinkTools,
    migrateAutomaticConnectionTools,
  };
}

/**
 * Construct the single shared Annex transport adapter used by agent calls,
 * replica networks, group-project network, and presence/federation watchers.
 */
export function createAnnexTransport(deps: AnnexTransportDeps): SharedAnnexTransport {
  const connected = (machine: string): boolean => deps.annexClient.canReachMachine(machine);
  const onConnected = (listener: (machine: string) => void): (() => void) =>
    deps.annexClient.onMachineReachable(listener);
  // Read from the open control connection each time (#5526); without one, callers ask over HTTP as before.
  const peerAgreedFeature = (machine: string, feature: ControlFeature): boolean =>
    deps.annexControl.peerAgreedFeature(machine, feature);
  const post: SharedAnnexTransport['post'] = (machine, urlPath, body, options) =>
    options === undefined
      ? deps.annexClient.postToMachine(machine, urlPath, body)
      : deps.annexClient.postToMachine(machine, urlPath, body, options);
  const postDirectionReplica: SharedAnnexTransport['postDirectionReplica'] = (machine, urlPath, body) =>
    deps.annexClient.postToMachine(machine, urlPath, body, { maxResponseBytes: REPLICA_MAX_RESPONSE_BYTES });
  const machineName = (machine: string): string | undefined => deps.annexClient.machineAlias(machine);

  return {
    connected,
    post,
    postDirectionReplica,
    readProjectCatalog: (machine, query, options) =>
      deps.annexClient.requestAgentProjectCatalog(machine, query, options),
    readActionsCatalog: (machine, query, options) =>
      deps.annexClient.requestAgentActionsCatalog(machine, query, options),
    readDispatcher: (machine, query, options) =>
      deps.annexClient.requestDispatcherRead(machine, query, options),
    supportsDurableDelivery: (machine) => deps.annexClient.supportsDurableDelivery(machine),
    supportsGroupCalls: (machine) => deps.annexClient.supportsGroupAgentCalls(machine),
    supportsWakeGrants: (machine) => deps.annexClient.supportsAgentWakeGrants(machine),
    supportsHeldMessages: (machine) => deps.annexClient.supportsHeldAgentMessages(machine),
    checkHeldMessage: (machine, query) => deps.annexClient.requestHeldMessageCheck(machine, query),
    readDeliveryReceipt: (machine, query) => deps.annexClient.requestDirectCallReceipt(machine, query),
    connectionGeneration: (machine) => deps.annexClient.getSatellite(machine)?.connectionGeneration,
    lastHeardAt: (machine) => deps.annexClient.getSatellite(machine)?.snapshotAt,
    machineName,
    groupProjectMachineName: (machine) =>
      machineName(machine)
      || deps.annexPeers.listPeers().find((p) => p.fingerprint.toLowerCase() === machine.toLowerCase())?.alias,
    onConnected,
    peerAgreedFeature,
  };
}

/** An agent's name and project here, for another machine's view of a call or connection (#3064). */
async function describeAgentHere(
  deps: Pick<ConnectionRuntimeDeps, 'dispatcherService' | 'callerGate' | 'agentRegistry' | 'projectStore' | 'agentConfig'>,
  agentId: string,
): Promise<{ name: string; projectName?: string } | undefined> {
  const dispatcher = deps.dispatcherService.getDispatcherState().config;
  if (dispatcher?.id === agentId) return { name: dispatcher.name };
  const chat = deps.dispatcherService.getDispatcherChatConfig();
  if (chat?.id === agentId) return { name: chat.name };
  if (deps.callerGate.mcpCallerKind(agentId) === 'quick' && deps.agentRegistry.get(agentId)) return { name: agentId };
  for (const project of await deps.projectStore.peekProjects()) {
    const agent = (await deps.agentConfig.peekDurableConfigs(project.path)).find((a) => a.id === agentId);
    if (agent) return { name: agent.name, projectName: project.displayName || project.name };
  }
  return undefined;
}

function runStopsReverse(
  entries: HandleEntry[],
  log: typeof appLog,
  phase: 'stop' | 'rollback' | 'stopPeerNetworks',
  predicate: (entry: HandleEntry) => boolean = () => true,
): void {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.stopped || !predicate(entry)) continue;
    entry.stopped = true;
    try {
      entry.stop();
    } catch (err) {
      // telemetry-exempt: best-effort cleanup during runtime stop/rollback; logged so remaining handles still run
      log('core:mcp', 'warn', `Connection runtime ${phase} handle failed`, {
        meta: { handle: entry.name, error: errorText(err) },
      });
    }
  }
}

let activeRuntime: ConnectionRuntime | null = null;

/**
 * Start the connection/network runtime once.
 *
 * Idempotent while running: a second call returns the active runtime without
 * re-registering sources or watchers. Startup is atomic: if any synchronous
 * step throws, every already-recorded stop/unregister handle runs in reverse
 * order, the runtime remains unstarted, and a subsequent call retries cleanly.
 */
export function startConnectionRuntime(overrides?: Partial<ConnectionRuntimeDeps>): ConnectionRuntime {
  if (activeRuntime) return activeRuntime;

  const deps: ConnectionRuntimeDeps = overrides
    ? { ...createDefaultDeps(), ...overrides }
    : createDefaultDeps();

  const entries: HandleEntry[] = [];
  let stopped = false;

  const record = (name: string, handle: (() => void) | void, peerNetwork = false): void => {
    if (typeof handle === 'function') {
      entries.push({ name, stop: handle, stopped: false, peerNetwork });
    }
  };

  const rebuild = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    return deps.rebuildPersistedBindings().then(async (): Promise<void> => {
      // Once, after a rebuild has read every source: Dispatcher links from before #3215 get the new defaults.
      await deps.migrateDispatcherLinkTools().catch((err) => {
        // telemetry-exempt: logged; it runs again after the next rebuild until it's done
        deps.logFailure('core:mcp', 'Could not give older Dispatcher links the new connection defaults', err);
      });
      // Bound members of project-scoped group projects become explicit, once, so scope only decides new joins (#3355).
      await deps.groupProjectHost.recordScopedWireMembers().catch((err) => {
        // telemetry-exempt: logged; it runs again after the next rebuild until each group project is marked
        deps.logFailure('core:group-project', 'Could not record current group project members before scope checks', err);
      });
      // And connections from before the 2026-11-09 defaults keep the tools they now start with (#3214).
      await deps.migrateAutomaticConnectionTools(
        [deps.helperWireBindingSource.id, deps.dispatcherWireBindingSource.id, deps.orchestratorConnectionSource.id],
        [deps.canvasWireBindingSource.id],
      ).catch((err) => {
        // telemetry-exempt: logged; it runs again after the next rebuild until it's done
        deps.logFailure('core:mcp', 'Could not save the starting tools of older helper and Dispatcher links', err);
      });
    }, (err): void => {
      deps.logFailure('core:mcp', 'Persisted binding rebuild failed', err, {}, 'error');
    });
  };

  try {
    const transport = createAnnexTransport(deps);

    // A group project whose members come from its record (#3357) isn't held by canvas wires.
    deps.setManagedGroupProjects(deps.managedGroupProjectIds);
    record('managedGroupProjects', () => deps.setManagedGroupProjects(null));

    record('canvasWireBindingSource', deps.registerPersistedBindingSource(deps.canvasWireBindingSource));
    record('helperWireBindingSource', deps.registerPersistedBindingSource(deps.helperWireBindingSource));
    record('watchHelperWires', deps.watchHelperWires(() => rebuild()));
    record('orchestratorConnectionSource', deps.registerPersistedBindingSource(deps.orchestratorConnectionSource));
    record('watchOrchestratorConnections', deps.watchOrchestratorConnections(() => rebuild()));
    record('dispatcherWireBindingSource', deps.registerPersistedBindingSource(deps.dispatcherWireBindingSource));
    record('watchDispatcherWires', deps.watchDispatcherWires(() => rebuild()));
    // Cards are asked for on connect and on a setup change (#3041), once the agent has its wire.
    record('watchAgentCards', deps.watchAgentCards());
    // After the canvas source, so a pair the user also drew stays the user's.
    record('dispatcherConnectionSource', deps.registerPersistedBindingSource(deps.dispatcherConnectionSource));
    record('watchDispatcherConnections', deps.watchDispatcherConnections(() => rebuild()));
    // Group project members (#3357): the membership record, not canvas wires.
    record('membershipBindingSource', deps.registerPersistedBindingSource(deps.membershipBindingSource));
    record('watchGroupProjectMembership', deps.watchGroupProjectMembership());
    // Members hear about posts as notices (#3362).
    record('watchGroupProjectDelivery', deps.watchGroupProjectDelivery());
    // Lead and admin as grants; today's admins get them once (#3360).
    record('watchGroupProjectRoles', deps.watchGroupProjectRoles());
    // Connection permissions (D129): the store sets each direction's tools, and the user's links are a source.
    record('startConnectionGrants', deps.startConnectionGrants({
      notify: (from, to, disabledTools) =>
        deps.broadcastToAllWindows(IPC.MCP_BINDING.CONNECTION_GRANTS_CHANGED, from, to, disabledTools),
    }));
    record('watchMcpCallers', deps.watchMcpCallers());
    record('startCardConnections', deps.startCardConnections());
    // Agents across machines (#3064): calls to and from other machines' agents, and the connections between them.
    record('federationBindingSource', deps.registerPersistedBindingSource(deps.federationBindingSource));
    record('watchFederation', deps.watchFederation(() => {
      void rebuild();
    }, transport.connected));

    let handoffsCancelled = false;
    let stopHandoffsFn: (() => Promise<void>) | null = null;
    const handoffLoad = deps.loadHandoffs();
    record('handoffs', () => {
      handoffsCancelled = true;
      if (stopHandoffsFn) {
        const stopHandoffs = stopHandoffsFn;
        stopHandoffsFn = null;
        void stopHandoffs().catch((err) => {
          // telemetry-exempt: best-effort cleanup during runtime stop/rollback; logged
          deps.appLog('core:mcp', 'warn', 'Connection runtime stop handle failed', {
            meta: { handle: 'handoffs', error: errorText(err) },
          });
        });
      }
    });
    void handoffLoad
      .then(({ startHandoffs, stopHandoffs }) => {
        if (handoffsCancelled) return;
        startHandoffs();
        if (typeof stopHandoffs === 'function') stopHandoffsFn = stopHandoffs;
      })
      .catch((err) => {
        deps.logFailure('core:handoff', 'Failed to start handoffs', err, {}, 'error');
      });

    // Other computers' Dispatchers (#3349): one read-only snapshot, recomputed when its sources change.
    record('watchDispatcherPresence', deps.watchDispatcherPresence(
      transport.connected,
      (machine) => deps.annexClient.lastConfirmedConnectivity(machine),
    ));
    // And its memory pages for them, keyed by machine-qualified address.
    record('watchPeerPages', deps.watchPeerPages({
      remotes: () => deps.getDispatcherPresence().remotes,
      enabled: () => deps.dispatcherService.isDispatcherEnabled(),
      onChanged: deps.onDispatcherPresenceChanged,
    }));

    const reconnect = deps.createPeerReconnectScheduler(transport.onConnected);
    record('peerReconnectScheduler', () => reconnect.stop(), true);

    record('startAgentCalls', deps.startAgentCalls({
      reconnect,
      ...(deps.groupAgentCallActivated && { groupReceiver: deps.nativeGroupCallReceiver }),
      wakeReceiver: deps.nativeWakeGrantReceiver,
      remoteDispatcher: deps.federationReceiver,
      federation: {
        local: deps.localFederationController,
        learn: deps.learnFederationController,
      },
      transport,
      runTool: deps.runAgentToolForRemoteCaller,
      configReader: { isDispatcher: deps.isConfigDispatcher, read: deps.readConfigForRemoteCaller },
      projectReader: deps.readProjectsForRemoteCaller,
      actionsReader: deps.readActionsForRemoteCaller,
      dispatcherReader: deps.readForController,
      describeLocalAgent: (agentId) => describeAgentHere(deps, agentId),
      nameOfLocalSender: (id) => deps.dispatcherService.isDispatcherAgentId(id) ? deps.dispatcherService.dispatcherDisplayName()
        : deps.dispatcherService.isDispatcherChatAgentId(id) ? deps.dispatcherService.dispatcherDisplayName() : undefined,
      authorizeQueuedCall: deps.authorizeQueuedAnnexCall,
      heldRecipient: deps.nativeHeldMessageRecipient,
      onDeliveryFailure: deps.reportAnnexDeliveryFailure,
    }), true);

    record('startFederatedRequests', deps.startFederatedRequests());

    const computerMembers = () => deps.annexPeers.listPeers().map((p) => p.fingerprint.toLowerCase()).filter(deps.isNetworkComputer);
    const replicaTransport: ReplicaNetworkOptions['transport'] = {
      connected: transport.connected,
      post: transport.postDirectionReplica,
      onConnected: transport.onConnected,
      peerAgreedFeature: transport.peerAgreedFeature,
    };
    const replicaOptions: ReplicaNetworkOptions = {
      reconnect,
      transport: replicaTransport,
      isMember: (machine) => deps.annexSettings.networkEnabled() && deps.isNetworkComputer(machine),
      members: () => deps.annexSettings.networkEnabled() ? computerMembers() : [],
      pairing: (machine) => {
        const peer = deps.annexPeers.getPeer(machine);
        return peer && JSON.stringify([peer.tlsCertificateFingerprint, peer.pairingId]);
      },
      onMembershipChanged: (listener) => deps.onNetworkMembershipChanged(listener),
    };

    record('startProjectLinksNetwork', deps.startProjectLinksNetwork({
      ...replicaOptions,
      removedComputers: () => deps.removedDevices(),
    }), true);
    // Pin and Mark inactive of linked copies, on the same members and transport.
    record('startLinkedProjectStateNetwork', deps.startLinkedProjectStateNetwork(replicaOptions), true);
    record('startFederationControllerNetwork', deps.startFederationControllerNetwork({
      ...replicaOptions,
      // Pausing direction sync still allows a paired desktop to exchange Dispatcher presence.
      isMember: deps.isNetworkComputer,
      members: computerMembers,
      pairing: (machine) => {
        const peer = deps.annexPeers.getPeer(machine);
        return peer && JSON.stringify([peer.tlsCertificateFingerprint, peer.pairingId, deps.savedPairingIncarnation(peer)]);
      },
      onLegacyPeer: deps.syncLegacyFederationController,
    }), true);

    // Network group projects (#3363): copies of other computers' group projects, and writes to their hosts.
    const groupProjectTransport: GroupProjectNetworkTransport = {
      connected: transport.connected,
      post: transport.post,
      onConnected: transport.onConnected,
      peerAgreedFeature: transport.peerAgreedFeature,
      machineName: transport.groupProjectMachineName,
    };
    record('startGroupProjectNetwork', deps.startGroupProjectNetwork({
      reconnect,
      transport: groupProjectTransport,
      isMember: deps.isNetworkComputer,
      members: computerMembers,
      onMembershipChanged: (listener) => deps.onNetworkMembershipChanged(listener),
      notifyAgent: (agentId, text) => deps.injectPtyMessage(agentId, text),
      purgeViews: (id) => deps.purgeGroupProjectViews(id),
    }), true);

    // The host checks other computers' agents' writes against #3360's grants.
    deps.groupProjectHost.setRemoteWriteGate(deps.remoteGroupProjectGrantGate);
    record('groupProjectRemoteWriteGate', () => deps.groupProjectHost.setRemoteWriteGate(null));

    // Creates other computers ask for wait for a person's approval here, on the Dispatcher's Needs you row (#3547).
    deps.groupProjectRemoteCreate.setHostDeps({
      approvalPlace: () => {
        const dispatcher = deps.dispatcherService.getDispatcherState();
        if (!dispatcher.enabled || !dispatcher.agentId || !dispatcher.chatAgentId || !dispatcher.path) return null;
        return {
          agentId: dispatcher.agentId,
          agentName: dispatcher.config?.name ?? deps.dispatcherService.dispatcherDisplayName(),
          projectPath: dispatcher.path,
        };
      },
      afterCreate: async (project) => {
        await deps.beginAutoJoin(project.id);
        deps.annexEventBus.emitGroupProjectChanged('created', project);
      },
    });
    record('groupProjectRemoteCreateHostDeps', () => deps.groupProjectRemoteCreate.setHostDeps(null));
  } catch (err) {
    stopped = true;
    runStopsReverse(entries, deps.appLog, 'rollback');
    entries.length = 0;
    throw err;
  }

  const runtime: ConnectionRuntime = {
    rebuild,
    stopPeerNetworks(): void {
      if (stopped) return;
      runStopsReverse(entries, deps.appLog, 'stopPeerNetworks', (entry) => entry.peerNetwork);
    },
    stop(): void {
      if (stopped) return;
      stopped = true;
      if (activeRuntime === runtime) activeRuntime = null;
      runStopsReverse(entries, deps.appLog, 'stop');
      entries.length = 0;
    },
  };

  activeRuntime = runtime;
  return runtime;
}
