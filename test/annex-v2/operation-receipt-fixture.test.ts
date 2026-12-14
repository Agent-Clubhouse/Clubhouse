import { expect, it, onTestFinished, vi } from 'vitest';
import { AnnexOperationClient } from '../../src/main/services/annex-operation-client';
import { OperationReceipts, operationIntentHash } from '../../src/main/services/operation-receipts';
import { OPERATION_CAPABILITIES_PATH, OPERATION_RECEIPT_PATH, type OperationOutcome } from '../../src/shared/operation-receipt';
import { originalOperationResult } from './operation-receipt-fixture';

const host = 'original-host';
const id = '00000000-0000-4000-8000-000000000001';
const pending = (): OperationOutcome => ({ ok: false, message: 'Original pending', operationReceipt: { host, id, state: 'pending', lookup: 'available' } });

it('reconciles an instrumented effect delayed beyond the real 250ms handoff by original-host GETs only', async () => {
  const receipts = new OperationReceipts();
  const closedError = new Error('Operation receipt fixture case closed');
  let closed = false;
  let open!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  const held = { admitted: undefined as Promise<void> | undefined, release: undefined as { completions: number; calls: number } | undefined };
  const started: Promise<unknown>[] = [];
  const own = <T>(work: Promise<T>): Promise<T> => { started.push(work); return work; };
  let completions = 0;
  // The effect stays unfinished until the case has completed a pending original-host GET.
  const effect = vi.fn(async () => {
    await gate;
    completions++;
    return { status: 200, body: { ok: true, marker: 'mock-effect-completed' } };
  });
  const handle = async (machine: string, method: 'GET' | 'POST', url: string, body?: Record<string, unknown>) => {
    if (closed) throw closedError;
    expect(machine).toBe(host);
    if (url === OPERATION_CAPABILITIES_PATH) return { status: 200, body: receipts.capabilities() };
    if (method === 'POST') return receipts.execute('original-pairing', body!._operationReceipt, operationIntentHash(url, body!), effect, work => { held.admitted = work; });
    const query = new URL(url, 'https://fixture').searchParams;
    expect(url.startsWith(`${OPERATION_RECEIPT_PATH}?`)).toBe(true);
    expect(query.get('intentId')).toBe(id);
    return receipts.lookup('original-pairing', query.get('epoch'), query.get('intentId'), query.get('intentHash'));
  };
  const request = vi.fn((machine: string, method: 'GET' | 'POST', url: string, body?: Record<string, unknown>) => own(handle(machine, method, url, body)));
  const client = new AnnexOperationClient({ trust: () => 'original-pairing', request }, Date.now, () => id);
  const reads: unknown[] = [];
  const lookup = async (machine: string, handleId: string): Promise<unknown> => {
    if (closed) throw closedError;
    const result = await client.lookup(machine, handleId);
    reads.push(result);
    // Release only after the first original-host GET has completed; its content is asserted outside this callback.
    if (!held.release) { held.release = { completions, calls: request.mock.calls.length }; open(); }
    return result;
  };
  const isReceiptGet = (call: readonly unknown[]) => call[0] === host && call[1] === 'GET' && String(call[2]).startsWith(OPERATION_RECEIPT_PATH);
  const run = async () => {
    const original = await own(client.send(host, '/api/v1/projects/inert/git/push', { branch: 'inert' }));
    expect(original).toMatchObject({ operationReceipt: { id, host, state: 'pending', lookup: 'available' } });
    const before = request.mock.calls.length;
    const result = await originalOperationResult(original, host, (machine, handleId) => own(lookup(machine, handleId)));
    expect(result).toEqual({ ok: true, marker: 'mock-effect-completed' });
    const released = held.release;
    expect(released).toEqual({ completions: 0, calls: expect.any(Number) });
    expect(reads[0]).toMatchObject({ ok: false, operationReceipt: { id, host, state: 'pending', lookup: 'available' } });
    expect(reads.at(-1)).toEqual(result);
    const calls = request.mock.calls;
    expect(calls.slice(before, released!.calls).filter(isReceiptGet)).toHaveLength(1);
    expect(calls.slice(released!.calls).some(isReceiptGet)).toBe(true);
    expect(effect).toHaveBeenCalledOnce();
    expect(completions).toBe(1);
    expect(calls.filter(call => call[1] === 'POST')).toHaveLength(1);
    expect(calls.slice(before).every(isReceiptGet)).toBe(true);
  };
  // Close, release and join the actual body plus every started request/lookup/send and the admitted effect.
  const finish = async (body: Promise<void>, primary: { error: unknown } | undefined): Promise<unknown[]> => {
    closed = true;
    open();
    let seen = -1;
    let outcomes: PromiseSettledResult<unknown>[] = [];
    while (seen !== started.length) {
      seen = started.length;
      outcomes = await Promise.allSettled([...started, ...(held.admitted ? [held.admitted] : []), body]);
    }
    const diagnostics: unknown[] = [];
    for (const outcome of outcomes.slice(0, -1)) {
      if (outcome.status !== 'rejected' || outcome.reason === closedError) continue;
      const reason: unknown = outcome.reason;
      if (primary && reason !== undefined && reason !== null && reason === primary.error) continue;
      diagnostics.push(reason);
    }
    return diagnostics;
  };
  const body = run();
  let joined: Promise<unknown[]> | undefined;
  // A Vitest timeout abandons this body, so also release and join at test end without hiding that timeout.
  onTestFinished(async () => { await (joined ?? finish(body, undefined)); });
  let primary: { error: unknown } | undefined;
  try { await body; } catch (error) { primary = { error }; }
  joined = finish(body, primary);
  const diagnostics = await joined;
  if (primary && diagnostics.length) throw new AggregateError([primary.error, ...diagnostics], 'Case failed and cleanup left diagnostics');
  if (primary) throw primary.error;
  if (diagnostics.length) throw new AggregateError(diagnostics, 'Cleanup left unexpected rejected work');
});

