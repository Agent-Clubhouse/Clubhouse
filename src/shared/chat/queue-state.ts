/**
 * The runtime queue's terminal "Delivery unknown" (#5187).
 *
 * A writer that cannot tell whether a message it handed over reached the agent
 * emits `queue_state` with status `delivery_unknown`. The status is terminal:
 *
 * - Fence. Once a message id is `delivery_unknown`, a later `queued`,
 *   `dispatching`, `delivered` or `failed` for it is ignored. It never goes back
 *   to sending and never becomes delivered. `removed` (and clearing the queue)
 *   still applies, since it only takes the id out of the queue list.
 * - Durable before publish. The writer awaits a durable commit (main's
 *   `persistDeliveryUnknown`, an fsync'd ledger) and publishes through
 *   `publishDeliveryUnknown`, which publishes only on that commit. A failed
 *   persist, a void result or one still pending at the timeout publishes
 *   nothing terminal; the message keeps its non-terminal state.
 * - Replay. After a restart the ledger and the transcript still hold it;
 *   folding the transcript shows the row as unknown again, and
 *   `deliveryUnknownReplay` (main: `deliveryUnknownReplayFor`, which adds the
 *   ledger) gives the terminal transition to re-emit.
 * - Old peers. Over Annex the status travels as `failed` with
 *   `reason: 'delivery_unknown'` (`queueStateEventForWire`), so a peer whose
 *   validator only knows the older statuses accepts it. A current receiver maps
 *   it back (`normalizeQueueTransition`). An older peer that ignores the reason
 *   shows a plain failure: that is a compatibility limit, not a safe unknown
 *   receipt. `failed` never means delivered, and the desktop runtime and chat
 *   store never resend a queue message because it failed.
 */
import type { ChatEvent, ChatEventDataMap, QueueTransitionStatus } from './events';

export type QueueStateData = ChatEventDataMap['queue_state'];
export type QueueTransition = QueueStateData['transition'];

/** True for a terminal unknown in either form: the status itself, or the wire form (`failed` + reason). */
export function isDeliveryUnknownTransition(transition: Pick<QueueTransition, 'status' | 'reason'>): boolean {
  return transition.status === 'delivery_unknown' || (transition.status === 'failed' && transition.reason === 'delivery_unknown');
}

/** A transition as a current receiver folds it: the wire form of an unknown becomes `delivery_unknown` again. */
export function normalizeQueueTransition(transition: QueueTransition): QueueTransition {
  if (transition.status === 'failed' && transition.reason === 'delivery_unknown') {
    return { messageIds: transition.messageIds, status: 'delivery_unknown' };
  }
  return transition;
}

/**
 * Whether a status arriving for an id already `delivery_unknown` is ignored.
 * Only `removed` gets through, and it only touches queue membership.
 */
export function isFencedAfterDeliveryUnknown(status: QueueTransitionStatus): boolean {
  return status !== 'removed';
}

/** `queue_state` data as it crosses Annex: never the new status, which older validators reject. */
export function queueStateForWire(data: QueueStateData): QueueStateData {
  if (data.transition.status !== 'delivery_unknown') return data;
  return { ...data, transition: { messageIds: data.transition.messageIds, status: 'failed', reason: 'delivery_unknown' } };
}

/** An event as it crosses Annex. Only `queue_state` with `delivery_unknown` changes. */
export function queueStateEventForWire<E extends ChatEvent>(event: E): E {
  if (event.type !== 'queue_state' || event.data.transition.status !== 'delivery_unknown') return event;
  return { ...event, data: queueStateForWire(event.data) };
}

/** An event the writer must have in the transcript before it is published. */
export function mustPersistBeforePublish(event: Pick<ChatEvent, 'type' | 'data'>): boolean {
  return event.type === 'queue_state' && isDeliveryUnknownTransition((event.data as QueueStateData).transition);
}

/** Proof a durable store committed these ids (see main's `persistDeliveryUnknown`). */
export interface DurableCommit {
  durable: true;
  messageIds: string[];
}

