import { describe, expect, it, vi } from 'vitest';
import { OperationReceipts, operationIntentHash } from './operation-receipts';
import type { OperationReceiptWire } from '../../shared/operation-receipt';
const ID = '00000000-0000-4000-8000-000000000001';
const ID2 = '00000000-0000-4000-8000-000000000002';
const reply = { status: 200, body: { ok: true, message: 'Done', deleted: true } };
const limits = { ttlMs: 1000, maxEntries: 2, maxPending: 1, waitMs: 1 };

describe('Git/delete operation ledger (mock effects only)', () => {
  it('retains provenance before dispatch, returns raw quick success and deduplicates the same intent', async () => {
    const ledger = new OperationReceipts(Date.now, limits);
    const claim = { version: 1, epoch: ledger.epoch, intentId: ID };
    const effect = vi.fn(async () => {
      expect(ledger.lookup('pair', ledger.epoch, ID, 'hash')).toMatchObject({ status: 200, body: { state: 'pending' } });
      return reply;
    });
    expect(await ledger.execute('pair', claim, 'hash', effect)).toEqual(reply);
    expect(await ledger.execute('pair', claim, 'hash', effect)).toEqual(reply);
    expect(effect).toHaveBeenCalledOnce();
    expect(await ledger.execute('pair', claim, 'other-target', effect)).toMatchObject({ status: 409 });
    expect(await ledger.execute('new-pair', claim, 'hash', effect)).toMatchObject({ status: 409 });
    for (const [owner, epoch, hash] of [['new-pair', ledger.epoch, 'hash'], ['pair', 'restarted', 'hash'], ['pair', ledger.epoch, 'other-operation']]) {
      expect(ledger.lookup(owner, epoch, ID, hash)).toEqual({ status: 404, body: { error: 'operation_receipt_unknown' } });
    }
  });
  it('bounds pending work, resolves a successful deletion after its agent is gone, and never reruns on GET', async () => {
    const ledger = new OperationReceipts(Date.now, limits);
    let finish!: (value: typeof reply) => void;
    const effect = vi.fn(() => new Promise<typeof reply>(resolve => { finish = resolve; }));
    const claim = { version: 1, epoch: ledger.epoch, intentId: ID };
    const pending = await ledger.execute('pair', claim, 'delete-agent-original', effect);
    expect(pending.status).toBe(202);
    expect((pending.body as OperationReceiptWire).state).toBe('pending');
    expect(await ledger.execute('pair', { ...claim, intentId: ID2 }, 'other', effect)).toMatchObject({ status: 503 });
    finish(reply); await vi.waitFor(() => expect(ledger.lookup('pair', claim.epoch, ID, 'delete-agent-original')).toMatchObject({ body: { state: 'completed', response: reply } }));
    expect(ledger.lookup('pair', claim.epoch, ID, 'delete-agent-original')).toMatchObject({ body: { response: reply } });
    expect(effect).toHaveBeenCalledOnce();
  });
  it('keeps expired live/tombstone claims unknown and rotates only after all effects settle', async ({ signal, onTestFinished }) => {
    let now = 0, release!: (value: typeof reply) => void;
    const ledger = new OperationReceipts(() => now, limits), epoch = ledger.epoch;
    const held = new Promise<typeof reply>(resolve => { release = resolve; });
    const effect = vi.fn(() => held);
    const claim = { version: 1, epoch, intentId: ID };
    const admitted: Promise<void>[] = [];
    const requests: Array<ReturnType<typeof ledger.execute>> = [];
    let work: Promise<void> | undefined;
    let finishing: Promise<void> | undefined;
    let failure: { error: unknown } | undefined;
    let closing = false;
    const check = () => {
      if (signal.aborted) throw signal.reason;
      if (closing) throw new Error('Operation-receipt case is closing.');
    };
    const execute = () => {
      check();
      const request = ledger.execute('pair', claim, 'hash', effect, finished => { admitted.push(finished); });
      requests.push(request);
      return request;
    };
    const finish = () => {
      finishing ??= (async () => {
        closing = true;
        if (signal.aborted) failure ??= { error: signal.reason };
        // Release even if startup or the held-state assertions failed. Joining
        // first would deadlock on the deliberately outstanding mocked effect.
        try { release(reply); } catch (error) { failure ??= { error }; }
        if (work) {
          const [body] = await Promise.allSettled([work]);
          if (body.status === 'rejected') failure ??= { error: body.reason };
        }
        const joined = await Promise.allSettled([...requests, ...admitted]);
        for (const result of joined) if (result.status === 'rejected') failure ??= { error: result.reason };
      })();
      return finishing;
    };
    onTestFinished(finish);
    work = (async () => {
      await execute();
      check();
      expect(admitted).toHaveLength(1);
      now = 1001;
      expect(ledger.capabilities().epoch).toBe(epoch);
      expect(ledger.lookup('pair', epoch, ID, 'hash')).toMatchObject({ body: { state: 'unknown' } });
      const duplicate = await execute();
      check();
      expect(duplicate).toMatchObject({ status: 202, body: { state: 'unknown' } });
      expect(effect).toHaveBeenCalledOnce();
      expect(admitted).toHaveLength(1);
      expect(ledger.capabilities().epoch).toBe(epoch);
      release(reply);
      // The tracked chain includes the ledger's finally marking it settled.
      await admitted[0];
      check();
      const expired = ledger.lookup('pair', epoch, ID, 'hash');
      expect(expired).toMatchObject({ status: 200, body: { state: 'unknown' } });
      expect(expired.body).not.toHaveProperty('response');
      const next = ledger.capabilities().epoch;
      expect(next).not.toBe(epoch);
      const stale = await execute();
      check();
      expect(stale).toMatchObject({ status: 409 });
      expect(ledger.lookup('pair', epoch, ID, 'hash')).toMatchObject({ status: 404 });
    })();
    try { await work; } catch (error) { failure ??= { error }; }
    await finish();
    if (failure) throw failure.error;
  });
  it('does not call a synchronous throwing or oversized outcome failed/successful, and does not replay', async () => {
    const ledger = new OperationReceipts(Date.now, { ...limits, maxPending: 2 });
    const effect = vi.fn(() => { throw new Error('may have partially applied'); });
    const claim = { version: 1, epoch: ledger.epoch, intentId: ID };
    expect(await ledger.execute('pair', claim, 'hash', effect)).toMatchObject({ status: 202, body: { state: 'unknown' } });
    await ledger.execute('pair', claim, 'hash', effect);
    expect(effect).toHaveBeenCalledOnce();
    const big = vi.fn(async () => ({ status: 200, body: 'x'.repeat(65536) }));
    expect(await ledger.execute('pair', { ...claim, intentId: ID2 }, 'big', big)).toMatchObject({ status: 202, body: { state: 'unknown' } });
    expect(await ledger.execute('pair', { ...claim, intentId: '00000000-0000-4000-8000-000000000003' }, 'other', big)).toMatchObject({ status: 503 });
  });
  it('binds all target/operation fields with canonical ordering, excluding the protocol claim', () => {
    const path = '/api/v1/projects/p/git/stage';
    const body = { path: 'x', agentId: 'a', expectedWorktreePath: '/selected' };
    const hash = operationIntentHash(path, body);
    expect(operationIntentHash(path, { expectedWorktreePath: '/selected', path: 'x', agentId: 'a', _operationReceipt: { version: 1 } })).toBe(hash);
    for (const extra of [{ path: 'y' }, { agentId: 'b' }, { expectedWorktreePath: '/root' }]) expect(operationIntentHash(path, { ...body, ...extra })).not.toBe(hash);
    expect(operationIntentHash('/api/v1/projects/other/git/stage', body)).not.toBe(hash);
    expect(operationIntentHash('/api/v1/projects/p/git/unstage', body)).not.toBe(hash);
  });
});
