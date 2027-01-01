/**
 * When each entry is checked. A quiet entry is checked at its usual interval.
 * New activity drops it to the busy interval, and each quiet check after that
 * waits half as long again until it is back at the usual one. One check per
 * entry at a time: the next is only planned when the last has ended.
 */
import { pendingCall } from '../../util/timeouts';

export interface PollPlan { idleMs: number; burstMs: number }
/** `waitMs`: the service asked for at least this long. */
export interface PollOutcome { activity: boolean; waitMs?: number }

export const BACKOFF_FACTOR = 1.5;
/** After sleep the network needs a moment. */
export const RESUME_DELAY_MS = 5000;

interface Watched {
  plan: PollPlan;
  delayMs: number;
  timer: ReturnType<typeof pendingCall>;
  running?: AbortController;
}

export function createPollScheduler(check: (key: string, signal: AbortSignal) => Promise<PollOutcome>) {
  const watched = new Map<string, Watched>();
  let suspended = false;

  async function run(key: string, entry: Watched): Promise<void> {
    if (suspended || entry.running || watched.get(key) !== entry) return;
    const controller = new AbortController();
    entry.running = controller;
    let outcome: PollOutcome;
    try { outcome = await check(key, controller.signal); } catch {
      // telemetry-exempt: the check reports its own failures; a failed one backs off like a quiet one
      outcome = { activity: false };
    }
    entry.running = undefined;
    if (watched.get(key) !== entry) return;
    // Cut short by sleep: resume() plans the next one.
    if (controller.signal.aborted) { if (!suspended) entry.timer.start(RESUME_DELAY_MS); return; }
    entry.delayMs = outcome.activity ? entry.plan.burstMs : Math.min(entry.plan.idleMs, Math.round(entry.delayMs * BACKOFF_FACTOR));
    if (!suspended) entry.timer.start(Math.max(entry.delayMs, outcome.waitMs ?? 0));
  }

  function stop(key: string): void {
    const entry = watched.get(key);
    if (!entry) return;
    watched.delete(key);
    entry.timer.clear();
    entry.running?.abort();
  }

  return {
    /** Starts checking, or starts over with a new plan. The first check is right away and only takes the starting point. */
    start(key: string, plan: PollPlan): void {
      stop(key);
      const entry: Watched = { plan, delayMs: plan.idleMs, timer: pendingCall(() => { void run(key, entry); }) };
      watched.set(key, entry);
      if (!suspended) entry.timer.start(0);
    },
    stop,
    stopAll(): void { for (const key of [...watched.keys()]) stop(key); },
    isWatching: (key: string): boolean => watched.has(key),
    /** The computer is going to sleep: nothing runs or waits until resume(). */
    suspend(): void {
      suspended = true;
      for (const entry of watched.values()) { entry.timer.clear(); entry.running?.abort(); }
    },
    /** One catch-up check each, at the usual pace again, however long the sleep was. */
    resume(): void {
      if (!suspended) return;
      suspended = false;
      for (const entry of watched.values()) {
        entry.delayMs = entry.plan.idleMs;
        // A check still winding down plans its own.
        if (!entry.running) entry.timer.start(RESUME_DELAY_MS);
      }
    },
  };
}
