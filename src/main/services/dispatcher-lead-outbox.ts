/**
 * Messages typed to the lead's Dispatcher while its computer is offline (#3353).
 *
 * A follower's pane is the lead's chat (#3352). While the lead is offline,
 * what the person types waits here, in order, and goes to the lead's chat when
 * its computer is back, as a `chat.send` like any other. A message keeps its
 * command id and host epoch before dispatch. Unknown outcomes are reconciled
 * by receipt reads only, including across restarts. An explicit "not now"
 * refusal permits a new command with a new id. A sleeping lead chat is woken
 * with the message as its first, as a phone does.
 *
 * Unsent messages wait at most a day. Failed and unconfirmed attempts keep
 * their message and identity outside the delivery queue, within the same cap,
 * until the person dismisses the notice. Neither is retried automatically.
 * Expiry and refusals are also shown until dismissed.
 *
 * Messages go to the computer they were written for, even if the lead changes
 * or this computer takes back meanwhile: they were written to that chat.
 */

import { randomUUID } from 'crypto';
import type { MobileReceipt } from '../../shared/mobile-control';
import { appLog } from './log-service';
import { createSettingsStore } from './settings-store';
import { LEAD_OUTBOX_EXPIRY_MS, LEAD_OUTBOX_HELD_SHOWN, LEAD_OUTBOX_MAX, LEAD_OUTBOX_MAX_CHARS, type LeadOutboxNotice, type LeadOutboxState } from '../../shared/dispatcher-lead';
import { bindCreatedRecords, capturePairing, rebindRecord, recordActive, remotePeers } from './pairing-bindings';
import { currentSettingsOrigin } from './settings-audit';

interface Waiting {
  id: string;
  machine: string;
  text: string;
  queuedAt: string;
  /** Terminal outcome kept with the original message until the person dismisses it. */
  failure?: MobileReceipt;
  /** New entries have not been dispatched. Older unmarked entries may already have run. */
  unsent?: boolean;
  /** Persisted before POST. Recovery only reads this original receipt, never posts again. */
  attemptEpoch?: string;
  uncertain?: boolean;
  /** Its first id, kept when a retry gives it a new one: what binds it to the pairing it was written under. Absent on older items. */
  key?: string;
}

const itemKey = (item: Waiting) => item.key ?? item.id;
/** Written under the pairing with its computer that is current now. Held otherwise: kept, never sent, until the person decides. */
const sendable = (item: Waiting) => recordActive('lead-outbox', itemKey(item), remotePeers([item.machine]));

interface OutboxFile {
  items: Waiting[];
  expired: number;
  failed: string | null;
  /** The message `failed` is about. Absent on files written before #5064. */
  failedId?: string;
}

// A failed save is rolled back: a message reported as not kept must not wait in memory and be sent (#5063).
const store = createSettingsStore<OutboxFile>('dispatcher-lead-outbox.json', { items: [], expired: 0, failed: null }, undefined, { atomic: true, rollBackFailedSaves: true });

export interface LeadOutboxHooks {
  connected: (machine: string) => boolean;
  /** The lead's Dispatcher chat agent on that computer, from its snapshot. */
  dispatcherAgentId: (machine: string) => string | undefined;
  /** That chat's current session, and whether a chat session runs it now, from its chat page. */
  chatSession: (machine: string, agentId: string) => Promise<{ sessionId: string | null; live: boolean }>;
  epoch: (machine: string) => Promise<string>;
  receipt: (machine: string, epoch: string, commandId: string) => Promise<MobileReceipt | null>;
  /** Sends a chat command with this id; answers the receipt (a refusal is a receipt too). */
  send: (machine: string, command: Record<string, unknown>, commandId: string, epoch: string) => Promise<unknown>;
  /** Wakes the chat with this message as its first (`agent.start`, resume), with this id. */
  wake: (machine: string, agentId: string, message: string, commandId: string, epoch: string) => Promise<unknown>;
  onConnected: (listener: (machine: string) => void) => () => void;
}

let hooks: LeadOutboxHooks | undefined;
const listeners = new Set<() => void>();
const flushing = new Set<string>();

export function onLeadOutboxChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function read(): OutboxFile {
  const file = store.get();
  return { items: Array.isArray(file.items) ? file.items : [], expired: file.expired ?? 0, failed: file.failed ?? null,
    ...(file.failed && file.failedId && { failedId: file.failedId }) };
}

