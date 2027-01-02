import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createAnnexTransport,
  startConnectionRuntime,
  type ConnectionRuntime,
  type ConnectionRuntimeDeps,
  type HandoffModule,
} from './connection-runtime';

/** Exact pinned startup sequence of all 32 steps in connection-runtime.ts. */
const EXPECTED_START_ORDER = [
  'setManagedGroupProjects',
  'register:canvas-wires',
  'register:helper-wires',
  'watchHelperWires',
  'register:orchestrator-connections',
  'watchOrchestratorConnections',
  'register:dispatcher-wires',
  'watchDispatcherWires',
  'watchAgentCards',
  'register:dispatcher-connections',
  'watchDispatcherConnections',
  'register:group-project-membership',
  'watchGroupProjectMembership',
  'watchGroupProjectDelivery',
  'watchGroupProjectRoles',
  'startConnectionGrants',
  'watchMcpCallers',
  'startCardConnections',
  'register:dispatcher-federation',
  'watchFederation',
  'loadHandoffs',
  'watchDispatcherPresence',
  'watchPeerPages',
  'createPeerReconnectScheduler',
  'startAgentCalls',
  'startFederatedRequests',
  'startProjectLinksNetwork',
  'startLinkedProjectStateNetwork',
  'startFederationControllerNetwork',
  'startGroupProjectNetwork',
  'groupProjectHost.setRemoteWriteGate',
  'groupProjectRemoteCreate.setHostDeps',
] as const;

const EXPECTED_STOP_ORDER = [
  'groupProjectRemoteCreate.setHostDeps(null)',
  'groupProjectHost.setRemoteWriteGate(null)',
  'stop:startGroupProjectNetwork',
  'stop:startFederationControllerNetwork',
  'stop:startLinkedProjectStateNetwork',
  'stop:startProjectLinksNetwork',
  'stop:startFederatedRequests',
  'stop:startAgentCalls',
  'stop:peerReconnectScheduler',
  'stop:watchPeerPages',
  'stop:watchDispatcherPresence',
  // Handoffs stop is recorded right after loadHandoffs; if loaded, stopHandoffs runs here.
  'stop:watchFederation',
  'unregister:dispatcher-federation',
  'stop:startCardConnections',
  'stop:watchMcpCallers',
  'stop:startConnectionGrants',
  'stop:watchGroupProjectRoles',
  'stop:watchGroupProjectDelivery',
  'stop:watchGroupProjectMembership',
  'unregister:group-project-membership',
  'stop:watchDispatcherConnections',
  'unregister:dispatcher-connections',
  'stop:watchAgentCards',
  'stop:watchDispatcherWires',
  'unregister:dispatcher-wires',
  'stop:watchOrchestratorConnections',
  'unregister:orchestrator-connections',
  'stop:watchHelperWires',
  'unregister:helper-wires',
  'unregister:canvas-wires',
  'setManagedGroupProjects(null)',
] as const;

interface Harness {
  deps: ConnectionRuntimeDeps;
  starts: string[];
  stops: string[];
  resolveHandoffs: (mod: HandoffModule) => void;
  rejectHandoffs: (err: unknown) => void;
  stopByName: Map<string, ReturnType<typeof vi.fn>>;
}

