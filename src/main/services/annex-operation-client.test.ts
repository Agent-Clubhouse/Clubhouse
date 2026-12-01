import { describe, expect, it, vi } from 'vitest';
import { AnnexOperationClient } from './annex-operation-client';
import { OperationReceipts, operationIntentHash } from './operation-receipts';
import { OPERATION_CAPABILITIES_PATH, OPERATION_RECEIPT_PATH, type OperationOutcome, type OperationReply } from '../../shared/operation-receipt';
const ID = '00000000-0000-4000-8000-000000000001';
const EPOCH = '00000000-0000-4000-8000-000000000099';
const path = '/api/v1/projects/project%20one/git/stage';
const intent = { path: 'x', agentId: 'selected', expectedWorktreePath: '/selected' };
const success = { status: 200, body: { ok: true, message: 'Done' } };
const capabilities = { status: 200, body: { version: 1, epoch: EPOCH } };
function setup(request: (host: string, method: 'GET' | 'POST', path: string, body?: Record<string, unknown>) => Promise<OperationReply>) {
  let pairing: string | undefined = 'original-pairing';
  const transport = vi.fn(request);
  const client = new AnnexOperationClient({ trust: () => pairing, request: transport }, Date.now, () => ID);
  return { client, transport, rePair: (value: string | undefined) => { pairing = value; } };
}

