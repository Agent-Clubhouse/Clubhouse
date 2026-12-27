import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { payloadHash, type AgentCallBody } from './annex-agent-call-body';
import { OUTBOX_MAX_PER_MACHINE, OUTBOX_MAX_TOTAL } from './annex-agent-call-limits';
import {
  expireHeldSourceMessages, flushOutbox, notifyFailures, queue, queuedResult, resetOutbox,
  retryLater, revokeHeldSender, useReconnect, waitingFor,
} from './annex-agent-call-outbox';
import {
  type AgentCallTransport, type DeliveryAuthorization, deliveries, nextLifecycle, runWith, service, useDeliveryStore,
} from './annex-agent-call-state';
import {
  createAnnexDeliveryStore, DELIVERY_MAX_AGE_MS, DELIVERY_MAX_RESULT_BYTES, type AnnexDeliveryStore, type DeliveryFile,
} from './annex-delivery-store';
import { HELD_MESSAGE_TTL_MS } from './annex-held-delivery';
import { textResult } from './clubhouse-mcp/tool-result';
import { bindCreatedRecords } from './pairing-bindings';
import { deferred } from './timing';

const peer = vi.hoisted(() => ({ base: '', member: true, active: true, current: true, epoch: 'remote' }));
vi.mock('electron', () => ({ app: { getPath: () => peer.base, isPackaged: false } }));
vi.mock('./annex-agent-call-peers', () => ({
  AGENT_CALL_VERSION: 1, pairedPeerLifetimes: () => ({}), selfFingerprint: () => 'local',
  outgoingEpoch: () => ({ sender: 'local', receiver: peer.epoch }), isNetworkComputer: () => peer.member,
}));
vi.mock('./pairing-bindings', () => ({
  bindCreatedRecords: vi.fn(), recordActive: () => peer.active, capturePairing: () => () => peer.current,
}));
vi.mock('./clubhouse-mcp/grant-check', () => ({ isConfigurationReadTool: () => false }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));
vi.mock('../telemetry/facade', () => ({ tel: { exception: vi.fn() } }));

const machine = 'studio';
const target = 'recipient@studio';
const initial = deliveries;
const iso = (offset = 0) => new Date(Date.now() + offset).toISOString();
const message = (callId = 'one', overrides: Partial<AgentCallBody> = {}): AgentCallBody => ({
  callId, v: 1, from: { agentId: 'sender', name: 'Sender' }, to: 'recipient', tool: 'send_message',
  epoch: { sender: 'local', receiver: 'remote' }, context: { rootId: callId, depth: 0 }, args: { message: 'hello' }, ...overrides,
});
const held = (id = 'one') => message(id, { heldMessage: { version: 1, issuedAt: iso() }, args: { message: 'hello', hold_if_sleeping: true } });
const enqueue = (body = message()) => queue(machine, body, target, undefined, () => true);
const status = (id = 'one') => deliveries.get().deliveries.find(d => d.callId === id)!;
const receipt = (callId: unknown, state = 'delivered', reason?: string, result = textResult('accepted')) => ({
  status: 200, body: { delivery: { callId, state, reason, receiptAt: iso() }, result },
});
const post = vi.fn<AgentCallTransport['post']>();
const read = vi.fn<NonNullable<AgentCallTransport['readDeliveryReceipt']>>();
const capable = vi.fn<AgentCallTransport['supportsDurableDelivery']>();
const connected = vi.fn<AgentCallTransport['connected']>();
const authorize = vi.fn<() => Promise<DeliveryAuthorization>>();
const retry = { scheduleRetry: vi.fn(), cancelRetry: vi.fn(), cancelAllRetries: vi.fn(), unsubscribe: vi.fn(), hasRetry: vi.fn() };
let generation: number;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  Object.assign(peer, { member: true, current: true, active: true, epoch: 'remote' });
  generation = 1;
  let file: DeliveryFile = { version: 1, inbox: [], outbox: [], deliveries: [] };
  const store: AnnexDeliveryStore = {
    get: () => structuredClone(file), clearForTesting: vi.fn(),
    update: async (edit, _now, guard) => {
      const draft = structuredClone(file);
      edit(draft);
      if (guard) { await guard.prepare(); guard.check(); }
      file = draft;
    },
  };
  useDeliveryStore(store);
  authorize.mockResolvedValue({ allowed: true });
  connected.mockReturnValue(true);
  capable.mockResolvedValue(true);
  post.mockImplementation(async (_machine, _path, body) => receipt(body.callId));
  runWith({
    authorizeQueuedCall: authorize,
    transport: {
      connected, post, readDeliveryReceipt: read, machineName: vi.fn(), onConnected: vi.fn(),
      supportsDurableDelivery: capable, supportsHeldMessages: async () => true, connectionGeneration: () => generation,
    },
  });
  retry.hasRetry.mockImplementation(() => retry.scheduleRetry.mock.calls.length > 0);
  useReconnect(retry);
});

