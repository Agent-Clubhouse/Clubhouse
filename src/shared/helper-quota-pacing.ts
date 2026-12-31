/**
 * Shared types and constants for Auto quota pacing (#4770, docs/auto-quota-pacing.md).
 * Pure DTOs, constants and bounded normalization; no Node/Electron imports.
 */

import { isMachineFingerprint } from './agent-address';
import { hasAsciiControl } from './ascii-control';
import { isRecord } from './records';
import { closedRecord, copyFields, isBoolean, listOf, nullable, oneOf, optional, whole, type Check, type Checked } from './shapes';

export const PACING_COHORT_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const PACING_MAX_PAIRS = 128;
export const PACING_MAX_COHORTS = 32;

export const AUTO_FIVE_HOUR_MS = 5 * 60 * 60_000;
/**
 * Cautious default full 5-hour windows per weekly allowance when nothing has been
 * learned yet (docs/auto-quota-window-ratios.md, #4775).
 */
export const DEFAULT_FIVE_HOUR_WINDOWS_PER_WEEK = 3;
/** Minimum cumulative same-window 5-hour movement (basis points = 50 percentage points) before replacing the default. */
export const MIN_LEARNED_FIVE_HOUR_DELTA_BP = 5_000;
export const PACING_END_OF_WEEK_MS = 48 * 60 * 60_000;
export const PACING_URGENT_END_OF_WEEK_MS = 24 * 60 * 60_000;

/** Closed plan classes, without login/account identifiers. A plan outside the list is unknown. */
export const QUOTA_CALIBRATION_PLANS = ['max', 'free', 'go', 'plus', 'pro', 'prolite', 'promax', 'team', 'self_serve_business_prolite', 'self_serve_business_usage_based', 'business', 'ent26', 'enterprise_cbp_automation', 'enterprise_cbp_usage_based', 'enterprise', 'edu', 'edu_plus', 'edu_pro', 'sci', 'sci_plus'] as const;
export type QuotaCalibrationPlan = (typeof QUOTA_CALIBRATION_PLANS)[number];

export type AutoPacingUrgency = 'none' | 'medium' | 'high';
export type AutoPacingRatioSource = 'learned' | 'default' | 'none';

export interface QuotaPacingRatioEstimate {
  /** Estimated full 5-hour windows per weekly allowance. */
  ratio: number;
  source: 'learned' | 'default';
  /** Cumulative same-window 5-hour movement in basis points. */
  observedFiveHourBp: number;
  /** Number of valid same-window observation pairs in the retention window. */
  pairs: number;
  plan: string;
  modelGroup: string;
}

/** Decision-time pacing explanation recorded on `HelperRouting` and `DecisionCandidate`. */
export interface AutoPacingReceipt {
  /** Whether 5-hour ratio pacing or weekly-only pacing was applied. */
  mode: 'five_hour_ratio' | 'weekly_only';
  /** Full 5-hour windows per weekly allowance; absent on weekly-only plans. */
  windowsPerWeek?: number;
  ratioSource: AutoPacingRatioSource;
  /** Cumulative same-window 5-hour movement (basis points) backing a 5-hour ratio. */
  observedFiveHourBp?: number;
  plan?: string;
  modelGroup?: string;
  /** Usable weekly allowance remaining inside the active reserve ceiling (basis points). */
  usableWeeklyBp: number;
  /** Usable weekly allowance at risk of expiring unused before weekly reset (basis points). */
  atRiskWeeklyBp: number;
  /** Effective remaining 5-hour windows before weekly reset (rounded to 2 decimals); absent for weekly-only. */
  remainingFiveHourWindows?: number;
  /** Full 5-hour windows needed to spend `usableWeeklyBp` (rounded to 2 decimals); absent for weekly-only. */
  neededFiveHourWindows?: number;
  urgency: AutoPacingUrgency;
  /** True when pacing actively narrowed the candidate set for this decision. */
  promoted?: boolean;
}

