/**
 * When each entry is checked. A quiet entry is checked at its usual interval.
 * New activity drops it to the busy interval, and each quiet check after that
 * waits half as long again until it is back at the usual one. One check per
 * entry at a time: the next is only planned when the last has ended. A bump
 * (a reply is expected) puts an entry back at the busy interval.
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
  /** Bumped while a check was running, which may have looked too early to count. */
  bumped: boolean;
  /** When the waiting check runs, by `now`. */
  dueAt: number;
  /** No check before this: the service asked for the wait. 0 when it asked for none. */
  holdUntil: number;
}

export function createPollScheduler(
  check: (key: string, signal: AbortSignal) => Promise<PollOutcome>,
  /** Only ever goes forward: setting the computer's clock must not move a check. */
  now: () => number = () => performance.now(),
) {
  const watched = new Map<string, Watched>();
  let suspended = false;

  /** As the timer does: a check that is already waiting keeps its time. */
  function wait(entry: Watched, delayMs: number): void {
    if (!entry.timer.isPending()) entry.dueAt = now() + delayMs;
    entry.timer.start(delayMs);
  }

  /** The check after a sleep, still no sooner than the service asked. */
  const catchUp = (entry: Watched): void => wait(entry, Math.max(RESUME_DELAY_MS, entry.holdUntil - now()));

  async function run(key: string, entry: Watched): Promise<void> {
    if (suspended || entry.running || watched.get(key) !== entry) return;
    const controller = new AbortController();
    entry.running = controller;
    entry.bumped = false;
    let outcome: PollOutcome;
    try { outcome = await check(key, controller.signal); } catch {
      // telemetry-exempt: the check reports its own failures; a failed one backs off like a quiet one
      outcome = { activity: false };
    }
    entry.running = undefined;
    if (watched.get(key) !== entry) return;
    // Cut short by sleep: resume() plans the next one.
    if (controller.signal.aborted) { if (!suspended) catchUp(entry); return; }
    entry.delayMs = outcome.activity || entry.bumped ? entry.plan.burstMs : Math.min(entry.plan.idleMs, Math.round(entry.delayMs * BACKOFF_FACTOR));
    entry.holdUntil = outcome.waitMs ? now() + outcome.waitMs : 0;
    if (!suspended) wait(entry, Math.max(entry.delayMs, outcome.waitMs ?? 0));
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
      const entry: Watched = {
        plan, delayMs: plan.idleMs, bumped: false, dueAt: 0, holdUntil: 0,
        timer: pendingCall(() => { void run(key, entry); }),
      };
      watched.set(key, entry);
      if (!suspended) wait(entry, 0);
    },
    /**
     * A reply is expected: check at the busy interval from now, never sooner than
     * the service asked. It only brings a check forward, so one bump after
     * another can't keep putting it off. Nothing for an entry that isn't watched.
     */
    bump(key: string): void {
      const entry = watched.get(key);
      if (!entry) return;
      entry.delayMs = entry.plan.burstMs;
      if (entry.running) { entry.bumped = true; return; }
      // resume() plans the next one.
      if (suspended) return;
      const delayMs = Math.max(entry.plan.burstMs, entry.holdUntil - now());
      if (entry.timer.isPending() && entry.dueAt <= now() + delayMs) return;
      entry.timer.clear();
      wait(entry, delayMs);
    },
    stop,
    /** Everything stops, and a sleep is forgotten: a later start() begins awake. */
    stopAll(): void { for (const key of [...watched.keys()]) stop(key); suspended = false; },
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
        if (!entry.running) catchUp(entry);
      }
    },
  };
}
