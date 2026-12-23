/**
 * Voice usage, in main: today's minutes per provider and their estimated
 * cost, for display only, and the end of a call that sits in standby too
 * long. Nothing else stops a call; there are no spending limits.
 *
 * - Seconds are stored per provider in `byProvider` so GPT-Live and Azure
 *   Voice Live usage are never mixed or cross-priced.
 * - Legacy `voice-usage.json` entries without `byProvider` are read as
 *   `'gpt-live'`.
 * - Each provider's minutes are priced on its own: GPT-Live at per-minute
 *   rates, Azure (`'token'`) and `'unknown'` as `dollars: null` ("price
 *   unknown", never `$0` or free).
 * - Durations come from a monotonic clock (performance.now), so moving the
 *   wall clock neither stalls nor rushes the standby end.
 */
import { appLog } from '../log-service';
import { createSettingsStore } from '../settings-store';
import { cleanPerProvider, forProvider, isProviderId, withProvider } from './per-provider';
import {
  GPT_LIVE_DESCRIPTOR,
  VOICE_BACKEND,
  VOICE_STANDBY_END_MINUTES,
  type VoicePricingMode,
  type VoiceUsageToday,
} from '../../../shared/voice';

const DEFAULT_PROVIDER_ID = GPT_LIVE_DESCRIPTOR.id;
const NO_SECONDS: VoiceProviderSeconds = Object.freeze({ activeSeconds: 0, standbySeconds: 0 });

export interface VoiceProviderSeconds {
  activeSeconds: number;
  standbySeconds: number;
}

/** Seconds a day's voice sessions spent in each mode, tracked per provider. */
export interface VoiceDayUsage {
  /** Local date, YYYY-MM-DD. */
  day: string;
  /** Legacy / GPT-Live active seconds for backwards-compatible readers. */
  activeSeconds: number;
  /** Legacy / GPT-Live standby seconds for backwards-compatible readers. */
  standbySeconds: number;
  /** Provider id → active/standby seconds for this local day. */
  byProvider?: Record<string, VoiceProviderSeconds>;
}

export interface VoiceUsageStore {
  get(): VoiceDayUsage;
  save(usage: VoiceDayUsage): void;
}

/** Whose usage this is, and at which price; what is left out is GPT-Live's. */
export interface VoicePricing {
  /** Which provider this usage belongs to (defaults to 'gpt-live'). */
  providerId?: string;
  /** Explicit pricing mode for display. Non-per-minute modes never compute $0 or use GPT-Live rates. */
  pricingMode?: VoicePricingMode;
  activePerMin?: number | null;
  standbyPerMin?: number | null;
}

/** What a meter needs; tests give fake clocks and an in-memory store. */
export interface VoiceUsageDeps extends VoicePricing {
  /** Monotonic milliseconds, for every duration. */
  elapsed?: () => number;
  /** Wall-clock milliseconds, only for which local day it is. */
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  store?: VoiceUsageStore;
  /** Minutes in standby before a call ends. */
  standbyEndMinutes?: number;
  /**
   * For backends with no provider standby mode (e.g. Azure Voice Live):
   * Clubhouse-side quiet-minute cap reusing VOICE_STANDBY_END_MINUTES.
   * Reset via noteActivity() whenever speech, transcript, or delegation occurs.
   */
  inactivityEndMinutes?: number;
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

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** A day's use of each provider, with GPT-Live's repeated at the top for older readers. */
function dayUsage(day: string, byProvider: Record<string, VoiceProviderSeconds>): VoiceDayUsage {
  const { activeSeconds, standbySeconds } = forProvider(byProvider, DEFAULT_PROVIDER_ID) ?? NO_SECONDS;
  return { day, activeSeconds, standbySeconds, ...(Object.keys(byProvider).length > 0 && { byProvider }) };
}

function usageForDisplay(usage: VoiceDayUsage, pricing: VoicePricing): VoiceUsageToday {
  const bucket = forProvider(usage.byProvider, pricing.providerId ?? DEFAULT_PROVIDER_ID) ?? NO_SECONDS;
  const minutes = (bucket.activeSeconds + bucket.standbySeconds) / 60;
  const mode = pricing.pricingMode;
  if (mode === 'token' || mode === 'unknown') {
    return { minutes, dollars: null, pricingMode: mode };
  }
  const activeRate = pricing.activePerMin !== undefined ? pricing.activePerMin : VOICE_BACKEND.activePerMin;
  const standbyRate = pricing.standbyPerMin !== undefined ? pricing.standbyPerMin : VOICE_BACKEND.standbyPerMin;
  if (typeof activeRate !== 'number' || !Number.isFinite(activeRate) || typeof standbyRate !== 'number' || !Number.isFinite(standbyRate)) {
    return { minutes, dollars: null, pricingMode: 'unknown' };
  }
  const dollars = (bucket.activeSeconds / 60) * activeRate + (bucket.standbySeconds / 60) * standbyRate;
  return { minutes, dollars, ...(mode === 'per-minute' && { pricingMode: mode }) };
}

function cleanSeconds(raw: unknown): VoiceProviderSeconds | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const saved = raw as Record<string, unknown>;
  return { activeSeconds: count(saved.activeSeconds), standbySeconds: count(saved.standbySeconds) };
}

function cleanUsage(raw: Record<string, unknown>): VoiceDayUsage {
  const day = typeof raw.day === 'string' ? raw.day : '';
  const byProvider = cleanPerProvider(raw.byProvider, cleanSeconds);
  const legacy = cleanSeconds(raw) ?? NO_SECONDS;
  // Legacy entries without `byProvider` belong to GPT-Live.
  const isLegacy = Object.keys(byProvider).length === 0 && legacy.activeSeconds + legacy.standbySeconds > 0;
  return dayUsage(day, isLegacy ? withProvider({}, DEFAULT_PROVIDER_ID, legacy) : byProvider);
}