/** `ids` are the first ids of the messages this write is about, for the log: never their text. */
async function save(next: OutboxFile, operation: string, ids: string[]): Promise<void> {
  try {
    await store.save(next);
  } catch (err) {
    // The code only: the message of a file-system error names paths.
    appLog('core:dispatcher', 'warn', 'Could not save the lead Dispatcher outbox', { meta: { operation, code: (err as NodeJS.ErrnoException)?.code ?? null, ids } });
    throw err;
  }
  for (const listener of [...listeners]) {
    try { listener(); } catch { /* telemetry-exempt: one listener failing must not stop the others */ }
  }
}

/** Only unsent messages expire away. An attempted or legacy message needs a dismissable notice. */
async function expire(now: number): Promise<OutboxFile> {
  const file = read();
  const changed: string[] = [];
  const kept = file.items.flatMap(item => {
    // A held message is the person's to send or discard: it never expires on its own.
    if (!sendable(item) || item.failure || item.uncertain || now - Date.parse(item.queuedAt) < LEAD_OUTBOX_EXPIRY_MS) return [item];
    changed.push(itemKey(item));
    return item.attemptEpoch || item.unsent !== true ? [{ ...item, uncertain: true }] : [];
  });
  if (changed.length === 0) return file;
  const dropped = file.items.length - kept.length;
  const next = { ...file, items: kept, expired: file.expired + dropped };
  await save(next, 'expire', changed);
  if (dropped) appLog('core:dispatcher', 'info', 'Messages for the lead Dispatcher expired', { meta: { count: dropped } });
  return next;
}

function isUncertain(item: Waiting, now: number): boolean {
  return !item.failure && (item.uncertain === true || (now - Date.parse(item.queuedAt) >= LEAD_OUTBOX_EXPIRY_MS && (!!item.attemptEpoch || item.unsent !== true)));
}

/** Saved refusals and failures come first; uncertainty is a separate dismissal. */
function savedFailure(file: OutboxFile): string | null {
  const messages = new Set<string>();
  if (file.failed && file.failed !== UNCERTAIN) messages.add(file.failed);
  for (const item of file.items) {
    if (item.failure) messages.add(item.failure.error?.message || 'The lead’s Dispatcher could not deliver a waiting message.');
  }
  return [...messages].join(' ') || null;
}

function uncertainNotice(item: Waiting): string {
  const text = item.text.replace(/\s+/g, ' ').trim();
  const preview = text.length > 80 ? `${text.slice(0, 80)}…` : text;
  return `The waiting message “${preview}” may have been delivered. Check the lead’s conversation before sending it again.`;
}

export function leadOutboxState(machine: string | null, now = Date.now()): LeadOutboxState {
  const file = read();
  const live = file.items.filter(item => sendable(item) && !item.failure && !isUncertain(item, now) && now - Date.parse(item.queuedAt) < LEAD_OUTBOX_EXPIRY_MS);
  const mine = machine ? live.filter(item => item.machine === machine) : live;
  const uncertain = file.items.find(item => isUncertain(item, now));
  // Held: not sendable under the pairing now. Failed or unconfirmed ones stay notices, never resent.
  const held = file.items.filter(item => !sendable(item) && !item.failure && !isUncertain(item, now)).slice(0, LEAD_OUTBOX_HELD_SHOWN)
    .map(({ id, machine: heldFor, text, queuedAt }) => ({ id, machine: heldFor, text, queuedAt }));
  const notice = shownNotice(file, now);
  return { waiting: mine.length, oldestAt: mine[0]?.queuedAt ?? null, expired: file.expired,
    failed: savedFailure(file) ?? (uncertain ? uncertainNotice(uncertain) : null), ...(held.length > 0 && { held }),
    ...(notice && { notice }) };
}

/** Names what `expired` and `failed` are showing, in the same order of precedence. */
function shownNotice(file: OutboxFile, now: number): LeadOutboxNotice | undefined {
  const { expired } = file;
  if (savedFailure(file)) {
    const ids = new Set(file.items.filter(item => item.failure).map(item => item.id));
    if (file.failedId) ids.add(file.failedId);
    return { category: 'failed', ids: [...ids], expired };
  }
  const uncertain = file.items.find(item => isUncertain(item, now));
  if (uncertain) return { category: 'uncertain', ids: [uncertain.id], expired };
  return expired > 0 ? { category: 'expired', ids: [], expired } : undefined;
}

