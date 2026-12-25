import type { FramebriarAccessView, FramebriarOutboxView } from '../../vendor/framebriar/adapters/node/index.mjs';
import type { FeedbackStatus } from '../../../shared/feedback-types';

/** The SDK refused a 2xx JSON redeem reply: the invitation was probably spent, and no session is left. */
export const REJECTED = 'enrollment-response-rejected';

export const DISCONNECTED_ACCESS: FramebriarAccessView = Object.freeze({
  state: 'disconnected', connected: false, enrolled: false, canCapture: false, notice: null, noticeReason: null, expiresAt: null,
});
export const EMPTY_OUTBOX: FramebriarOutboxView = Object.freeze({
  state: 'checking', items: 0, bytes: 0, maxItems: 10, maxBytes: 32 * 1024 * 1024, blocked: 0, heldForEnrollment: 0, heldBytes: 0, heldUnreadable: 0, heldUnreadableBytes: 0, releaseToken: null, clearToken: null, retention: 'until-delivered-or-cleared',
});

/** What the renderer sees while Feedback isn't running (switch off, or before start). */
export function stoppedFeedbackStatus(): FeedbackStatus {
  return toFeedbackStatus(false, { available: true }, DISCONNECTED_ACCESS, EMPTY_OUTBOX, []);
}

/** Mapping from SDK views to the renderer's status. Pure, for tests. */
export function toFeedbackStatus(
  started: boolean,
  storage: { available: boolean; reason?: string },
  access: FramebriarAccessView,
  outbox: FramebriarOutboxView,
  received: readonly string[],
): FeedbackStatus {
  const storageUnavailable = !storage.available || access.state === 'storage-unavailable';
  return {
    started,
    state: access.state,
    connected: access.connected,
    enrolled: access.enrolled,
    canCapture: access.canCapture === true && !storageUnavailable,
    notice: access.notice,
    expiresAt: access.expiresAt,
    storage: storageUnavailable
      ? { available: false, reason: storage.reason ?? 'storage-unavailable' }
      : { available: true },
    outbox: {
      state: outbox.state,
      pending: outbox.items,
      blocked: outbox.blocked,
      ...(outbox.correlationWaiting ? { correlationWaiting: outbox.correlationWaiting } : {}),
      heldForEnrollment: outbox.heldForEnrollment,
      heldBytes: outbox.heldBytes,
      heldUnreadable: outbox.heldUnreadable ?? 0,
      heldUnreadableBytes: outbox.heldUnreadableBytes ?? 0,
      // The SDK's outbox refreshes after this notice, so an older token can linger. It can't release.
      releaseToken: access.notice === REJECTED ? null : outbox.releaseToken,
      // Not hidden with it: clearing needs no connection, and the SDK checks this token itself.
      clearToken: outbox.clearToken,
      bytes: outbox.bytes,
      maxItems: outbox.maxItems,
      maxBytes: outbox.maxBytes,
    },
    received: [...received],
  };
}
