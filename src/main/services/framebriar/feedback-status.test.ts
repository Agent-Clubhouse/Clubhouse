import { describe, expect, it } from 'vitest';
import type { FramebriarAccessView, FramebriarOutboxView } from '../../vendor/framebriar/adapters/node/index.mjs';
import { DISCONNECTED_ACCESS, EMPTY_OUTBOX, REJECTED, stoppedFeedbackStatus, toFeedbackStatus } from './feedback-status';

const access: FramebriarAccessView = {
  state: 'connected', connected: true, enrolled: true, canCapture: true, notice: null, noticeReason: null,
  expiresAt: '2027-02-01T12:00:00.000Z',
};
const outbox: FramebriarOutboxView = {
  state: 'available', items: 9, bytes: 800, maxItems: 12, maxBytes: 1024, blocked: 1, correlationWaiting: 2,
  heldForEnrollment: 4, heldBytes: 300, heldUnreadable: 3, heldUnreadableBytes: 230,
  releaseToken: 'release', clearToken: 'clear', retention: 'until-delivered-or-cleared',
};

describe('stoppedFeedbackStatus', () => {
  it('starts with frozen disconnected SDK views and returns an empty renderer status', () => {
    expect(REJECTED).toBe('enrollment-response-rejected');
    expect(Object.isFrozen(DISCONNECTED_ACCESS)).toBe(true);
    expect(Object.isFrozen(EMPTY_OUTBOX)).toBe(true);
    const disconnected: Omit<FramebriarAccessView, 'noticeReason'> = {
      state: 'disconnected', connected: false, enrolled: false, canCapture: false, notice: null, expiresAt: null,
    };
    const empty: Omit<FramebriarOutboxView, 'items' | 'retention'> = {
      state: 'checking', bytes: 0, maxItems: 10, maxBytes: 33_554_432, blocked: 0,
      heldForEnrollment: 0, heldBytes: 0, heldUnreadable: 0, heldUnreadableBytes: 0, releaseToken: null, clearToken: null,
    };
    expect(DISCONNECTED_ACCESS).toStrictEqual({ ...disconnected, noticeReason: null });
    expect(EMPTY_OUTBOX).toStrictEqual({ ...empty, items: 0, retention: 'until-delivered-or-cleared' });
    expect(stoppedFeedbackStatus()).toStrictEqual({
      ...disconnected, started: false, storage: { available: true }, outbox: { ...empty, pending: 0 }, received: [],
    });
  });
});

describe('toFeedbackStatus', () => {
  it('projects the SDK counters and snapshots received ids in order without leaking SDK-only fields', () => {
    const received = ['second', 'first'];
    const status = toFeedbackStatus(true, { available: true, reason: 'obsolete' },
      { ...access, feedbackCorrelationVersion: 1 }, outbox, received);
    received.unshift('third');
    expect(status).toStrictEqual({
      started: true, state: 'connected', connected: true, enrolled: true, canCapture: true,
      notice: null, expiresAt: access.expiresAt, storage: { available: true },
      outbox: {
        state: 'available', pending: 9, blocked: 1, correlationWaiting: 2, heldForEnrollment: 4, heldBytes: 300,
        heldUnreadable: 3, heldUnreadableBytes: 230, releaseToken: 'release', clearToken: 'clear',
        bytes: 800, maxItems: 12, maxBytes: 1024,
      },
      received: ['second', 'first'],
    });
  });

  it.each([
    { storage: { available: false, reason: 'disk full' }, state: 'connected', expected: 'disk full' },
    { storage: { available: false, reason: '' }, state: 'connected', expected: '' },
    { storage: { available: true }, state: 'storage-unavailable', expected: 'storage-unavailable' },
  ] as const)('disables capture and preserves the storage reason for %j', row => {
    const status = toFeedbackStatus(true, row.storage, { ...access, state: row.state }, outbox, []);
    expect(status.storage).toStrictEqual({ available: false, reason: row.expected });
    expect(status.canCapture).toBe(false);
  });

  it.each([false, 'true'])('requires explicit capture permission even when connected (got %j)', canCapture => {
    const view = { ...access, canCapture } as FramebriarAccessView;
    expect(toFeedbackStatus(true, { available: true }, view, outbox, []).canCapture).toBe(false);
  });

  it('hides a stale release token on a rejection notice but retains the independent clear token', () => {
    const status = toFeedbackStatus(true, { available: true },
      { ...DISCONNECTED_ACCESS, notice: REJECTED, noticeReason: 'invalid-token' }, outbox, []);
    expect(status.notice).toBe(REJECTED);
    expect(status).not.toHaveProperty('noticeReason');
    expect(status.outbox).toMatchObject({ releaseToken: null, clearToken: 'clear' });
    expect(outbox.releaseToken).toBe('release');
  });

  it('preserves enrollment and release for a different notice while offline', () => {
    const status = toFeedbackStatus(true, { available: true },
      { ...access, state: 'offline', connected: false, notice: 'connection-uncertain' }, outbox, []);
    expect(status).toMatchObject({
      started: true, state: 'offline', connected: false, enrolled: true, notice: 'connection-uncertain',
      outbox: { releaseToken: 'release' },
    });
  });

  it('omits zero waiting counts and defaults missing unreadable counters from older SDKs', () => {
    const legacy: FramebriarOutboxView = {
      ...outbox, correlationWaiting: 0, heldUnreadable: undefined, heldUnreadableBytes: undefined,
    };
    const status = toFeedbackStatus(true, { available: true }, access, legacy, []);
    expect(status.outbox).not.toHaveProperty('correlationWaiting');
    expect(status.outbox).toMatchObject({ heldUnreadable: 0, heldUnreadableBytes: 0 });
  });
});
