import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DirectCallReceiptQuery } from './annex-agent-call-body';
import { CLOCK_SKEW_MS } from './annex-agent-call-peers';
import { deliveryHash, DELIVERY_RETENTION_MS } from './annex-delivery-store';
import {
  DirectCallReceiptStoreError, getDelivery, receiveDirectCallReceipt, reconcileDirectCall,
  type DirectCallProvenance, type DirectReceiverDelivery, type DirectSenderDelivery,
} from './annex-direct-call-receipts';

const state = vi.hoisted(() => ({
  lifecycle: 1, runtimeQueueSession: 'live', deliveries: { get: vi.fn() }, transport: { connected: vi.fn() },
}));
const permission = vi.hoisted(() => vi.fn());
const peers = vi.hoisted(() => vi.fn());
const seen = vi.hoisted(() => new Set<string>());
const wakes = vi.hoisted(() => ({
  pendingWakeCalls: new Map<string, { pending: boolean; until: number; current(): void }>(),
  sourceWakeCalls: new Map<string, { pending: boolean; expiresAt: number; current(): boolean }>(),
}));

vi.mock('./annex-agent-call-state', () => state);
vi.mock('./annex-agent-call-once', () => ({ seenCalls: seen }));
vi.mock('./annex-wake-calls', () => wakes);
vi.mock('./annex-remote-caller', () => ({ directPermission: permission }));
vi.mock('./annex-identity', () => ({ getIdentity: () => ({ fingerprint: localMachine }) }));
vi.mock('./annex-network-membership', () => ({ ownPairing: () => ({ id: 'local' }) }));
vi.mock('./annex-peers', () => ({ listPeers: peers }));
vi.mock('./clubhouse-mcp/grant-check', () => ({ isConfigurationReadTool: () => false }));
vi.mock('./held-message-approval', () => ({}));
vi.mock('./settings-store', () => ({}));

const initialState = { ...state };
const now = Date.parse('2026-01-01T00:00:00.000Z');
const at = (delta: number) => new Date(now + delta).toISOString();
const localMachine = Array(16).fill('aa').join(':');
const machine = Array(16).fill('bc').join(':');
const peer = { fingerprint: machine, role: 'member', kind: 'desktop', pairingId: 'remote' };
const epoch = { sender: 'local', receiver: 'remote' };
const reverse = { sender: 'remote', receiver: 'local' };
const key = machine + '/' + deliveryHash(epoch) + '/call';
const callerId = 'sender';
const targetId = 'target';
const tool = 'wake_agent';
const callId = 'call';
const payloadHash = 'b'.repeat(64);
const updatedAt = at(-1000);
const reply = { callId, state: 'delivered', receiptAt: at(-500) };
const unconfirmed = { callId, state: 'indeterminate', receiptAt: updatedAt };
const query = { callId, callerId, targetId, payloadHash, epoch: reverse };
const read = vi.fn<(host: string, request: DirectCallReceiptQuery) => Promise<unknown>>();
const reconcile = () => reconcileDirectCall(callerId, callId, read);
const receive = () => receiveDirectCallReceipt(machine, query);
let sender: DirectSenderDelivery;
let receiver: DirectReceiverDelivery;

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const claim: DirectCallProvenance = {
    version: 1, localMachine, machine, callerId, targetId, tool, epoch, createdAt: at(-2000),
  };
  sender = {
    callId, callerId, tool, targetId: targetId + '@' + machine, payloadHash, directCall: claim,
    queuedAt: claim.createdAt, updatedAt, attempts: 1, state: 'indeterminate',
  };
  receiver = {
    key, payloadHash, directCall: { ...claim, epoch: reverse }, createdAt: claim.createdAt, updatedAt, state: 'delivered',
  };
  peers.mockReturnValue([peer]);
  permission.mockReturnValue(true);
  state.transport.connected.mockReturnValue(true);
  state.deliveries.get.mockReturnValue({ deliveries: [sender], inbox: [receiver] });
  read.mockResolvedValue(reply);
});