/** Learned public plan/pool deltas only; no account identifiers or last-reading snapshots. */
export interface PersistedPacingCohort {
  provider: string;
  plan: string;
  modelGroup: string;
  pairs: Array<{ atMs: number; delta5hBp: number; deltaWeeklyBp: number }>;
  touchedAtMs: number;
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const bp = whole(0, 10_000);
/** A provider, pool or window name that is safe as an object key and holds no path or address. */
export function isQuotaKey(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 200
    && !['__proto__', 'constructor', 'prototype'].includes(v) && !hasAsciiControl(v) && !/[@/\\]/.test(v);
}

/** The same bounded allowlist protects disk loads and tracker imports. */
export function normalizePacingCohorts(raw: unknown, now: number): PersistedPacingCohort[] {
  if (!Array.isArray(raw)) return [];
  const cohorts = new Map<string, PersistedPacingCohort>();
  for (const row of raw) {
    if (!isRecord(row) || !isQuotaKey(row.provider) || !isQuotaKey(row.modelGroup)
      || typeof row.plan !== 'string' || (row.plan !== 'unknown' && !QUOTA_CALIBRATION_PLANS.some((p) => p === row.plan))
      || !finite(row.touchedAtMs) || row.touchedAtMs < now - PACING_COHORT_RETENTION_MS || row.touchedAtMs > now || !Array.isArray(row.pairs)) continue;
    const pairs = row.pairs.filter((p): p is PersistedPacingCohort['pairs'][number] => isRecord(p)
      && finite(p.atMs) && p.atMs <= now && p.atMs >= now - PACING_COHORT_RETENTION_MS && bp(p.delta5hBp) && bp(p.deltaWeeklyBp)
      && (p.delta5hBp > 0 || p.deltaWeeklyBp > 0))
      .map((p) => ({ atMs: p.atMs, delta5hBp: p.delta5hBp, deltaWeeklyBp: p.deltaWeeklyBp }))
      .sort((a, b) => a.atMs - b.atMs).slice(-PACING_MAX_PAIRS);
    const key = JSON.stringify([row.provider, row.plan, row.modelGroup]);
    const previous = cohorts.get(key);
    const merged = [...new Map([...(previous?.pairs ?? []), ...pairs].map((p) => [p.atMs, p])).values()]
      .sort((a, b) => a.atMs - b.atMs).slice(-PACING_MAX_PAIRS);
    if (merged.length) cohorts.set(key, {
      provider: row.provider, plan: row.plan, modelGroup: row.modelGroup, pairs: merged,
      touchedAtMs: Math.max(previous?.touchedAtMs ?? 0, row.touchedAtMs),
    });
  }
  return [...cohorts.values()].sort((a, b) => a.touchedAtMs - b.touchedAtMs).slice(-PACING_MAX_COHORTS);
}

// ── Burn-rate decomposition & Annex shared local forecasting (#5935 Phase 2) ──

/** Maximum gap between consecutive same-epoch samples used for burn-rate estimation. */
export const BURN_RATE_MAX_GAP_MS = 2 * 60 * 60_000;
/** Intraday recency half-life for burn-rate weighting (24 hours). */
export const BURN_RATE_HALF_LIFE_MS = 24 * 60 * 60_000;
/** Multi-day baseline floor half-life for burn-rate weighting (72 hours). */
export const BURN_RATE_BASELINE_HALF_LIFE_MS = 72 * 60 * 60_000;
/** Minimum valid consecutive intervals before burn rates are marked `qualified`. */
export const BURN_RATE_MIN_INTERVALS = 3;
/** Minimum covered interval duration (1 hour) before burn rates are marked `qualified`. */
export const BURN_RATE_MIN_SPAN_MS = 60 * 60_000;
/** Upper sanity cap on a parsed peer burn rate (bp/hr = 1000%/hr). */
export const BURN_RATE_MAX_BP_PER_HR = 100_000;

/** Peer quota forecast snapshots older than 15 minutes are discarded (fail-closed). */
export const PEER_FORECAST_MAX_AGE_MS = 15 * 60_000;
/** Minimum interval between lazy peer forecast refreshes while local Auto schedules helpers. */
export const PEER_FORECAST_REFRESH_MS = 5 * 60_000;
/** Backoff interval after a failed/rejected peer forecast probe before retrying that peer (zero timers). */
export const PEER_FORECAST_FAILURE_BACKOFF_MS = 60_000;
/** Bounded response size for `POST /api/v1/network/quota-forecast` (32 KiB). */
export const PEER_FORECAST_MAX_RESPONSE_BYTES = 32 * 1024;
/** Per-peer rate limit for `POST /api/v1/network/quota-forecast`. */
export const PEER_FORECAST_RATE_LIMIT = { calls: 30, windowMs: 60_000 } as const;
/** Maximum pool entries accepted in one peer forecast snapshot. */
export const PEER_FORECAST_MAX_POOLS = 64;
/** Base used-percent divergence tolerance (15% = 1500 bp) for structural congruence. */
export const PEER_FORECAST_USED_SKEW_BASE_BP = 1_500;
/** Additional divergence allowance per hour of timestamp skew between local and peer readings. */
export const PEER_FORECAST_USED_SKEW_RATE_BP_PER_HR = 3_000;
/** Hard upper cap on divergence tolerance (40% = 4000 bp) regardless of timestamp skew. */
export const PEER_FORECAST_USED_SKEW_MAX_BP = 4_000;

const SHARED_QUOTA_MAX_PEERS = 200;
const SHARED_QUOTA_MAX_PROVIDERS_PER_PEER = 32;

const isConfidence = oneOf('qualified', 'insufficient');
export type BurnConfidence = Checked<typeof isConfidence>;
const isPeerCoverage = oneOf('local_only', 'complete', 'partial');
export type PeerCoverage = Checked<typeof isPeerCoverage>;
export type PeerPoolRejectionReason =
  | 'not_shared'
  | 'stale'
  | 'plan_mismatch'
  | 'reset_mismatch'
  | 'pool_mismatch'
  | 'offline'
  | 'unsupported';

/** Pure per-(provider, pool) fixed vs. steerable burn decomposition in basis points per hour. */
export interface ProviderBurnDecomposition {
  provider: string;
  pool: string;
  asOfMs: number;
  windowKey: string;
  resetsAtMs: number | null;
  usedBp: number;
  ceilingBp: number;
  fixedRateBpPerHr: number | null;
  helperRateBpPerHr: number | null;
  residualRateBpPerHr: number | null;
  totalRateBpPerHr: number | null;
  activeFixedCount: number;
  activeHelperCount: number;
  confidence: BurnConfidence;
  sampleSpanMs: number;
  sampleCount: number;
  fixedIntervalCount: number;
  helperIntervalCount: number;
  residualIntervalCount: number;
}

const count = whole(0, 10_000);
const peers = whole(0, SHARED_QUOTA_MAX_PEERS);
const timestamp = nullable(whole(0));
const rate = nullable((v: unknown): v is number => finite(v) && v >= 0 && v <= BURN_RATE_MAX_BP_PER_HR);
/** Upper bound for persisted reset projections, including sustained high-rate scenarios. */
export const MAX_BURN_PROJECTION_BP = 10_000_000;
const bpOrMore = nullable(whole(0, MAX_BURN_PROJECTION_BP));

const FIVE_HOUR_FIELDS = {
  usedBp: bp,
  resetsAtMs: timestamp,
  limitReached: optional(isBoolean),
};
const isPeerFiveHour = closedRecord(FIVE_HOUR_FIELDS);
export type PeerFiveHourSnapshot = Checked<typeof isPeerFiveHour>;

const POOL_FIELDS = {
  provider: isQuotaKey,
  pool: isQuotaKey,
  /** Closed calibration plan class (`QuotaCalibrationPlan`) or null. Never an email, org ID, or token. */
  calibrationPlan: nullable<string>(oneOf('unknown', ...QUOTA_CALIBRATION_PLANS)),
  windowKey: isQuotaKey,
  asOfMs: whole(0),
  usedBp: bp,
  resetsAtMs: timestamp,
  limitReached: optional(isBoolean),
  activeFixedCount: count,
  activeHelperCount: count,
  fixedRateBpPerHr: rate,
  helperRateBpPerHr: rate,
  residualRateBpPerHr: optional(rate),
  totalRateBpPerHr: optional(rate),
  confidence: optional(isConfidence),
  fiveHour: optional(isPeerFiveHour),
};
const isPeerPool = closedRecord(POOL_FIELDS);
/** Allowlisted, account-identifier-free wire entry for one peer provider/pool. */
export type PeerPoolForecast = Checked<typeof isPeerPool>;

const isForecastSnapshot = closedRecord({
  version: oneOf(1),
  /** Lowercase Annex machine fingerprint. */
  machine: (v: unknown): v is string => typeof v === 'string' && v === v.toLowerCase() && isMachineFingerprint(v),
  generatedAtMs: whole(0),
  pools: listOf(isPeerPool, PEER_FORECAST_MAX_POOLS),
});
/** Wire payload returned by `POST /api/v1/network/quota-forecast`. */
export type AnnexQuotaForecastSnapshot = Checked<typeof isForecastSnapshot>;

/** Opt-in per-peer/per-provider shared subscription map: lowercase machine fingerprint -> provider IDs. */
export type SharedQuotaPoolsSetting = Record<string, string[]>;

const BURN_RECEIPT_FIELDS = {
  confidence: isConfidence,
  usedForRanking: isBoolean,
  pool: isQuotaKey,
  effectiveUsedBp: bp,
  effectiveFiveHourUsedBp: optional(bp),
  usableWeeklyBp: bp,
  localFixedRateBpPerHr: rate,
  localHelperRateBpPerHr: rate,
  localResidualRateBpPerHr: rate,
  localTotalRateBpPerHr: rate,
  combinedFixedRateBpPerHr: rate,
  combinedTotalRateBpPerHr: rate,
  combinedActiveHelperLoad: count,
  projectedFixedToResetBp: bpOrMore,
  steerableHeadroomBp: bpOrMore,
  projectedUsedAtResetBp: bpOrMore,
  projectedSurplusBp: bpOrMore,
  projectedOvershootBp: bpOrMore,
  demotedNoSteerableHeadroom: optional(isBoolean),
  coastScoreBp: optional(Number.isInteger as Check<number>),
  peerCoverage: isPeerCoverage,
  matchedPeerCount: peers,
  mismatchedPeerCount: optional(peers),
};
const isBurnReceipt = closedRecord(BURN_RECEIPT_FIELDS);
/** Replayable burn-rate pacing receipt recorded on `AutoEvaluation`, `HelperRouting`, and `HelperDecisionRecord`. */
export type AutoBurnPacingReceipt = Checked<typeof isBurnReceipt>;

/** Reconstruct an allowlisted peer quota forecast snapshot; never spread peer-provided fields. */
export function parseAnnexQuotaForecastSnapshot(raw: unknown): AnnexQuotaForecastSnapshot {
  if (!isForecastSnapshot(raw)) throw new Error('Invalid quota forecast response.');
  return {
    version: 1,
    machine: raw.machine,
    generatedAtMs: raw.generatedAtMs,
    pools: raw.pools.map((pool) => ({
      ...copyFields(POOL_FIELDS, pool),
      ...(pool.fiveHour && { fiveHour: copyFields(FIVE_HOUR_FIELDS, pool.fiveHour) }),
    })),
  };
}

/** Strictly normalize opt-in per-peer/per-provider shared quota pool settings. Default is empty (off). */
export function normalizeSharedQuotaPools(raw: unknown): SharedQuotaPoolsSetting {
  if (!isRecord(raw)) return {};
  const out: SharedQuotaPoolsSetting = {};
  const entries = Object.keys(raw).sort();
  let peerCount = 0;
  for (const key of entries) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
    const normalizedMachine = key.trim().toLowerCase();
    if (!isMachineFingerprint(normalizedMachine)) continue;
    const value = raw[key];
    if (!Array.isArray(value)) continue;
    const providers = [...new Set(value.filter((p): p is string => isQuotaKey(p)))].sort().slice(0, SHARED_QUOTA_MAX_PROVIDERS_PER_PEER);
    if (!providers.length) continue;
    if (!Object.prototype.hasOwnProperty.call(out, normalizedMachine)) {
      if (peerCount >= SHARED_QUOTA_MAX_PEERS) break;
      peerCount++;
      out[normalizedMachine] = providers;
    } else {
      out[normalizedMachine] = [...new Set([...out[normalizedMachine], ...providers])].sort().slice(0, SHARED_QUOTA_MAX_PROVIDERS_PER_PEER);
    }
  }
  return out;
}

/** Strict allowlisted reader for persisted `AutoBurnPacingReceipt` entries in the decision ledger. */
export function readAutoBurnPacingReceipt(raw: unknown): AutoBurnPacingReceipt | undefined {
  return isBurnReceipt(raw) ? copyFields(BURN_RECEIPT_FIELDS, raw) : undefined;
}
