/**
 * Voice limits, enforced in main: minutes and dollars per session and per
 * day, and an end to a session that has sat in standby too long.
 *
 * A session is billed by the second, at one rate while active and a lower one
 * in standby (OpenAI pauses it after `idle_timeout_s` with no speech and
 * resumes it when the person talks). The meter follows session.paused and
 * session.resumed, so its counts are wall-clock seconds in each mode. Only
 * the day's counts are stored: the local date and two numbers.
 */
import { createSettingsStore } from '../settings-store';
import {
  VOICE_CAP_DEFAULTS, VOICE_RATE_ACTIVE_PER_MIN, VOICE_RATE_STANDBY_PER_MIN,
  type VoiceCapLimits,
} from '../../../shared/voice';

export type VoiceCapEnd = 'session_cap' | 'day_cap' | 'idle';

/** Seconds a day's voice sessions spent in each mode. */
export interface VoiceDayUsage {
  /** Local date, YYYY-MM-DD. */
  day: string;
  activeSeconds: number;
  standbySeconds: number;
}

export interface VoiceUsageStore {
  get(): VoiceDayUsage;
  save(usage: VoiceDayUsage): void;
}

/** What a meter needs; tests give fake clocks and an in-memory store. */
export interface VoiceCapDeps {
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  store?: VoiceUsageStore;
  limits?: VoiceCapLimits;
}

/** Counts are saved at least this often while a session runs. */
const SAVE_EVERY_MS = 30_000;

