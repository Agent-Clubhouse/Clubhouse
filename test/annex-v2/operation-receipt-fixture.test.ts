import { expect, it, vi } from 'vitest';
import { AnnexOperationClient } from '../../src/main/services/annex-operation-client';
import { OperationReceipts, operationIntentHash } from '../../src/main/services/operation-receipts';
import { OPERATION_CAPABILITIES_PATH, OPERATION_RECEIPT_PATH, type OperationOutcome } from '../../src/shared/operation-receipt';
import { originalOperationResult } from './operation-receipt-fixture';

const host = 'original-host';
const id = '00000000-0000-4000-8000-000000000001';
const pending = (): OperationOutcome => ({ ok: false, message: 'Original pending', operationReceipt: { host, id, state: 'pending', lookup: 'available' } });

it('reconciles an instrumented effect delayed beyond the real 250ms handoff by original-host GETs only', async () => {
  const receipts = new OperationReceipts();
  const effect = vi.fn(async () => {
    await new Promise(resolve => setTimeout(resolve, 400));
    return { status: 200, body: { ok: true, marker: 'mock-effect-completed' } };
  });
  const request = vi.fn(async (machine: string, method: 'GET' | 'POST', url: string, body?: Record<string, unknown>) => {
    expect(machine).toBe(host);
    if (url === OPERATION_CAPABILITIES_PATH) return { status: 200, body: receipts.capabilities() };
    if (method === 'POST') return receipts.execute('original-pairing', body!._operationReceipt, operationIntentHash(url, body!), effect);
    const query = new URL(url, 'https://fixture').searchParams;
    expect(url.startsWith(`${OPERATION_RECEIPT_PATH}?`)).toBe(true);
    expect(query.get('intentId')).toBe(id);
    return receipts.lookup('original-pairing', query.get('epoch'), query.get('intentId'), query.get('intentHash'));
  });
  const client = new AnnexOperationClient({ trust: () => 'original-pairing', request }, Date.now, () => id);
  const original = await client.send(host, '/api/v1/projects/inert/git/push', { branch: 'inert' });
  expect(original).toMatchObject({ operationReceipt: { id, host, state: 'pending', lookup: 'available' } });
  const before = request.mock.calls.length;
  expect(await originalOperationResult(original, host, (machine, handle) => client.lookup(machine, handle))).toEqual({ ok: true, marker: 'mock-effect-completed' });
  expect(effect).toHaveBeenCalledOnce();
  expect(request.mock.calls.filter(call => call[1] === 'POST')).toHaveLength(1);
  expect(request.mock.calls.slice(before).every(call => call[0] === host && call[1] === 'GET' && call[2].startsWith(OPERATION_RECEIPT_PATH))).toBe(true);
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
