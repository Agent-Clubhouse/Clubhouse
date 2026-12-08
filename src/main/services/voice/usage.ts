/**
 * Voice usage, in main: today's minutes in each mode and their estimated
 * cost, for display only, and the end of a call that sits in standby too
 * long. Nothing else stops a call; there are no spending limits.
 *
 * A session is billed by the second, at one rate while active and a lower one
 * in standby (the backend pauses it after a quiet spell and resumes it when
 * the person talks); the caller tells the meter which mode it is in. Rates
 * come from VOICE_BACKEND.
 *
 * Durations come from a monotonic clock, so moving the wall clock neither
 * stalls nor rushes the standby end. That clock (performance.now) does not
 * advance while the computer sleeps: time asleep is not counted in the
 * displayed minutes or cost, and doesn't bring the standby end closer. The
 * backend's own session timeout still applies across sleep. The wall clock only decides which local
 * day the seconds count toward. Only the day's counts are stored: the local
 * date and two numbers.
 */
import { appLog } from '../log-service';
import { createSettingsStore } from '../settings-store';
import {
  VOICE_BACKEND, VOICE_STANDBY_END_MINUTES,
  type VoicePricingMode, type VoiceUsageToday,
} from '../../../shared/voice';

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
export interface VoiceUsageDeps {
  /** Monotonic milliseconds, for every duration. */
  elapsed?: () => number;
  /** Wall-clock milliseconds, only for which local day it is. */
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  store?: VoiceUsageStore;
  /** Minutes in standby before a call ends. */
  standbyEndMinutes?: number;
  /** Explicit pricing mode for display. Non-per-minute modes never compute $0 or use GPT-Live rates. */
  pricingMode?: VoicePricingMode;
  activePerMin?: number | null;
  standbyPerMin?: number | null;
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

export function costOf(
  activeSeconds: number,
  standbySeconds: number,
  activePerMin: number | null = VOICE_BACKEND.activePerMin,
  standbyPerMin: number | null = VOICE_BACKEND.standbyPerMin,
): number {
  const active = typeof activePerMin === 'number' && Number.isFinite(activePerMin) ? activePerMin : 0;
  const standby = typeof standbyPerMin === 'number' && Number.isFinite(standbyPerMin) ? standbyPerMin : 0;
  return (activeSeconds / 60) * active + (standbySeconds / 60) * standby;
}

export function usageForDisplay(
  usage: VoiceDayUsage,
  pricing?: { pricingMode?: VoicePricingMode; activePerMin?: number | null; standbyPerMin?: number | null },
): VoiceUsageToday {
  const minutes = (usage.activeSeconds + usage.standbySeconds) / 60;
  const mode = pricing?.pricingMode;
  if (mode === 'token' || mode === 'unknown') {
    return { minutes, dollars: null, pricingMode: mode };
  }
  const activeRate = pricing?.activePerMin !== undefined ? pricing.activePerMin : VOICE_BACKEND.activePerMin;
  const standbyRate = pricing?.standbyPerMin !== undefined ? pricing.standbyPerMin : VOICE_BACKEND.standbyPerMin;
  if (typeof activeRate !== 'number' || !Number.isFinite(activeRate) || typeof standbyRate !== 'number' || !Number.isFinite(standbyRate)) {
    return { minutes, dollars: null, pricingMode: 'unknown' };
  }
  const dollars = costOf(usage.activeSeconds, usage.standbySeconds, activeRate, standbyRate);
  return mode === 'per-minute' ? { minutes, dollars, pricingMode: 'per-minute' } : { minutes, dollars };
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
    save: (usage) => {
      disk.save(usage).catch((err: unknown) => {
        // A lost save only undercounts the displayed estimate; the call goes on.
        appLog('voice:bridge', 'warn', 'Voice usage could not be saved', { meta: { kind: err instanceof Error ? err.name : typeof err } });
      });
    },
  };
  return defaultStore;
}

/** The stored counts for the local day `wallMs` falls on: a new day starts at zero. */
function storedDay(store: VoiceUsageStore, wallMs: number): VoiceDayUsage {
  const saved = store.get();
  const day = localDay(wallMs);
  return saved.day === day ? { day, activeSeconds: count(saved.activeSeconds), standbySeconds: count(saved.standbySeconds) } : { day, activeSeconds: 0, standbySeconds: 0 };
}