function assertPerson(): void {
  const origin = currentSettingsOrigin();
  if (origin.surface !== 'ui' || origin.actorId) throw new Error('Only the person can decide about a held message.');
}

/**
 * The person sends a held message after all, from a window on this computer:
 * it is bound to the pairing with its computer as it is now, then goes with
 * the rest. Refused while that computer isn't paired.
 */
export async function sendHeldLeadMessage(id: string): Promise<void> {
  assertPerson();
  const item = read().items.find((i) => i.id === id);
  if (!item) throw new Error('That message is no longer here.');
  if (sendable(item)) return;
  rebindRecord('lead-outbox', itemKey(item), remotePeers([item.machine]));
  for (const listener of [...listeners]) {
    try { listener(); } catch { /* telemetry-exempt: one listener failing must not stop the others */ }
  }
  if (hooks?.connected(item.machine)) void flushLeadOutbox(item.machine);
}

/** The person discards a held message, from a window on this computer. Only held ones: a waiting message still goes. */
export async function discardHeldLeadMessage(id: string): Promise<void> {
  assertPerson();
  const file = read();
  const item = file.items.find((i) => i.id === id);
  if (!item) return;
  if (sendable(item)) throw new Error('That message is waiting to be sent, not held.');
  await save({ ...file, items: file.items.filter((i) => i.id !== id) }, 'discard', [itemKey(item)]);
}

/** A message for the lead's chat on `machine`, kept until that computer is back. */
export async function queueForLead(machine: string, text: string, now = Date.now()): Promise<{ id: string }> {
  if (!text.trim()) throw new Error('There’s nothing to send.');
  if (text.length > LEAD_OUTBOX_MAX_CHARS) throw new Error('That message is too long to keep while the lead is offline. Shorten it, or send it when it’s back.');
  await expire(now);
  // Expiry may have awaited disk while a flush delivered and removed another item.
  const file = read();
  if (file.items.length >= LEAD_OUTBOX_MAX && file.items.some(item => item.failure || item.uncertain)) throw new Error(`${LEAD_OUTBOX_MAX} messages are already kept for the lead. Dismiss the failure notice to make room.`);
  if (file.items.length >= LEAD_OUTBOX_MAX) throw new Error(`${LEAD_OUTBOX_MAX} messages are already waiting for the lead. Send more when it’s back.`);
  const id = randomUUID();
  const item: Waiting = { id, key: id, machine: machine.toLowerCase(), text, queuedAt: new Date(now).toISOString(), unsent: true };
  // Bound to the pairing with the lead's computer now; if that can't be recorded, it isn't queued.
  bindCreatedRecords('lead-outbox', [{ key: id, peers: remotePeers([item.machine]) }]);
  await save({ ...file, items: [...file.items, item] }, 'queue', [id]);
  appLog('core:dispatcher', 'info', 'Message kept for the lead Dispatcher', { meta: { id } });
  if (hooks?.connected(item.machine)) void flushLeadOutbox(item.machine);
  return { id: item.id };
}

/**
 * Clears the notice the person was shown and nothing newer (#5064): its
 * messages by id, and the expired count only while it is still the one shown.
 * When none of its messages are there any more, nothing changes. True when
 * something was cleared.
 */
