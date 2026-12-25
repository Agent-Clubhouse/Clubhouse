import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentAddress, ConnectionDirection } from '../../shared/connection-grants';
import type { Handoff } from '../../shared/handoffs';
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
  setFederationHandoffObserver,
  setFederationLookup,
  setFederationMessageLookup,
  setFederationRequestRouter,
  setFederationStatus,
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

  it('defaults all lookups and hooks to absent/no-op and allows editing non-federation connections', async () => {
    expect(federationDirection(LOCAL, REMOTE)).toBeUndefined();
    expect(federationMessageDirection(LOCAL, REMOTE)).toBeUndefined();
    expect(federationStatus(LOCAL, REMOTE)).toBeUndefined();
    expect(federationRequestRouter()).toBeUndefined();
    expect(() => assertEditableConnection(LOCAL, REMOTE)).not.toThrow();
    await expect(publishFederationHandoff({ id: 'h-noop' } as Handoff)).resolves.toBeUndefined();
  });

  it('enforces assertEditableConnection only for federation directions and guards stale lookup disposers', () => {
    const disposeA = track(setFederationLookup((from, to) => (
      from.agentId === LOCAL.agentId && to.machineId === REMOTE.machineId ? dirA : undefined
    )));

    expect(federationDirection(LOCAL, REMOTE)).toBe(dirA);
    expect(federationDirection(LOCAL, OTHER)).toBeUndefined();
    expect(() => assertEditableConnection(LOCAL, REMOTE)).toThrow(FEDERATION_READ_ONLY);
    expect(() => assertEditableConnection(LOCAL, OTHER)).not.toThrow();

    // Replacing lookup protects the newer registration from the older disposer.
    const disposeB = track(setFederationLookup((from, to) => (
      from.agentId === LOCAL.agentId && to.machineId === OTHER.machineId ? dirB : undefined
    )));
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
    const disposeA = track(setFederationMessageLookup(() => dirA));
    expect(federationMessageDirection(LOCAL, REMOTE)).toBe(dirA);
    // Independent of federationDirection: assertEditableConnection still allows it.
    expect(() => assertEditableConnection(LOCAL, REMOTE)).not.toThrow();

    const disposeB = track(setFederationMessageLookup((_from, to) => (to === REMOTE ? dirB : undefined)));
    disposeA();
    expect(federationMessageDirection(LOCAL, REMOTE)).toBe(dirB);
    expect(federationMessageDirection(LOCAL, OTHER)).toBeUndefined();

    disposeB();
    expect(federationMessageDirection(LOCAL, REMOTE)).toBeUndefined();
  });

  it('delegates federationStatus and guards stale disposers', () => {
    const paused: FederationStatus = { state: 'paused', reason: 'Offline' };
    const unavailable: FederationStatus = { state: 'unavailable', reason: 'Dispatcher is off' };

    const disposeA = track(setFederationStatus(() => paused));
    expect(federationStatus(LOCAL, REMOTE)).toEqual(paused);

    const disposeB = track(setFederationStatus((_from, to) => (to === REMOTE ? unavailable : undefined)));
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

    const disposeA = track(setFederationRequestRouter(routerA));
    expect(federationRequestRouter()).toBe(routerA);

    const disposeB = track(setFederationRequestRouter(routerB));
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

    const disposeA = track(setFederationHandoffObserver(observerA));
    await publishFederationHandoff(record1);
    expect(observerA).toHaveBeenCalledTimes(1);
    expect(observerA).toHaveBeenCalledWith(record1);

    const disposeB = track(setFederationHandoffObserver(observerB));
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
