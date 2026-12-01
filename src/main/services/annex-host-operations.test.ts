import { describe, expect, it, vi } from 'vitest';
import { AnnexHostOperations, HostOperationError, sameAdmissionToken, type HostOperationAdapter } from './annex-host-operations';
import { HOST_OPERATION_LIMITS } from '../../shared/remote-host-operation';

type Subject = { id: string };
function setup(apply = vi.fn(async () => ({ applied: true as boolean | null }))) {
  let clock = 0;
  const close = vi.fn(async () => undefined);
  const prepare = vi.fn(async (request: { id: string }) => ({ subject: { id: request.id }, summary: { id: request.id }, apply, close }));
  const adapter: HostOperationAdapter<{ id: string }, Subject, { id: string }> = {
    parse: raw => { if (!raw || typeof raw !== 'object' || typeof (raw as { id?: unknown }).id !== 'string') throw new HostOperationError('thing_invalid'); return { id: (raw as { id: string }).id }; },
    prepare,
  };
  const onSettled = vi.fn();
  const operations = new AnnexHostOperations('thing', adapter, { wall: () => 1_000_000 + clock, clock: () => clock, onSettled });
  return { operations, apply, prepare, close, onSettled, advance: (ms: number) => { clock += ms; } };
}
const current = () => undefined;
const commit = (a: { operation: string; admission: string }) => ({ operation: a.operation, admission: a.admission });
const settle = async (operations: AnnexHostOperations<unknown, unknown, unknown>, owner: string, operation: string) => {
  await vi.waitFor(() => expect(operations.status(owner, operation, current).state).toBe('settled'));
  return operations.status(owner, operation, current);
};