/**
 * How a delivery-unknown persist ended, as the writer sees it:
 * `durable` committed; `failed` rejected, or resolved without a commit for
 * every id (a void callback proves nothing); `not_awaited` hadn't finished
 * when the wait ran out, so it is unknown whether it ever will.
 */
export type DeliveryUnknownCommitResult =
  | { state: 'durable'; commit: DurableCommit }
  | { state: 'failed'; error: unknown }
  | { state: 'not_awaited' };

/** How long a writer waits for the durable commit before giving up on publishing. */
export const DELIVERY_UNKNOWN_COMMIT_TIMEOUT_MS = 10_000;

function isCommitFor(commit: unknown, messageIds: readonly string[]): commit is DurableCommit {
  const c = commit as Partial<DurableCommit> | null | undefined;
  return !!c && c.durable === true && Array.isArray(c.messageIds) && messageIds.every((id) => c.messageIds!.includes(id));
}

/**
 * Durable before publish. Awaits `persist` and calls `publish` (the terminal
 * `delivery_unknown` event) only when it resolved with a commit naming every
 * id, within `timeoutMs`. On `failed` or `not_awaited` nothing is published:
 * the message stays in its non-terminal state rather than showing a terminal
 * unknown no store holds. A persist that settles after the wait ran out is
 * ignored, so it can't publish late or change the result. `publish` runs at
 * most once.
 */
export function publishDeliveryUnknown(input: {
  messageIds: readonly string[];
  persist: () => Promise<DurableCommit>;
  publish: () => void | Promise<void>;
  timeoutMs?: number;
  /** Starts a timer and returns a way to cancel it; replaceable in tests. */
  startTimer?: (fire: () => void, ms: number) => () => void;
}): Promise<DeliveryUnknownCommitResult> {
  const startTimer = input.startTimer ?? ((fire, ms) => {
    const t = setTimeout(fire, ms);
    (t as { unref?: () => void }).unref?.();
    return () => clearTimeout(t);
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    const cancel = startTimer(() => {
      if (settled) return;
      settled = true;
      resolve({ state: 'not_awaited' });
    }, input.timeoutMs ?? DELIVERY_UNKNOWN_COMMIT_TIMEOUT_MS);
    let pending: Promise<DurableCommit>;
    try { pending = input.persist(); } catch (error) { pending = Promise.reject(error); }
    Promise.resolve(pending).then((commit) => {
      if (settled) return;
      settled = true;
      cancel();
      if (!isCommitFor(commit, input.messageIds)) {
        resolve({ state: 'failed', error: new Error('The persist resolved without a durable commit for every message') });
        return;
      }
      Promise.resolve().then(input.publish).then(() => resolve({ state: 'durable', commit }), reject);
    }, (error: unknown) => {
      if (settled) return;
      settled = true;
      cancel();
      resolve({ state: 'failed', error });
    });
  });
}

/**
 * Message ids a transcript left as `delivery_unknown`, in first-seen order.
 * Later statuses don't undo it (the fence), so replay gets the same answer
 * however the events after it went.
 */
export function deliveryUnknownMessageIds(events: readonly ChatEvent[]): string[] {
  const unknown = new Set<string>();
  for (const event of events) {
    if (event.type !== 'queue_state') continue;
    const transition = normalizeQueueTransition(event.data.transition);
    if (transition.status !== 'delivery_unknown') continue;
    for (const id of transition.messageIds) unknown.add(id);
  }
  return [...unknown];
}

/**
 * The transition a writer re-emits after a restart for the ids a transcript
 * left unknown: terminal, with none of them in the queue. Null when there are none.
 */
export function deliveryUnknownReplay(events: readonly ChatEvent[], queuedMessageIds: readonly string[] = []): QueueStateData | null {
  const messageIds = deliveryUnknownMessageIds(events);
  if (messageIds.length === 0) return null;
  const terminal = new Set(messageIds);
  return { queuedMessageIds: queuedMessageIds.filter((id) => !terminal.has(id)), transition: { messageIds, status: 'delivery_unknown' } };
}
