import { afterEach, expect, it, vi } from 'vitest';
import { emitLocalQueueTransition, onAnnexDeliveryTransition, onLocalQueueTransition, resetQueueTelemetryForTesting } from './message-queue-events';
import { emitAnnexDeliveryTransition, emitLocalQueueTransition as emitLegacyLocal } from './scribe/queue-telemetry';

// Both import paths share one bus, without starting a Scribe collector.
afterEach(resetQueueTelemetryForTesting);

it('keeps neutral consumers alive and shares the legacy local publisher', () => {
  const listener = vi.fn();
  const stop = onLocalQueueTransition(listener);
  const event = { agentId: 'agent', messageId: 'message', status: 'queued', source: 'user', queuedAt: 1, at: 1, waitedMs: 0, queueDepth: 1, messageCount: 1 } as const;
  emitLegacyLocal(event);
  emitLocalQueueTransition(event);
  expect(listener).toHaveBeenCalledTimes(2);
  expect(listener).toHaveBeenCalledWith(event);
  stop();
  emitLegacyLocal(event);
  expect(listener).toHaveBeenCalledTimes(2);
});

it('preserves the Annex publisher through the re-export shim', () => {
  const listener = vi.fn();
  onAnnexDeliveryTransition(listener);
  const event = { callId: 'call', callerId: 'caller', targetId: 'target', tool: 'message_agent', state: 'queued', queuedAt: 1, at: 1, waitedMs: 0, attempts: 0 } as const;
  emitAnnexDeliveryTransition(event);
  expect(listener).toHaveBeenCalledExactlyOnceWith(event);
});