/** Today's stored use, when no call is running. */
export function readVoiceUsageToday(deps: VoiceUsageDeps = {}): VoiceUsageToday {
  const pricing = deps.pricingMode !== undefined || deps.activePerMin !== undefined || deps.standbyPerMin !== undefined
    ? { pricingMode: deps.pricingMode, activePerMin: deps.activePerMin, standbyPerMin: deps.standbyPerMin }
    : undefined;
  return usageForDisplay(storedDay(deps.store ?? usageStore(), (deps.now ?? Date.now)()), pricing);
}

/**
 * Meters one session from start() until stop(). Calls onIdle once if the
 * session stays in standby for the standby end; the caller ends the session
 * through its normal end path, which calls stop().
 */
export class VoiceUsageMeter {
  private readonly elapsed: () => number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly store: VoiceUsageStore;
  private readonly standbyEndMs: number;
  private readonly pricing?: { pricingMode?: VoicePricingMode; activePerMin?: number | null; standbyPerMin?: number | null };
  private mode: 'active' | 'standby' = 'active';
  /** Monotonic time the seconds were last counted up to. */
  private since = 0;
  /** Monotonic time standby began. */
  private standbySince = 0;
  private lastSave = 0;
  private sessionActive = 0;
  private sessionStandby = 0;
  private day: VoiceDayUsage = { day: '', activeSeconds: 0, standbySeconds: 0 };
  private timer: unknown = null;
  private running = false;

  constructor(private readonly onIdle: () => void, deps: VoiceUsageDeps = {}) {
    this.elapsed = deps.elapsed ?? (() => performance.now());
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.store = deps.store ?? usageStore();
    this.standbyEndMs = (deps.standbyEndMinutes ?? VOICE_STANDBY_END_MINUTES) * 60_000;
    if (deps.pricingMode !== undefined || deps.activePerMin !== undefined || deps.standbyPerMin !== undefined) {
      this.pricing = { pricingMode: deps.pricingMode, activePerMin: deps.activePerMin, standbyPerMin: deps.standbyPerMin };
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.day = storedDay(this.store, this.now());
    this.since = this.elapsed();
    this.lastSave = this.since;
    this.mode = 'active';
    this.schedule();
  }

  /** The backend paused (standby) or resumed (active) the session. */
  setMode(mode: 'active' | 'standby'): void {
    if (!this.running || mode === this.mode) return;
    this.accrue();
    this.mode = mode;
    if (mode === 'standby') this.standbySince = this.elapsed();
    this.schedule();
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

  /** Today's use including this call so far. */
  today(): VoiceUsageToday {
    if (this.running) this.accrue();
    return usageForDisplay(this.day, this.pricing);
  }

  /** Seconds in each mode so far, for tests. */
  get usage(): { sessionActive: number; sessionStandby: number; day: VoiceDayUsage } {
    return { sessionActive: this.sessionActive, sessionStandby: this.sessionStandby, day: { ...this.day } };
  }

  private accrue(): void {
    const at = this.elapsed();
    const seconds = Math.max(0, (at - this.since) / 1000);
    this.since = Math.max(this.since, at);
    const wall = this.now();
    const day = localDay(wall);
    if (day !== this.day.day) {
      // A new local day starts its own count. The seconds from before midnight stay on the old day;
      // if the wall clock went back a day, they all go to the new one.
      const sinceMidnight = Math.max(0, (wall - startOfLocalDay(wall)) / 1000);
      const before = Math.min(seconds, Math.max(0, seconds - sinceMidnight));
      this.add(before);
      this.store.save({ ...this.day });
      this.day = { day, activeSeconds: 0, standbySeconds: 0 };
      this.add(seconds - before);
    } else {
      this.add(seconds);
    }
    if (at - this.lastSave >= SAVE_EVERY_MS) {
      this.lastSave = at;
      this.store.save({ ...this.day });
    }
  }

  private add(seconds: number): void {
    if (this.mode === 'active') {
      this.sessionActive += seconds;
      this.day.activeSeconds += seconds;
    } else {
      this.sessionStandby += seconds;
      this.day.standbySeconds += seconds;
    }
  }

  /** Wake to save, and in standby when the standby end comes. */
  private schedule(): void {
    if (!this.running) return;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    let waitMs = SAVE_EVERY_MS;
    if (this.mode === 'standby') {
      const left = this.standbySince + this.standbyEndMs - this.elapsed();
      if (left <= 0) {
        this.stop();
        this.onIdle();
        return;
      }
      waitMs = Math.min(waitMs, left);
    }
    this.timer = this.setTimer(() => { this.timer = null; this.accrue(); this.schedule(); }, Math.max(1_000, Math.ceil(waitMs)));
  }
}

/** For tests: forget the cached default store. */
export function _resetVoiceUsageStoreForTesting(): void {
  defaultStore = undefined;
}
