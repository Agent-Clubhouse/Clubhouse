import { expect, it, onTestFinished, vi } from 'vitest';
import { AnnexOperationClient } from '../../src/main/services/annex-operation-client';
import { OperationReceipts, operationIntentHash } from '../../src/main/services/operation-receipts';
import { OPERATION_CAPABILITIES_PATH, OPERATION_RECEIPT_PATH, type OperationOutcome } from '../../src/shared/operation-receipt';
import { originalOperationResult } from './operation-receipt-fixture';

const host = 'original-host';
const id = '00000000-0000-4000-8000-000000000001';
const pending = (): OperationOutcome => ({ ok: false, message: 'Original pending', operationReceipt: { host, id, state: 'pending', lookup: 'available' } });

it('reconciles an instrumented effect delayed beyond the real 250ms handoff by original-host GETs only', async ({ signal }) => {
  const receipts = new OperationReceipts();
  const closedError = new Error('Operation receipt fixture case closed');
  let closed = false;
  let open!: () => void;
  const gate = new Promise<void>(resolve => { open = resolve; });
  // Revocation is synchronous: later requests/lookups/evidence are refused and the effect gate opens.
  const revoke = () => { closed = true; open(); };
  const fence = () => { if (closed) throw closedError; };
  const held = { release: undefined as { completions: number; calls: number } | undefined };
  // Every started operation is retained raw. `forwarded` marks work whose rejection the body itself observes.
  const operations: { promise: Promise<unknown>; forwarded: boolean; rejectedAt?: number }[] = [];
  let order = 0;
  let bodySettledAt = Infinity;
  const own = <T>(work: Promise<T>): Promise<T> => { operations.push({ promise: work, forwarded: false }); return work; };
  const forward = <T>(work: Promise<T>): Promise<T> => {
    const operation: (typeof operations)[number] = { promise: work as Promise<unknown>, forwarded: false };
    operations.push(operation);
    return work.catch((reason: unknown) => { operation.forwarded = true; operation.rejectedAt = ++order; throw reason; });
  };
  let completions = 0;
  // The effect stays unfinished until the case has completed a pending original-host GET. Production catches
  // its rejection, so the raw effect promise is retained here as well as the admitted `finished` promise.
  const effect = vi.fn(() => own((async () => {
    await gate;
    completions++;
    return { status: 200, body: { ok: true, marker: 'mock-effect-completed' } };
  })()));
  const handle = async (machine: string, method: 'GET' | 'POST', url: string, body?: Record<string, unknown>) => {
    fence();
    expect(machine).toBe(host);
    if (url === OPERATION_CAPABILITIES_PATH) return { status: 200, body: receipts.capabilities() };
    if (method === 'POST') return receipts.execute('original-pairing', body!._operationReceipt, operationIntentHash(url, body!), effect, work => { own(work); });
    const query = new URL(url, 'https://fixture').searchParams;
    expect(url.startsWith(`${OPERATION_RECEIPT_PATH}?`)).toBe(true);
    expect(query.get('intentId')).toBe(id);
    return receipts.lookup('original-pairing', query.get('epoch'), query.get('intentId'), query.get('intentHash'));
  };
  const request = vi.fn((machine: string, method: 'GET' | 'POST', url: string, body?: Record<string, unknown>) => own(handle(machine, method, url, body)));
  const client = new AnnexOperationClient({ trust: () => 'original-pairing', request }, Date.now, () => id);
  const reads: unknown[] = [];
  const lookup = async (machine: string, handleId: string): Promise<unknown> => {
    fence();
    const result = await client.lookup(machine, handleId);
    // Fence the continuation: teardown can open the gate but must never record a successful pending GET.
    fence();
    reads.push(result);
    // Release only after the first original-host GET has completed; its content is asserted outside this callback.
    if (!held.release) { held.release = { completions, calls: request.mock.calls.length }; open(); }
    return result;
  };
  const isReceiptGet = (call: readonly unknown[]) => call[0] === host && call[1] === 'GET' && String(call[2]).startsWith(OPERATION_RECEIPT_PATH);
  const run = async () => {
    fence();
    const original = await forward(client.send(host, '/api/v1/projects/inert/git/push', { branch: 'inert' }));
    fence();
    expect(original).toMatchObject({ operationReceipt: { id, host, state: 'pending', lookup: 'available' } });
    const before = request.mock.calls.length;
    const result = await originalOperationResult(original, host, (machine, handleId) => forward(lookup(machine, handleId)));
    fence();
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
  // One cached drain shared by the body path and the test-finished hook. It revokes first, then joins the raw
  // body and every started operation (including work appended while joining). A permanently stalled production
  // request is not cancellable here: the join then ends only at Vitest's hook deadline.
  let draining: Promise<{ body: PromiseSettledResult<void>; others: unknown[] }> | undefined;
  const finish = () => {
    draining ??= (async () => {
      revoke();
      let settled: PromiseSettledResult<unknown>[] = [];
      let seen = -1;
      while (seen !== operations.length) {
        seen = operations.length;
        settled = await Promise.allSettled([...operations.map(operation => operation.promise), body]);
      }
      const bodyOutcome = settled[settled.length - 1] as PromiseSettledResult<void>;
      let bodyAlreadyReported = bodyOutcome.status === 'rejected';
      const others: unknown[] = [];
      operations.forEach((operation, index) => {
        const outcome = settled[index];
        if (outcome.status !== 'rejected' || outcome.reason === closedError) return;
        // Drop only the one forwarded rejection that reached the body before it settled. A lookup that lost the fixture's
      // race rejects after the body, so it keeps its own entry even when it carries the same value.
        if (bodyAlreadyReported && operation.forwarded && operation.rejectedAt! < bodySettledAt && Object.is(outcome.reason, (bodyOutcome as PromiseRejectedResult).reason)) { bodyAlreadyReported = false; return; }
        others.push(outcome.reason);
      });
      return { body: bodyOutcome, others };
    })();
    return draining;
  };
  let reported = false;
  const claimReport = () => !reported && (reported = true);
  if (signal.aborted) revoke(); else signal.addEventListener('abort', revoke, { once: true });
  // On a Vitest timeout the body is abandoned; this live hook is the only reporter and the timeout stays primary.
  onTestFinished(async () => {
    const drained = await finish();
    if (!claimReport()) return;
    const late = drained.body.status === 'rejected' && drained.body.reason !== closedError ? [drained.body.reason, ...drained.others] : drained.others;
    if (late.length) throw new AggregateError(late, 'Case work failed after the test ended');
  });
  const body = run();
  void body.then(() => { bodySettledAt = ++order; }, () => { bodySettledAt = ++order; });
  await Promise.allSettled([body]);
  const drained = await finish();
  // After an abort this continuation is abandoned by Vitest; only the live hook may report.
  if (signal.aborted || !claimReport()) return;
  if (drained.body.status === 'rejected') {
    if (drained.others.length) throw new AggregateError([drained.body.reason, ...drained.others], 'Case failed and cleanup left diagnostics');
    throw drained.body.reason;
  }
  if (drained.others.length) throw new AggregateError(drained.others, 'Cleanup left unexpected rejected work');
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