describe('Git/delete receipt client dispatch boundary (mock transports/effects)', () => {
  it('keeps quick raw success and all selected target fields, and refuses lookup before uncertainty', async () => {
    const { client, transport } = setup(async (_h, method) => method === 'GET' ? capabilities : success);
    expect(await client.send('host-a', path, intent)).toEqual(success.body);
    expect(transport.mock.calls).toEqual([
      ['host-a', 'GET', OPERATION_CAPABILITIES_PATH],
      ['host-a', 'POST', path, { ...intent, _operationReceipt: { version: 1, epoch: EPOCH, intentId: ID } }],
    ]);
    await expect(client.lookup('host-a', ID)).rejects.toThrow('No uncertain');
    expect(transport).toHaveBeenCalledTimes(2);
  });
  it.each(['lost', 'malformed', 're-paired', 'forbidden', 'wrong-404'])('records not sent when capability negotiation is %s, without a POST', async (failure) => {
    let state!: ReturnType<typeof setup>;
    state = setup(async () => {
      if (failure === 'lost') throw new Error('Disconnected');
      if (failure === 're-paired') state.rePair('fresh-pairing');
      return failure === 'malformed' ? { status: 200, body: { epoch: EPOCH } }
        : failure === 'forbidden' ? { status: 403, body: { error: 'peer_role_not_allowed' } }
          : failure === 'wrong-404' ? { status: 404, body: { error: 'project_not_found' } } : capabilities;
    });
    expect(await state.client.send('host-a', path, intent)).toMatchObject({ ok: false, operationReceipt: { id: ID, state: 'not-sent' } });
    expect(state.transport).toHaveBeenCalledOnce();
    await expect(state.client.lookup('host-a', ID)).rejects.toThrow('No uncertain');
  });
  it('allocates before negotiation and deduplicates simultaneous and uncertain intent without resubmitting', async () => {
    let release!: (reply: OperationReply) => void;
    const { client, transport } = setup(async (_h, method) => method === 'GET'
      ? new Promise(resolve => { release = resolve; }) : Promise.reject(new Error('lost after send')));
    const first = client.send('host-a', path, intent);
    const duplicate = client.send('host-a', path, { ...intent });
    expect(transport).toHaveBeenCalledOnce();
    release(capabilities);
    const result = await first;
    expect(await duplicate).toEqual(result);
    expect(result).toMatchObject({ operationReceipt: { id: ID, host: 'host-a', state: 'unknown', lookup: 'available' } });
    expect(await client.send('host-a', path, intent)).toEqual(result);
    expect(transport.mock.calls.filter(c => c[1] === 'POST')).toHaveLength(1);
  });
  it('reconciles a delayed successful deletion after disconnect and agent removal using only the original GET', async () => {
    const ledger = new OperationReceipts(Date.now, { ttlMs: 60_000, maxEntries: 4, maxPending: 2, waitMs: 1 });
    let finish!: (reply: OperationReply) => void;
    let registered = true;
    const effect = vi.fn(() => new Promise<OperationReply>(resolve => { finish = resolve; }));
    const deletePath = '/api/v1/projects/p/agents/a/delete', body = { mode: 'force', helpers: 'keep' };
    const { client, transport } = setup(async (_host, method, url, input) => {
      if (url === OPERATION_CAPABILITIES_PATH) return { status: 200, body: ledger.capabilities() };
      if (method === 'POST') {
        await ledger.execute('original-pairing', input!._operationReceipt, operationIntentHash(url, input!), effect);
        throw new Error('response lost');
      }
      const q = new URL(url, 'https://localhost').searchParams;
      return ledger.lookup('original-pairing', q.get('epoch'), q.get('intentId'), q.get('intentHash'));
    });
    expect(await client.send('original-host', deletePath, body)).toMatchObject({ operationReceipt: { state: 'unknown' } });
    expect(await client.lookup('original-host', ID)).toMatchObject({ operationReceipt: { state: 'pending' } });
    registered = false;
    finish({ status: 200, body: { ok: true, deleted: true, message: 'Deleted' } });
    await vi.waitFor(async () => expect(await client.lookup('original-host', ID)).toEqual({ ok: true, deleted: true, message: 'Deleted' }));
    expect(registered).toBe(false); expect(effect).toHaveBeenCalledOnce();
    expect(transport.mock.calls.filter(c => c[1] === 'POST')).toHaveLength(1);
    expect(transport.mock.calls.slice(2).every(c => c[0] === 'original-host' && c[1] === 'GET' && c[2].startsWith(OPERATION_RECEIPT_PATH))).toBe(true);
    await expect(client.lookup('different-host', ID)).rejects.toThrow('No uncertain');
  });
  it.each(['revoked', 're-paired', 'old-epoch', 'missing', 'malformed'])('keeps uncertainty on %s and never reads under a changed pairing', async (failure) => {
    let post = false;
    const state = setup(async (_h, method, url) => {
      if (url === OPERATION_CAPABILITIES_PATH) return capabilities;
      if (method === 'POST') { post = true; throw new Error('timeout'); }
      if (failure === 'old-epoch') return { status: 200, body: { version: 1, epoch: '00000000-0000-4000-8000-000000000098', intentId: ID, intentHash: operationIntentHash(path, intent), state: 'completed', response: success } };
      if (failure === 'malformed') return { status: 200, body: { state: 'completed', response: success } };
      return { status: 404, body: { error: 'operation_receipt_unknown' } };
    });
    await state.client.send('host', path, intent);
    if (failure === 'revoked') state.rePair(undefined);
    if (failure === 're-paired') state.rePair('same-pin-new-pairedAt');
    const before = state.transport.mock.calls.length;
    expect(await state.client.lookup('host', ID)).toMatchObject({ ok: false, operationReceipt: { state: 'unknown' } });
    expect(post).toBe(true);
    expect(state.transport.mock.calls.slice(before).length).toBe(['revoked', 're-paired'].includes(failure) ? 0 : 1);
    expect(state.transport.mock.calls.filter(c => c[1] === 'POST')).toHaveLength(1);
  });
  it('sends exactly one unmodified legacy POST only after confirmed unsupported capability, with no fallback on loss', async () => {
    const { client, transport } = setup(async (_h, method) => method === 'GET'
      ? { status: 404, body: { error: 'not_found' } } : Promise.reject(new Error('response lost')));
    const outcome = await client.send('old-host', path, intent) as OperationOutcome;
    expect(outcome).toMatchObject({ operationReceipt: { state: 'unknown', lookup: 'unavailable' } });
    expect(transport.mock.calls[1]).toEqual(['old-host', 'POST', path, intent]);
    expect(await client.lookup('old-host', outcome.operationReceipt.id)).toMatchObject({ message: expect.stringContaining('older computer'), operationReceipt: { state: 'unknown' } });
    await client.send('old-host', path, intent);
    expect(transport).toHaveBeenCalledTimes(2);
  });
  it.each([401, 403, 404, 409, 500, 503])('retains ambiguity after post-dispatch HTTP %i instead of unlocking/replaying the intent', async (status) => {
    let effects = 0;
    const state = setup(async (_host, method, url) => {
      if (url === OPERATION_CAPABILITIES_PATH) return capabilities;
      if (method === 'POST') { effects++; return { status, body: { error: 'authorization_revoked' } }; }
      return { status: 404, body: { error: 'operation_receipt_unknown' } };
    });
    const result = await state.client.send('host', path, intent);
    expect(result).toMatchObject({ operationReceipt: { id: ID, state: 'unknown' } });
    expect(await state.client.send('host', path, intent)).toEqual(result);
    expect(await state.client.lookup('host', ID)).toMatchObject({ operationReceipt: { state: 'unknown' } });
    state.rePair('new-pairing');
    const count = state.transport.mock.calls.length;
    expect(await state.client.lookup('host', ID)).toMatchObject({ operationReceipt: { id: ID, state: 'unknown', lookup: 'unavailable' } });
    expect(await state.client.send('host', path, intent)).toMatchObject({ operationReceipt: { id: ID, state: 'unknown', lookup: 'unavailable' } });
    expect(state.transport).toHaveBeenCalledTimes(count);
    expect(effects).toBe(1);
    expect(state.transport.mock.calls.map(c => c[1])).toEqual(['GET', 'POST', 'GET']);
  });
  it('does not trust a refusal proof for another epoch, host intent or operation', async () => {
    const state = setup(async (_host, method) => method === 'GET' ? capabilities : { status: 409, body: { error: 'operation_epoch_mismatch' },
      refusalProof: { version: 1, epoch: EPOCH, intentId: ID, intentHash: 'different-target', notDispatched: true } });
    expect(await state.client.send('host', path, intent)).toMatchObject({ operationReceipt: { state: 'unknown' } });
    await state.client.send('host', path, intent);
    expect(state.transport).toHaveBeenCalledTimes(2);
  });

  it('distinguishes a retained handler error from an unknown or missing receipt without replay', async () => {
    const state = setup(async (_h, method, url) => {
      if (url === OPERATION_CAPABILITIES_PATH) return capabilities;
      if (method === 'POST') throw new Error('reply lost');
      return { status: 200, body: { version: 1, epoch: EPOCH, intentId: ID, intentHash: operationIntentHash(path, intent), state: 'completed', response: { status: 500, body: { error: 'partial_operation_failed' } } } };
    });
    await state.client.send('host', path, intent);
    expect(await state.client.lookup('host', ID)).toEqual({ ok: false, message: expect.stringContaining('Earlier effects may remain') });
    expect(state.transport.mock.calls.map(c => c[1])).toEqual(['GET', 'POST', 'GET']);
  });

  it('preserves legacy raw success and terminal HTTP error shapes without implicit retries', async () => {
    const old = setup(async (_h, method) => method === 'GET' ? { status: 404, body: { error: 'not_found' } } : success);
    expect(await old.client.send('old', path, intent)).toEqual(success.body);
    const refusal = setup(async (_h, method) => method === 'GET' ? capabilities : { status: 409, body: { error: 'operation_epoch_mismatch' }, refusalProof: { version: 1, epoch: EPOCH, intentId: ID, intentHash: operationIntentHash(path, intent), notDispatched: true } });
    await expect(refusal.client.send('host', path, intent)).rejects.toThrow('HTTP 409');
    expect(refusal.transport).toHaveBeenCalledTimes(2);
  });
});