afterEach(() => {
  resetOutbox();
  useReconnect(undefined);
  runWith({});
  useDeliveryStore(initial);
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (peer.base) fs.rmSync(peer.base, { force: true, recursive: true });
  peer.base = '';
});

describe('durable outbox admission', () => {
  it('commits one original intent across racing keys, recovers after reopen and rejects different input', async () => {
    peer.base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'annex-outbox-')));
    useDeliveryStore(createAnnexDeliveryStore());
    const args = { message: 'hi', idempotency_key: 'key' };
    const first = message('one', { args });
    expect(await Promise.all([enqueue(first), enqueue(message('two', { args }))])).toEqual(['one', 'one']);
    expect(bindCreatedRecords).toHaveBeenCalledExactlyOnceWith('delivery', [{ key: 'one', peers: [machine] }]);
    useDeliveryStore(createAnnexDeliveryStore());
    expect(waitingFor(machine)).toEqual([{ id: 'one', machine, body: first, queuedAt: iso() }]);
    expect(deliveries.get().deliveries).toMatchObject([{
      callId: 'one', callerId: 'sender', targetId: target, attempts: 0, state: 'queued',
      payloadHash: payloadHash(first), context: first.context, queuedAt: iso(),
    }]);
    await expect(enqueue(message('three', { args: { ...args, message: 'changed' } }))).rejects.toThrow('idempotency_conflict');
    await flushOutbox(machine);
    useDeliveryStore(createAnnexDeliveryStore());
    expect(waitingFor(machine)).toEqual([]);
    expect(status()).toMatchObject({ state: 'delivered', attempts: 1, result: textResult('accepted') });
    expect(await enqueue(message('four', { args }))).toBe('one');
    expect(waitingFor(machine)).toEqual([]);
  });

  it.each(['machine', 'total'])('allows the last %s slot, then only accepts replays', async scope => {
    const cap = scope === 'machine' ? OUTBOX_MAX_PER_MACHINE : OUTBOX_MAX_TOTAL;
    await deliveries.update(file => {
      file.outbox = Array.from({ length: cap - 1 }, (_, i) => ({
        machine: scope === 'machine' ? machine : 'peer-' + i, id: String(i), body: message(String(i)), queuedAt: iso(),
      }));
    });
    await enqueue();
    await expect(enqueue(message('overflow'))).rejects.toThrow('Too many messages');
    expect(await enqueue()).toBe('one');
    expect(deliveries.get().outbox).toHaveLength(cap);
    expect(deliveries.get().deliveries).toHaveLength(1);
  });

  it('publishes neither record if binding, held authority or the final commit check fails', async () => {
    vi.mocked(bindCreatedRecords).mockImplementationOnce(() => { throw new Error('unpaired'); });
    await expect(enqueue()).rejects.toThrow('unpaired');
    await expect(queue(machine, held(), target)).rejects.toThrow('sender authority');
    const current = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false);
    await expect(queue(machine, message(), target, { current, authorization: { policyHash: 'policy' } })).rejects.toThrow('sender authority');
    expect(deliveries.get()).toMatchObject({ outbox: [], deliveries: [] });
  });

  it.each(['delivered', 'refused', 'expired', 'indeterminate'] as const)('reports %s even if the retained answer is missing', async state => {
    await enqueue();
    await deliveries.update(file => { file.deliveries[0].state = state; file.outbox = []; });
    const answer = queuedResult('one', 'Original call.');
    expect(!!answer.isError).toBe(state !== 'delivered');
    expect(JSON.parse(answer.content[0].text)).toMatchObject({ status: state, delivery_id: 'one' });
  });
});