function createHarness(options?: {
  throwAtStep?: string;
  throwOnStop?: Set<string>;
  handoffModule?: HandoffModule;
}): Harness {
  const starts: string[] = [];
  const stops: string[] = [];
  const stopByName = new Map<string, ReturnType<typeof vi.fn>>();

  let resolveHandoffsFn: ((mod: HandoffModule) => void) | null = null;
  let rejectHandoffsFn: ((err: unknown) => void) | null = null;

  const maybeThrow = (step: string): void => {
    if (options?.throwAtStep === step) {
      throw new Error(`boom at ${step}`);
    }
  };

  const makeStop = (name: string): (() => void) => {
    const fn = vi.fn(() => {
      stops.push(name);
      if (options?.throwOnStop?.has(name)) {
        throw new Error(`stop boom at ${name}`);
      }
    });
    stopByName.set(name, fn);
    return fn;
  };

  const makeSource = (id: string) => ({ id, collect: vi.fn(async () => []) });

  const canvasWireBindingSource = makeSource('canvas-wires');
  const helperWireBindingSource = makeSource('helper-wires');
  const orchestratorConnectionSource = makeSource('orchestrator-connections');
  const dispatcherWireBindingSource = makeSource('dispatcher-wires');
  const dispatcherConnectionSource = makeSource('dispatcher-connections');
  const membershipBindingSource = makeSource('group-project-membership');
  const federationBindingSource = makeSource('dispatcher-federation');

  const deps: ConnectionRuntimeDeps = {
    appLog: vi.fn(),
    logFailure: vi.fn(),
    broadcastToAllWindows: vi.fn(),
    setManagedGroupProjects: vi.fn((list) => {
      if (list !== null) {
        starts.push('setManagedGroupProjects');
        maybeThrow('setManagedGroupProjects');
      } else {
        stops.push('setManagedGroupProjects(null)');
        if (options?.throwOnStop?.has('setManagedGroupProjects(null)')) {
          throw new Error('stop boom at setManagedGroupProjects(null)');
        }
      }
    }),
    managedGroupProjectIds: vi.fn(async () => new Set<string>()),
    registerPersistedBindingSource: vi.fn((source) => {
      const step = `register:${source.id}`;
      starts.push(step);
      maybeThrow(step);
      return makeStop(`unregister:${source.id}`);
    }),
    rebuildPersistedBindings: vi.fn(async () => ({ sources: [] })),
    canvasWireBindingSource,
    helperWireBindingSource,
    watchHelperWires: vi.fn(() => {
      starts.push('watchHelperWires');
      maybeThrow('watchHelperWires');
      return makeStop('stop:watchHelperWires');
    }),
    orchestratorConnectionSource,
    watchOrchestratorConnections: vi.fn(() => {
      starts.push('watchOrchestratorConnections');
      maybeThrow('watchOrchestratorConnections');
      return makeStop('stop:watchOrchestratorConnections');
    }),
    dispatcherWireBindingSource,
    watchDispatcherWires: vi.fn(() => {
      starts.push('watchDispatcherWires');
      maybeThrow('watchDispatcherWires');
      return makeStop('stop:watchDispatcherWires');
    }),
    watchAgentCards: vi.fn(() => {
      starts.push('watchAgentCards');
      maybeThrow('watchAgentCards');
      return makeStop('stop:watchAgentCards');
    }),
    dispatcherConnectionSource,
    watchDispatcherConnections: vi.fn(() => {
      starts.push('watchDispatcherConnections');
      maybeThrow('watchDispatcherConnections');
      return makeStop('stop:watchDispatcherConnections');
    }),
    membershipBindingSource,
    watchGroupProjectMembership: vi.fn(() => {
      starts.push('watchGroupProjectMembership');
      maybeThrow('watchGroupProjectMembership');
      return makeStop('stop:watchGroupProjectMembership');
    }),
    watchGroupProjectDelivery: vi.fn(() => {
      starts.push('watchGroupProjectDelivery');
      maybeThrow('watchGroupProjectDelivery');
      return makeStop('stop:watchGroupProjectDelivery');
    }),
    watchGroupProjectRoles: vi.fn(() => {
      starts.push('watchGroupProjectRoles');
      maybeThrow('watchGroupProjectRoles');
      return makeStop('stop:watchGroupProjectRoles');
    }),
    startConnectionGrants: vi.fn(() => {
      starts.push('startConnectionGrants');
      maybeThrow('startConnectionGrants');
      return makeStop('stop:startConnectionGrants');
    }),
    watchMcpCallers: vi.fn(() => {
      starts.push('watchMcpCallers');
      maybeThrow('watchMcpCallers');
      return makeStop('stop:watchMcpCallers');
    }),
    startCardConnections: vi.fn(() => {
      starts.push('startCardConnections');
      maybeThrow('startCardConnections');
      return makeStop('stop:startCardConnections');
    }),
    federationBindingSource,
    watchFederation: vi.fn(() => {
      starts.push('watchFederation');
      maybeThrow('watchFederation');
      return makeStop('stop:watchFederation');
    }),
    loadHandoffs: vi.fn(() => {
      starts.push('loadHandoffs');
      maybeThrow('loadHandoffs');
      if (options?.handoffModule) return Promise.resolve(options.handoffModule);
      return new Promise<HandoffModule>((resolve, reject) => {
        resolveHandoffsFn = resolve;
        rejectHandoffsFn = reject;
      });
    }),
    watchDispatcherPresence: vi.fn(() => {
      starts.push('watchDispatcherPresence');
      maybeThrow('watchDispatcherPresence');
      return makeStop('stop:watchDispatcherPresence');
    }),
    watchPeerPages: vi.fn(() => {
      starts.push('watchPeerPages');
      maybeThrow('watchPeerPages');
      return makeStop('stop:watchPeerPages');
    }),
    getDispatcherPresence: vi.fn(() => ({ remotes: [] })) as unknown as ConnectionRuntimeDeps['getDispatcherPresence'],
    onDispatcherPresenceChanged: vi.fn(() => () => {}),
    createPeerReconnectScheduler: vi.fn(() => {
      starts.push('createPeerReconnectScheduler');
      maybeThrow('createPeerReconnectScheduler');
      return {
        subscribe: vi.fn(() => () => {}),
        stop: makeStop('stop:peerReconnectScheduler'),
      } as unknown as ReturnType<ConnectionRuntimeDeps['createPeerReconnectScheduler']>;
    }),
    startAgentCalls: vi.fn(() => {
      starts.push('startAgentCalls');
      maybeThrow('startAgentCalls');
      return makeStop('stop:startAgentCalls');
    }),
    groupAgentCallActivated: true,
    nativeGroupCallReceiver: {} as ConnectionRuntimeDeps['nativeGroupCallReceiver'],
    nativeWakeGrantReceiver: {} as ConnectionRuntimeDeps['nativeWakeGrantReceiver'],
    federationReceiver: {} as ConnectionRuntimeDeps['federationReceiver'],
    localFederationController: vi.fn() as unknown as ConnectionRuntimeDeps['localFederationController'],
    learnFederationController: vi.fn(),
    runAgentToolForRemoteCaller: vi.fn() as unknown as ConnectionRuntimeDeps['runAgentToolForRemoteCaller'],
    isConfigDispatcher: vi.fn(() => false),
    readConfigForRemoteCaller: vi.fn() as unknown as ConnectionRuntimeDeps['readConfigForRemoteCaller'],
    readProjectsForRemoteCaller: vi.fn() as unknown as ConnectionRuntimeDeps['readProjectsForRemoteCaller'],
    readActionsForRemoteCaller: vi.fn() as unknown as ConnectionRuntimeDeps['readActionsForRemoteCaller'],
    readForController: vi.fn() as unknown as ConnectionRuntimeDeps['readForController'],
    authorizeQueuedAnnexCall: vi.fn() as unknown as ConnectionRuntimeDeps['authorizeQueuedAnnexCall'],
    nativeHeldMessageRecipient: {} as ConnectionRuntimeDeps['nativeHeldMessageRecipient'],
    reportAnnexDeliveryFailure: vi.fn() as unknown as ConnectionRuntimeDeps['reportAnnexDeliveryFailure'],
    startFederatedRequests: vi.fn(() => {
      starts.push('startFederatedRequests');
      maybeThrow('startFederatedRequests');
      return makeStop('stop:startFederatedRequests');
    }),
    annexSettings: { networkEnabled: vi.fn(() => true) },
    isNetworkComputer: vi.fn(() => true),
    savedPairingIncarnation: vi.fn(() => 'inc-1'),
    onNetworkMembershipChanged: vi.fn(() => () => {}),
    removedDevices: vi.fn(() => []) as unknown as ConnectionRuntimeDeps['removedDevices'],
    startProjectLinksNetwork: vi.fn(() => {
      starts.push('startProjectLinksNetwork');
      maybeThrow('startProjectLinksNetwork');
      return makeStop('stop:startProjectLinksNetwork');
    }),
    startLinkedProjectStateNetwork: vi.fn(() => {
      starts.push('startLinkedProjectStateNetwork');
      maybeThrow('startLinkedProjectStateNetwork');
      return makeStop('stop:startLinkedProjectStateNetwork');
    }),
    startFederationControllerNetwork: vi.fn(() => {
      starts.push('startFederationControllerNetwork');
      maybeThrow('startFederationControllerNetwork');
      return makeStop('stop:startFederationControllerNetwork');
    }),
    syncLegacyFederationController: vi.fn(async () => {}),
    startGroupProjectNetwork: vi.fn(() => {
      starts.push('startGroupProjectNetwork');
      maybeThrow('startGroupProjectNetwork');
      return makeStop('stop:startGroupProjectNetwork');
    }),
    injectPtyMessage: vi.fn(),
    purgeGroupProjectViews: vi.fn(async () => {}),
    groupProjectHost: {
      setRemoteWriteGate: vi.fn((gate) => {
        if (gate !== null) {
          starts.push('groupProjectHost.setRemoteWriteGate');
          maybeThrow('groupProjectHost.setRemoteWriteGate');
        } else {
          stops.push('groupProjectHost.setRemoteWriteGate(null)');
          if (options?.throwOnStop?.has('groupProjectHost.setRemoteWriteGate(null)')) {
            throw new Error('stop boom at groupProjectHost.setRemoteWriteGate(null)');
          }
        }
      }),
      recordScopedWireMembers: vi.fn(async () => 0),
    },
    remoteGroupProjectGrantGate: vi.fn() as unknown as ConnectionRuntimeDeps['remoteGroupProjectGrantGate'],
    groupProjectRemoteCreate: {
      setHostDeps: vi.fn((hostDeps) => {
        if (hostDeps !== null) {
          starts.push('groupProjectRemoteCreate.setHostDeps');
          maybeThrow('groupProjectRemoteCreate.setHostDeps');
        } else {
          stops.push('groupProjectRemoteCreate.setHostDeps(null)');
          if (options?.throwOnStop?.has('groupProjectRemoteCreate.setHostDeps(null)')) {
            throw new Error('stop boom at groupProjectRemoteCreate.setHostDeps(null)');
          }
        }
      }),
    },
    beginAutoJoin: vi.fn(async () => {}),
    annexEventBus: { emitGroupProjectChanged: vi.fn() },
    dispatcherService: {
      dispatcherDisplayName: vi.fn(() => 'Dispatcher'),
      getDispatcherChatConfig: vi.fn(() => null),
      getDispatcherState: vi.fn(() => ({ enabled: false, config: null })) as unknown as ConnectionRuntimeDeps['dispatcherService']['getDispatcherState'],
      isDispatcherAgentId: vi.fn(() => false),
      isDispatcherChatAgentId: vi.fn(() => false),
      isDispatcherEnabled: vi.fn(() => false),
    },
    callerGate: { mcpCallerKind: vi.fn(() => undefined) },
    agentRegistry: { get: vi.fn(() => undefined) },
    projectStore: { peekProjects: vi.fn(async () => []) },
    agentConfig: { peekDurableConfigs: vi.fn(async () => []) },
    annexClient: {
      canReachMachine: vi.fn(() => true),
      postToMachine: vi.fn(async () => ({ status: 200, body: {} })),
      requestAgentProjectCatalog: vi.fn(async () => ({ status: 200, body: {} })),
      requestAgentActionsCatalog: vi.fn(async () => ({ status: 200, body: {} })),
      requestDispatcherRead: vi.fn(async () => ({ status: 200, body: {} })),
      supportsDurableDelivery: vi.fn(async () => true),
      supportsGroupAgentCalls: vi.fn(async () => true),
      supportsAgentWakeGrants: vi.fn(async () => true),
      supportsHeldAgentMessages: vi.fn(async () => true),
      requestHeldMessageCheck: vi.fn(async () => ({ status: 200, body: {} })),
      requestDirectCallReceipt: vi.fn(async () => ({})),
      getSatellite: vi.fn(() => undefined),
      machineAlias: vi.fn(() => undefined),
      onMachineReachable: vi.fn(() => () => {}),
      lastConfirmedConnectivity: vi.fn(() => undefined),
    },
    annexControl: {
      peerAgreedFeature: vi.fn(() => false),
    },
    annexPeers: {
      listPeers: vi.fn(() => []),
      getPeer: vi.fn(() => undefined),
    },
    migrateDispatcherLinkTools: vi.fn(async () => false) as unknown as ConnectionRuntimeDeps['migrateDispatcherLinkTools'],
    migrateAutomaticConnectionTools: vi.fn(async () => 'done') as unknown as ConnectionRuntimeDeps['migrateAutomaticConnectionTools'],
  };

  return {
    deps,
    starts,
    stops,
    resolveHandoffs: (mod) => {
      if (!resolveHandoffsFn) throw new Error('loadHandoffs was not called');
      resolveHandoffsFn(mod);
    },
    rejectHandoffs: (err) => {
      if (!rejectHandoffsFn) throw new Error('loadHandoffs was not called');
      rejectHandoffsFn(err);
    },
    stopByName,
  };
}

