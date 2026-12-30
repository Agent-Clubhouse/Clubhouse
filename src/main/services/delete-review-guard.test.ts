import { describe, expect, it, vi } from 'vitest';
import {
  assertDeleteReview,
  assertDeleteReviewCurrent,
  noteDeleteReviewEffect,
  reviewedDeleteMessage,
  withDeleteReview,
} from './delete-review-guard';
import { RemoteManagementAuthorityError, withRemoteManagementAuthority } from './remote-management-authority';

const guard = async () => {};

describe('delete review effects', () => {
  it('keeps an approval refusal scoped to its item and the original error', async () => {
    const refusal = new Error('This approval expired.');
    await withDeleteReview(async () => { throw refusal; }, async () => {
      await expect(assertDeleteReview('/project', 'target')).rejects.toBe(refusal);
      expect(reviewedDeleteMessage(refusal)).toBe('This approval expired.');
      expect(reviewedDeleteMessage(new Error(refusal.message))).not.toBe(refusal.message);
      refusal.message = 'unexpected driver text';
      expect(reviewedDeleteMessage(refusal)).toBe('This approval expired.');
      withDeleteReview(guard, () => {
        expect(reviewedDeleteMessage(refusal)).toContain('Check its status and files');
      });
    });
    expect(reviewedDeleteMessage(refusal)).toContain('Check its status and files');
  });

  it.each([
    ' Earlier deliveries were already moved to Trash and can be restored from there.',
    ' Git removal may be incomplete. Check the folder and its Git registration.',
  ])('retains only exact recovery advice on the recorded refusal (%s)', async (advice) => {
    const original = 'This approval expired.';
    const refusal = new Error(original);
    await withDeleteReview(async () => { throw refusal; }, async () => {
      await expect(assertDeleteReview('/project', 'target')).rejects.toBe(refusal);
      refusal.message += advice;
      expect(reviewedDeleteMessage(refusal)).toBe(original + advice);
      expect(reviewedDeleteMessage(new Error(original + advice))).not.toContain(original);
      refusal.message += ' private driver detail';
      expect(reviewedDeleteMessage(refusal)).toBe(original);
      refusal.message = original + ' private driver detail' + advice;
      expect(reviewedDeleteMessage(refusal)).toBe(original);
    });
  });

  it('does nothing outside a reviewed deletion', () => {
    expect(() => assertDeleteReviewCurrent()).not.toThrow();
    expect(() => noteDeleteReviewEffect()).not.toThrow();
  });

  it('records effects without a synchronous check', () => {
    const onEffect = vi.fn<() => void>();
    withDeleteReview(guard, () => noteDeleteReviewEffect(), onEffect);
    expect(onEffect).toHaveBeenCalledTimes(1);
  });

  it('checks immediately before recording, and only records when noting an effect', async () => {
    const order: string[] = [];
    await withDeleteReview(guard, async () => {
      await Promise.resolve();
      assertDeleteReviewCurrent();
      noteDeleteReviewEffect();
    }, () => { order.push('effect'); }, () => { order.push('check'); });
    expect(order).toEqual(['check', 'check', 'effect']);
  });

  it('records nothing when the check refuses, and checks again next time', () => {
    const refusal = new Error('lapsed');
    const onEffect = vi.fn<() => void>();
    const checkCurrent = vi.fn<() => void>().mockImplementationOnce(() => { throw refusal; });
    withDeleteReview(guard, () => {
      expect(() => noteDeleteReviewEffect()).toThrow(refusal);
      expect(onEffect).not.toHaveBeenCalled();
      noteDeleteReviewEffect();
    }, onEffect, checkCurrent);
    expect(checkCurrent).toHaveBeenCalledTimes(2);
    expect(onEffect).toHaveBeenCalledTimes(1);
  });

  it('leaves the asynchronous guard to assertDeleteReview alone', async () => {
    const asyncGuard = vi.fn(async () => {});
    const checkCurrent = vi.fn<() => void>();
    await withDeleteReview(asyncGuard, () => assertDeleteReview('/repo', 'agent'), undefined, checkCurrent);
    expect(asyncGuard).toHaveBeenCalledWith('/repo', 'agent');
    expect(checkCurrent).not.toHaveBeenCalled();
    withDeleteReview(asyncGuard, () => assertDeleteReviewCurrent(), undefined, checkCurrent);
    expect(asyncGuard).toHaveBeenCalledTimes(1);
  });

  it('rechecks remote authority, including after the synchronous check', async () => {
    let revoked = false;
    const onEffect = vi.fn<() => void>();
    await withRemoteManagementAuthority(
      () => { if (revoked) throw new RemoteManagementAuthorityError(); },
      async () => {
        withDeleteReview(guard, () => {
          expect(() => noteDeleteReviewEffect()).toThrow(RemoteManagementAuthorityError);
        }, onEffect, () => { revoked = true; });
        expect(() => assertDeleteReviewCurrent()).toThrow(RemoteManagementAuthorityError);
        withDeleteReview(guard, () => {
          expect(() => noteDeleteReviewEffect()).toThrow(RemoteManagementAuthorityError);
        }, onEffect);
      },
    );
    expect(onEffect).not.toHaveBeenCalled();
  });
});
