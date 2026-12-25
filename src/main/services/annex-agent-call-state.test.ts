import { afterEach, describe, expect, it, vi } from 'vitest';
import * as state from './annex-agent-call-state';
import { createAnnexDeliveryStore } from './annex-delivery-store';

const peer = vi.hoisted(() => ({ member: true, sender: 'local', receiver: 'remote' }));
vi.mock('./annex-agent-call-peers', () => ({
  pairedPeerLifetimes: () => ({}),
  isNetworkComputer: (machine: string) => machine === 'peer' && peer.member,
  outgoingEpoch: () => ({ sender: peer.sender, receiver: peer.receiver }),
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

const initialStore = state.deliveries;
afterEach(() => {
  state.runWith({});
  state.useDeliveryStore(initialStore);
  Object.assign(peer, { member: true, sender: 'local', receiver: 'remote' });
  vi.restoreAllMocks();
});

describe('agent call service lifetime', () => {
  it('snapshots the installed callbacks and clears every optional capability on stop', async () => {
    const transport: state.AgentCallTransport = {
      connected: () => true, post: vi.fn(), supportsDurableDelivery: vi.fn(), machineName: vi.fn(), onConnected: vi.fn(),
    };
    const runTool = vi.fn();
    const options = { transport, runTool, describeLocalAgent: async (id: string) => ({ name: id }) };
    state.runWith(options);
    options.describeLocalAgent = async () => ({ name: 'replacement' });
    expect(await state.describe('sender')).toEqual({ name: 'sender' });
    expect(state.transport).toBe(transport);
    expect(state.runTool).toBe(runTool);
    state.runWith({});
    expect(state.service).toEqual({});
    expect(state.transport).toBeNull();
    expect(state.runTool).toBeNull();
    expect(await state.describe('sender')).toBeUndefined();
  });

  it('treats a failed local description as unavailable', async () => {
    state.runWith({ describeLocalAgent: async () => { throw new Error('removed'); } });
    await expect(state.describe('gone')).resolves.toBeUndefined();
  });

  it('retires publication on restart even when the same owner and store return', () => {
    const store = createAnnexDeliveryStore();
    state.useDeliveryStore(store);
    const first = state.nextLifecycle();
    const publication = state.captureControllerPublication('peer');
    expect(publication.current()).toBe(true);
    expect(state.nextLifecycle()).toBe(first + 1);
    expect(state.lifecycle).toBe(first + 1);
    expect(state.deliveries).toBe(store);
    expect(publication.current()).toBe(false);
    expect(state.captureControllerPublication('peer').current()).toBe(true);
  });

  it.each(['owner', 'membership', 'sender', 'receiver'] as const)('fences a changed %s without rewriting the original epoch', change => {
    const federation = { local: vi.fn(), learn: vi.fn() };
    state.runWith({ federation });
    const publication = state.captureControllerPublication('peer');
    expect(publication.current()).toBe(true);
    if (change === 'owner') state.runWith({ federation: { ...federation } });
    else if (change === 'membership') peer.member = false;
    else peer[change] = 'renewed';
    expect(publication.current()).toBe(false);
    expect(publication.epoch).toEqual({ sender: 'local', receiver: 'remote' });
    expect(Object.isFrozen(publication.epoch)).toBe(true);
  });

  it('rotates the volatile queue session independently of service starts and stops', () => {
    const before = state.runtimeQueueSession;
    state.nextLifecycle();
    expect(state.runtimeQueueSession).toBe(before);
    state.renewRuntimeQueueSession();
    const renewed = state.runtimeQueueSession;
    expect(renewed).not.toBe(before);
    state.renewRuntimeQueueSession();
    expect([before, renewed]).not.toContain(state.runtimeQueueSession);
  });
});