let active: ConnectionRuntime | null = null;

afterEach(() => {
  active?.stop();
  active = null;
});

describe('connection-runtime composition root (#4440)', () => {
  it('starts every service once in the pinned order and is idempotent while running', () => {
    const harness = createHarness();
    active = startConnectionRuntime(harness.deps);

    expect(harness.starts).toEqual([...EXPECTED_START_ORDER]);

    // Second start while running returns the same runtime and starts nothing again.
    const second = startConnectionRuntime(harness.deps);
    expect(second).toBe(active);
    expect(harness.starts).toEqual([...EXPECTED_START_ORDER]);
  });

  it('stops every recorded stop and unregister handle in reverse start order, is idempotent, and allows restart', () => {
    const harness = createHarness();
    const first = startConnectionRuntime(harness.deps);
    active = first;

    first.stop();
    expect(harness.stops).toEqual([...EXPECTED_STOP_ORDER]);

    // Second stop is a complete no-op.
    first.stop();
    expect(harness.stops).toEqual([...EXPECTED_STOP_ORDER]);

    // A second start after stop succeeds cleanly from scratch.
    harness.starts.length = 0;
    harness.stops.length = 0;
    const second = startConnectionRuntime(harness.deps);
    active = second;
    expect(second).not.toBe(first);
    expect(harness.starts).toEqual([...EXPECTED_START_ORDER]);

    // Calling stop on the stale first handle does not disturb the new runtime.
    first.stop();
    expect(harness.stops).toEqual([]);
  });

  it('isolates throwing stop handles so every remaining handle still runs and logs a warning', () => {
    const harness = createHarness({
      throwOnStop: new Set([
        'stop:startGroupProjectNetwork',
        'stop:startConnectionGrants',
        'unregister:canvas-wires',
      ]),
    });
    active = startConnectionRuntime(harness.deps);

    expect(() => active!.stop()).not.toThrow();
    expect(harness.stops).toEqual([...EXPECTED_STOP_ORDER]);
    expect(harness.deps.appLog).toHaveBeenCalledTimes(3);
    expect(harness.deps.appLog).toHaveBeenCalledWith(
      'core:mcp',
      'warn',
      'Connection runtime stop handle failed',
      expect.objectContaining({
        meta: expect.objectContaining({ handle: 'startGroupProjectNetwork', error: 'stop boom at stop:startGroupProjectNetwork' }),
      }),
    );
  });

  it('rolls back the first N-1 handles in reverse order when the Nth start throws synchronously and allows clean retry', () => {
    const failingHarness = createHarness({ throwAtStep: 'startConnectionGrants' });

    expect(() => startConnectionRuntime(failingHarness.deps)).toThrow('boom at startConnectionGrants');

    const failIndex = EXPECTED_START_ORDER.indexOf('startConnectionGrants');
    expect(failingHarness.starts).toEqual(EXPECTED_START_ORDER.slice(0, failIndex + 1));
    expect(failingHarness.stops).toEqual([
      'stop:watchGroupProjectRoles',
      'stop:watchGroupProjectDelivery',
      'stop:watchGroupProjectMembership',
      'unregister:group-project-membership',
      'stop:watchDispatcherConnections',
      'unregister:dispatcher-connections',
      'stop:watchAgentCards',
      'stop:watchDispatcherWires',
      'unregister:dispatcher-wires',
      'stop:watchOrchestratorConnections',
      'unregister:orchestrator-connections',
      'stop:watchHelperWires',
      'unregister:helper-wires',
      'unregister:canvas-wires',
      'setManagedGroupProjects(null)',
    ]);

    // Runtime stayed unstarted: a subsequent call retries cleanly and succeeds.
    const retryHarness = createHarness();
    active = startConnectionRuntime(retryHarness.deps);
    expect(retryHarness.starts).toEqual([...EXPECTED_START_ORDER]);
  });

  it('completes reverse-order rollback even when a rollback handle throws and logs a warning', () => {
    const failingHarness = createHarness({
      throwAtStep: 'watchAgentCards',
      throwOnStop: new Set(['stop:watchOrchestratorConnections']),
    });

    expect(() => startConnectionRuntime(failingHarness.deps)).toThrow('boom at watchAgentCards');
    expect(failingHarness.stops).toEqual([
      'stop:watchDispatcherWires',
      'unregister:dispatcher-wires',
      'stop:watchOrchestratorConnections',
      'unregister:orchestrator-connections',
      'stop:watchHelperWires',
      'unregister:helper-wires',
      'unregister:canvas-wires',
      'setManagedGroupProjects(null)',
    ]);
    expect(failingHarness.deps.appLog).toHaveBeenCalledWith(
      'core:mcp',
      'warn',
      'Connection runtime rollback handle failed',
      expect.objectContaining({
        meta: expect.objectContaining({ handle: 'watchOrchestratorConnections' }),
      }),
    );

    // Still retryable cleanly.
    const retryHarness = createHarness();
    active = startConnectionRuntime(retryHarness.deps);
    expect(retryHarness.starts).toEqual([...EXPECTED_START_ORDER]);
  });

  it('cancels lazy handoffs when stopped before import resolves, and stops handoffs if already started', async () => {
    const startHandoffs = vi.fn();
    const stopHandoffs = vi.fn(async () => {});

    // Case 1: stopped before dynamic import resolves -> never starts handoffs.
    const harness1 = createHarness();
    active = startConnectionRuntime(harness1.deps);
    active.stop();
    active = null;
    harness1.resolveHandoffs({ startHandoffs, stopHandoffs });
    await Promise.resolve();
    expect(startHandoffs).not.toHaveBeenCalled();
    expect(stopHandoffs).not.toHaveBeenCalled();

    // Case 2: started before stop -> stop invokes stopHandoffs once.
    const harness2 = createHarness({ handoffModule: { startHandoffs, stopHandoffs } });
    active = startConnectionRuntime(harness2.deps);
    await Promise.resolve();
    expect(startHandoffs).toHaveBeenCalledTimes(1);
    active.stop();
    active = null;
    expect(stopHandoffs).toHaveBeenCalledTimes(1);
  });

  it('stops only peer networks via stopPeerNetworks() without double-stopping on full stop()', () => {
    const harness = createHarness();
    active = startConnectionRuntime(harness.deps);

    active.stopPeerNetworks();
    expect(harness.stops).toEqual([
      'stop:startGroupProjectNetwork',
      'stop:startFederationControllerNetwork',
      'stop:startLinkedProjectStateNetwork',
      'stop:startProjectLinksNetwork',
      'stop:startAgentCalls',
      'stop:peerReconnectScheduler',
    ]);

    active.stop();
    // Every peer-network handle ran exactly once, and the rest ran on stop().
    for (const peerStop of [
      'stop:startGroupProjectNetwork',
      'stop:startFederationControllerNetwork',
      'stop:startLinkedProjectStateNetwork',
      'stop:startProjectLinksNetwork',
      'stop:startAgentCalls',
      'stop:peerReconnectScheduler',
    ]) {
      expect(harness.stopByName.get(peerStop)).toHaveBeenCalledTimes(1);
    }
    expect(harness.stops).toHaveLength(EXPECTED_STOP_ORDER.length);
  });

  it('shares one consolidated annexClient transport adapter across consumers with exact semantics', async () => {
    const harness = createHarness();
    vi.mocked(harness.deps.annexClient.machineAlias).mockImplementation((m) => (m === 'm1' ? 'Studio' : undefined));
    vi.mocked(harness.deps.annexPeers.listPeers).mockReturnValue([
      { fingerprint: 'M2', alias: 'Laptop' } as ReturnType<ConnectionRuntimeDeps['annexPeers']['listPeers']>[number],
    ]);

    active = startConnectionRuntime(harness.deps);

    const agentCallsOpts = vi.mocked(harness.deps.startAgentCalls).mock.calls[0][0];
    const projectLinksOpts = vi.mocked(harness.deps.startProjectLinksNetwork).mock.calls[0][0];
    const linkedStateOpts = vi.mocked(harness.deps.startLinkedProjectStateNetwork).mock.calls[0][0];
    const federationOpts = vi.mocked(harness.deps.startFederationControllerNetwork).mock.calls[0][0];
    const groupOpts = vi.mocked(harness.deps.startGroupProjectNetwork).mock.calls[0][0];

    // All consumers share the exact same connected / onConnected / peerAgreedFeature closures.
    expect(projectLinksOpts.transport.connected).toBe(agentCallsOpts.transport.connected);
    expect(linkedStateOpts.transport.connected).toBe(agentCallsOpts.transport.connected);
    expect(federationOpts.transport.connected).toBe(agentCallsOpts.transport.connected);
    expect(groupOpts.transport.connected).toBe(agentCallsOpts.transport.connected);
    expect(projectLinksOpts.transport.onConnected).toBe(agentCallsOpts.transport.onConnected);
    expect(groupOpts.transport.onConnected).toBe(agentCallsOpts.transport.onConnected);
    expect(projectLinksOpts.transport.peerAgreedFeature).toBe(groupOpts.transport.peerAgreedFeature);

    // Agent-call post omits the 4th arg when no options are provided; replica post enforces 1 MiB response limit.
    await agentCallsOpts.transport.post('m1', '/agent', { ok: true });
    expect(vi.mocked(harness.deps.annexClient.postToMachine).mock.calls[0]).toEqual(['m1', '/agent', { ok: true }]);

    await projectLinksOpts.transport.post('m1', '/replica', { v: 1 });
    expect(vi.mocked(harness.deps.annexClient.postToMachine).mock.calls[1]).toEqual([
      'm1',
      '/replica',
      { v: 1 },
      { maxResponseBytes: 1024 * 1024 },
    ]);

    await groupOpts.transport.post('m1', '/gp', { v: 1 }, { maxResponseBytes: 4096 });
    expect(vi.mocked(harness.deps.annexClient.postToMachine).mock.calls[2]).toEqual([
      'm1',
      '/gp',
      { v: 1 },
      { maxResponseBytes: 4096 },
    ]);

    // Group-project machineName falls back to saved peers; agent-calls machineName reads machineAlias directly.
    expect(agentCallsOpts.transport.machineName('m1')).toBe('Studio');
    expect(agentCallsOpts.transport.machineName('m2')).toBeUndefined();
    expect(groupOpts.transport.machineName('m1')).toBe('Studio');
    expect(groupOpts.transport.machineName('m2')).toBe('Laptop');

    // Direct helper produces the same behavior.
    const direct = createAnnexTransport(harness.deps);
    expect(direct.machineName('m1')).toBe('Studio');
    expect(direct.groupProjectMachineName('m2')).toBe('Laptop');
  });

  it('runs one-time migrations after rebuild succeeds and skips them when rebuild fails', async () => {
    const harness = createHarness();
    active = startConnectionRuntime(harness.deps);

    await active.rebuild();
    expect(harness.deps.rebuildPersistedBindings).toHaveBeenCalledTimes(1);
    expect(harness.deps.migrateDispatcherLinkTools).toHaveBeenCalledTimes(1);
    expect(harness.deps.groupProjectHost.recordScopedWireMembers).toHaveBeenCalledTimes(1);
    expect(harness.deps.migrateAutomaticConnectionTools).toHaveBeenCalledWith(
      ['helper-wires', 'dispatcher-wires', 'orchestrator-connections'],
      ['canvas-wires'],
    );

    vi.mocked(harness.deps.migrateDispatcherLinkTools).mockClear();
    vi.mocked(harness.deps.rebuildPersistedBindings).mockRejectedValueOnce(new Error('disk offline'));
    await active.rebuild();
    expect(harness.deps.migrateDispatcherLinkTools).not.toHaveBeenCalled();
    expect(harness.deps.logFailure).toHaveBeenCalledWith(
      'core:mcp',
      'Persisted binding rebuild failed',
      expect.any(Error),
      {},
      'error',
    );

    // After stop(), rebuild() is a no-op.
    vi.mocked(harness.deps.rebuildPersistedBindings).mockClear();
    active.stop();
    await active.rebuild();
    expect(harness.deps.rebuildPersistedBindings).not.toHaveBeenCalled();
  });
});
