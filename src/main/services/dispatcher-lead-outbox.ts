/**
 * Messages typed to the lead's Dispatcher while its computer is offline (#3353).
 *
 * A follower's pane is the lead's chat (#3352). While the lead is offline,
 * what the person types waits here, in order, and goes to the lead's chat when
 * its computer is back, as a `chat.send` like any other. A message keeps its
 * command id while a try's outcome is unknown, and original host epoch before dispatch. Unknown outcomes are reconciled by receipt reads only; after a
 * refusal that means "not now", the next try is a new command with a new id. A lead chat that
 * is asleep there is woken with the message as its first, as a phone does. A
 * pending message waits at most a day. A failed command keeps its message, id and receipt here,
 * outside the delivery queue but within the same cap, until the person dismisses the failure notice.
 * Unconfirmed attempts are also retained with a visible uncertainty notice. Neither is retried automatically. Expiry and refusals are also shown until dismissed.
 *
 * Messages go to the computer they were written for, even if the lead changes
 * or this computer takes back meanwhile: they were written to that chat.
 */

import { randomUUID } from 'crypto';
import type { MobileReceipt } from '../../shared/mobile-control';
import { appLog } from './log-service';
import { createSettingsStore } from './settings-store';
import { LEAD_OUTBOX_EXPIRY_MS, LEAD_OUTBOX_MAX, LEAD_OUTBOX_MAX_CHARS, type LeadOutboxState } from '../../shared/dispatcher-lead';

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
}

interface OutboxFile {
  items: Waiting[];
  expired: number;
  failed: string | null;
}

const store = createSettingsStore<OutboxFile>('dispatcher-lead-outbox.json', { items: [], expired: 0, failed: null }, undefined, { atomic: true });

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
  return { items: Array.isArray(file.items) ? file.items : [], expired: file.expired ?? 0, failed: file.failed ?? null };
}

async function save(next: OutboxFile): Promise<void> {
  await store.save(next);
  for (const listener of [...listeners]) {
    try { listener(); } catch { /* telemetry-exempt: one listener failing must not stop the others */ }
  }
}

/** Drops what has waited too long, counting it. */
async function expire(now: number): Promise<OutboxFile> {
  const file = read();
  const kept = file.items.filter((item) => (item.failure || item.uncertain || item.attemptEpoch) || now - Date.parse(item.queuedAt) < LEAD_OUTBOX_EXPIRY_MS);
  if (kept.length === file.items.length) return file;
  const next = { ...file, items: kept, expired: file.expired + file.items.length - kept.length };
  await save(next);
  appLog('core:dispatcher', 'info', 'Messages for the lead Dispatcher expired', { meta: { count: file.items.length - kept.length } });
  return next;
}

export function leadOutboxState(machine: string | null, now = Date.now()): LeadOutboxState {
  const file = read();
  const live = file.items.filter((item) => !item.failure && !item.uncertain && now - Date.parse(item.queuedAt) < LEAD_OUTBOX_EXPIRY_MS);
  const mine = machine ? live.filter((item) => item.machine === machine) : live;
  return { waiting: mine.length, oldestAt: mine[0]?.queuedAt ?? null, expired: file.expired, failed: file.failed };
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
  const item: Waiting = { id: randomUUID(), machine: machine.toLowerCase(), text, queuedAt: new Date(now).toISOString(), unsent: true };
  await save({ ...file, items: [...file.items, item] });
  if (hooks?.connected(item.machine)) void flushLeadOutbox(item.machine);
  return { id: item.id };
}

/** Clears the expired and refused notices once the person has seen them. */
export async function dismissLeadOutboxNotice(): Promise<void> {
  const file = read();
  if (file.expired === 0 && !file.failed) return;
  await save({ ...file, items: file.items.filter(item => !item.failure && !item.uncertain), expired: 0, failed: null });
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

/** Sends what waits for `machine`, in order, while it's connected. Stops at the first message that doesn't go. */
export async function flushLeadOutbox(machine: string, now = Date.now()): Promise<void> {
  const fp = machine.toLowerCase();
  if (!hooks || flushing.has(fp)) return;
  flushing.add(fp);
  try {
    await expire(now);
    for (;;) {
      const item = read().items.find((i) => i.machine === fp && !i.failure && !i.uncertain);
      if (!item || !hooks.connected(fp)) return;
      let receipt: MobileReceipt | null;
      if (item.attemptEpoch) {
        // A GET cannot execute the message, even after the lead restarts or its receipt expires.
        receipt = await hooks.receipt(fp, item.attemptEpoch, item.id);
      } else if (!item.unsent) {
        // Pre-upgrade entries have no proof that a send was never attempted.
        receipt = null;
      } else {
        const agentId = hooks.dispatcherAgentId(fp);
        if (!agentId) return;
        const { sessionId, live } = await hooks.chatSession(fp, agentId);
        const epoch = await hooks.epoch(fp);
        const before = read();
        await save({ ...before, items: before.items.map(i => i.id === item.id ? { ...i, unsent: false, attemptEpoch: epoch } : i) });
        receipt = (live && sessionId
          ? await hooks.send(fp, { type: 'chat.send', agentId, sessionId, text: item.text, delivery: 'auto' }, item.id, epoch)
          : await hooks.wake(fp, agentId, item.text, item.id, epoch)) as MobileReceipt | null;
      }
      const file = read();
      const rest = file.items.filter((i) => i.id !== item.id);
      if (receipt?.status === 'completed') {
        retries.delete(fp);
        await save({ ...file, items: rest });
        continue;
      }
      if (receipt?.status === 'failed') {
        // A failed command may already have had a partial effect. Never retry it under a new id.
        clearRetry(fp);
        await save({ ...file, items: file.items.map(i => i.id === item.id ? { ...i, failure: receipt } : i),
          failed: receipt.error?.message || 'The lead’s Dispatcher could not deliver a waiting message.' });
        appLog('core:dispatcher', 'warn', 'The lead Dispatcher failed a waiting message', { meta: { code: receipt.error?.code ?? null } });
        continue;
      }
      // The chat was between states (waking, a new session, busy): try again shortly.
      // The lead keeps each command id's receipt for an hour, a refusal included, so the next try is a new
      // command with a new id. An unknown or pending outcome keeps the id and epoch for read-only receipt reconciliation.
      if (receipt?.status === 'rejected' && RETRY_CODES.has(receipt.error?.code ?? '')) {
        await save({ ...file, items: file.items.map((i) => (i.id === item.id ? { ...i, id: randomUUID(), unsent: true, attemptEpoch: undefined } : i)) });
        retrySoon(fp);
        return;
      }
      // A refusal won't change on a retry: drop it and say so. Pending work is polled below.
      if (receipt?.status === 'rejected') {
        await save({ ...file, items: rest, failed: receipt.error?.message || REFUSED });
        appLog('core:dispatcher', 'warn', 'The lead Dispatcher refused a waiting message', { meta: { code: receipt.error?.code ?? null } });
        continue;
      }
      if (receipt?.status === 'pending') { retrySoon(fp); return; }
      clearRetry(fp);
      await save({ ...file, items: file.items.map(i => i.id === item.id ? { ...i, uncertain: true } : i), failed: UNCERTAIN });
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
