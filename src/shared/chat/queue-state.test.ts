import { describe, it, expect } from 'vitest';
import type { ChatEvent, ChatEventDataMap } from './events';
import { LEGACY_QUEUE_TRANSITION_STATUSES, QUEUE_TRANSITION_STATUSES } from './events';
import {
  deliveryUnknownMessageIds, deliveryUnknownReplay, isDeliveryUnknownTransition, isFencedAfterDeliveryUnknown,
  mustPersistBeforePublish, normalizeQueueTransition, persistThenPublish, queueStateEventForWire, queueStateForWire,
} from './queue-state';

type QueueState = ChatEventDataMap['queue_state'];

/**
 * The queue_state check a peer from before #5187 runs, written out literally so
 * a change to the shared lists can't quietly widen it: the five statuses it
 * knows, string id lists, and extra fields ignored.
 */
function legacyQueueStateValid(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const d = data as { queuedMessageIds?: unknown; transition?: { messageIds?: unknown; status?: unknown } };
  const ids = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === 'string');
  return ids(d.queuedMessageIds) && !!d.transition && ids(d.transition.messageIds)
    && ['queued', 'dispatching', 'delivered', 'failed', 'removed'].includes(d.transition.status as string);
}

let seq = 0;
const ev = (data: QueueState): ChatEvent => ({ v: 2, agentId: 'a', sessionId: 's', seq: ++seq, ts: seq, type: 'queue_state', data } as ChatEvent);
const qs = (status: QueueState['transition']['status'], ids: string[], left: string[] = [], reason?: 'delivery_unknown'): QueueState =>
  ({ queuedMessageIds: left, transition: { messageIds: ids, status, ...(reason && { reason }) } });

