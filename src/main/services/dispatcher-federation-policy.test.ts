import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentAddress, ConnectionDirection } from '../../shared/connection-grants';
import type { Handoff } from '../../shared/handoffs';
import * as federationPolicy from './dispatcher-federation-policy';
import {
  FEDERATION_DISABLED_TOOLS,
  FEDERATION_DISPATCHER_RUN_TOOLS,
  FEDERATION_MANAGEMENT_TOOLS,
  FEDERATION_READ_ONLY,
  FEDERATION_READ_TOOLS,
  FEDERATION_SOURCE_ID,
  FEDERATION_TOOLS,
  REMOTE_MANAGEMENT_PROPERTIES,
  assertEditableConnection,
  federationCallable,
  federationDirection,
  federationMessageDirection,
  federationRequestRouter,
  federationStatus,
  publishFederationHandoff,
  startFederation,
  type FederationHooks,
  type FederationRequestRouter,
  type FederationStatus,
} from './dispatcher-federation-policy';

const LOCAL: AgentAddress = { agentId: 'controller-local' };
const REMOTE: AgentAddress = { agentId: 'controller-remote', machineId: 'desk' };
const OTHER: AgentAddress = { agentId: 'agent-other', machineId: 'laptop' };

const disposers: Array<() => void> = [];
function track(dispose: () => void): () => void {
  disposers.push(dispose);
  return dispose;
}

afterEach(() => {
  while (disposers.length > 0) {
    disposers.pop()?.();
  }
});

describe('dispatcher-federation-policy tool allowlists & classifications', () => {
  it('exposes the exact fixed federation tool sets and callable predicate', () => {
    const expectedBaseTools = [
      'add_project',
      'preview_close_project',
      'close_project',
      'get_status',
      'check_connectivity',
      'send_message',
      'send_file',
      'hand_off_request',
    ];
    const expectedReadTools = [
      'list_agents',
      'list_handoffs',
      'list_pending_approvals',
      'list_projects',
      'inspect_helper',
      'read_provider_usage',
    ];
    const expectedManagementTools = [
      'set_agent_context_window',
      'create_managed_agent',
      'set_agent_setup',
      'restart_agent',
      'delete_agent',
      'update_agent',
      'update_project',
      'sleep_remote_agent',
      'preview_remote_agent_provider',
      'change_remote_agent_provider',
    ];
    const expectedDispatcherRunTools = [
      'add_project',
      'preview_close_project',
      'close_project',
      ...expectedManagementTools,
    ];

    expect(FEDERATION_SOURCE_ID).toBe('dispatcher-federation');
    expect([...FEDERATION_TOOLS]).toEqual(expectedBaseTools);
    expect([...FEDERATION_READ_TOOLS]).toEqual(expectedReadTools);
    expect([...FEDERATION_MANAGEMENT_TOOLS]).toEqual(expectedManagementTools);
    expect([...FEDERATION_DISPATCHER_RUN_TOOLS]).toEqual(expectedDispatcherRunTools);
    expect(FEDERATION_DISABLED_TOOLS).toEqual([
      'read_output',
      'clear_agent',
      'compact_agent',
      'wake_agent',
    ]);

    for (const tool of [...expectedBaseTools, ...expectedManagementTools]) {
      expect(federationCallable(tool), `expected ${tool} to be callable`).toBe(true);
    }
    for (const tool of [
      ...expectedReadTools,
      ...FEDERATION_DISABLED_TOOLS,
      'sleep_agent',
      'answer_grant_request',
      'set_orchestrator_helpers',
      '',
    ]) {
      expect(federationCallable(tool), `expected ${tool} NOT to be callable`).toBe(false);
    }
    for (const tool of ['get_status', 'check_connectivity', 'send_message', 'send_file', 'hand_off_request']) {
      expect(FEDERATION_DISPATCHER_RUN_TOOLS.has(tool)).toBe(false);
    }
  });

  it('defines remote management schema properties without leaking local tools', () => {
    expect(Object.keys(REMOTE_MANAGEMENT_PROPERTIES).sort()).toEqual(['idempotency_key', 'machine']);
    expect(REMOTE_MANAGEMENT_PROPERTIES.machine.type).toBe('string');
    expect(REMOTE_MANAGEMENT_PROPERTIES.idempotency_key.type).toBe('string');
  });
});