let defaultStore: VoiceUsageStore | undefined;
function usageStore(): VoiceUsageStore {
  if (defaultStore) return defaultStore;
  const disk = createSettingsStore<VoiceDayUsage>(
    'voice-usage.json',
    { day: '', activeSeconds: 0, standbySeconds: 0 },
    cleanUsage,
  );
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
  const saved = cleanUsage(store.get() as unknown as Record<string, unknown>);
  const day = localDay(wallMs);
  if (saved.day !== day) return { day, activeSeconds: 0, standbySeconds: 0 };
  return saved;
}

/** Today's stored use for a provider (defaults to GPT-Live), when no call is running. */
export function readVoiceUsageToday(deps: VoiceUsageDeps = {}): VoiceUsageToday {
  return usageForDisplay(storedDay(deps.store ?? usageStore(), (deps.now ?? Date.now)()), deps);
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
  private readonly inactivityEndMs: number | null;
  private readonly providerId: string;
  private readonly pricing: VoicePricing;
  private mode: 'active' | 'standby' = 'active';
  /** Monotonic time the seconds were last counted up to. */
  private since = 0;
  /** Monotonic time standby began. */
  private standbySince = 0;
  /** Monotonic time of the last call activity (speech, transcript, delegation). */
  private lastActivity = 0;
  private lastSave = 0;
  private sessionActive = 0;
  private sessionStandby = 0;
  /** Replaced, never changed in place: the store and readers keep the one they were given. */
  private day: VoiceDayUsage = { day: '', activeSeconds: 0, standbySeconds: 0 };
  private timer: unknown = null;
  /** Separate timer for Clubhouse-side inactivity end so noteActivity() never delays periodic 30 s saves. */
  private idleTimer: unknown = null;
  private running = false;

  constructor(private readonly onIdle: () => void, deps: VoiceUsageDeps = {}) {
    this.elapsed = deps.elapsed ?? (() => performance.now());
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.store = deps.store ?? usageStore();
    this.standbyEndMs = (deps.standbyEndMinutes ?? VOICE_STANDBY_END_MINUTES) * 60_000;
    this.inactivityEndMs = typeof deps.inactivityEndMinutes === 'number' && Number.isFinite(deps.inactivityEndMinutes) && deps.inactivityEndMinutes > 0
      ? deps.inactivityEndMinutes * 60_000
      : null;
    this.providerId = isProviderId(deps.providerId) ? deps.providerId : DEFAULT_PROVIDER_ID;
    this.pricing = { providerId: this.providerId, pricingMode: deps.pricingMode, activePerMin: deps.activePerMin, standbyPerMin: deps.standbyPerMin };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.day = storedDay(this.store, this.now());
    this.since = this.elapsed();
    this.lastActivity = this.since;
    this.lastSave = this.since;
    this.mode = 'active';
    this.schedule();
    this.scheduleIdle();
  }

  /** Record call activity (speech, transcript, delegation) to reset the Clubhouse-side inactivity timer only. */
  noteActivity(): void {
    if (!this.running) return;
    this.lastActivity = this.elapsed();
    this.scheduleIdle();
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
    if (this.idleTimer !== null) this.clearTimer(this.idleTimer);
    this.idleTimer = null;
    this.store.save(this.day);
  }

  /** Today's use for this call's provider including this call so far. */
  today(): VoiceUsageToday {
    if (this.running) this.accrue();
    return usageForDisplay(this.day, this.pricing);
  }

  /** Seconds in each mode so far, for tests. */
  get usage(): { sessionActive: number; sessionStandby: number; day: VoiceDayUsage } {
    return { sessionActive: this.sessionActive, sessionStandby: this.sessionStandby, day: this.day };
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
      this.store.save(this.day);
      this.day = { day, activeSeconds: 0, standbySeconds: 0 };
      this.add(seconds - before);
    } else {
      this.add(seconds);
    }
    if (at - this.lastSave >= SAVE_EVERY_MS) {
      this.lastSave = at;
      this.store.save(this.day);
    }
  }

  private add(seconds: number): void {
    if (seconds <= 0) return;
    if (this.mode === 'active') this.sessionActive += seconds;
    else this.sessionStandby += seconds;

    const current = forProvider(this.day.byProvider, this.providerId) ?? NO_SECONDS;
    this.day = dayUsage(this.day.day, withProvider(this.day.byProvider, this.providerId, {
      activeSeconds: current.activeSeconds + (this.mode === 'active' ? seconds : 0),
      standbySeconds: current.standbySeconds + (this.mode === 'standby' ? seconds : 0),
    }));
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

  /** Separate wake strictly for the Clubhouse-side inactivity end (backends without provider standby). */
  private scheduleIdle(): void {
    if (!this.running || this.inactivityEndMs === null) return;
    if (this.idleTimer !== null) this.clearTimer(this.idleTimer);
    this.idleTimer = null;
    const left = this.lastActivity + this.inactivityEndMs - this.elapsed();
    if (left <= 0) {
      this.stop();
      this.onIdle();
      return;
    }
    this.idleTimer = this.setTimer(() => { this.idleTimer = null; this.scheduleIdle(); }, Math.max(1_000, Math.ceil(left)));
  }
}

/** For tests: forget the cached default store. */
export function _resetVoiceUsageStoreForTesting(): void {
  defaultStore = undefined;
}