export function localDay(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function costOf(activeSeconds: number, standbySeconds: number): number {
  return (activeSeconds / 60) * VOICE_RATE_ACTIVE_PER_MIN + (standbySeconds / 60) * VOICE_RATE_STANDBY_PER_MIN;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

let defaultStore: VoiceUsageStore | undefined;
function usageStore(): VoiceUsageStore {
  if (defaultStore) return defaultStore;
  const disk = createSettingsStore<VoiceDayUsage>('voice-usage.json', { day: '', activeSeconds: 0, standbySeconds: 0 }, (raw) => ({
    day: typeof raw.day === 'string' ? raw.day : '',
    activeSeconds: count(raw.activeSeconds),
    standbySeconds: count(raw.standbySeconds),
  }));
  defaultStore = {
    get: () => disk.get(),
    save: (usage) => { void disk.save(usage); },
  };
  return defaultStore;
}

/** Today's counts, read fresh: a new day starts at zero. */
function today(store: VoiceUsageStore, now: number): VoiceDayUsage {
  const saved = store.get();
  const day = localDay(now);
  return saved.day === day ? { day, activeSeconds: count(saved.activeSeconds), standbySeconds: count(saved.standbySeconds) } : { day, activeSeconds: 0, standbySeconds: 0 };
}

function dayCapReached(usage: VoiceDayUsage, limits: VoiceCapLimits): boolean {
  const seconds = usage.activeSeconds + usage.standbySeconds;
  return seconds >= limits.dayMinutes * 60 || costOf(usage.activeSeconds, usage.standbySeconds) >= limits.dayDollars;
}

/** Whether today's limit is already used up, so voice shouldn't start. */
export function isDayCapReached(deps: VoiceCapDeps = {}): boolean {
  const now = (deps.now ?? Date.now)();
  return dayCapReached(today(deps.store ?? usageStore(), now), deps.limits ?? VOICE_CAP_DEFAULTS);
}

/**
 * Meters one session from start() until stop(). Calls onLimit once, with the
 * limit that was reached; the caller ends the session through its normal end
 * path, which calls stop().
 */
export class VoiceCapMeter {
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly store: VoiceUsageStore;
  private readonly limits: VoiceCapLimits;
  private mode: 'active' | 'standby' = 'active';
  private since = 0;
  private standbySince = 0;
  private sessionActive = 0;
  private sessionStandby = 0;
  private day: VoiceDayUsage = { day: '', activeSeconds: 0, standbySeconds: 0 };
  private lastSave = 0;
  private timer: unknown = null;
  private running = false;

  constructor(private readonly onLimit: (end: VoiceCapEnd) => void, deps: VoiceCapDeps = {}) {
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.store = deps.store ?? usageStore();
    this.limits = deps.limits ?? VOICE_CAP_DEFAULTS;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const now = this.now();
    this.day = today(this.store, now);
    this.since = now;
    this.lastSave = now;
    this.mode = 'active';
    this.check();
  }

  /** OpenAI paused (standby) or resumed (active) the session. */
  setMode(mode: 'active' | 'standby'): void {
    if (!this.running || mode === this.mode) return;
    this.accrue();
    this.mode = mode;
    if (mode === 'standby') this.standbySince = this.now();
    this.check();
  }

  /** The session ended: count its last seconds and save. */
  stop(): void {
    if (!this.running) return;
    this.accrue();
    this.running = false;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    this.store.save({ ...this.day });
  }

  /** Seconds in each mode so far, for tests and status. */
  get usage(): { sessionActive: number; sessionStandby: number; day: VoiceDayUsage } {
    return { sessionActive: this.sessionActive, sessionStandby: this.sessionStandby, day: { ...this.day } };
  }

  private accrue(): void {
    const now = this.now();
    // A new local day starts its own count; this session's seconds before midnight stay on the old day.
    const day = localDay(now);
    if (day !== this.day.day) {
      const midnight = startOfLocalDay(now);
      if (midnight > this.since) this.add(midnight);
      this.store.save({ ...this.day });
      this.day = { day, activeSeconds: 0, standbySeconds: 0 };
    }
    this.add(now);
    if (now - this.lastSave >= SAVE_EVERY_MS) {
      this.lastSave = now;
      this.store.save({ ...this.day });
    }
  }

  /** Counts the seconds from `since` to `until` in the current mode, on the current day. */
  private add(until: number): void {
    const seconds = Math.max(0, (until - this.since) / 1000);
    this.since = Math.max(this.since, until);
    if (this.mode === 'active') {
      this.sessionActive += seconds;
      this.day.activeSeconds += seconds;
    } else {
      this.sessionStandby += seconds;
      this.day.standbySeconds += seconds;
    }
  }

  /** End now if a limit is reached, else wake when the nearest one would be. */
  private check(): void {
    if (!this.running) return;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    const reached = this.reached();
    if (reached) {
      this.stop();
      this.onLimit(reached);
      return;
    }
    const waitMs = Math.min(this.secondsToLimit() * 1000, SAVE_EVERY_MS);
    this.timer = this.setTimer(() => { this.timer = null; this.accrue(); this.check(); }, Math.max(1_000, Math.ceil(waitMs)));
  }

  private reached(): VoiceCapEnd | null {
    const l = this.limits;
    const sessionSeconds = this.sessionActive + this.sessionStandby;
    if (sessionSeconds >= l.sessionMinutes * 60 || costOf(this.sessionActive, this.sessionStandby) >= l.sessionDollars) return 'session_cap';
    if (dayCapReached(this.day, l)) return 'day_cap';
    if (this.mode === 'standby' && this.now() - this.standbySince >= l.standbyMinutes * 60_000) return 'idle';
    return null;
  }

  /** Seconds until the nearest limit at the current mode's rate. */
  private secondsToLimit(): number {
    const l = this.limits;
    const perSecond = (this.mode === 'active' ? VOICE_RATE_ACTIVE_PER_MIN : VOICE_RATE_STANDBY_PER_MIN) / 60;
    const sessionSeconds = this.sessionActive + this.sessionStandby;
    const daySeconds = this.day.activeSeconds + this.day.standbySeconds;
    const waits = [
      l.sessionMinutes * 60 - sessionSeconds,
      (l.sessionDollars - costOf(this.sessionActive, this.sessionStandby)) / perSecond,
      l.dayMinutes * 60 - daySeconds,
      (l.dayDollars - costOf(this.day.activeSeconds, this.day.standbySeconds)) / perSecond,
    ];
    if (this.mode === 'standby') waits.push(l.standbyMinutes * 60 - (this.now() - this.standbySince) / 1000);
    return Math.max(0, Math.min(...waits));
  }
}

/** For tests: forget the cached default store. */
export function _resetVoiceUsageStoreForTesting(): void {
  defaultStore = undefined;
}
