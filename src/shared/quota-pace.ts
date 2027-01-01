/**
 * Plan-limit windows as bars, where even pace would be, and where a recent burn
 * rate leads (#4788). Pure: numbers and times in, numbers out. A window whose
 * length or reset isn't known gets no pace, and too few readings get no
 * projection.
 */
import type { QuotaView, QuotaWindow, QuotaWindowView } from './helper-routing';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export const FIVE_HOUR_WINDOW_MS = 5 * HOUR_MS;
export const WEEKLY_WINDOW_MS = 7 * DAY_MS;

export interface QuotaBar {
  /** Stable per window, and the key its readings are kept under. */
  key: string;
  /** "Weekly", "5-hour". */
  label: string;
  /** The window in a sentence: "weekly limit". */
  limitName: string;
  /** A provider's model group, for one that reports several. */
  group?: string;
  /** How long the window runs, when that is known. */
  windowMs: number | null;
  usedPercent: number | null;
  resetsAt: string | null;
  limitReached?: boolean;
}

interface WindowKind {
  label: string;
  limitName: string;
  windowMs: number | null;
}

const WEEKLY: WindowKind = { label: 'Weekly', limitName: 'weekly limit', windowMs: WEEKLY_WINDOW_MS };
const FIVE_HOUR: WindowKind = { label: '5-hour', limitName: '5-hour limit', windowMs: FIVE_HOUR_WINDOW_MS };
const DAILY: WindowKind = { label: 'Daily', limitName: 'daily limit', windowMs: DAY_MS };

/** A window as a provider names it: `weekly`, `5h`, `daily`, `90m`. */
function windowKind(name: string): WindowKind {
  if (name === 'weekly' || name === 'week') return WEEKLY;
  if (name === '5h' || name === 'fiveHour' || name === 'five_hour') return FIVE_HOUR;
  if (name === 'daily' || name === '1d' || name === '24h') return DAILY;
  const duration = /^(\d+)([mhd])$/.exec(name);
  const unit = duration?.[2] === 'm' ? MINUTE_MS : duration?.[2] === 'h' ? HOUR_MS : DAY_MS;
  const windowMs = duration && Number(duration[1]) > 0 ? Number(duration[1]) * unit : null;
  return { label: name, limitName: `${name} limit`, windowMs };
}

const modelName = (name: string): string => name.replace(/^week[:_]/, '');
/** The key a model group's bucket is kept under. */
export const bucketKey = (group: string, window: string, bucket: string): string => `bucket:${group}|${window}|${bucket}`;

/** The key a raw window's readings are kept under. None for a window the page can't tell apart later. */
export function quotaWindowKey(window: QuotaWindow): string | undefined {
  if (window.name === 'week') return 'weekly';
  if (window.name === '5h') return 'fiveHour';
  if (window.name === 'agy_bucket') return bucketKey(window.group ?? '', window.window ?? '', window.bucket ?? '');
  if (window.name.startsWith('week:') || window.name === 'week_opus' || window.name === 'week_sonnet') return `model:${modelName(window.name)}`;
  return undefined;
}

function bar(key: string, kind: WindowKind, view: QuotaWindowView, group?: string): QuotaBar {
  return {
    key, ...kind, ...(group !== undefined && { group }),
    usedPercent: view.usedPercent, resetsAt: view.resetsAt, ...(view.limitReached && { limitReached: true }),
  };
}