describe('queue_state delivery_unknown contract (#5187)', () => {
  it('adds one status to the older list and nothing else', () => {
    expect(LEGACY_QUEUE_TRANSITION_STATUSES).toEqual(['queued', 'dispatching', 'delivered', 'failed', 'removed']);
    expect(QUEUE_TRANSITION_STATUSES).toEqual([...LEGACY_QUEUE_TRANSITION_STATUSES, 'delivery_unknown']);
  });

  describe('older-peer wire form', () => {
    it('an older validator rejects the new status but accepts its wire form', () => {
      const local = qs('delivery_unknown', ['q1'], ['q2']);
      expect(legacyQueueStateValid(local)).toBe(false);
      const wire = queueStateForWire(local);
      expect(wire).toEqual({ queuedMessageIds: ['q2'], transition: { messageIds: ['q1'], status: 'failed', reason: 'delivery_unknown' } });
      expect(legacyQueueStateValid(wire)).toBe(true);
      const sent = JSON.parse(JSON.stringify(queueStateEventForWire(ev(local)))) as ChatEvent;
      expect(legacyQueueStateValid(sent.data)).toBe(true);
    });

    it('never sends a status an older validator rejects', () => {
      for (const status of QUEUE_TRANSITION_STATUSES) expect(legacyQueueStateValid(queueStateForWire(qs(status, ['q1'])))).toBe(true);
    });

    it('leaves the local event unknown: only the copy that crosses changes', () => {
      const local = ev(qs('delivery_unknown', ['q1']));
      const wire = queueStateEventForWire(local);
      expect(wire).not.toBe(local);
      expect((local.data as QueueState).transition.status).toBe('delivery_unknown');
      const other = ev(qs('delivered', ['q1']));
      expect(queueStateEventForWire(other)).toBe(other);
    });

    it('a current receiver maps it back to delivery_unknown; a plain failed stays failed', () => {
      const back = normalizeQueueTransition(queueStateForWire(qs('delivery_unknown', ['q1'])).transition);
      expect(back).toEqual({ messageIds: ['q1'], status: 'delivery_unknown' });
      expect(normalizeQueueTransition(qs('failed', ['q1']).transition)).toEqual({ messageIds: ['q1'], status: 'failed' });
      expect(isDeliveryUnknownTransition(qs('failed', ['q1'], [], 'delivery_unknown').transition)).toBe(true);
      expect(isDeliveryUnknownTransition(qs('failed', ['q1']).transition)).toBe(false);
    });

    it('is never a false delivered, on either side', () => {
      const wire = queueStateForWire(qs('delivery_unknown', ['q1']));
      expect(wire.transition.status).not.toBe('delivered');
      expect(normalizeQueueTransition(wire.transition).status).not.toBe('delivered');
    });
  });

  it('fences every status but removed', () => {
    expect(QUEUE_TRANSITION_STATUSES.filter((s) => !isFencedAfterDeliveryUnknown(s))).toEqual(['removed']);
  });

  describe('durable before publish', () => {
    it('publishes an unknown only after it is persisted', async () => {
      const calls: string[] = [];
      const event = ev(qs('delivery_unknown', ['q1']));
      expect(mustPersistBeforePublish(event)).toBe(true);
      const ok = await persistThenPublish(event, {
        append: async () => { await Promise.resolve(); calls.push('append'); },
        publish: () => { calls.push('publish'); },
      });
      expect(ok).toBe(true);
      expect(calls).toEqual(['append', 'publish']);
    });

    it('publishes nothing when persisting an unknown fails (wire form included)', async () => {
      for (const event of [ev(qs('delivery_unknown', ['q1'])), ev(qs('failed', ['q1'], [], 'delivery_unknown'))]) {
        const published: ChatEvent[] = [];
        const ok = await persistThenPublish(event, { append: () => { throw new Error('disk full'); }, publish: (e) => published.push(e) });
        expect(ok).toBe(false);
        expect(published).toEqual([]);
      }
    });

    it('keeps publishing other events when an append fails, as before', async () => {
      const event = ev(qs('failed', ['q1']));
      expect(mustPersistBeforePublish(event)).toBe(false);
      const published: ChatEvent[] = [];
      expect(await persistThenPublish(event, { append: () => Promise.reject(new Error('disk full')), publish: (e) => published.push(e) })).toBe(true);
      expect(published).toEqual([event]);
    });
  });

  describe('restart replay', () => {
    it('finds the ids a transcript left unknown, whatever came after', () => {
      const transcript = [
        ev(qs('queued', ['q1'], ['q1'])), ev(qs('queued', ['q2'], ['q1', 'q2'])), ev(qs('queued', ['q3'], ['q1', 'q2', 'q3'])),
        ev(qs('dispatching', ['q1'], ['q2', 'q3'])),
        ev(qs('delivery_unknown', ['q1'], ['q2', 'q3'])),
        ev(qs('delivered', ['q1'], ['q2', 'q3'])),
        ev(qs('failed', ['q2'], ['q3'], 'delivery_unknown')),
        ev(qs('dispatching', ['q2'], ['q3'])),
        ev(qs('delivered', ['q3'])),
      ];
      expect(deliveryUnknownMessageIds(transcript)).toEqual(['q1', 'q2']);
    });

    it('re-emits them as terminal, out of the queue, in a form older peers accept once sent', () => {
      const transcript = [ev(qs('queued', ['q1'], ['q1'])), ev(qs('delivery_unknown', ['q1'])), ev(qs('delivered', ['q1']))];
      const replay = deliveryUnknownReplay(transcript, ['q1', 'q4']);
      expect(replay).toEqual({ queuedMessageIds: ['q4'], transition: { messageIds: ['q1'], status: 'delivery_unknown' } });
      expect(legacyQueueStateValid(queueStateForWire(replay!))).toBe(true);
      expect(normalizeQueueTransition(queueStateForWire(replay!).transition).status).toBe('delivery_unknown');
    });

    it('has nothing to re-emit when no message was unknown', () => {
      expect(deliveryUnknownReplay([ev(qs('failed', ['q1'])), ev(qs('delivered', ['q2']))])).toBeNull();
    });
  });
});