it.each(['not-sent', 'unavailable', 'wrong-host', 'wrong-id', 'unknown', 'expired', 'malformed', 'deadline'] as const)('fails truthfully on %s without another mutation', async fault => {
  const original = pending();
  if (fault === 'not-sent') original.operationReceipt.state = 'not-sent';
  if (fault === 'unavailable') original.operationReceipt.lookup = 'unavailable';
  if (fault === 'wrong-host') original.operationReceipt.host = 'different-host';
  const next = pending();
  if (fault === 'wrong-id') next.operationReceipt.id = 'different-operation';
  if (fault === 'unknown' || fault === 'expired') { next.operationReceipt.state = 'unknown'; next.message = `${fault} original receipt`; }
  const lookup = vi.fn(async () => fault === 'malformed' ? { status: 'not-an-operation' } : next);
  await expect(originalOperationResult(original, host, lookup, { timeoutMs: fault === 'deadline' ? 0 : 100 })).rejects.toThrow(/Original operation|Invalid terminal/);
  expect(lookup).toHaveBeenCalledTimes(['not-sent', 'unavailable', 'wrong-host', 'deadline'].includes(fault) ? 0 : 1);
  for (const call of lookup.mock.calls) expect(call).toEqual([host, id]);
});

it('returns a terminal refusal unchanged and never treats it as success or retries it', async () => {
  const lookup = vi.fn();
  const refused = { ok: false, message: 'The host refused the operation.' };
  expect(await originalOperationResult(refused, host, lookup)).toBe(refused);
  expect(lookup).not.toHaveBeenCalled();
});

it('bounds a stalled read without resubmitting the original operation', async () => {
  const lookup = vi.fn(() => new Promise<never>(() => {}));
  await expect(originalOperationResult(pending(), host, lookup, { timeoutMs: 20 })).rejects.toThrow('status read exceeded fixture deadline');
  expect(lookup).toHaveBeenCalledExactlyOnceWith(host, id);
});