describe('lane ordering and retry deadlines', () => {
  it('checks each busy lane without copying retained history or the whole waiting queue', async () => {
    peer.base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'annex-retry-')));
    useDeliveryStore(createAnnexDeliveryStore());
    await deliveries.update(file => {
      for (let i = 0; i < 520; i++) {
        const body = message(String(i), { to: 'recipient-' + i });
        const record = {
          callId: body.callId, callerId: body.from.agentId, targetId: body.to + '@' + machine, tool: body.tool,
          queuedAt: iso(), updatedAt: iso(), attempts: 1, payloadHash: payloadHash(body),
        };
        if (i < 500) {
          file.deliveries.push({ ...record, state: 'delivered', result: textResult('accepted') });
        } else {
          file.deliveries.push({ ...record, state: 'retry_later', nextAttemptAt: iso(30_000) });
          file.outbox.push({ id: body.callId, machine, body, queuedAt: iso() });
        }
      }
    });
    const before = deliveries.get();
    const clone = vi.spyOn(globalThis, 'structuredClone');
    await flushOutbox(machine);
    expect(authorize).toHaveBeenCalledTimes(20);
    expect(retry.scheduleRetry).toHaveBeenCalledTimes(20);
    expect(retry.scheduleRetry).toHaveBeenLastCalledWith(machine, 30_000, { keepEarlier: true });
    expect(post).not.toHaveBeenCalled();
    expect(clone).not.toHaveBeenCalledWith(expect.objectContaining({ deliveries: expect.any(Array) }));
    expect(clone).not.toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ body: expect.anything() })]));
    clone.mockRestore();
    expect(deliveries.get()).toEqual(before);
  });

  it('keeps FIFO for one pair while allowing both a different sender and another target through', async () => {
    await enqueue();
    await enqueue(message('two'));
    await enqueue(message('three', { from: { agentId: 'second', name: 'Second' } }));
    await enqueue(message('four', { to: 'elsewhere' }));
    post.mockRejectedValueOnce(new Error('offline'));
    await flushOutbox(machine);
    expect(post.mock.calls.map(c => c[2].callId)).toEqual(['one', 'three', 'four']);
    expect(status()).toMatchObject({ state: 'retry_later', attempts: 1, reason: 'transport_unavailable', nextAttemptAt: iso(60_000) });
    expect(status('two').attempts).toBe(0);
    vi.advanceTimersByTime(59_999);
    await flushOutbox(machine);
    expect(post).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(1);
    post.mockResolvedValueOnce({ status: 429, body: {} });
    await flushOutbox(machine);
    expect(status()).toMatchObject({ attempts: 2, nextAttemptAt: iso(120_000) });
    vi.advanceTimersByTime(120_000);
    await flushOutbox(machine);
    expect(post.mock.calls.slice(-2).map(c => c[2].callId)).toEqual(['one', 'two']);
    expect(status().nextAttemptAt).toBeUndefined();
    expect(retry.cancelRetry).toHaveBeenCalledWith(machine);
  });

  it('serializes concurrent flushes and rechecks a disconnected first pass', async () => {
    await enqueue();
    connected.mockReturnValueOnce(false);
    await Promise.all([flushOutbox(machine), flushOutbox(machine)]);
    expect(post).toHaveBeenCalledTimes(1);
    expect(waitingFor(machine)).toEqual([]);
    expect(retry.scheduleRetry).toHaveBeenCalledWith(machine, 60_000, { keepEarlier: true });
    expect(retry.cancelRetry).toHaveBeenCalledWith(machine);
  });

  it('preserves a sending marker and schedules recovery after a failed receipt commit despite an existing timer', async () => {
    await enqueue();
    retry.hasRetry.mockReturnValue(true);
    post.mockImplementationOnce(async () => {
      vi.spyOn(deliveries, 'update').mockRejectedValueOnce(new Error('write failed'));
      return receipt('one');
    });
    await expect(flushOutbox(machine)).rejects.toThrow('write failed');
    expect(status()).toMatchObject({ state: 'sending', attempts: 1 });
    expect(retry.scheduleRetry).toHaveBeenCalledWith(machine, 60_000, { keepEarlier: true });
    await flushOutbox(machine);
    expect(post.mock.calls.map(c => c[2].callId)).toEqual(['one', 'one']);
    expect(status().state).toBe('delivered');
  });

  it.each([
    [500, 'server', 0, 'retry_later'], [404, 'unavailable', 0, 'retry_later'], [404, 'missing', 0, 'refused'],
    [403, 'not_connected', 599_999, 'retry_later'], [403, 'not_connected', 600_000, 'refused'],
    [300, 'redirect', 0, 'refused'], [299, 'no_receipt', 0, 'indeterminate'],
  ] as const)('classifies HTTP %i %s at age %i', async (code, error, age, state) => {
    await enqueue();
    vi.advanceTimersByTime(age);
    post.mockResolvedValue({ status: code, body: { error } });
    await flushOutbox(machine);
    expect(status().state).toBe(state);
    expect(waitingFor(machine)).toHaveLength(state === 'retry_later' ? 1 : 0);
  });

  it.each([[0, 15_000], [120_000, 30_000], [24 * 3_600_000, 3_600_000]])('grows explicit readiness waits at age %i', async (age, delay) => {
    await enqueue();
    vi.advanceTimersByTime(age);
    post.mockResolvedValue({ ...receipt('one', 'retry_later', 'target_not_ready'), status: 409 });
    await flushOutbox(machine);
    expect(status()).toMatchObject({ state: 'retry_later', readinessRetry: true, nextAttemptAt: iso(delay) });
    expect(retry.scheduleRetry).toHaveBeenCalledWith(machine, delay, { keepEarlier: true });
  });

  it.each(['negotiation', 'reconnected', 'notReady', 'revoked', 'pairing'] as const)('rechecks %s before POST and accounts for unsent attempts', async change => {
    await enqueue();
    capable.mockImplementationOnce(async () => {
      if (change === 'negotiation' || change === 'reconnected') generation++;
      if (change === 'negotiation') throw new Error('lost negotiation');
      if (change === 'pairing') peer.current = false;
      if (change === 'notReady' || change === 'revoked') authorize.mockResolvedValue({ allowed: false, reason: 'blocked', ...(change === 'notReady' && { notReady: true }) });
      return true;
    });
    await flushOutbox(machine);
    expect(post).not.toHaveBeenCalled();
    if (change === 'pairing' || change === 'revoked') {
      expect(status()).toMatchObject({ state: 'refused', reason: change === 'pairing' ? 'pairing_changed' : 'authorization_revoked' });
    } else {
      const reason = { negotiation: 'capability_check_unavailable', reconnected: 'connection_changed', notReady: 'receiver_not_ready' }[change];
      expect(status()).toMatchObject({ state: 'retry_later', reason, attempts: 0, nextAttemptAt: iso(change === 'notReady' ? 15_000 : 5_000) });
    }
  });

  it('discards a response from a previous lifecycle without scheduling retries on its replacement', async () => {
    await enqueue();
    post.mockImplementationOnce(async () => { nextLifecycle(); return receipt('one'); });
    await flushOutbox(machine);
    expect(status().state).toBe('sending');
    expect(waitingFor(machine)).toHaveLength(1);
    expect(retry.scheduleRetry).not.toHaveBeenCalled();
  });
});

