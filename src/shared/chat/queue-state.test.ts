import { describe, it, expect, vi } from 'vitest';
import type { ChatEvent, ChatEventDataMap } from './events';
import { LEGACY_QUEUE_TRANSITION_STATUSES, QUEUE_TRANSITION_STATUSES } from './events';
import {
  deliveryUnknownMessageIds, deliveryUnknownReplay, isDeliveryUnknownTransition, isFencedAfterDeliveryUnknown,
  mustPersistBeforePublish, normalizeQueueTransition, publishDeliveryUnknown, queueStateEventForWire, queueStateForWire,
  type DurableCommit,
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
    /** A timer the test fires by hand. */
    const manualTimer = () => {
      let fire: (() => void) | undefined;
      let cancelled = false;
      return { start: (f: () => void) => { fire = f; return () => { cancelled = true; }; }, fire: () => fire?.(), cancelled: () => cancelled };
    };
    const commit = (ids: string[]): DurableCommit => ({ durable: true, messageIds: ids });

    it('names the events that need it', () => {
      expect(mustPersistBeforePublish(ev(qs('delivery_unknown', ['q1'])))).toBe(true);
      expect(mustPersistBeforePublish(ev(qs('failed', ['q1'], [], 'delivery_unknown')))).toBe(true);
      expect(mustPersistBeforePublish(ev(qs('failed', ['q1'])))).toBe(false);
    });

    it('publishes only after the durable commit resolves', async () => {
      const calls: string[] = [];
      const timer = manualTimer();
      const result = await publishDeliveryUnknown({
        messageIds: ['q1'],
        persist: async () => { await Promise.resolve(); calls.push('commit'); return commit(['q1']); },
        publish: () => { calls.push('publish'); },
        startTimer: timer.start,
      });
      expect(result).toEqual({ state: 'durable', commit: commit(['q1']) });
      expect(calls).toEqual(['commit', 'publish']);
      expect(timer.cancelled()).toBe(true);
    });

    it('publishes nothing when the persist rejects or throws', async () => {
      for (const persist of [() => Promise.reject(new Error('EIO')), () => { throw new Error('EACCES'); }]) {
        const publish = vi.fn();
        const result = await publishDeliveryUnknown({ messageIds: ['q1'], persist: persist as () => Promise<DurableCommit>, publish, startTimer: manualTimer().start });
        expect(result.state).toBe('failed');
        expect(publish).not.toHaveBeenCalled();
      }
    });

    it('treats a void result, or a commit missing an id, as no commit', async () => {
      const publish = vi.fn();
      // The shape of the production Actions onSettled: it returns nothing.
      const voidCallback = (() => Promise.resolve(undefined)) as unknown as () => Promise<DurableCommit>;
      expect((await publishDeliveryUnknown({ messageIds: ['q1'], persist: voidCallback, publish, startTimer: manualTimer().start })).state).toBe('failed');
      expect((await publishDeliveryUnknown({ messageIds: ['q1', 'q2'], persist: async () => commit(['q1']), publish, startTimer: manualTimer().start })).state).toBe('failed');
      expect(publish).not.toHaveBeenCalled();
    });

    it('gives up at the timeout as not awaited, and a late commit or failure after that changes nothing', async () => {
      for (const late of ['resolve', 'reject'] as const) {
        const timer = manualTimer();
        const publish = vi.fn();
        let settle!: { resolve: (c: DurableCommit) => void; reject: (e: unknown) => void };
        const persisting = new Promise<DurableCommit>((resolve, reject) => { settle = { resolve, reject }; });
        const pending = publishDeliveryUnknown({
          messageIds: ['q1'],
          persist: () => persisting,
          publish,
          startTimer: timer.start,
        });
        timer.fire();
        expect(await pending).toEqual({ state: 'not_awaited' });
        if (late === 'resolve') settle.resolve(commit(['q1'])); else settle.reject(new Error('EIO'));
        // The helper's own handlers on `persisting` were attached first, so they have run once this settles.
        await persisting.catch((): undefined => undefined);
        expect(publish).not.toHaveBeenCalled();
        expect(await pending).toEqual({ state: 'not_awaited' });
      }
    });

    it('a timer firing after the commit settled changes nothing either', async () => {
      const timer = manualTimer();
      const publish = vi.fn();
      const result = await publishDeliveryUnknown({ messageIds: ['q1'], persist: async () => commit(['q1']), publish, startTimer: timer.start });
      timer.fire();
      expect(result.state).toBe('durable');
      expect(publish).toHaveBeenCalledTimes(1);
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