afterEach(() => {
  Object.assign(state, initialState);
  seen.clear();
  wakes.pendingWakeCalls.clear();
  wakes.sourceWakeCalls.clear();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('reconcileDirectCall', () => {
  it('accepts the exact skew and identifier limits and the last retained millisecond', async () => {
    sender.directCall!.createdAt = at(CLOCK_SKEW_MS);
    sender.directCall!.tool = sender.tool = 't'.repeat(200);
    const future = { ...reply, state: 'pending', receiptAt: at(CLOCK_SKEW_MS) };
    read.mockResolvedValueOnce(future);
    expect(await reconcile()).toStrictEqual(future);
    sender.directCall!.createdAt = at(1 - DELIVERY_RETENTION_MS);
    const oldest = { ...reply, state: 'refused', receiptAt: at(1 - DELIVERY_RETENTION_MS) };
    read.mockResolvedValueOnce(oldest);
    expect(await reconcile()).toStrictEqual(oldest);
  });

  it('does not treat matching legacy pairing IDs as current provenance', async () => {
    peers.mockReturnValue([{ ...peer, pairingId: 'legacy' }]);
    sender.directCall!.epoch = { ...epoch, receiver: 'legacy' };
    expect(await reconcile()).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it('requires a current desktop member even when pairing IDs still match', async () => {
    peers.mockReturnValue([{ ...peer, networkPending: true }]);
    expect(receive()).toBeUndefined();
    expect(state.deliveries.get).not.toHaveBeenCalled();
    expect(await reconcile()).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it.each(['callerId', 'targetId'] as const)('refuses a qualified %s even when the record agrees', async field => {
    const qualified = sender.directCall![field] + '@' + localMachine;
    sender.directCall![field] = qualified;
    if (field === 'callerId') sender.callerId = qualified;
    else sender.targetId = qualified + '@' + machine;
    expect(await reconcileDirectCall(sender.callerId, callId, read)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it('selects by both identities, copies the epoch and returns only the disposition without updating the store', async () => {
    const original = structuredClone(sender);
    state.deliveries.get.mockReturnValue({ deliveries: [
      { ...sender, callerId: 'another', payloadHash: 'wrong' }, { ...sender, callId: 'another', payloadHash: 'wrong' }, sender,
    ] });
    read.mockResolvedValue({ ...reply, result: 'private' });
    expect(await reconcile()).toStrictEqual(reply);
    expect(read).toHaveBeenCalledExactlyOnceWith(machine, { ...query, epoch });
    expect(read.mock.calls[0][1].epoch).not.toBe(sender.directCall!.epoch);
    expect(permission).toHaveBeenCalledWith(machine, callerId, targetId, tool, false);
    expect(sender).toStrictEqual(original);
  });

  it.each([
    { directCall: undefined }, { callerId: 'other' }, { callId: 'other' }, { targetId: 'target' },
    { targetId: 'wrong@' + machine }, { tool: 'other' }, { payloadHash: 'A'.repeat(64) }, { payloadHash: 'a'.repeat(63) },
    { targetId: null }, { payloadHash: [payloadHash] },
  ])('never queries a mismatched sender record %j', async fields => {
    Object.assign(sender, fields);
    expect(await reconcile()).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    { version: 2 }, { localMachine: machine }, { callerId: 'other' }, { createdAt: 'invalid' },
    { epoch: { ...epoch, sender: 'old' } }, { createdAt: at(-DELIVERY_RETENTION_MS) }, { createdAt: at(CLOCK_SKEW_MS + 1) },
  ])('refuses invalid or expired provenance %j', async fields => {
    Object.assign(sender.directCall!, fields);
    expect(await reconcile()).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it.each(['lifecycle', 'transport', 'store', 'permission', 'pairing', 'expiry'])('discards an answer after %s changes', async change => {
    const pending = reconcile();
    expect(read).toHaveBeenCalledTimes(1);
    switch (change) {
      case 'lifecycle': state.lifecycle++; break;
      case 'transport': state.transport = { ...state.transport }; break;
      case 'store': state.deliveries = { ...state.deliveries }; break;
      case 'permission': permission.mockReturnValue(false); break;
      case 'pairing': peers.mockReturnValue([{ ...peer, pairingId: 'replacement' }]); break;
      case 'expiry': vi.mocked(Date.now).mockReturnValue(now + DELIVERY_RETENTION_MS); break;
    }
    expect(await pending).toBeUndefined();
  });

  it('distinguishes disconnection before and during the read from loss of authorization', async () => {
    state.transport.connected.mockReturnValue(false);
    expect(await reconcile()).toStrictEqual(unconfirmed);
    expect(read).not.toHaveBeenCalled();
    state.transport.connected.mockReturnValueOnce(true);
    expect(await reconcile()).toStrictEqual(unconfirmed);
    expect(read).toHaveBeenCalledTimes(1);
    permission.mockReturnValue(false);
    expect(await reconcile()).toBeUndefined();
  });

  it.each([
    null, { ...reply, callId: 'another' }, { ...reply, state: 'retry_later' }, { ...reply, receiptAt: 'bad' },
    { ...reply, receiptAt: at(-DELIVERY_RETENTION_MS) }, { ...reply, receiptAt: at(CLOCK_SKEW_MS + 1) },
  ])('falls back to the local timestamp for an unusable reply %j', async invalid => {
    read.mockResolvedValue(invalid);
    expect(await reconcile()).toStrictEqual(unconfirmed);
  });

  it('distinguishes transport failure from a remote store error and rechecks authority on rejection', async () => {
    const failure = new DirectCallReceiptStoreError(new Error('read failed'));
    read.mockRejectedValueOnce(new Error('disconnected')).mockRejectedValue(failure);
    expect(await reconcile()).toStrictEqual(unconfirmed);
    await expect(reconcile()).rejects.toBe(failure);
    const pending = reconcile();
    permission.mockReturnValue(false);
    expect(await pending).toBeUndefined();
  });
});

describe('receiveDirectCallReceipt', () => {
  it('answers repeated reads of the matching inbound key with no private fields or retention renewal', () => {
    const original = structuredClone(receiver);
    state.deliveries.get.mockReturnValue({ inbox: [{ ...receiver, key: 'other', state: 'refused' }, receiver] });
    const receipt = { callId, state: 'delivered', receiptAt: updatedAt };
    expect(receiveDirectCallReceipt(machine.toUpperCase(), query)).toStrictEqual(receipt);
    expect(receive()).toStrictEqual(receipt);
    expect(permission).toHaveBeenCalledWith(machine, callerId, targetId, tool, true);
    expect(receiver).toStrictEqual(original);
  });

  it.each([
    null, { ...query, extra: true }, { ...query, payloadHash: 'short' }, { ...query, callerId: 'caller@host' },
    { ...query, epoch: { ...reverse, sender: 'old' } }, { ...query, epoch: { ...reverse, receiver: 'old' } },
  ])('rejects malformed or stale queries before reading storage %j', value => {
    expect(receiveDirectCallReceipt(machine, value)).toBeUndefined();
    expect(state.deliveries.get).not.toHaveBeenCalled();
  });

  it.each([
    { machine: localMachine }, { callerId: 'other' }, { targetId: 'other' }, { epoch }, { tool: 'send_message' },
    { tool: 'get_status' }, { tool: '' }, { tool: 'a'.repeat(201) }, { tool: 5 },
  ])('requires current direct mutation provenance %j', fields => {
    Object.assign(receiver.directCall!, fields);
    expect(receive()).toBeUndefined();
  });

  it('denies a stored claim for a different active peer despite matching IDs and epochs', () => {
    const other = Array(16).fill('cd').join(':');
    peers.mockReturnValue([peer, { ...peer, fingerprint: other }]);
    receiver.directCall!.machine = other;
    expect(receive()).toBeUndefined();
  });

  it('requires a matching payload, retained provenance and incoming permission', () => {
    expect(receiveDirectCallReceipt(machine, { ...query, payloadHash: 'c'.repeat(64) })).toBeUndefined();
    permission.mockReturnValueOnce(false);
    expect(receive()).toBeUndefined();
    delete receiver.directCall;
    expect(receive()).toBeUndefined();
  });

  it('shows an unsettled claim as pending only during its live execution', () => {
    receiver.state = 'claimed';
    expect(receive()).toStrictEqual(unconfirmed);
    seen.add(key);
    expect(receive()).toStrictEqual({ callId, state: 'pending', receiptAt: updatedAt });
  });

  it('does not confirm volatile delivery across queue sessions', () => {
    receiver.reason = 'runtime_queued';
    receiver.runtimeQueueSession = 'previous';
    expect(receive()).toStrictEqual(unconfirmed);
    receiver.state = 'refused';
    expect(receive()?.state).toBe('refused');
    receiver.state = 'delivered';
    receiver.runtimeQueueSession = 'live';
    expect(receive()?.state).toBe('delivered');
  });

  it('reports pending approval only while its continuation remains current and unexpired', () => {
    receiver.state = 'retry_later';
    receiver.reason = 'wake_approval_pending';
    const held = { pending: true, until: now + 1, current: vi.fn() };
    wakes.pendingWakeCalls.set(key, held);
    expect(receive()?.state).toBe('pending');
    held.current.mockImplementationOnce(() => { throw new Error('retired'); });
    expect(receive()).toStrictEqual(unconfirmed);
    held.pending = false;
    expect(receive()).toStrictEqual(unconfirmed);
    held.pending = true;
    receiver.reason = 'offline';
    expect(receive()).toStrictEqual(unconfirmed);
    receiver.reason = 'wake_approval_pending';
    held.until = now;
    expect(receive()).toStrictEqual(unconfirmed);
  });
});

it('separates a missing receipt from unavailable storage on both sides', async () => {
  state.deliveries.get.mockReturnValue({ deliveries: [], inbox: [] });
  expect(await reconcile()).toBeUndefined();
  expect(receive()).toBeUndefined();
  const cause = new Error('private disk path');
  state.deliveries.get.mockImplementation(() => { throw cause; });
  const error = { code: 'delivery_store_unavailable', cause, message: 'The direct call receipt store is unavailable. No disposition can be confirmed.' };
  await expect(reconcile()).rejects.toMatchObject(error);
  expect(receive).toThrowError(expect.objectContaining(error));
});

describe('getDelivery', () => {
  it('rechecks direct ownership and the active pairing before projecting status', () => {
    sender.directCall!.callerId = 'other';
    expect(getDelivery(callerId, callId)).toBeUndefined();
    sender.directCall!.callerId = callerId;
    peers.mockReturnValue([{ ...peer, pairingId: 'new' }]);
    expect(getDelivery(callerId, callId)).toBeUndefined();
  });

  it('checks the owner even for legacy deliveries without direct provenance', () => {
    delete sender.directCall;
    expect(getDelivery('other', callId)).toBeUndefined();
    expect(getDelivery(callerId, callId)?.state).toBe('indeterminate');
  });

  it('limits status to the owner, strips private fields and moves old failure diagnostics', () => {
    Object.assign(sender, {
      state: 'delivered', reason: 'was_offline', failureNotified: true, result: {}, context: {}, groupCall: {}, readinessRetry: true,
    });
    expect(getDelivery(callerId, callId)).toStrictEqual({
      callId, callerId, targetId: sender.targetId, tool, queuedAt: sender.queuedAt, attempts: 1, updatedAt,
      state: 'delivered', lastReason: 'was_offline',
    });
    expect(sender.reason).toBe('was_offline');
    permission.mockReturnValue(false);
    expect(getDelivery(callerId, callId)).toBeUndefined();
  });

  it('retires a pending source wake without changing historical state', () => {
    sender.state = 'retry_later';
    sender.reason = 'wake_approval_pending';
    const wake = { pending: true, expiresAt: now + 1, current: () => true };
    wakes.sourceWakeCalls.set(callId, wake);
    expect(getDelivery(callerId, callId)?.state).toBe('retry_later');
    wake.current = () => false;
    expect(getDelivery(callerId, callId)?.reason).toBe('wake_operation_retired');
    wake.current = () => true;
    wake.expiresAt = now;
    expect(getDelivery(callerId, callId)).toMatchObject({ state: 'indeterminate', reason: 'wake_operation_retired' });
    expect(sender.state).toBe('retry_later');
  });
});
