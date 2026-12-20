/** Numeric-only local quota evidence. Atomic persistence is shared with learned pacing cohorts. */
import type { QuotaWindow } from '../../shared/helper-routing';
import { normalizePacingCohorts, type PersistedPacingCohort } from '../../shared/helper-quota-pacing';
import {
  quotaWindowKey, sameReset, queryQuotaHistory, summarizeQuotaHistory, SAME_RESET_TOLERANCE_MS,
  type QuotaActivity, type QuotaHistorySampleV2, type QuotaSample,
} from '../../shared/quota-pace';
import { appLog } from './log-service';
import { outsideRemoteManagementCall } from './remote-management-authority';
import { createSettingsStore } from './settings-store';

export const QUOTA_HISTORY_RETENTION_MS = 15 * 24 * 60 * 60_000;
export const QUOTA_HISTORY_FULL_RESOLUTION_MS = 48 * 60 * 60_000;
export const QUOTA_HISTORY_BUCKET_MS = 30 * 60_000;
export const QUOTA_HISTORY_MIN_GAP_MS = 5 * 60_000;
export const QUOTA_HISTORY_MAX_SAMPLES = 1200;
export const QUOTA_HISTORY_MAX_WINDOWS = 32;
const MAX_KEY_LENGTH = 200;

type ProviderSamples = Record<string, QuotaHistorySampleV2[]>;
export interface QuotaHistoryStoreV2 {
  version: 2;
  providers: Record<string, ProviderSamples>;
  pacingCohorts: PersistedPacingCohort[];
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
function publicKey(v: unknown): v is string {
  if (typeof v !== 'string' || v.length === 0 || v.length > MAX_KEY_LENGTH
    || ['__proto__', 'constructor', 'prototype'].includes(v)) return false;
  for (let i = 0; i < v.length; i++) {
    const code = v.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || v[i] === '@' || v[i] === '/' || v[i] === '\\') return false;
  }
  return true;
}

function activity(raw: unknown): QuotaActivity | undefined {
  if (!isObj(raw)) return undefined;
  const count = (v: unknown): v is number => finite(v) && Number.isInteger(v) && v >= 0;
  return count(raw.fixedActive) && count(raw.helperActive)
    ? { fixedActive: raw.fixedActive, helperActive: raw.helperActive } : undefined;
}

function sample(raw: unknown): QuotaHistorySampleV2 | undefined {
  // v1 was unversioned, with three-tuples. Project only the v2 allowlist.
  const row = Array.isArray(raw) && raw.length === 3 ? { at: raw[0], usedPercent: raw[1], resetsAt: raw[2] } : raw;
  if (!isObj(row) || !finite(row.at) || row.at < 0 || !finite(row.usedPercent) || row.usedPercent < 0 || row.usedPercent > 100) return undefined;
  let resetsAt: number | null = null;
  if (row.resetsAt !== null) {
    if (!finite(row.resetsAt) || row.resetsAt < 0) return undefined;
    resetsAt = row.resetsAt;
  }
  const tag = activity(row.activity);
  return { at: row.at, usedPercent: row.usedPercent, resetsAt,
    ...(row.limitReached === true && { limitReached: true }), ...(tag && { activity: tag }) };
}

/** One old reading per bucket plus local extrema and epoch/limit/activity boundaries. Hard cap wins under pathological churn. */
export function compactQuotaHistory(samples: readonly QuotaHistorySampleV2[], now: number, resetToleranceMs = SAME_RESET_TOLERANCE_MS): QuotaHistorySampleV2[] {
  const ordered = samples.filter((s) => s.at >= now - QUOTA_HISTORY_RETENTION_MS).slice().sort((a, b) => a.at - b.at);
  const keep = new Set<number>(ordered.length ? [0] : []);
  const buckets = new Map<number, number[]>();
  for (let i = 0; i < ordered.length; i++) {
    const current = ordered[i];
    if (i && current.at === ordered[i - 1].at) continue;
    if (current.at >= now - QUOTA_HISTORY_FULL_RESOLUTION_MS) { keep.add(i); continue; }
    const bucket = Math.floor(current.at / QUOTA_HISTORY_BUCKET_MS);
    const indices = buckets.get(bucket) ?? [];
    indices.push(i);
    buckets.set(bucket, indices);
    const previous = ordered[i - 1];
    if (previous && (!sameReset(current.resetsAt, previous.resetsAt, resetToleranceMs)
      || current.usedPercent < previous.usedPercent || current.limitReached !== previous.limitReached
      || current.activity?.fixedActive !== previous.activity?.fixedActive || current.activity?.helperActive !== previous.activity?.helperActive)) {
      keep.add(i - 1); keep.add(i);
    }
  }
  for (const indices of buckets.values()) {
    keep.add(indices[indices.length - 1]);
    let min = indices[0], max = indices[0];
    for (const i of indices) {
      if (ordered[i].usedPercent < ordered[min].usedPercent) min = i;
      if (ordered[i].usedPercent > ordered[max].usedPercent) max = i;
    }
    // A monotone/flat bucket needs only its final reading. Interior extrema and
    // boundary extrema (the decrease check above) survive without doubling every bucket.
    if (min !== indices[0] && min !== indices[indices.length - 1]) keep.add(min);
    if (max !== indices[0] && max !== indices[indices.length - 1]) keep.add(max);
  }
  return [...keep].sort((a, b) => a - b).map((i) => ordered[i]).slice(-QUOTA_HISTORY_MAX_SAMPLES);
}

function normalize(raw: Record<string, unknown>): QuotaHistoryStoreV2 {
  const providers: QuotaHistoryStoreV2['providers'] = {};
  const now = Date.now();
  for (const [provider, windows] of Object.entries(isObj(raw.providers) ? raw.providers : {})) {
    if (!publicKey(provider) || !isObj(windows)) continue;
    providers[provider] = Object.fromEntries(Object.entries(windows).filter(([key]) => publicKey(key))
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
    if (!publicKey(providerId) || !finite(now)) return;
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
      if (!key || !publicKey(key) || !finite(used) || used < 0 || used > 100 || !finite(window.asOf)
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

export function quotaHistorySummary(providerId: string, options: Parameters<typeof queryQuotaHistory>[1] = {}): Record<string, ReturnType<typeof summarizeQuotaHistory>> {
  return Object.fromEntries(Object.entries(quotaHistoryV2(providerId, options)).map(([key, rows]) => [key, summarizeQuotaHistory(rows)]));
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
