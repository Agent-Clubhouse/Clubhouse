/** Numeric-only local quota evidence. Atomic persistence is shared with learned pacing cohorts. */
import type { QuotaWindow } from '../../shared/helper-routing';
import { normalizePacingCohorts, isQuotaKey, type PersistedPacingCohort } from '../../shared/helper-quota-pacing';
import {
  quotaWindowKey, sameReset, queryQuotaHistory, PROJECTION_LOOKBACKS, SAME_RESET_TOLERANCE_MS,
  type QuotaActivity, type QuotaHistorySampleV2, type QuotaSample,
} from '../../shared/quota-pace';
import { appLog } from './log-service';
import { outsideRemoteManagementCall } from './remote-management-authority';
import { createSettingsStore } from './settings-store';
import { isRecord } from '../../shared/records';

export const QUOTA_HISTORY_RETENTION_MS = 15 * 24 * 60 * 60_000;
export const QUOTA_HISTORY_FULL_RESOLUTION_MS = 48 * 60 * 60_000;
export const QUOTA_HISTORY_BUCKET_MS = 30 * 60_000;
export const QUOTA_HISTORY_MIN_GAP_MS = 5 * 60_000;
export const QUOTA_HISTORY_MAX_SAMPLES = 1200;
export const QUOTA_HISTORY_MAX_WINDOWS = 32;