describe('terminal delivery and failure notices', () => {
  it.each([
    ['legacy', 'indeterminate', 'legacy_delivery_unverified'], ['group', 'indeterminate', 'group_call_not_replayed'],
    ['member', 'refused', 'peer_revoked'], ['binding', 'refused', 'pairing_changed'],
    ['attempted', 'indeterminate', 'pairing_changed'], ['expired', 'expired', 'expired'],
    ['unsupported', 'refused', 'durable_delivery_unsupported'],
  ])('retires %s work without sending it', async (scenario, state, reason) => {
    const body = message();
    if (scenario === 'legacy') delete body.epoch;
    if (scenario === 'group') body.group = { version: 1, id: 'group', host: machine, createdAt: iso() };
    await enqueue(body);
    if (scenario === 'member') peer.member = false;
    if (scenario === 'binding') peer.active = false;
    if (scenario === 'attempted') {
      await deliveries.update(file => { file.deliveries[0].attempts = 1; });
      peer.epoch = 'renewed';
    }
    if (scenario === 'expired') vi.advanceTimersByTime(DELIVERY_MAX_AGE_MS);
    if (scenario === 'unsupported') capable.mockResolvedValue(false);
    await flushOutbox(machine);
    expect(post).not.toHaveBeenCalled();
    expect(waitingFor(machine)).toEqual([]);
    expect(status()).toMatchObject({ state, reason, failureNotified: false, result: { isError: true } });
  });

  it.each([
    ['wrong id', receipt('other'), 'missing_durable_receipt'],
    ['contradictory success', receipt('one', 'delivered', undefined, textResult('error', true)), 'invalid_durable_receipt'],
    ['interrupted', receipt('one', 'indeterminate'), 'receiver_interrupted'],
  ] as const)('never resends after %s', async (_label, response, reason) => {
    await enqueue();
    post.mockResolvedValue(response);
    await flushOutbox(machine);
    await flushOutbox(machine);
    expect(post).toHaveBeenCalledTimes(1);
    expect(status()).toMatchObject({ state: 'indeterminate', reason });
  });

  it('retains the successful receipt without an oversized tool result', async () => {
    await enqueue();
    post.mockResolvedValue(receipt('one', 'delivered', undefined, textResult('x'.repeat(DELIVERY_MAX_RESULT_BYTES))));
    await flushOutbox(machine);
    expect(status().state).toBe('delivered');
    expect(status().result?.content[0].text).toContain('too large');
    expect(status().failureNotified).toBeUndefined();
  });

  it('coalesces notices, retries a negative acknowledgement and stops after confirmation', async () => {
    await enqueue();
    post.mockResolvedValue(receipt('one', 'refused', 'denied'));
    await flushOutbox(machine);
    const gate = deferred<boolean>();
    const callback = vi.fn().mockReturnValueOnce(gate.promise).mockResolvedValue(true);
    service.onDeliveryFailure = callback;
    const first = notifyFailures(), second = notifyFailures();
    expect(first).toBe(second);
    expect(callback).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ callId: 'one', state: 'refused', reason: 'denied' }));
    gate.resolve(false);
    await first;
    expect(status().failureNotified).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(status().failureNotified).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    await notifyFailures();
    expect(callback).toHaveBeenCalledTimes(2);
  });
});

