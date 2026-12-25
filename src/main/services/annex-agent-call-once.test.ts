import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentCallBody, AgentCallOutcome } from './annex-agent-call-body';
import {
  executeIdempotentForward, executeIdempotentReceive, receiverStoreFailure, replayReceipt, seenCalls,
} from './annex-agent-call-once';
import * as state from './annex-agent-call-state';
import {
  createAnnexDeliveryStore, DELIVERY_MAX_RECORDS, DELIVERY_RETENTION_MS, type DeliveryFile, type ReceiverDelivery,
} from './annex-delivery-store';
import { textResult } from './clubhouse-mcp/tool-result';
import { deferred } from './timing';

const paths = vi.hoisted(() => ({ base: '' }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => paths.base } }));
vi.mock('./annex-agent-call-peers', () => ({ pairedPeerLifetimes: () => ({}) }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

afterEach(() => {
  seenCalls.clear();
  vi.restoreAllMocks();
  if (paths.base) fs.rmSync(paths.base, { recursive: true, force: true });
  paths.base = '';
});

const result = textResult('accepted');
const done = { result };
const refused = { status: 403 as const, error: 'forbidden', message: 'not authorized' };
const at = '2026-01-01T00:00:00.000Z';
const record: ReceiverDelivery = { key: 'peer/epoch/call', payloadHash: 'digest', state: 'delivered', createdAt: at, updatedAt: at, result };
const body: AgentCallBody = { v: 1, callId: 'call', from: { agentId: 'a', name: 'A' }, to: 'b', tool: 'send_message', args: {} };

describe('one forward attempt', () => {
  const plan = () => ({
    replay: vi.fn((): typeof result | undefined => undefined),
    admit: vi.fn(() => ({ admission: 'lease' })),
    dispatch: vi.fn(async (_lease: string) => 'uncertain'),
    settle: vi.fn(async (_outcome: string, _lease: string) => result),
    release: vi.fn(),
  });

  it.each(['replay', 'refusal'])('short-circuits a %s and releases once', async path => {
    const attempt = plan();
    const denied = textResult('denied', true);
    if (path === 'replay') attempt.replay.mockReturnValue(denied);
    const admit = vi.fn(async () => ({ result: denied }));
    expect(await executeIdempotentForward({ ...attempt, admit })).toBe(denied);
    expect(admit).toHaveBeenCalledTimes(path === 'replay' ? 0 : 1);
    expect(attempt.dispatch).not.toHaveBeenCalled();
    expect(attempt.settle).not.toHaveBeenCalled();
    expect(attempt.release).toHaveBeenCalledTimes(1);
  });

  it('dispatches synchronous admission immediately and retains the lease through async settlement', async () => {
    const attempt = plan();
    const settlement = deferred<typeof result>();
    attempt.settle.mockReturnValue(settlement.promise);
    const running = executeIdempotentForward(attempt);
    expect(attempt.dispatch).toHaveBeenCalledExactlyOnceWith('lease');
    await Promise.resolve();
    expect(attempt.settle).toHaveBeenCalledExactlyOnceWith('uncertain', 'lease');
    expect(attempt.release).not.toHaveBeenCalled();
    settlement.resolve(result);
    expect(await running).toBe(result);
    expect(attempt.release).toHaveBeenCalledTimes(1);
  });

  it.each(['dispatch', 'settle'] as const)('releases without a second attempt after %s rejects', async stage => {
    const attempt = plan();
    attempt[stage].mockRejectedValue(new Error('lost'));
    await expect(executeIdempotentForward(attempt)).rejects.toThrow('lost');
    expect(attempt.dispatch).toHaveBeenCalledTimes(1);
    expect(attempt.release).toHaveBeenCalledTimes(1);
  });
});

function receiver(inbox: ReceiverDelivery[] = []) {
  const get = vi.fn((): DeliveryFile => ({ version: 1, inbox, outbox: [], deliveries: [] }));
  return {
    key: record.key, hash: record.payloadHash, store: { get, update: vi.fn(), clearForTesting: vi.fn() },
    admit: vi.fn((_saved?: ReceiverDelivery) => ({ admission: 'claim' })),
    seen: vi.fn((call: { hash: string; outcome: Promise<AgentCallOutcome> }) => call.hash === record.payloadHash ? call.outcome : refused),
    execute: vi.fn(async (_claim: string): Promise<AgentCallOutcome> => done),
  };
}

describe('receiver admission and replay', () => {
  it('validates before lookup and checks saved authority before joining a running call', async () => {
    const plan = receiver([{ ...record, key: 'unrelated' }, record]);
    seenCalls.set(plan.key, { hash: plan.hash, outcome: Promise.resolve(done) });
    expect(await executeIdempotentReceive({ ...plan, validate: () => refused })).toBe(refused);
    expect(plan.store.get).not.toHaveBeenCalled();
    const saved = vi.fn(() => refused);
    expect(await executeIdempotentReceive({ ...plan, saved })).toBe(refused);
    expect(saved).toHaveBeenCalledExactlyOnceWith(record);
    expect(plan.seen).not.toHaveBeenCalled();
    expect(plan.admit).not.toHaveBeenCalled();
  });

  it('shares only the original running outcome and lets policy reject different content', async () => {
    const plan = receiver();
    const gate = deferred<AgentCallOutcome>();
    plan.execute.mockReturnValue(gate.promise);
    const first = executeIdempotentReceive(plan);
    const second = executeIdempotentReceive(plan);
    const conflict = executeIdempotentReceive({ ...plan, hash: 'different', seen: call => call.hash === 'different' ? call.outcome : refused });
    gate.resolve(done);
    expect(await Promise.all([first, second, conflict])).toEqual([done, done, refused]);
    expect(plan.execute).toHaveBeenCalledExactlyOnceWith('claim');
    expect(plan.admit).toHaveBeenCalledTimes(1);
    expect(seenCalls.size).toBe(0);
  });

  it('leaves held deduplication to the queue and does not erase a newer execution when the first finishes', async () => {
    const plan = { ...receiver(), shareInFlight: false as const };
    const a = deferred<AgentCallOutcome>(), b = deferred<AgentCallOutcome>();
    plan.execute.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    const first = executeIdempotentReceive(plan);
    const second = executeIdempotentReceive(plan);
    a.resolve(done);
    await first;
    expect(plan.execute).toHaveBeenCalledTimes(2);
    expect(seenCalls.get(plan.key)?.outcome).toBe(b.promise);
    b.resolve(refused);
    expect(await second).toBe(refused);
    expect(seenCalls.size).toBe(0);
  });

  it('awaits replay bookkeeping before publishing and never runs an admission-only answer', async () => {
    const plan = receiver([record]);
    const gate = deferred();
    const outcome = vi.fn(() => done);
    const replay = executeIdempotentReceive({ ...plan, admit: () => ({ replay: () => gate.promise, outcome }) });
    expect(outcome).not.toHaveBeenCalled();
    gate.resolve();
    expect(await replay).toBe(done);
    expect(await executeIdempotentReceive({ ...plan, admit: () => ({ outcome: Promise.resolve(refused) }) })).toBe(refused);
    expect(plan.execute).not.toHaveBeenCalled();
    expect(seenCalls.size).toBe(0);
  });

  it('separates unreadable receipts from execution failures and never caches a rejection', async () => {
    const plan = receiver();
    const error = new Error('disk');
    const failure = vi.fn(() => refused);
    plan.store.get.mockImplementationOnce(() => { throw error; });
    expect(await executeIdempotentReceive({ ...plan, failure, lookupFailure: receiverStoreFailure }))
      .toMatchObject({ status: 503, error: 'delivery_store_unavailable' });
    expect(plan.admit).not.toHaveBeenCalled();
    expect(failure).not.toHaveBeenCalled();
    plan.execute.mockRejectedValueOnce(error);
    expect(await executeIdempotentReceive({ ...plan, failure })).toBe(refused);
    expect(failure).toHaveBeenCalledExactlyOnceWith(error);
    expect(seenCalls.size).toBe(0);
    expect(await executeIdempotentReceive(plan)).toBe(done);
  });

  it('distinguishes interrupted claims, volatile acceptance and durable results after restart', () => {
    const volatile = { ...record, reason: 'runtime_queued', runtimeQueueSession: state.runtimeQueueSession };
    expect(replayReceipt(body, volatile)).toEqual({ result, delivery: {
      callId: body.callId, state: 'delivered', receiptAt: at, reason: 'runtime_queued',
    } });
    state.renewRuntimeQueueSession();
    expect(replayReceipt(body, volatile)).toMatchObject({
      result: { isError: true }, delivery: { state: 'indeterminate', reason: 'runtime_queue_lost' },
    });
    expect(replayReceipt(body, { ...record, state: 'claimed', result: undefined })).toMatchObject({
      result: { isError: true }, delivery: { state: 'indeterminate', reason: 'receiver_interrupted' },
    });
    expect(replayReceipt(body, record)).toEqual({ result, delivery: { callId: 'call', state: 'delivered', receiptAt: at } });
  });

  it('keeps live receipts at capacity and permits a new claim only after the store prunes expired records', async () => {
    paths.base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'annex-once-')));
    const store = createAnnexDeliveryStore();
    const start = Date.parse(at);
    await store.update(file => {
      file.inbox = Array.from({ length: DELIVERY_MAX_RECORDS }, (_, i) => i ? { ...record, key: String(i) } : record);
    }, start);
    const expiry = start + DELIVERY_RETENTION_MS;
    await expect(store.update(file => file.inbox.push({ ...record, key: 'extra' }), expiry - 1)).rejects.toMatchObject({ code: 'delivery_store_full' });
    const plan = { ...receiver(), store, saved: (saved: ReceiverDelivery) => replayReceipt(body, saved) };
    expect(await executeIdempotentReceive(plan)).toMatchObject({ delivery: { state: 'delivered' } });
    expect(plan.execute).not.toHaveBeenCalled();
    await store.update(() => {}, expiry);
    expect(await executeIdempotentReceive(plan)).toBe(done);
    expect(plan.execute).toHaveBeenCalledTimes(1);
  });
});
