import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SettingsCommitPrecondition } from './settings-store';
import { payloadHash, type AgentCallBody, type DirectCallReceiptQuery } from './annex-agent-call-body';
import {
  deliveries, nextLifecycle, renewRuntimeQueueSession, runWith, useDeliveryStore, wakePairings,
  type AgentCallTransport, type AgentToolRunner, type DeliveryAuthorization,
} from './annex-agent-call-state';
import { createAnnexDeliveryStore, DeliveryStoreError, type DeliveryOutboxItem, type SenderDelivery } from './annex-delivery-store';
import { HELD_MESSAGE_TTL_MS, HeldMessageCapacityError } from './annex-held-delivery';
import {
  cancelHeldDelivery, cancelHeldMessageFromPeer, checkHeldMessageForPeer, heldMessageReceiptForPeer, heldMessageStatusForPeer,
  kickHeldMessages, receiveHeldMessage, startHeldMessages, stopHeldMessages,
} from './annex-held-messages';
import { nativeHeldMessageRecipient as native, type HeldMessageRecipient } from './annex-held-recipient';
import { captureHeldMessageInput, currentRemoteCaller } from './annex-remote-caller';
import * as approvals from './held-message-approval';
import { readHeldAgentIdentity } from './held-agent-identity';

const machine = Array(16).fill('bb').join(':');
const outgoing = { sender: 'ours', receiver: 'theirs' };
const incoming = { sender: 'theirs', receiver: 'ours' };
const target = { projectPath: '/workspace', namespace: 'project', identity: 'original' };
const now = Date.parse('2026-01-01T00:00Z');
const at = (offset = 0) => new Date(now + offset).toISOString();
const authority = { key: 'authenticated', assertRequest: () => {}, assertOperation: () => {} };
const current = () => {};
const config = { id: 'recipient', name: 'Builder', createdAt: at() };

function initial() {
  return {
    paired: true, pairingId: 'theirs', connected: true, connection: 1, permitted: true, direction: 1, revision: 'grant',
    registration: { projectPath: target.projectPath, nonce: 'nonce' }, process: {}, dispatcher: false,
    runtime: { kind: 'chat', isRunning: () => true, getState: () => 'idle' }, readiness: 'running',
    configs: [{ ...config }] as Array<typeof config & { disposedAt?: string }>, namespace: 'project',
    disk: [{ ...config }, { ...config, id: 'caller' }], unreadable: false,
  };
}
let state: ReturnType<typeof initial>;
const flush = vi.fn(), retry = vi.fn(), revoke = vi.fn();
vi.mock('./annex-agent-call-outbox', () => ({
  READINESS_RETRY_MS: 15_000, flushOutbox: (id: string) => flush(id), retryLater: (id: string) => retry(id),
  revokeHeldSender: (...args: unknown[]) => revoke(...args),
}));
vi.mock('../telemetry/facade', () => ({ tel: {} }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
// Only the persistence boundary is in memory. Use the real serial delivery store, claim queue and receipt consumption.
vi.mock('./settings-store', () => ({
  createSettingsStore: (_name: string, empty: unknown) => ({
    get: () => empty,
    save: async (_file: unknown, guard?: SettingsCommitPrecondition) => { await guard?.prepare(); guard?.check(); },
  }),
}));
vi.mock('./annex-identity', () => ({ getIdentity: () => undefined }));
vi.mock('./annex-network-membership', () => ({ ownPairing: () => ({ id: 'ours' }) }));
vi.mock('./annex-peers', () => ({
  listPeers: () => state.paired ? [{ fingerprint: machine, pairingId: state.pairingId, role: 'member', kind: 'desktop', alias: 'Studio' }] : [],
  trustOf: () => state.pairingId,
}));
vi.mock('./connection-grants-store', () => ({ connectionAuthority: () => state.direction }));
vi.mock('./clubhouse-mcp/grant-check', () => ({ remoteDirectionPermits: () => state.permitted }));
vi.mock('./agent-grants-store', () => ({ getAgentGrantRevision: () => state.revision }));
vi.mock('./project-store', () => ({ peekProjects: async () => [{ path: target.projectPath }] }));
vi.mock('./agent-config', () => ({
  peekDurableConfigs: async () => state.configs, peekCachedDurableConfig: () => state.configs[0],
}));
const primaryRead = vi.fn();
vi.mock('./read-only-agent-target-witness', () => ({
  readReadOnlyLaunchAgentPrimary: () => {
    primaryRead();
    if (state.unreadable) throw new Error('unreadable');
    return { rootNamespace: state.namespace, raw: state.disk };
  },
}));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: () => state.registration } }));
vi.mock('./agent-runtime/registry', () => ({ getAgentRuntime: () => state.runtime }));
vi.mock('./pty-manager', () => ({ processIdentity: () => state.process }));
vi.mock('./clubhouse-mcp/tools/agent-lifecycle', () => ({ agentInputReadiness: () => state.readiness }));
vi.mock('./clubhouse-mcp/tools/dispatcher-delivery', () => ({ isDispatcherTarget: () => state.dispatcher }));
vi.mock('./agent-input-ready', () => ({ onAgentInputReady: () => () => {} }));

