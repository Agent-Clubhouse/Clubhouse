import { afterEach, expect, it, vi } from 'vitest';
import { emitLocalQueueTransition, onLocalQueueTransition, resetQueueTelemetryForTesting } from './message-queue-events';

afterEach(resetQueueTelemetryForTesting);

it('reaches its listeners until they stop, for the local queue', () => {
  const listener = vi.fn();
  const stop = onLocalQueueTransition(listener);
  const event = { agentId: 'agent', messageId: 'message', status: 'queued', source: 'user', queuedAt: 1, at: 1, waitedMs: 0, queueDepth: 1, messageCount: 1 } as const;
  emitLocalQueueTransition(event);
  expect(listener).toHaveBeenCalledExactlyOnceWith(event);
  stop();
  emitLocalQueueTransition(event);
  expect(listener).toHaveBeenCalledTimes(1);
});