export async function dismissLeadOutboxNotice(shown: LeadOutboxNotice, now = Date.now()): Promise<boolean> {
  const file = read();
  const ids = new Set(shown.ids);
  const gone = file.items.filter(item => ids.has(item.id)
    && (shown.category === 'failed' ? !!item.failure : shown.category === 'uncertain' && isUncertain(item, now)));
  // A refusal's message is dropped, so only `failed` still says it. Files from before #5064 don't say whose it is.
  const refusal = shown.category === 'failed' && !!file.failed && file.failed !== UNCERTAIN && (!file.failedId || ids.has(file.failedId));
  const stale = ids.size > 0 && gone.length === 0 && !refusal;
  const expired = !stale && file.expired > 0 && file.expired === shown.expired;
  const cleared = gone.length > 0 || refusal || expired;
  if (cleared) {
    const { failedId, ...rest } = file;
    const clearFailed = refusal || file.failed === UNCERTAIN;
    await save({
      ...rest, items: file.items.filter(item => !gone.includes(item)), expired: expired ? 0 : file.expired,
      failed: clearFailed ? null : file.failed, ...(!clearFailed && failedId && { failedId }),
    }, 'dismiss', gone.map(itemKey));
  }
  const left = read();
  const failures = left.items.filter(item => item.failure);
  const unlisted = !!left.failed && left.failed !== UNCERTAIN && !failures.some(item => item.id === left.failedId);
  appLog('core:dispatcher', 'info', 'Lead Dispatcher notice dismissed', { meta: {
    category: shown.category, cleared,
    remaining: { failed: failures.length + (unlisted ? 1 : 0), uncertain: left.items.filter(item => isUncertain(item, now)).length, expired: left.expired },
  } });
  return cleared;
}

const UNCERTAIN = 'A waiting message may have been delivered. Check the lead’s conversation before sending it again.';
const REFUSED = 'The lead’s Dispatcher refused a waiting message.';
/** Refusals that mean "not now" rather than "no". */
const RETRY_CODES = new Set(['not_chat', 'session_mismatch', 'command_capacity', 'revert_in_progress', 'epoch_mismatch', 'agent_already_running', 'agent_busy']);
const RETRY_MS = 5_000;
const RETRY_MAX = 12;
const retries = new Map<string, { timer: ReturnType<typeof setTimeout>; count: number }>();

/** One more try in a few seconds, at most a minute's worth in a row; the next connect starts over. */
function retrySoon(machine: string): void {
  const prior = retries.get(machine);
  if (prior && prior.count >= RETRY_MAX) return;
  if (prior) clearTimeout(prior.timer);
  const timer = setTimeout(() => { void flushLeadOutbox(machine); }, RETRY_MS);
  timer.unref?.();
  retries.set(machine, { timer, count: (prior?.count ?? 0) + 1 });
}