function message(offset = 0, epoch = incoming): AgentCallBody {
  return {
    v: 1, callId: 'first', epoch, from: { agentId: 'caller', name: 'Sender', projectName: 'Team' }, to: 'recipient',
    tool: 'send_message', args: { message: 'hello', hold_if_sleeping: true }, heldMessage: { version: 1, issuedAt: at(offset) },
  };
}
const queryFor = (body: AgentCallBody) => ({
  callId: body.callId, callerId: body.from.agentId, targetId: body.to, payloadHash: payloadHash(body), epoch: body.epoch!,
});
const confirmation = (query: DirectCallReceiptQuery) => ({
  status: 200, body: { version: 1, callId: query.callId, payloadHash: query.payloadHash, allowed: true },
});
const check = vi.fn<NonNullable<AgentCallTransport['checkHeldMessage']>>();
const authorize = vi.fn<(item: DeliveryOutboxItem) => Promise<DeliveryAuthorization>>();
const run = vi.fn<AgentToolRunner>();
const inspect = vi.fn<HeldMessageRecipient['inspect']>();
let notify: (id: string) => void;
let unsubscribe: () => void;
let ready: boolean;
let valid: boolean;
const originalStore = deliveries;
beforeEach(() => {
  vi.useFakeTimers({ now });
  state = initial();
  ready = false;
  valid = true;
  check.mockImplementation(async (_machine, query) => confirmation(query));
  authorize.mockResolvedValue({ allowed: true });
  run.mockResolvedValue({ content: [] });
  inspect.mockResolvedValue(target);
  useDeliveryStore(createAnnexDeliveryStore());
  runWith({
    transport: {
      connected: () => state.connected, connectionGeneration: () => state.connection, checkHeldMessage: check,
      machineName: () => 'Studio', onConnected: () => () => {}, post: vi.fn(), supportsDurableDelivery: async () => true,
    },
    runTool: run, describeLocalAgent: async () => ({ name: 'Builder' }), authorizeQueuedCall: authorize,
  });
  unsubscribe = startHeldMessages({
    inspect, ready: () => ready, current: () => valid,
    onReady: listener => { notify = listener; return () => {}; },
  });
});
// Drain microtasks from kickHeldMessages without advancing to the next retry.
const settle = () => vi.advanceTimersByTimeAsync(0);
afterEach(async () => {
  unsubscribe();
  stopHeldMessages();
  await settle();
  runWith({});
  useDeliveryStore(originalStore);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('native held recipient', () => {
  const id = 'recipient';
  it('requires a live durable config, a readable primary and a non-Dispatcher target', async () => {
    expect(await native.inspect(id)).toMatchObject({ projectPath: target.projectPath, namespace: 'project', identity: expect.any(String) });
    state.configs = [{ ...config, id: 'different' }];
    expect(await native.inspect(id)).toBeNull();
    state.configs = [{ ...config, disposedAt: at() }];
    expect(await native.inspect(id)).toBeNull();
    state.configs = [config];
    state.unreadable = true;
    expect(await native.inspect(id)).toBeNull();
    state.unreadable = false;
    const saved = (await native.inspect(id))!;
    state.dispatcher = true;
    expect(await native.inspect(id)).toBeNull();
    expect(native.current(id, saved)).toBe(false);
    expect(native.ready(id)).toBe(false);
  });
  it('checks cache and registration even asleep and requires matching primary evidence for input', async () => {
    const saved = (await native.inspect(id))!;
    expect(native.current(id, saved)).toBe(true);
    state.unreadable = true;
    expect(native.current(id, saved, false)).toBe(true);
    expect(native.current(id, saved)).toBe(false);
    state.unreadable = false;
    state.namespace = 'replacement';
    expect(native.current(id, saved)).toBe(false);
    state.registration.projectPath = '/different';
    expect(native.current(id, saved, false)).toBe(false);
    state.registration.projectPath = target.projectPath;
    state.configs = [{ ...config, createdAt: at(1) }];
    expect(native.current(id, saved, false)).toBe(false);
  });
  it('requires both input readiness and a live runtime, excluding unsafe chat states', () => {
    expect(native.ready(id)).toBe(true);
    state.readiness = 'sleeping';
    expect(native.ready(id)).toBe(false);
    state.readiness = 'running';
    state.runtime.isRunning = () => false;
    expect(native.ready(id)).toBe(false);
    state.runtime.isRunning = () => true;
    for (const phase of ['starting', 'sleeping', 'error']) {
      state.runtime.getState = () => phase;
      expect(native.ready(id)).toBe(false);
    }
    state.runtime.kind = 'pty';
    expect(native.ready(id)).toBe(true);
  });
});

const receive = (body = message()) => receiveHeldMessage(machine, body, authority);
const record = () => deliveries.get().inbox[0];
const status = (query = queryFor(message())) => heldMessageStatusForPeer(machine, query);
async function hold(body = message()) {
  expect(await receive(body)).toMatchObject({ delivery: { state: 'retry_later', reason: 'sleeping_held' } });
  await settle();
}
async function wake() { ready = true; notify('recipient'); await settle(); }

describe('receiver admission and delivery', () => {
  it('requires a request witness, held intent and current pairing, with no fallback to ordinary input', async () => {
    for (const attempt of [
      () => receiveHeldMessage(machine, message(), { ...authority, key: '' }),
      () => receive({ ...message(), heldMessage: undefined }),
      () => receive({ ...message(), epoch: { ...incoming, sender: 'legacy' } }),
    ]) expect(await attempt()).toMatchObject({ status: 403, error: 'held_message_unavailable' });
    expect(inspect).not.toHaveBeenCalled();
    inspect.mockResolvedValueOnce(null);
    expect(await receive()).toMatchObject({ status: 403, error: 'held_target_unavailable' });
    inspect.mockImplementationOnce(async () => { state.pairingId = 'new'; return target; });
    expect(await receive()).toMatchObject({ status: 403, error: 'held_message_unavailable' });
    state.pairingId = 'theirs';
    valid = false;
    expect(await receive()).toMatchObject({ status: 403, error: 'held_message_unavailable' });
    expect(deliveries.get().inbox).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  it('rejects expiry and excess skew before inspection, capping accepted future dates at one local day', async () => {
    for (const offset of [-HELD_MESSAGE_TTL_MS, 300_001]) {
      expect(await receive(message(offset))).toMatchObject({ status: 403, error: 'held_message_expired' });
    }
    expect(inspect).not.toHaveBeenCalled();
    await hold(message(300_000));
    expect(record().heldCall?.expiresAt).toBe(at(86_400_000));
    stopHeldMessages();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('expires a sleeping hold before the next readiness retry and drops its status identity', async () => {
    const body = message(1_000 - HELD_MESSAGE_TTL_MS);
    await hold(body);
    await vi.advanceTimersByTimeAsync(999);
    expect(status(queryFor(body))?.state).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(record()).toMatchObject({ state: 'refused', reason: 'held_message_expired' });
    expect(record().heldCall).toBeUndefined();
    expect(check).not.toHaveBeenCalled();
  });

  it('maps a full store to capacity and an unreadable store to an unavailable hold', async () => {
    const update = vi.spyOn(deliveries, 'update');
    update.mockRejectedValueOnce(new DeliveryStoreError('delivery_store_full', 'full'));
    expect(await receive()).toMatchObject({ status: 429, error: 'held_message_capacity' });
    update.mockRejectedValueOnce(new DeliveryStoreError('delivery_store_unreadable', 'unreadable'));
    expect(await receive()).toMatchObject({ status: 403, error: 'held_message_unavailable' });
    expect(deliveries.get().inbox).toEqual([]);
  });

  it('maps the queue\'s typed capacity refusal to 429, and never an error that only spells its code', async () => {
    const update = vi.spyOn(deliveries, 'update');
    update.mockRejectedValueOnce(new HeldMessageCapacityError());
    expect(await receive()).toMatchObject({ status: 429, error: 'held_message_capacity' });
    update.mockRejectedValueOnce(new Error('held_message_capacity'));
    expect(await receive()).toMatchObject({ status: 403, error: 'held_message_unavailable' });
    expect(deliveries.get().inbox).toEqual([]);
  });

  it('waits offline, retries readiness, and scopes input authority to one exact attempt', async () => {
    let input: (() => void) | undefined;
    let caller: ReturnType<typeof currentRemoteCaller>;
    let authorized = false;
    run.mockImplementation(async (_tool, id, _sender, args) => {
      caller = currentRemoteCaller();
      input = captureHeldMessageInput(id, args);
      input!();
      authorized = true;
      return { content: [] };
    });
    await hold();
    expect(await receive({ ...message(), args: { ...message().args, message: 'other' } })).toMatchObject({ status: 400, error: 'idempotency_conflict' });
    state.connected = false;
    await wake();
    expect(record().state).toBe('retry_later');
    state.connected = true;
    await vi.advanceTimersByTimeAsync(14_999);
    expect(check).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledWith(machine, queryFor(message()));
    expect(authorized).toBe(true);
    expect(caller).toMatchObject({ agentId: 'caller', machineId: machine, machineName: 'Studio', targetName: 'Builder', projectName: 'Team', deliveryId: 'first' });
    expect(input).toThrow('held_message_authority_retired');
    expect(run).toHaveBeenCalledWith('send_message', 'recipient', `caller@${machine}`, message().args);
    expect(record().heldMessage).toBeUndefined();
    expect(await receive()).toMatchObject({ delivery: { state: 'delivered' } });
    expect(run).toHaveBeenCalledOnce();
  });

  it('reports a live claim as pending and a lost runtime queue as indeterminate', async () => {
    await hold();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    run.mockImplementation(async () => { await gate; return { content: [], annexDelivery: { state: 'delivered', reason: 'runtime_queued' } }; });
    try {
      await wake();
      expect(record().state).toBe('claimed');
      expect(status()?.state).toBe('pending');
      expect(await receive()).toMatchObject({ delivery: { state: 'retry_later', reason: 'held_delivery_in_flight' } });
    } finally { release(); await settle(); }
    expect(status()?.state).toBe('delivered');
    renewRuntimeQueueSession();
    expect(status()?.state).toBe('indeterminate');
    expect(run).toHaveBeenCalledOnce();
  });

  it.each([
    ['status', 500, {}], ['version', 200, { version: 2 }], ['id', 200, { callId: 'other' }],
    ['digest', 200, { payloadHash: 'other' }], ['permission', 200, { allowed: 'true' }], ['revocation', 403, {}],
  ] as const)('refuses a mismatched sender response (%s) without retrying input', async (_name, code, change) => {
    await hold();
    check.mockResolvedValueOnce({ status: code, body: { ...confirmation(queryFor(message())).body, ...change } });
    await wake();
    kickHeldMessages();
    await settle();
    expect(record()).toMatchObject({ state: 'refused', reason: code === 403 ? 'authorization_revoked' : 'held_source_unavailable' });
    expect(check).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ['pairing lifetime', () => wakePairings.renew(machine)],
    ['connection', () => { state.connection++; }],
    ['direction', () => { state.direction++; }],
    ['permission', () => { state.permitted = false; }],
    ['recipient', () => { valid = false; }],
    ['registration nonce', () => { state.registration.nonce = 'replacement'; }],
    ['chat runtime', () => { state.runtime = { ...state.runtime }; }],
    ['pty process', () => { state.process = {}; }],
  ] as const)('rechecks the %s after sender authorization', async (name, retire) => {
    if (name === 'pty process') state.runtime.kind = 'pty';
    await hold();
    check.mockImplementationOnce(async (_machine, query) => { retire(); return confirmation(query); });
    await wake();
    expect(check).toHaveBeenCalledOnce();
    expect(record()).toMatchObject({ state: 'refused', reason: 'authorization_revoked' });
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses a different saved recipient before disclosing a claim to the sender', async () => {
    await hold();
    inspect.mockResolvedValueOnce({ ...target, identity: 'other' });
    await wake();
    expect(record()).toMatchObject({ state: 'refused', reason: 'authorization_revoked' });
    expect(check).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });
});

describe('authenticated cancellation, receipt and status', () => {
  const query = queryFor(message());
  it('checks both epoch halves and the digest and cancels only the original pair', async () => {
    await hold();
    for (const epoch of [{ ...incoming, sender: 'other' }, { ...incoming, receiver: 'other' }]) {
      const stale = { ...query, epoch };
      expect(heldMessageReceiptForPeer(machine, stale)).toBeUndefined();
      expect(status(stale)).toBeUndefined();
      await expect(cancelHeldMessageFromPeer(machine, stale, current)).rejects.toThrow('held_message_unavailable');
    }
    const other = { ...query, payloadHash: 'a'.repeat(64) };
    expect(heldMessageReceiptForPeer(machine, other)).toBeUndefined();
    for (const wrong of [other, { ...query, callerId: 'other' }, { ...query, targetId: 'other' }]) {
      expect(status(wrong)).toBeUndefined();
      expect(await cancelHeldMessageFromPeer(machine, wrong, current)).toBe('unknown');
    }
    expect(status()).toEqual({ callId: 'first', state: 'pending', receiptAt: at() });
    expect(await cancelHeldMessageFromPeer(machine, query, current)).toBe('cancelled');
    expect(heldMessageReceiptForPeer(machine, query)).toMatchObject({ state: 'refused', reason: 'sender_cancelled' });
    await wake();
    expect(run).not.toHaveBeenCalled();
  });

  it('withholds status without permission and at the exact deadline even before cleanup', async () => {
    await hold();
    state.permitted = false;
    expect(status()).toBeUndefined();
    state.permitted = true;
    vi.setSystemTime(now + HELD_MESSAGE_TTL_MS);
    expect(record().heldCall).toBeDefined();
    expect(status()).toBeUndefined();
    expect(check).not.toHaveBeenCalled();
  });
});

async function queueSender(ask = false) {
  const body = message(0, outgoing);
  const item: DeliveryOutboxItem = {
    id: body.callId, machine, body, queuedAt: at(), heldSender: readHeldAgentIdentity(target.projectPath, 'caller')!,
  };
  if (ask) {
    const issue = await approvals.heldMessageApprovalFactory({
      approval: { requestId: 'approved', scope: { context: 'held', asks: [{ action: 'agent.message', where: 'connected' }] } },
      context: 'held', callerId: 'caller', projectPath: target.projectPath, targetId: `recipient@${machine}`, args: body.args,
      current: () => true, policy: async () => ({ revision: state.revision, grants: [], connection: state.direction }),
    });
    item.heldApprovalReceipt = issue(item);
  }
  const status: SenderDelivery = {
    callId: item.id, callerId: 'caller', targetId: `recipient@${machine}`, tool: body.tool, heldMessage: body.heldMessage,
    queuedAt: at(), updatedAt: at(), attempts: 1, state: 'retry_later', payloadHash: payloadHash(body),
  };
  await deliveries.update(file => { file.outbox.push(item); file.deliveries.push(status); });
  return item;
}
const changeSender = (change: (item: DeliveryOutboxItem) => void) => deliveries.update(file => change(file.outbox[0]));

describe('sender authorization and publication', () => {
  const query = queryFor(message(0, outgoing));
  const verify = (raw: unknown = query) => checkHeldMessageForPeer(machine, raw, current);

  it('refuses unrelated queries before grant evaluation without revoking the real hold', async () => {
    await queueSender();
    for (const wrong of [
      null, { ...query, callerId: 'other' }, { ...query, targetId: 'other' }, { ...query, callId: 'other' },
      { ...query, epoch: incoming }, { ...query, payloadHash: '0'.repeat(64) },
    ]) expect(await verify(wrong)).toBe(false);
    state.paired = false;
    expect(await verify()).toBe(false);
    state.paired = true;
    await changeSender(item => { item.machine = Array(16).fill('cc').join(':'); });
    expect(await verify()).toBe(false);
    expect(authorize).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
  });

  it('revokes a re-paired or expired hold without asking the grant owner', async () => {
    const item = await queueSender();
    state.pairingId = 'replacement';
    expect(await verify()).toBe(false);
    expect(revoke).toHaveBeenCalledWith(item);
    state.pairingId = 'theirs';
    vi.setSystemTime(now + HELD_MESSAGE_TTL_MS);
    expect(await verify()).toBe(false);
    expect(revoke).toHaveBeenCalledWith(item, 'held_message_expired');
    expect(authorize).not.toHaveBeenCalled();
  });

  it('consumes an Ask receipt once across concurrent callbacks and never authorizes spent input', async () => {
    await queueSender(true);
    const decisions = await Promise.all([verify(), verify()]);
    expect(decisions.sort()).toEqual([false, true]);
    const saved = deliveries.get().outbox[0];
    expect(saved.heldApprovalSpent).toBe(true);
    expect(saved.heldApprovalReceipt).toBeUndefined();
    expect(await verify()).toBe(false);
    expect(authorize).toHaveBeenCalledTimes(2);
  });

  it('rejects changed saved policy before consuming the receipt', async () => {
    await queueSender(true);
    Object.assign(state.disk[1], { parentAgentId: 'changed' });
    expect(await verify()).toBe(false);
    expect(revoke).toHaveBeenCalledOnce();
    expect(deliveries.get().outbox[0].heldApprovalSpent).toBeUndefined();
  });

  it.each(['denied', 'unreadable', 'revision', 'identity'])('revokes on %s during the grant check', async reason => {
    const item = await queueSender();
    primaryRead.mockClear();
    authorize.mockImplementationOnce(async () => {
      if (reason === 'unreadable') throw new Error('unreadable');
      if (reason === 'denied') return { allowed: false, reason: 'removed' };
      if (reason === 'revision') state.revision = 'new';
      if (reason === 'identity') state.namespace = 'other';
      return { allowed: true };
    });
    expect(await verify()).toBe(false);
    expect(revoke).toHaveBeenCalledWith(item);
    if (reason !== 'identity') expect(primaryRead).not.toHaveBeenCalled();
  });

  it('refuses publication when authority retires as the approved transaction returns', async () => {
    await queueSender(true);
    const consume = approvals.consumeHeldMessageApproval;
    vi.spyOn(approvals, 'consumeHeldMessageApproval').mockImplementationOnce(async (...args) => {
      const consumed = await consume(...args);
      state.direction++;
      return consumed;
    });
    const bind = vi.fn();
    expect(await checkHeldMessageForPeer(machine, query, current, bind)).toBe(false);
    expect(deliveries.get().outbox[0].heldApprovalSpent).toBe(true);
    expect(bind).not.toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledOnce();
  });

  it.each([
    ['lifecycle', nextLifecycle], ['revision', () => { state.revision = 'new'; }],
    ['identity', () => { state.namespace = 'replacement'; }], ['connection', () => { state.direction++; }],
    ['expiry', () => { vi.setSystemTime(now + HELD_MESSAGE_TTL_MS); }],
    ['cancellation', () => changeSender(item => { item.heldCancellation = true; })],
  ] as const)('keeps the original %s fence through final publication after consumption', async (_name, retire) => {
    await queueSender(true);
    let publish!: () => void;
    expect(await checkHeldMessageForPeer(machine, query, current, check => { publish = check; })).toBe(true);
    expect(publish).not.toThrow();
    await retire();
    expect(publish).toThrow('held_message_authority_retired');
  });
});

describe('local cancellation', () => {
  const cancel = (caller = 'caller') => cancelHeldDelivery(caller, 'first', current);
  it('removes approval and persists cancellation before flushing, preventing a fresh authorization', async () => {
    const item = await queueSender(true);
    expect((await cancel('other')).isError).toBe(true);
    expect(flush).not.toHaveBeenCalled();
    let atFlush: DeliveryOutboxItem | undefined;
    flush.mockImplementationOnce(() => { atFlush = deliveries.get().outbox[0]; });
    const result = await cancel();
    expect(JSON.parse(result.content[0].text!)).toMatchObject({ delivery_id: 'first', status: 'cancelling' });
    expect(atFlush).toMatchObject({ heldCancellation: true, heldCancellationReason: 'sender_cancelled' });
    expect(atFlush).not.toHaveProperty('heldApprovalReceipt');
    expect(await checkHeldMessageForPeer(machine, queryFor(item.body), current)).toBe(false);
    expect(authorize).not.toHaveBeenCalled();
  });

  it('retires an in-progress cancellation on restart, then schedules an offline retry', async () => {
    await queueSender();
    state.connected = false;
    const pending = cancel();
    nextLifecycle();
    await expect(pending).rejects.toThrow('held_cancellation_retired');
    expect(deliveries.get().outbox[0].heldCancellation).toBeUndefined();
    expect(retry).not.toHaveBeenCalled();
    await cancel();
    expect(retry).toHaveBeenCalledWith(machine);
    expect(flush).not.toHaveBeenCalled();
  });

  it.each([
    ['delivered', undefined, 'too_late'], ['refused', 'sender_cancelled', 'cancelled'], ['expired', undefined, 'expired'],
    ['refused', 'authorization_revoked', 'not_delivered'], ['indeterminate', undefined, 'unknown'],
  ] as const)('reports %s (%s) only to the original sender', async (state, reason, expected) => {
    await queueSender();
    await deliveries.update(file => { file.outbox = []; Object.assign(file.deliveries[0], { state, reason }); });
    expect((await cancel('other')).isError).toBe(true);
    expect(JSON.parse((await cancel()).content[0].text!)).toMatchObject({ delivery_id: 'first', status: expected });
    expect(flush).not.toHaveBeenCalled();
  });
});
