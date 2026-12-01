import { describe, expect, it, vi } from 'vitest';
import { describeReceipt, describeRefusal, ReviewedOperationError, runReviewedOperation } from './reviewed-operation';

describe('reviewed checkpoint operations', () => {
  it('reports a host refusal without submitting or exposing private error text', async () => {
    const submit = vi.fn();
    let refusal: unknown;
    try {
      await runReviewedOperation({
        review: async () => { throw new Error('checkpoint_busy: /private/host/path'); },
        submit, status: vi.fn(), current: () => true, admitted: vi.fn(),
      });
    } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(ReviewedOperationError);
    expect(submit).not.toHaveBeenCalled();
    const message = describeRefusal((refusal as ReviewedOperationError).code, 'checkpoint');
    expect(message).toContain('an agent is working in this folder');
    expect(message).not.toContain('/private');
    expect(describeRefusal('checkpoint_too_large', 'checkpoint')).toContain('checkpoint result exceeds');
  });

  it('submits once and uses status only to obtain the actual successful host receipt', async () => {
    const admission = { operation: 'original', admission: 'token' };
    const receipt = { state: 'settled' as const, applied: true, result: { reverted: ['a.txt'] } };
    const submit = vi.fn(async () => ({ state: 'pending' as const, applied: null }));
    const status = vi.fn(async () => receipt);
    const result = await runReviewedOperation({
      review: async () => admission, submit, status, current: () => true, admitted: vi.fn(), waitMs: 0,
    });
    expect(submit).toHaveBeenCalledExactlyOnceWith(admission);
    expect(status).toHaveBeenCalledExactlyOnceWith('original');
    expect(result.receipt).toEqual(receipt);
    expect(describeReceipt(result.receipt, 'checkpoint')).toBe('The host applied the checkpoint change.');
  });
});