/** One bar per window a reading lists: weekly first, then 5-hour, then the rest. */
export function quotaBars(quota: QuotaView | undefined): QuotaBar[] {
  if (!quota) return [];
  if (quota.buckets?.length) {
    const groups = [...new Set(quota.buckets.map((b) => b.group))];
    return groups.flatMap((group) => {
      const inGroup = quota.buckets!.filter((b) => b.group === group);
      return inGroup.map((b) => {
        const kind = windowKind(b.window);
        // The bucket's own name only repeats the window, unless two share one.
        const shared = inGroup.filter((o) => o.window === b.window).length > 1;
        return bar(bucketKey(group, b.window, b.bucket), shared ? { ...kind, label: `${kind.label}, ${b.bucket}` } : kind, b, group);
      }).sort((a, b) => (b.windowMs ?? 0) - (a.windowMs ?? 0));
    });
  }
  const bars: QuotaBar[] = [];
  if (quota.weekly) bars.push(bar('weekly', WEEKLY, quota.weekly));
  if (quota.fiveHour) bars.push(bar('fiveHour', FIVE_HOUR, quota.fiveHour));
  for (const model of quota.modelWindows ?? []) {
    const name = model.name.charAt(0).toUpperCase() + model.name.slice(1);
    bars.push(bar(`model:${model.name}`, { label: `Weekly, ${name}`, limitName: `${name} weekly limit`, windowMs: WEEKLY_WINDOW_MS }, model));
  }
  (quota.otherWindows ?? []).forEach((other, i) => bars.push(bar(`other:${i}`, { label: 'Other limit', limitName: 'limit', windowMs: null }, other)));
  return bars;
}

/**
 * How far through its window a limit is, 0 to 100: where used would be at an
 * even pace. Undefined when the window's length or reset isn't known, or when
 * now is outside it.
 */
export function pacePercent(window: Pick<QuotaBar, 'windowMs' | 'resetsAt'>, now: number): number | undefined {
  if (!window.windowMs || !window.resetsAt) return undefined;
  const resetsAt = Date.parse(window.resetsAt);
  const elapsed = now - (resetsAt - window.windowMs);
  if (!Number.isFinite(elapsed) || elapsed < 0 || now >= resetsAt) return undefined;
  return (elapsed / window.windowMs) * 100;
}

// ── Projection ───────────────────────────────────────────────────────────

/** One reading of one window: epoch ms, percent used, and reset epoch ms (null when untimed). */
export type QuotaSample = readonly [at: number, usedPercent: number, resetsAt: number | null];

/** These are tunable starting proposals, not measured values. */
export const PROJECTION_LOOKBACKS = [
  { id: '2h', ms: 2 * HOUR_MS, minSpanMs: 30 * MINUTE_MS },
  { id: '24h', ms: DAY_MS, minSpanMs: 6 * HOUR_MS },
] as const;
export const PROJECTION_MIN_SAMPLES = 3;
/** The newest reading has to be at least this recent for a rate to mean anything now. */
export const PROJECTION_MAX_AGE_MS = 30 * MINUTE_MS;
/** Reset times this close are the same window: some providers restate them a little differently. */
export const SAME_RESET_TOLERANCE_MS = 5 * MINUTE_MS;
/**
 * Points below a run's highest reading that are still the same run. Readers of
 * one window round and lag differently, so their readings alternate by a point
 * or two without anything having reset.
 */
export const PROJECTION_JITTER_PERCENT = 2;
/** Readings this close to a run's first one count toward where it started. */
export const PROJECTION_START_MS = 5 * MINUTE_MS;

export type QuotaProjection = {
  lookback: '2h' | '24h';
  /** When the newest reading behind it was made (epoch ms): it stops holding {@link PROJECTION_MAX_AGE_MS} later. */
  newestAt: number;
} & ({ outcome: 'runs_out'; earlyMs: number } | { outcome: 'left'; leftPercent: number });

/** Whether the newest reading behind a projection is still recent enough for it to be said. */
export const isProjectionCurrent = (projection: Pick<QuotaProjection, 'newestAt'>, now: number): boolean => now - projection.newestAt <= PROJECTION_MAX_AGE_MS;

export const sameReset = (a: number | null, b: number | null, toleranceMs = SAME_RESET_TOLERANCE_MS): boolean =>
  a === null || b === null ? a === b : Math.abs(a - b) <= toleranceMs;

export interface QuotaActivity {
  fixedActive: number;
  helperActive: number;
}

/** Public numeric-only time series; never contains login or host identity. */
export interface QuotaHistorySampleV2 {
  at: number;
  usedPercent: number;
  resetsAt: number | null;
  limitReached?: true;
  activity?: QuotaActivity;
}