describe('dispatcher-federation-policy registries and fail-closed guards', () => {
  const dirA: ConnectionDirection = {
    disabledTools: [...FEDERATION_DISABLED_TOOLS],
    link: { source: FEDERATION_SOURCE_ID },
  } as unknown as ConnectionDirection;
  const dirB: ConnectionDirection = {
    disabledTools: ['wake_agent'],
    link: { source: FEDERATION_SOURCE_ID },
  } as unknown as ConnectionDirection;

  it('exports startFederation and no set... setter functions', () => {
    expect(typeof federationPolicy.startFederation).toBe('function');
    expect(Object.keys(federationPolicy).filter((key) => key.startsWith('set'))).toEqual([]);
  });

  it('defaults all lookups and hooks to absent/no-op and allows editing non-federation connections', async () => {
    expect(federationDirection(LOCAL, REMOTE)).toBeUndefined();
    expect(federationMessageDirection(LOCAL, REMOTE)).toBeUndefined();
    expect(federationStatus(LOCAL, REMOTE)).toBeUndefined();
    expect(federationRequestRouter()).toBeUndefined();
    expect(() => assertEditableConnection(LOCAL, REMOTE)).not.toThrow();
    await expect(publishFederationHandoff({ id: 'h-noop' } as Handoff)).resolves.toBeUndefined();
  });

  it('installs all five hooks together and resets them atomically on stop without clobbering a newer install', async () => {
    const paused: FederationStatus = { state: 'paused', reason: 'Offline' };
    const unavailable: FederationStatus = { state: 'unavailable', reason: 'Dispatcher is off' };
    const routerA: FederationRequestRouter = { offer: vi.fn(), before: vi.fn(), cause: vi.fn() };
    const routerB: FederationRequestRouter = { offer: vi.fn(), before: vi.fn(), cause: vi.fn() };
    const observerA = vi.fn(async () => {});
    const observerB = vi.fn(async () => {});
    const record1 = { id: 'h-all-1' } as Handoff;
    const record2 = { id: 'h-all-2' } as Handoff;

    const hooksA: FederationHooks = {
      lookup: (from, to) => (from.agentId === LOCAL.agentId && to.machineId === REMOTE.machineId ? dirA : undefined),
      messageLookup: () => dirA,
      status: () => paused,
      requestRouter: routerA,
      handoffObserver: observerA,
    };
    const hooksB: FederationHooks = {
      lookup: (from, to) => (from.agentId === LOCAL.agentId && to.machineId === OTHER.machineId ? dirB : undefined),
      messageLookup: (_from, to) => (to === REMOTE ? dirB : undefined),
      status: (_from, to) => (to === REMOTE ? unavailable : undefined),
      requestRouter: routerB,
      handoffObserver: observerB,
    };

    const stopA = track(startFederation(hooksA));
    expect(federationDirection(LOCAL, REMOTE)).toBe(dirA);
    expect(federationMessageDirection(LOCAL, REMOTE)).toBe(dirA);
    expect(federationStatus(LOCAL, REMOTE)).toEqual(paused);
    expect(federationRequestRouter()).toBe(routerA);
    await publishFederationHandoff(record1);
    expect(observerA).toHaveBeenCalledTimes(1);
    expect(observerA).toHaveBeenCalledWith(record1);

    const stopB = track(startFederation(hooksB));
    stopA();
    expect(federationDirection(LOCAL, OTHER)).toBe(dirB);
    expect(federationDirection(LOCAL, REMOTE)).toBeUndefined();
    expect(federationMessageDirection(LOCAL, REMOTE)).toBe(dirB);
    expect(federationStatus(LOCAL, REMOTE)).toEqual(unavailable);
    expect(federationRequestRouter()).toBe(routerB);
    await publishFederationHandoff(record2);
    expect(observerA).toHaveBeenCalledTimes(1);
    expect(observerB).toHaveBeenCalledTimes(1);
    expect(observerB).toHaveBeenCalledWith(record2);

    stopB();
    expect(federationDirection(LOCAL, OTHER)).toBeUndefined();
    expect(federationMessageDirection(LOCAL, REMOTE)).toBeUndefined();
    expect(federationStatus(LOCAL, REMOTE)).toBeUndefined();
    expect(federationRequestRouter()).toBeUndefined();
    expect(() => assertEditableConnection(LOCAL, OTHER)).not.toThrow();
    await expect(publishFederationHandoff(record2)).resolves.toBeUndefined();
    expect(observerB).toHaveBeenCalledTimes(1);
  });

  it('composes independent partial installs and protects newer registrations even with identical function references', async () => {
    const sharedLookup = (from: AgentAddress, to: AgentAddress) => (
      from.agentId === LOCAL.agentId && to.machineId === REMOTE.machineId ? dirA : undefined
    );
    const paused: FederationStatus = { state: 'paused', reason: 'Offline' };
    const router: FederationRequestRouter = { offer: vi.fn(), before: vi.fn(), cause: vi.fn() };
    const observer = vi.fn(async () => {});
    const record = { id: 'h-partial' } as Handoff;

    const stopPolicy = track(startFederation({ lookup: sharedLookup, status: () => paused }));
    const stopRuntime = track(startFederation({ requestRouter: router, handoffObserver: observer }));

    expect(federationDirection(LOCAL, REMOTE)).toBe(dirA);
    expect(federationStatus(LOCAL, REMOTE)).toEqual(paused);
    expect(federationRequestRouter()).toBe(router);
    await publishFederationHandoff(record);
    expect(observer).toHaveBeenCalledTimes(1);

    // Replacing lookup with the exact same function reference keeps the newer registration alive when the older stop runs.
    const stopReplacement = track(startFederation({ lookup: sharedLookup }));
    stopPolicy();
    expect(federationDirection(LOCAL, REMOTE)).toBe(dirA);
    expect(federationStatus(LOCAL, REMOTE)).toBeUndefined();
    expect(federationRequestRouter()).toBe(router);

    stopRuntime();
    expect(federationDirection(LOCAL, REMOTE)).toBe(dirA);
    expect(federationRequestRouter()).toBeUndefined();
    await publishFederationHandoff(record);
    expect(observer).toHaveBeenCalledTimes(1);

    stopReplacement();
    expect(federationDirection(LOCAL, REMOTE)).toBeUndefined();
  });

  it('enforces assertEditableConnection only for federation directions and guards stale lookup disposers', () => {
    const disposeA = track(startFederation({
      lookup: (from, to) => (
        from.agentId === LOCAL.agentId && to.machineId === REMOTE.machineId ? dirA : undefined
      ),
    }));

    expect(federationDirection(LOCAL, REMOTE)).toBe(dirA);
    expect(federationDirection(LOCAL, OTHER)).toBeUndefined();
    expect(() => assertEditableConnection(LOCAL, REMOTE)).toThrow(FEDERATION_READ_ONLY);
    expect(() => assertEditableConnection(LOCAL, OTHER)).not.toThrow();

    // Replacing lookup protects the newer registration from the older disposer.
    const disposeB = track(startFederation({
      lookup: (from, to) => (
        from.agentId === LOCAL.agentId && to.machineId === OTHER.machineId ? dirB : undefined
      ),
    }));
    disposeA();
    expect(federationDirection(LOCAL, OTHER)).toBe(dirB);
    expect(federationDirection(LOCAL, REMOTE)).toBeUndefined();
    expect(() => assertEditableConnection(LOCAL, OTHER)).toThrow(FEDERATION_READ_ONLY);
    expect(() => assertEditableConnection(LOCAL, REMOTE)).not.toThrow();

    disposeB();
    expect(federationDirection(LOCAL, OTHER)).toBeUndefined();
    expect(() => assertEditableConnection(LOCAL, OTHER)).not.toThrow();
  });

  it('isolates message direction lookup and guards stale disposers', () => {
    const disposeA = track(startFederation({ messageLookup: () => dirA }));
    expect(federationMessageDirection(LOCAL, REMOTE)).toBe(dirA);
    // Independent of federationDirection: assertEditableConnection still allows it.
    expect(() => assertEditableConnection(LOCAL, REMOTE)).not.toThrow();

    const disposeB = track(startFederation({ messageLookup: (_from, to) => (to === REMOTE ? dirB : undefined) }));
    disposeA();
    expect(federationMessageDirection(LOCAL, REMOTE)).toBe(dirB);
    expect(federationMessageDirection(LOCAL, OTHER)).toBeUndefined();

    disposeB();
    expect(federationMessageDirection(LOCAL, REMOTE)).toBeUndefined();
  });

  it('delegates federationStatus and guards stale disposers', () => {
    const paused: FederationStatus = { state: 'paused', reason: 'Offline' };
    const unavailable: FederationStatus = { state: 'unavailable', reason: 'Dispatcher is off' };

    const disposeA = track(startFederation({ status: () => paused }));
    expect(federationStatus(LOCAL, REMOTE)).toEqual(paused);

    const disposeB = track(startFederation({ status: (_from, to) => (to === REMOTE ? unavailable : undefined) }));
    disposeA();
    expect(federationStatus(LOCAL, REMOTE)).toEqual(unavailable);
    expect(federationStatus(LOCAL, OTHER)).toBeUndefined();

    disposeB();
    expect(federationStatus(LOCAL, REMOTE)).toBeUndefined();
  });

  it('registers federationRequestRouter and prevents an old disposer from clearing a replacement', () => {
    const routerA: FederationRequestRouter = {
      offer: vi.fn(),
      before: vi.fn(),
      cause: vi.fn(),
    };
    const routerB: FederationRequestRouter = {
      offer: vi.fn(),
      before: vi.fn(),
      cause: vi.fn(),
    };

    const disposeA = track(startFederation({ requestRouter: routerA }));
    expect(federationRequestRouter()).toBe(routerA);

    const disposeB = track(startFederation({ requestRouter: routerB }));
    disposeA();
    expect(federationRequestRouter()).toBe(routerB);

    disposeB();
    expect(federationRequestRouter()).toBeUndefined();
  });

  it('publishes handoffs to the active observer and guards stale observer disposers', async () => {
    const record1 = { id: 'h-1' } as Handoff;
    const record2 = { id: 'h-2' } as Handoff;
    const observerA = vi.fn(async () => {});
    const observerB = vi.fn(async () => {});

    const disposeA = track(startFederation({ handoffObserver: observerA }));
    await publishFederationHandoff(record1);
    expect(observerA).toHaveBeenCalledTimes(1);
    expect(observerA).toHaveBeenCalledWith(record1);

    const disposeB = track(startFederation({ handoffObserver: observerB }));
    disposeA();
    await publishFederationHandoff(record2);
    expect(observerA).toHaveBeenCalledTimes(1);
    expect(observerB).toHaveBeenCalledTimes(1);
    expect(observerB).toHaveBeenCalledWith(record2);

    disposeB();
    await publishFederationHandoff(record2);
    expect(observerB).toHaveBeenCalledTimes(1);
  });
});