type ProviderSamples = Record<string, QuotaHistorySampleV2[]>;
export interface QuotaHistoryStoreV2 {
  version: 2;
  providers: Record<string, ProviderSamples>;
  pacingCohorts: PersistedPacingCohort[];
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function activity(raw: unknown): QuotaActivity | undefined {
  if (!isRecord(raw)) return undefined;
  const count = (v: unknown): v is number => finite(v) && Number.isInteger(v) && v >= 0;
  return count(raw.fixedActive) && count(raw.helperActive)
    ? { fixedActive: raw.fixedActive, helperActive: raw.helperActive } : undefined;
}

function sample(raw: unknown): QuotaHistorySampleV2 | undefined {
  // v1 was unversioned, with three-tuples. Project only the v2 allowlist.
  const row = Array.isArray(raw) && raw.length === 3 ? { at: raw[0], usedPercent: raw[1], resetsAt: raw[2] } : raw;
  if (!isRecord(row) || !finite(row.at) || row.at < 0 || !finite(row.usedPercent) || row.usedPercent < 0 || row.usedPercent > 100) return undefined;
  let resetsAt: number | null = null;
  if (row.resetsAt !== null) {
    if (!finite(row.resetsAt) || row.resetsAt < 0) return undefined;
    resetsAt = row.resetsAt;
  }
  const tag = activity(row.activity);
  return { at: row.at, usedPercent: row.usedPercent, resetsAt,
    ...(row.limitReached === true && { limitReached: true }), ...(tag && { activity: tag }) };
}

// 13 days cover at most 625 half-hour buckets (including partial ends). Leave
// room for both sides of exhaustion and reset every five hours, plus extrema.
// Recent readings can use any unspent slots, and vice versa.
const OLDER_BUDGET = 900;
// Under pressure keep a 15-minute grid through the last 48h (at most 193
// buckets), then refine toward the usual five-minute cadence where possible.
const RECENT_BUCKET_MS = 3 * QUOTA_HISTORY_MIN_GAP_MS;

/** Keep complete transitions. On overflow, spread them by time so a burst
 * in one bucket cannot crowd out the quieter parts of the series. */
function addEvidence(rows: QuotaHistorySampleV2[], keep: Set<number>, limit: number, indices: number[], pairs = false): void {
  if (keep.size >= limit || !indices.length) return;
  indices = indices.filter((i) => !keep.has(i) || (pairs && !keep.has(i - 1)));
  const slots = Math.max(1, Math.floor((limit - keep.size) / (pairs ? 2 : 1)));
  let rounds = [indices];
  if (indices.length > slots) {
    // A stable clock grid prevents repeated saves from resampling yesterday's
    // survivors relative to a moving origin. Take one per bucket per pass.
    const span = rows[indices[indices.length - 1]].at - rows[indices[0]].at;
    const width = Math.max(1, Math.ceil(span / slots / QUOTA_HISTORY_BUCKET_MS)) * QUOTA_HISTORY_BUCKET_MS;
    const buckets = new Map<number, number[]>();
    for (const i of indices) {
      const key = Math.floor(rows[i].at / width);
      const bucket = buckets.get(key) ?? [];
      bucket.push(i);
      buckets.set(key, bucket);
    }
    rounds = [];
    const gap = (i: number) => rows[i].at - rows[i - 1].at;
    for (const bucket of buckets.values()) {
      // Prefer tightly bracketed transitions over ones spanning a gap.
      if (pairs) bucket.sort((a, b) => gap(a) - gap(b));
      bucket.forEach((i, n) => (rounds[n] ??= []).push(i));
    }
  }
  for (const round of rounds) {
    for (const i of round) {
      if (keep.size >= limit) return;
      if (pairs && !keep.has(i - 1) && !keep.has(i) && limit - keep.size < 2) continue;
      if (pairs) keep.add(i - 1);
      keep.add(i);
    }
  }
}

function compactTier(
  rows: QuotaHistorySampleV2[], limit: number, tier: 'older' | 'recent', now: number, resetToleranceMs: number,
): QuotaHistorySampleV2[] {
  const recent = tier === 'recent';
  if (!rows.length || (recent && rows.length <= limit)) return rows;
  let keep = new Set([0, rows.length - 1]);
  const boundaries: number[] = [], drops: number[] = [], peaks: number[] = [];
  const bucketEnds: number[] = [], fiveMinuteEnds: number[] = [];
  const activityChanges: number[] = [], ticks: number[] = [];
  // Treat future dates (e.g. a backward clock step) as one bucket.
  const bucketMs = recent ? RECENT_BUCKET_MS : QUOTA_HISTORY_BUCKET_MS;
  const bucket = (at: number) => Math.floor(Math.min(at, now) / bucketMs);
  let peak = 0;
  let covered = false;
  for (let i = 0; i < rows.length; i++) {
    const current = rows[i], previous = rows[i - 1], next = rows[i + 1];
    if (previous) {
      const boundary = !sameReset(current.resetsAt, previous.resetsAt, resetToleranceMs)
        || current.limitReached !== previous.limitReached;
      // A fall brackets both a peak and a trough, including untimed resets.
      if (boundary || current.usedPercent < previous.usedPercent) {
        (boundary ? boundaries : drops).push(i);
        keep.add(i - 1);
        keep.add(i);
        covered = true;
      }
      // Burn decomposition classifies intervals by fixed/helper presence.
      if (!!current.activity !== !!previous.activity
        || !!current.activity?.fixedActive !== !!previous.activity?.fixedActive
        || !!current.activity?.helperActive !== !!previous.activity?.helperActive) activityChanges.push(i);
      if (recent && current.usedPercent - previous.usedPercent >= 1) ticks.push(i);
    }
    if (current.usedPercent > rows[peak].usedPercent) peak = i;
    if (!next || bucket(current.at) !== bucket(next.at)) {
      // A transition within the bucket can itself provide coverage.
      bucketEnds.push(i);
      if (!covered) keep.add(i);
      covered = false;
      // Also keep the start of a plateau, even if the decrease comes much later.
      if (peak > 0 && peak < i && rows[peak - 1].usedPercent < rows[peak].usedPercent) peaks.push(peak);
      peak = i + 1;
    }
    if (recent && next && Math.floor(current.at / QUOTA_HISTORY_MIN_GAP_MS) !== Math.floor(next.at / QUOTA_HISTORY_MIN_GAP_MS)) {
      fiveMinuteEnds.push(i);
    }
  }
  if (keep.size > limit) {
    // Even the transitions alone crowd out coverage. Rebuild from the grid.
    keep = new Set([0, ...bucketEnds]);
    addEvidence(rows, keep, limit, boundaries, true);
    addEvidence(rows, keep, limit, drops, true);
  }
  if (recent) {
    // projectQuota uses the first and last values in each lookback.
    for (const { ms } of PROJECTION_LOOKBACKS) {
      const start = rows.findIndex((row) => row.at >= now - ms);
      if (start >= 0 && keep.size < limit) keep.add(start);
    }
  }
  // A boundary early in the bucket ages out before its end. Keep the end
  // ahead of optional detail so the rolling cutoff stays close to 15 days.
  addEvidence(rows, keep, limit, bucketEnds);
  addEvidence(rows, keep, limit, peaks);
  addEvidence(rows, keep, limit, ticks, true);
  addEvidence(rows, keep, limit, activityChanges, true);
  if (recent) {
    addEvidence(rows, keep, limit, fiveMinuteEnds);
    if (keep.size < limit) addEvidence(rows, keep, limit, rows.map((_, i) => i));
  }
  return rows.filter((_, i) => keep.has(i));
}

/** Time coverage and transitions in either tier survive churn in the other.
 * Use fixed clock buckets so repeated saves do not keep shifting the grid. */
export function compactQuotaHistory(samples: readonly QuotaHistorySampleV2[], now: number, resetToleranceMs = SAME_RESET_TOLERANCE_MS): QuotaHistorySampleV2[] {
  const ordered = samples.filter((s) => s.at >= now - QUOTA_HISTORY_RETENTION_MS)
    .sort((a, b) => a.at - b.at).filter((s, i, all) => !i || s.at !== all[i - 1].at);
  let split = 0;
  while (split < ordered.length && ordered[split].at < now - QUOTA_HISTORY_FULL_RESOLUTION_MS) split++;
  const recent = ordered.slice(split);
  const oldLimit = Math.max(OLDER_BUDGET, QUOTA_HISTORY_MAX_SAMPLES - recent.length);
  const old = compactTier(ordered.slice(0, split), oldLimit, 'older', now, resetToleranceMs);
  return [...old, ...compactTier(recent, QUOTA_HISTORY_MAX_SAMPLES - old.length, 'recent', now, resetToleranceMs)];
}

function normalize(raw: Record<string, unknown>): QuotaHistoryStoreV2 {
  const providers: QuotaHistoryStoreV2['providers'] = {};
  const now = Date.now();
  for (const [provider, windows] of Object.entries(isRecord(raw.providers) ? raw.providers : {})) {
    if (!isQuotaKey(provider) || !isRecord(windows)) continue;
    providers[provider] = Object.fromEntries(Object.entries(windows).filter(([key]) => isQuotaKey(key))
      .map(([key, rows]): [string, QuotaHistorySampleV2[]] => [key, compactQuotaHistory(Array.isArray(rows)
        ? rows.map(sample).filter((s): s is QuotaHistorySampleV2 => s !== undefined) : [], now)])
      .filter(([, samples]) => samples.length > 0).slice(-QUOTA_HISTORY_MAX_WINDOWS));
  }
  return { version: 2, providers, pacingCohorts: normalizePacingCohorts(raw.pacingCohorts, now) };
}

const store = createSettingsStore<QuotaHistoryStoreV2>('usage-quota-history.json', { version: 2, providers: {}, pacingCohorts: [] }, normalize);

function failed(what: string, err: unknown): void {
  appLog('core:usage', 'warn', what, { meta: { error: err instanceof Error ? err.name : 'unknown' } });
}

function save(next: QuotaHistoryStoreV2, now = Date.now()): void {
  const providers = Object.fromEntries(Object.entries(next.providers).map(([provider, windows]) => [provider,
    Object.fromEntries(Object.entries(windows).map(([key, rows]): [string, QuotaHistorySampleV2[]] => [key, compactQuotaHistory(rows, now)]).filter(([, rows]) => rows.length > 0)),
  ]));
  outsideRemoteManagementCall(() => store.save({ ...next, providers }))
    // telemetry-exempt: logged; numeric evidence remains in memory if persistence fails.
    .catch((err: unknown) => failed('Could not save plan-limit history', err));
}

export interface RecordQuotaHistoryOptions {
  activity?: QuotaActivity | ((window: QuotaWindow) => QuotaActivity | undefined);
  /** Provider-specific jitter allowance; defaults to SAME_RESET_TOLERANCE_MS. */
  resetToleranceMs?: number;
}

/** Never throws or waits for disk. Existing three-argument callers remain valid. */
export function recordQuotaHistory(providerId: string, windows: readonly QuotaWindow[], now = Date.now(), options: RecordQuotaHistoryOptions = {}): void {
  try {
    if (!isQuotaKey(providerId) || !finite(now)) return;
    const before = store.get();
    const next: ProviderSamples = {};
    const tolerance = finite(options.resetToleranceMs) ? Math.max(0, options.resetToleranceMs) : SAME_RESET_TOLERANCE_MS;
    for (const [key, samples] of Object.entries(before.providers[providerId] ?? {})) {
      const kept = compactQuotaHistory(samples, now, tolerance);
      if (kept.length) next[key] = kept;
    }
    let changed = JSON.stringify(next) !== JSON.stringify(before.providers[providerId] ?? {});
    for (const window of windows) {
      const key = quotaWindowKey(window);
      const used = window.usedPercent;
      const reset = window.resetsAt ?? null;
      if (!key || !isQuotaKey(key) || !finite(used) || used < 0 || used > 100 || !finite(window.asOf)
        || window.asOf < now - QUOTA_HISTORY_RETENTION_MS || !(reset === null || finite(reset))) continue;
      const samples = next[key] ?? [];
      const last = samples[samples.length - 1];
      // Clamp a provider's future clock to this host; a local backward clock step still advances monotonically.
      const at = Math.max(Math.min(window.asOf, now), last && now < last.at ? last.at + 1 : 0);
      if (last && at <= last.at) continue;
      const sameEpoch = last && sameReset(reset, last.resetsAt, tolerance);
      if (reset !== null && at >= reset && !(sameEpoch && at - reset <= tolerance)) continue;
      const tag = activity(typeof options.activity === 'function' ? options.activity(window) : options.activity);
      const row: QuotaHistorySampleV2 = { at, usedPercent: used, resetsAt: sameEpoch ? last.resetsAt : reset,
        ...(window.limitReached && { limitReached: true }), ...(tag && { activity: tag }) };
      if (last && sameEpoch && Math.abs(used - last.usedPercent) < 1 && used >= last.usedPercent
        && row.limitReached === last.limitReached && JSON.stringify(tag) === JSON.stringify(last.activity)
        && at - last.at < QUOTA_HISTORY_MIN_GAP_MS) continue;
      if (!last && Object.keys(next).length >= QUOTA_HISTORY_MAX_WINDOWS) continue;
      next[key] = compactQuotaHistory([...samples, row], now, tolerance);
      changed = true;
    }
    if (changed) save({ ...before, version: 2, providers: { ...before.providers, [providerId]: next } }, now);
  } catch (err) {
    // telemetry-exempt: logged; history must never break quota reads.
    failed('Could not keep a plan-limit reading', err);
  }
}

/** Detached v2 rows for charting and burn decomposition, with an optional inclusive range/epoch filter. */
export function quotaHistoryV2(providerId: string, options: Parameters<typeof queryQuotaHistory>[1] = {}): Readonly<Record<string, readonly QuotaHistorySampleV2[]>> {
  try {
    return Object.fromEntries(Object.entries(store.get().providers[providerId] ?? {}).map(([key, samples]) => [key, queryQuotaHistory(samples, { ...options, since: Math.max(options.since ?? -Infinity, Date.now() - QUOTA_HISTORY_RETENTION_MS) })]));
  } catch (err) {
    // telemetry-exempt: logged; consumers fall back to insufficient evidence.
    failed('Could not read plan-limit history', err);
    return {};
  }
}

/** Backward-compatible tuple projection, now including untimed windows. */
export function quotaHistory(providerId: string): Readonly<Record<string, readonly QuotaSample[]>> {
  return Object.fromEntries(Object.entries(quotaHistoryV2(providerId)).map(([key, samples]) => [key, samples.map((s) => [s.at, s.usedPercent, s.resetsAt] as const)]));
}

export function readQuotaPacingCohorts(now = Date.now()): PersistedPacingCohort[] {
  try { return normalizePacingCohorts(store.get().pacingCohorts, now); }
  catch (err) {
    // telemetry-exempt: logged; learning resumes from a cold tracker.
    failed('Could not read quota pacing cohorts', err);
    return [];
  }
}

export function recordQuotaPacingCohorts(cohorts: readonly PersistedPacingCohort[], now = Date.now()): void {
  try { save({ ...store.get(), version: 2, pacingCohorts: normalizePacingCohorts(cohorts, now) }, now); }
  catch (err) {
    // telemetry-exempt: logged; learned ratios remain usable in this process.
    failed('Could not keep quota pacing cohorts', err);
  }
}