/** Sends waiting messages in order; unconfirmed attempts only get receipt reads and never block distinct messages. */
export async function flushLeadOutbox(machine: string, now = Date.now()): Promise<void> {
  const fp = machine.toLowerCase();
  if (!hooks || flushing.has(fp)) return;
  flushing.add(fp);
  try {
    await expire(now);
    const checked = new Set<string>();
    for (;;) {
      // Held messages stay where they are; the rest go in order, even while connected under a new pairing.
      const item = read().items.find((i) => i.machine === fp && !i.failure && !checked.has(i.id) && sendable(i));
      if (!item || !hooks.connected(fp)) return;
      checked.add(item.id);
      let receipt: MobileReceipt | null;
      try {
        if (item.attemptEpoch) {
          // A GET cannot execute the message, even after the lead restarts or its receipt expires.
          receipt = await hooks.receipt(fp, item.attemptEpoch, item.id);
        } else if (!item.unsent) {
          // Pre-upgrade entries have no proof that a send was never attempted.
          receipt = null;
        } else {
          const pairing = capturePairing(fp);
          const agentId = hooks.dispatcherAgentId(fp);
          if (!agentId) return;
          const { sessionId, live } = await hooks.chatSession(fp, agentId);
          const epoch = await hooks.epoch(fp);
          // The pairing ended while asking: nothing is sent under the new one.
          if (!pairing() || !read().items.some((i) => i.id === item.id && sendable(i))) return;
          const before = read();
          await save({ ...before, items: before.items.map(i => i.id === item.id ? { ...i, unsent: false, attemptEpoch: epoch } : i) }, 'attempt', [itemKey(item)]);
          // Again after saving the attempt, with nothing awaited before the send: the pairing may have ended meanwhile.
          if (!pairing() || !read().items.some((i) => i.id === item.id && sendable(i))) {
            // Nothing was sent: it stays unsent, so it is still the person's to send or discard.
            const after = read();
            await save({ ...after, items: after.items.map(i => i.id === item.id ? { ...i, unsent: true, attemptEpoch: undefined } : i) }, 'unattempt', [itemKey(item)]);
            return;
          }
          receipt = (live && sessionId
            ? await hooks.send(fp, { type: 'chat.send', agentId, sessionId, text: item.text, delivery: 'auto' }, item.id, epoch)
            : await hooks.wake(fp, agentId, item.text, item.id, epoch)) as MobileReceipt | null;
        }
      } catch (error) {
        // telemetry-exempt: an ambiguous delivery remains visible and only its receipt may be read later.
        appLog('core:dispatcher', 'warn', 'Lead delivery outcome is unconfirmed', { meta: { error: error instanceof Error ? error.message : String(error) } });
        if (!read().items.find(i => i.id === item.id)?.attemptEpoch && item.unsent) return;
        receipt = null;
      }
      const file = read();
      const rest = file.items.filter((i) => i.id !== item.id);
      if (receipt?.status === 'completed') {
        retries.delete(fp);
        appLog('core:dispatcher', 'info', 'Waiting message sent to the lead Dispatcher', { meta: { id: itemKey(item) } });
        await save({ ...file, items: rest }, 'delivered', [itemKey(item)]);
        continue;
      }
      if (receipt?.status === 'failed') {
        // A failed command may already have had a partial effect. Never retry it under a new id.
        clearRetry(fp);
        await save({ ...file, items: file.items.map(i => i.id === item.id ? { ...i, uncertain: false, failure: receipt } : i),
          failed: receipt.error?.message || 'The lead’s Dispatcher could not deliver a waiting message.', failedId: item.id }, 'delivery_failed', [itemKey(item)]);
        appLog('core:dispatcher', 'warn', 'The lead Dispatcher failed a waiting message', { meta: { code: receipt.error?.code ?? null } });
        continue;
      }
      // The chat was between states (waking, a new session, busy): try again shortly.
      // The lead keeps each command id's receipt for an hour, a refusal included, so the next try is a new
      // command with a new id. An unknown or pending outcome keeps the id and epoch for read-only receipt reconciliation.
      if (receipt?.status === 'rejected' && RETRY_CODES.has(receipt.error?.code ?? '')) {
        await save({ ...file, items: file.items.map((i) => (i.id === item.id ? { ...i, key: itemKey(i), id: randomUUID(), unsent: true, uncertain: false, attemptEpoch: undefined } : i)) }, 'retry', [itemKey(item)]);
        retrySoon(fp);
        return;
      }
      // A refusal won't change on a retry: drop it and say so. Pending work is polled below.
      if (receipt?.status === 'rejected') {
        await save({ ...file, items: rest, failed: receipt.error?.message || REFUSED, failedId: item.id }, 'refused', [itemKey(item)]);
        appLog('core:dispatcher', 'warn', 'The lead Dispatcher refused a waiting message', { meta: { code: receipt.error?.code ?? null } });
        continue;
      }
      if (receipt?.status === 'pending') { retrySoon(fp); return; }
      clearRetry(fp);
      await save({ ...file, items: file.items.map(i => i.id === item.id ? { ...i, uncertain: true } : i) }, 'unconfirmed', [itemKey(item)]);
      continue;
    }
  } catch (err) {
    // telemetry-exempt: logged; a persisted attempt is reconciled by receipt GET on the next connect.
    appLog('core:dispatcher', 'warn', 'Could not send waiting messages to the lead Dispatcher', { meta: { error: err instanceof Error ? err.message : String(err) } });
  } finally {
    flushing.delete(fp);
  }
}

function clearRetry(machine: string): void {
  const prior = retries.get(machine);
  if (prior) clearTimeout(prior.timer);
  retries.delete(machine);
}

export function startLeadOutbox(h: LeadOutboxHooks): () => void {
  hooks = h;
  const off = h.onConnected((machine) => { clearRetry(machine); void flushLeadOutbox(machine); });
  // Once an hour, so a message that expires while nothing else happens still says so.
  const timer = setInterval(() => { void expire(Date.now()).catch(() => { /* telemetry-exempt: retried next hour */ }); }, 60 * 60 * 1000);
  timer.unref?.();
  for (const machine of new Set(read().items.map((i) => i.machine))) void flushLeadOutbox(machine);
  return () => {
    off();
    clearInterval(timer);
    if (hooks === h) hooks = undefined;
  };
}

/** For tests. */
export function _resetLeadOutboxForTesting(): void {
  hooks = undefined;
  listeners.clear();
  flushing.clear();
  for (const machine of [...retries.keys()]) clearRetry(machine);
}