describe('held messages never reuse spent or revoked authorization', () => {
  it('bounds the retry by local expiry even offline and distinguishes spent from unused approval', async () => {
    await enqueue(held());
    await enqueue(held('two'));
    await deliveries.update(file => { file.outbox[1].heldApprovalSpent = true; });
    vi.advanceTimersByTime(HELD_MESSAGE_TTL_MS - 10);
    retryLater(machine);
    expect(retry.scheduleRetry).toHaveBeenCalledWith(machine, 10, { keepEarlier: true });
    await expireHeldSourceMessages(machine);
    expect(waitingFor(machine)).toHaveLength(2);
    vi.advanceTimersByTime(10);
    await expireHeldSourceMessages(machine);
    expect(status()).toMatchObject({ state: 'expired', reason: 'held_message_expired' });
    expect(status('two')).toMatchObject({ state: 'indeterminate', reason: 'held_delivery_unconfirmed' });
    expect(post).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('allows another held item past a confirmed hold but keeps ordinary input behind it', async () => {
    await enqueue(held());
    await enqueue(held('two'));
    await enqueue(message('three'));
    post.mockResolvedValueOnce(receipt('one', 'retry_later', 'sleeping_held'));
    await flushOutbox(machine);
    expect(status()).toMatchObject({ heldAdmitted: true, state: 'retry_later', readinessRetry: true });
    expect(status('two').state).toBe('delivered');
    expect(status('three').attempts).toBe(0);
    await flushOutbox(machine);
    expect(post.mock.calls.map(c => c[2].callId)).toEqual(['one', 'two']);
  });

  it('unblocks ordinary input if a deferred hold leaves the queue while another lane is sending', async () => {
    await enqueue(held('held'));
    await enqueue(message('ordinary'));
    await enqueue(message('other', { to: 'elsewhere' }));
    post.mockResolvedValueOnce(receipt('held', 'retry_later', 'sleeping_held'));
    post.mockImplementationOnce(async (_machine, _path, body) => {
      await deliveries.update(file => {
        file.outbox = file.outbox.filter(item => item.id !== 'held');
        file.deliveries.find(record => record.callId === 'held')!.state = 'refused';
      });
      return receipt(body.callId);
    });
    await flushOutbox(machine);
    expect(post.mock.calls.map(call => call[2].callId)).toEqual(['held', 'other', 'ordinary']);
    expect(waitingFor(machine)).toEqual([]);
  });

  it('switches to status-only after concurrent consumption and rejects mismatched or undated receipts', async () => {
    const body = held();
    await enqueue(body);
    capable.mockImplementationOnce(async () => {
      await deliveries.update(file => { file.outbox[0].heldApprovalSpent = true; });
      return true;
    });
    read.mockResolvedValueOnce({ callId: 'other', state: 'delivered', receiptAt: iso() })
      .mockResolvedValueOnce({ callId: 'one', state: 'delivered', receiptAt: 'bad' })
      .mockResolvedValueOnce({ callId: 'one', state: 'delivered', receiptAt: iso() });
    await flushOutbox(machine);
    expect(read).toHaveBeenCalledWith(machine, { callId: 'one', callerId: 'sender', targetId: 'recipient', epoch: body.epoch, payloadHash: payloadHash(body) });
    expect(waitingFor(machine)).toHaveLength(1);
    await flushOutbox(machine);
    expect(waitingFor(machine)).toHaveLength(1);
    await flushOutbox(machine);
    expect(status().state).toBe('delivered');
    expect(post).not.toHaveBeenCalled();
  });

  it('keeps cancellation durable across a late send response and an untrusted cancellation ACK', async () => {
    const body = held();
    await queue(machine, body, target, undefined, () => true, undefined, () => ({
      version: 1, intentHash: 'intent', policyHash: 'policy', connectionHash: 'link',
      grantRevision: 'revision', senderPolicyHash: 'sender', expiresAt: iso(HELD_MESSAGE_TTL_MS),
    }));
    expect(waitingFor(machine)[0].heldApprovalReceipt).toBeDefined();
    post.mockImplementationOnce(async () => {
      await revokeHeldSender(waitingFor(machine)[0]);
      return receipt('one');
    }).mockResolvedValueOnce({ status: 503, body: { state: 'cancelled' } })
      .mockResolvedValueOnce({ status: 200, body: { state: 'cancelled' } });
    await flushOutbox(machine);
    expect(status()).toMatchObject({ state: 'indeterminate', reason: 'held_revocation_pending' });
    expect(waitingFor(machine)[0].heldApprovalReceipt).toBeUndefined();
    expect(waitingFor(machine)[0].heldCancellation).toBe(true);
    await flushOutbox(machine);
    expect(post.mock.calls.map(c => c[1])).toEqual([
      '/api/v1/network/agent-call', '/api/v1/network/held-message-cancel', '/api/v1/network/held-message-cancel',
    ]);
    expect(post.mock.calls[1][2]).toEqual({ callId: 'one', callerId: 'sender', targetId: 'recipient', epoch: body.epoch, payloadHash: payloadHash(body) });
    expect(status()).toMatchObject({ state: 'refused', reason: 'authorization_revoked' });
    expect(waitingFor(machine)).toEqual([]);
  });
});