/** Inclusive time range, optionally scoped to one reset epoch (including untimed buckets). */
export function queryQuotaHistory(
  samples: readonly QuotaHistorySampleV2[],
  options: { since?: number; until?: number; resetsAt?: number | null; resetToleranceMs?: number } = {},
): QuotaHistorySampleV2[] {
  return samples.filter((s) => s.at >= (options.since ?? -Infinity) && s.at <= (options.until ?? Infinity)
    && (options.resetsAt === undefined || sameReset(s.resetsAt, options.resetsAt, options.resetToleranceMs)))
    .map((s) => ({ ...s, ...(s.activity && { activity: { ...s.activity } }) }));
}

/**
 * Where one window ends up if it keeps burning at the rate of the last
 * `lookback`. Only readings of the same window count, and only since the last
 * time used fell by more than jitter (a reset, or another login). Used is taken
 * as the highest reading so far, so a lower one never lowers the rate below 0.
 */
export function measureQuotaBurn(
  samples: readonly QuotaSample[], resetsAt: number, now: number, lookback: (typeof PROJECTION_LOOKBACKS)[number],
): { lastAt: number; lastUsed: number; perMs: number } | undefined {
  const recent = samples
    .filter(([at, , reset]) => at <= now && at >= now - lookback.ms && reset !== null && sameReset(reset, resetsAt))
    .sort((a, b) => a[0] - b[0]);
  let from = 0;
  let lastUsed = recent[0]?.[1] ?? 0;
  for (let i = 1; i < recent.length; i++) {
    const used = recent[i][1];
    if (lastUsed - used > PROJECTION_JITTER_PERCENT) {
      from = i;
      lastUsed = used;
    } else if (used > lastUsed) lastUsed = used;
  }
  const run = recent.slice(from);
  if (run.length < PROJECTION_MIN_SAMPLES) return undefined;
  const firstAt = run[0][0];
  // Where readers disagree, take the higher one at the start, as at the end, so their difference isn't read
  // as burn. A run that never dips keeps its first reading, whichever readings compaction saved after it.
  const jittered = run.some(([, used], i) => i > 0 && used < run[i - 1][1]);
  const firstUsed = jittered ? Math.max(...run.filter(([at]) => at - firstAt <= PROJECTION_START_MS).map(([, used]) => used)) : run[0][1];
  const lastAt = run[run.length - 1][0];
  if (lastAt - firstAt < lookback.minSpanMs || !isProjectionCurrent({ newestAt: lastAt }, now)) return undefined;
  if (lastUsed >= 100 || resetsAt <= now) return undefined;
  return { lastAt, lastUsed, perMs: (lastUsed - firstUsed) / (lastAt - firstAt) };
}

export function projectQuota(
  samples: readonly QuotaSample[], resetsAt: number, now: number, lookback: (typeof PROJECTION_LOOKBACKS)[number],
): QuotaProjection | undefined {
  const measured = measureQuotaBurn(samples, resetsAt, now, lookback);
  if (!measured) return undefined;
  const { lastAt, lastUsed, perMs } = measured;
  const atReset = lastUsed + perMs * (resetsAt - lastAt);
  const basis = { lookback: lookback.id, newestAt: lastAt };
  if (atReset >= 100) return { ...basis, outcome: 'runs_out', earlyMs: Math.max(0, resetsAt - (lastAt + (100 - lastUsed) / perMs)) };
  return { ...basis, outcome: 'left', leftPercent: Math.round(100 - atReset) };
}

/** Every lookback that has enough to say, for each bar with readings. */
export function quotaProjections(bars: readonly QuotaBar[], samples: Readonly<Record<string, readonly QuotaSample[]>>, now: number): Record<string, QuotaProjection[]> {
  const out: Record<string, QuotaProjection[]> = {};
  for (const window of bars) {
    if (window.limitReached || window.usedPercent === null || !window.resetsAt || !samples[window.key]) continue;
    const resetsAt = Date.parse(window.resetsAt);
    const found = PROJECTION_LOOKBACKS.map((lookback) => projectQuota(samples[window.key], resetsAt, now, lookback))
      .filter((p): p is QuotaProjection => p !== undefined);
    if (found.length) out[window.key] = found;
  }
  return out;
}
