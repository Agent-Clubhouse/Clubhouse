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
 * - Durable before publish. A writer publishes through `publishDeliveryUnknown`:
 *   the unknown goes out at once marked `durable: false`, then, only on a
 *   durable commit (main's `persistDeliveryUnknown`, an fsync'd ledger),
 *   as durable. A failed persist, a void result or one still pending at the
 *   timeout leaves it non-durable. Nothing is published as durable without a
 *   commit, and a message whose record is unsaved or still saving never shows
 *   as "Not delivered" when its session ends.
 * - Replay. After a restart main's `deliveryUnknownReplayFor` re-emits the
 *   ids the ledger holds, and only those. A non-durable id comes back as the
 *   transcript shows it (unknown, if that event was written), never as delivered.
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
    return { messageIds: transition.messageIds, status: 'delivery_unknown', ...(transition.durable === false && { durable: false as const }) };
  }
  return transition;
}

/**
 * Whether a status arriving for an id already `delivery_unknown` is ignored.
 * `removed` gets through (it only touches queue membership), and so does
 * `delivery_unknown` itself, which can only make a non-durable unknown durable.
 */
export function isFencedAfterDeliveryUnknown(status: QueueTransitionStatus): boolean {
  return status !== 'removed' && status !== 'delivery_unknown';
}

/** True for an unknown no durable store holds (`durable: false`). */
export function isNonDurableDeliveryUnknown(transition: Pick<QueueTransition, 'status' | 'reason' | 'durable'>): boolean {
  return isDeliveryUnknownTransition(transition) && transition.durable === false;
}

/** `queue_state` data as it crosses Annex: never the new status, which older validators reject. */
export function queueStateForWire(data: QueueStateData): QueueStateData {
  if (data.transition.status !== 'delivery_unknown') return data;
  return { ...data, transition: {
    messageIds: data.transition.messageIds, status: 'failed', reason: 'delivery_unknown',
    ...(data.transition.durable === false && { durable: false as const }),
  } };
}

/** An event as it crosses Annex. Only `queue_state` with `delivery_unknown` changes. */
export function queueStateEventForWire<E extends ChatEvent>(event: E): E {
  if (event.type !== 'queue_state' || event.data.transition.status !== 'delivery_unknown') return event;
  return { ...event, data: queueStateForWire(event.data) };
}

/** An event that may be published only after a durable commit: a durable `delivery_unknown`. */
export function mustPersistBeforePublish(event: Pick<ChatEvent, 'type' | 'data'>): boolean {
  if (event.type !== 'queue_state') return false;
  const { transition } = event.data as QueueStateData;
  return isDeliveryUnknownTransition(transition) && transition.durable !== false;
}

/** Proof a durable store committed these ids (see main's `persistDeliveryUnknown`). */
export interface DurableCommit {
  durable: true;
  messageIds: string[];
}

/**
 * How a delivery-unknown persist ended, as the writer sees it:
 * `durable` committed; `failed` rejected, or resolved without a commit for
 * exactly these ids (a void callback proves nothing); `not_awaited` hadn't finished
 * when the wait ran out, so it is unknown whether it ever will.
 */
export type DeliveryUnknownCommitResult =
  | { state: 'durable'; commit: DurableCommit }
  | { state: 'failed'; error: unknown }
  | { state: 'not_awaited' };

/** How long a writer waits for the durable commit before giving up on publishing. */
export const DELIVERY_UNKNOWN_COMMIT_TIMEOUT_MS = 10_000;

/** A commit for exactly these ids: a missing, extra or different id is no commit. */
function isCommitFor(commit: unknown, messageIds: readonly string[]): commit is DurableCommit {
  const c = commit as Partial<DurableCommit> | null | undefined;
  if (!c || c.durable !== true || !Array.isArray(c.messageIds)) return false;
  const wanted = new Set(messageIds);
  const got = new Set(c.messageIds);
  return wanted.size === got.size && [...wanted].every((id) => got.has(id));
}

/**
 * Durable before publish. First publishes the unknown as non-durable
 * (`publish(false)`, the event with `durable: false`), so the message is never
 * left looking in flight: a session that ends while the record is being saved
 * shows it as unknown, not "Not delivered". Then awaits `persist` and
 * publishes the durable unknown (`publish(true)`) only when it resolved with
 * a commit naming every id, within `timeoutMs`. On `failed` or `not_awaited`
 * the non-durable unknown stands and nothing durable is published. A persist
 * that settles after the wait ran out is ignored, so it can't publish late or
 * change the result. Each of `publish(false)` and `publish(true)` runs at most once.
 */
export async function publishDeliveryUnknown(input: {
  messageIds: readonly string[];
  persist: () => Promise<DurableCommit>;
  /** Publishes `queue_state` `delivery_unknown` for the ids, with `durable: false` when `durable` is false. */
  publish: (durable: boolean) => void | Promise<void>;
  timeoutMs?: number;
  /** Starts a timer and returns a way to cancel it; replaceable in tests. */
  startTimer?: (fire: () => void, ms: number) => () => void;
}): Promise<DeliveryUnknownCommitResult> {
  await input.publish(false);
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
        resolve({ state: 'failed', error: new Error('The persist resolved without a durable commit for exactly these messages') });
        return;
      }
      Promise.resolve().then(() => input.publish(true)).then(() => resolve({ state: 'durable', commit }), reject);
    }, (error: unknown) => {
      if (settled) return;
      settled = true;
      cancel();
      resolve({ state: 'failed', error });
    });
  });
}

/**
 * Message ids a transcript left as durable `delivery_unknown`, in first-seen
 * order. Non-durable ones are left out: replay re-emits only what a durable
 * store committed. Later statuses don't undo it (the fence), so replay gets
 * the same answer however the events after it went.
 */
export function deliveryUnknownMessageIds(events: readonly ChatEvent[]): string[] {
  const unknown = new Set<string>();
  for (const event of events) {
    if (event.type !== 'queue_state') continue;
    const transition = normalizeQueueTransition(event.data.transition);
    if (transition.status !== 'delivery_unknown' || transition.durable === false) continue;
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