describe('AnnexHostOperations', () => {
  it.each(['agent_icon', 'folder_setting'])('keeps %s receipt JSON byte-identical when no feature result is supplied', async (prefix) => {
    const adapter: HostOperationAdapter<unknown, Subject, Subject> = {
      parse: () => ({ id: 'a' }),
      prepare: async () => ({ subject: { id: 'a' }, summary: { id: 'a' }, close: async () => undefined, apply: async () => ({ applied: true }) }),
    };
    const operations = new AnnexHostOperations(prefix, adapter);
    const a = await operations.admit('owner', {}, current);
    await operations.submit('owner', commit(a), current);
    const receipt = await settle(operations as never, 'owner', a.operation);
    expect(JSON.stringify(receipt)).toBe(JSON.stringify({ operation: a.operation, subject: { id: 'a' }, state: 'settled', applied: true }));
    expect(receipt).not.toHaveProperty('result');
    operations.close();
  });

  it('retains a cloned actual feature result for status and replay without a duplicate effect', async () => {
    const value = { reverted: ['a.txt'], conflicts: [] as string[] };
    const effect = vi.fn(async () => ({ applied: true, result: value }));
    const adapter: HostOperationAdapter<unknown, Subject, Subject, typeof value> = {
      parse: () => ({ id: 'a' }),
      prepare: async () => ({ subject: { id: 'a' }, summary: { id: 'a' }, close: async () => undefined, apply: effect }),
    };
    const operations = new AnnexHostOperations('checkpoint', adapter);
    const a = await operations.admit('owner', {}, current);
    const first = await operations.submit('owner', commit(a), current);
    expect(first).not.toHaveProperty('result');
    await settle(operations as never, 'owner', a.operation);
    value.reverted.push('later.txt');
    const receipt = operations.status('owner', a.operation, current);
    expect(receipt.result).toEqual({ reverted: ['a.txt'], conflicts: [] });
    receipt.result!.reverted.push('caller.txt');
    expect((await operations.submit('owner', commit(a), current)).result).toEqual({ reverted: ['a.txt'], conflicts: [] });
    expect(effect).toHaveBeenCalledTimes(1);
    operations.close();
  });

  it('reviews, applies once and answers every later request from the original receipt', async () => {
    const { operations, apply, onSettled } = setup();
    const admission = await operations.admit('owner', { id: 'a' }, current);
    expect(admission.summary).toEqual({ id: 'a' });
    const first = await operations.submit('owner', { operation: admission.operation, admission: admission.admission }, current);
    expect(first).toMatchObject({ state: 'pending', applied: null, subject: { id: 'a' } });
    expect(await settle(operations as never, 'owner', admission.operation)).toMatchObject({ state: 'settled', applied: true });
    await operations.submit('owner', { operation: admission.operation, admission: admission.admission }, current);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it('refuses another owner, a wrong token and a malformed submit without applying', async () => {
    const { operations, apply } = setup();
    const admission = await operations.admit('owner', { id: 'a' }, current);
    await expect(operations.submit('other', commit(admission), current)).rejects.toThrow('thing_admission_invalid');
    await expect(operations.submit('owner', { operation: admission.operation, admission: 'b'.repeat(64) }, current)).rejects.toThrow('thing_admission_invalid');
    await expect(operations.submit('owner', { ...commit(admission), extra: true }, current)).rejects.toThrow('thing_invalid');
    expect(() => operations.status('owner', admission.operation, current)).toThrow('thing_outcome_unknown');
    expect(apply).not.toHaveBeenCalled();
  });

  it('expires an unsubmitted admission and never admits it afterwards', async () => {
    const { operations, apply, advance, close } = setup();
    const admission = await operations.admit('owner', { id: 'a' }, current);
    advance(HOST_OPERATION_LIMITS.admissionMs + 1);
    await expect(operations.submit('owner', commit(admission), current)).rejects.toThrow('thing_admission_invalid');
    expect(apply).not.toHaveBeenCalled(); expect(close).toHaveBeenCalled();
  });

  it('reports a typed pre-effect refusal as not applied and anything else as unknown', async () => {
    const refusal = setup(vi.fn(async () => { throw new HostOperationError('thing_stale'); }));
    const a = await refusal.operations.admit('owner', { id: 'a' }, current);
    await refusal.operations.submit('owner', commit(a), current);
    expect(await settle(refusal.operations as never, 'owner', a.operation)).toMatchObject({ applied: false, error: 'thing_stale' });
    const crash = setup(vi.fn(async () => { throw new Error('/private/path exploded'); }));
    const b = await crash.operations.admit('owner', { id: 'b' }, current);
    await crash.operations.submit('owner', commit(b), current);
    const receipt = await settle(crash.operations as never, 'owner', b.operation);
    expect(receipt).toMatchObject({ applied: null, error: 'thing_outcome_unknown' });
    expect(JSON.stringify(receipt)).not.toContain('private');
  });

  it('stops an authority change at admission and at the apply fence', async () => {
    const revoked = () => { throw new HostOperationError('thing_authorization_revoked'); };
    const { operations, apply } = setup(vi.fn(async (fence: () => void) => { fence(); return { applied: true }; }) as never);
    await expect(operations.admit('owner', { id: 'a' }, revoked)).rejects.toThrow('thing_authorization_revoked');
    const admission = await operations.admit('owner', { id: 'a' }, current);
    await operations.submit('owner', commit(admission), () => undefined);
    await vi.waitFor(() => expect(apply).toHaveBeenCalled());
  });

  it('bounds concurrent admissions and releases the reservation when preparation fails', async () => {
    const { operations, prepare } = setup();
    // Spread over owners, so the global cap is what stops it and not the per-owner one.
    const owners = HOST_OPERATION_LIMITS.records / HOST_OPERATION_LIMITS.perOwner;
    for (let i = 0; i < HOST_OPERATION_LIMITS.records; i++) await operations.admit(`owner-${i % owners}`, { id: String(i) }, current);
    await expect(operations.admit('owner-0', { id: 'x' }, current)).rejects.toThrow('thing_busy');
    await expect(operations.admit('another-owner', { id: 'x' }, current)).rejects.toThrow('thing_busy');
    const failing = setup(); failing.prepare.mockRejectedValueOnce(new HostOperationError('thing_stale'));
    await expect(failing.operations.admit('owner', { id: 'a' }, current)).rejects.toThrow('thing_stale');
    await expect(failing.operations.admit('owner', { id: 'a' }, current)).resolves.toBeTruthy();
    expect(prepare).toHaveBeenCalledTimes(HOST_OPERATION_LIMITS.records);
  });

  it('caps what one owner holds, leaving the rest for others', async () => {
    const { operations, prepare } = setup();
    for (let i = 0; i < HOST_OPERATION_LIMITS.perOwner; i++) await operations.admit('greedy', { id: String(i) }, current);
    await expect(operations.admit('greedy', { id: 'more' }, current)).rejects.toThrow('thing_busy');
    // Refused before any host work, and another owner is not affected.
    expect(prepare).toHaveBeenCalledTimes(HOST_OPERATION_LIMITS.perOwner);
    await expect(operations.admit('other', { id: 'a' }, current)).resolves.toBeTruthy();
    // Up to the global cap, the greedy owner's slots are all that it ever holds.
    for (let o = 0; o < (HOST_OPERATION_LIMITS.records - HOST_OPERATION_LIMITS.perOwner) / HOST_OPERATION_LIMITS.perOwner - 1; o++) {
      for (let i = 0; i < HOST_OPERATION_LIMITS.perOwner; i++) await operations.admit(`o${o}`, { id: `${o}-${i}` }, current);
    }
    await expect(operations.admit('latecomer', { id: 'z' }, current)).resolves.toBeTruthy();
  });

  it('frees a slot of the owner cap when an admission is refused during preparation, and when it expires', async () => {
    const { operations, prepare, advance } = setup();
    for (let i = 0; i < HOST_OPERATION_LIMITS.perOwner; i++) await operations.admit('o', { id: String(i) }, current);
    advance(HOST_OPERATION_LIMITS.admissionMs + 1);
    await expect(operations.admit('o', { id: 'after' }, current)).resolves.toBeTruthy();
    prepare.mockRejectedValueOnce(new HostOperationError('thing_stale'));
    await expect(operations.admit('p', { id: 'a' }, current)).rejects.toThrow('thing_stale');
    for (let i = 0; i < HOST_OPERATION_LIMITS.perOwner; i++) await operations.admit('p', { id: `p${i}` }, current);
  });

  it('keeps a notification failure from changing the outcome', async () => {
    const { operations, onSettled } = setup(); onSettled.mockImplementation(() => { throw new Error('boom'); });
    const admission = await operations.admit('owner', { id: 'a' }, current);
    await operations.submit('owner', commit(admission), current);
    expect(await settle(operations as never, 'owner', admission.operation)).toMatchObject({ applied: true });
  });
});

describe('sameAdmissionToken', () => {
  const token = 'a'.repeat(64);
  it('is equal only for the same token', () => {
    expect(sameAdmissionToken(token, token)).toBe(true);
    expect(sameAdmissionToken(token, `${'a'.repeat(63)}b`)).toBe(false);
    expect(sameAdmissionToken(token, token.slice(1))).toBe(false);
    expect(sameAdmissionToken(token, '')).toBe(false);
    expect(sameAdmissionToken('', '')).toBe(true);
  });
  it('is what submit uses: the wrong token is refused as an invalid admission, the right one runs', async () => {
    const { operations, apply } = setup();
    const admission = await operations.admit('o', { id: 'a' }, current);
    const wrong = `${admission.admission.slice(0, -1)}${admission.admission.endsWith('0') ? '1' : '0'}`;
    await expect(operations.submit('o', { operation: admission.operation, admission: wrong }, current)).rejects.toThrow('thing_admission_invalid');
    expect(apply).not.toHaveBeenCalled();
    await operations.submit('o', commit(admission), current);
    await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
  });
});
