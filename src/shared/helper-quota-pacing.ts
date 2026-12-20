/**
 * Shared types and constants for Auto quota pacing (#4770, docs/auto-quota-pacing.md).
 * Pure DTOs, constants and bounded normalization; no Node/Electron imports.
 */

import { isMachineFingerprint } from './agent-address';
import { QUOTA_CALIBRATION_PLANS } from './helper-burn-pressure';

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

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const bp = (v: unknown): v is number => finite(v) && Number.isInteger(v) && v >= 0 && v <= 10_000;
function publicKey(v: unknown): v is string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 200
    || ['__proto__', 'constructor', 'prototype'].includes(v)) return false;
  for (let i = 0; i < v.length; i++) {
    const code = v.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || v[i] === '@' || v[i] === '/' || v[i] === '\\') return false;
  }
  return true;
}

/** The same bounded allowlist protects disk loads and tracker imports. */
export function normalizePacingCohorts(raw: unknown, now: number): PersistedPacingCohort[] {
  if (!Array.isArray(raw)) return [];
  const cohorts = new Map<string, PersistedPacingCohort>();
  for (const row of raw) {
    if (!isObj(row) || !publicKey(row.provider) || !publicKey(row.modelGroup)
      || typeof row.plan !== 'string' || (row.plan !== 'unknown' && !QUOTA_CALIBRATION_PLANS.some((p) => p === row.plan))
      || !finite(row.touchedAtMs) || row.touchedAtMs < now - PACING_COHORT_RETENTION_MS || row.touchedAtMs > now || !Array.isArray(row.pairs)) continue;
    const pairs = row.pairs.filter((p): p is PersistedPacingCohort['pairs'][number] => isObj(p)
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

export type BurnConfidence = 'qualified' | 'insufficient';
export type PeerCoverage = 'local_only' | 'complete' | 'partial';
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

export interface PeerFiveHourSnapshot {
  usedBp: number;
  resetsAtMs: number | null;
  limitReached?: boolean;
}

/** Allowlisted, account-identifier-free wire entry for one peer provider/pool. */
export interface PeerPoolForecast {
  provider: string;
  pool: string;
  /** Closed calibration plan class (`QuotaCalibrationPlan`) or null. Never an email, org ID, or token. */
  calibrationPlan: string | null;
  windowKey: string;
  asOfMs: number;
  usedBp: number;
  resetsAtMs: number | null;
  limitReached?: boolean;
  activeFixedCount: number;
  activeHelperCount: number;
  fixedRateBpPerHr: number | null;
  helperRateBpPerHr: number | null;
  residualRateBpPerHr?: number | null;
  totalRateBpPerHr?: number | null;
  confidence?: BurnConfidence;
  fiveHour?: PeerFiveHourSnapshot;
}

/** Wire payload returned by `POST /api/v1/network/quota-forecast`. */
export interface AnnexQuotaForecastSnapshot {
  version: 1;
  /** Lowercase Annex machine fingerprint. */
  machine: string;
  generatedAtMs: number;
  pools: PeerPoolForecast[];
}

/** Opt-in per-peer/per-provider shared subscription map: lowercase machine fingerprint -> provider IDs. */
export type SharedQuotaPoolsSetting = Record<string, string[]>;

/** Replayable burn-rate pacing receipt recorded on `AutoEvaluation`, `HelperRouting`, and `HelperDecisionRecord`. */
export interface AutoBurnPacingReceipt {
  confidence: BurnConfidence;
  usedForRanking: boolean;
  pool: string;
  effectiveUsedBp: number;
  effectiveFiveHourUsedBp?: number;
  usableWeeklyBp: number;
  localFixedRateBpPerHr: number | null;
  localHelperRateBpPerHr: number | null;
  localResidualRateBpPerHr: number | null;
  localTotalRateBpPerHr: number | null;
  combinedFixedRateBpPerHr: number | null;
  combinedTotalRateBpPerHr: number | null;
  combinedActiveHelperLoad: number;
  projectedFixedToResetBp: number | null;
  steerableHeadroomBp: number | null;
  projectedUsedAtResetBp: number | null;
  projectedSurplusBp: number | null;
  projectedOvershootBp: number | null;
  demotedNoSteerableHeadroom?: boolean;
  coastScoreBp?: number;
  peerCoverage: PeerCoverage;
  matchedPeerCount: number;
  mismatchedPeerCount?: number;
}

const hasOnlyKeys = (v: Record<string, unknown>, allowed: readonly string[]): boolean =>
  Object.keys(v).every((k) => allowed.includes(k));
const isInt = (v: unknown): v is number => finite(v) && Number.isInteger(v);
const nonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const nullableTimestamp = (v: unknown): v is number | null => v === null || nonNegInt(v);
const nullableRate = (v: unknown): v is number | null =>
  v === null || (finite(v) && v >= 0 && v <= BURN_RATE_MAX_BP_PER_HR);
const nullableBpOrMore = (v: unknown): v is number | null =>
  v === null || (finite(v) && Number.isInteger(v) && v >= 0 && v <= 10_000_000);
const isConfidence = (v: unknown): v is BurnConfidence => v === 'qualified' || v === 'insufficient';
const isPeerCoverage = (v: unknown): v is PeerCoverage => v === 'local_only' || v === 'complete' || v === 'partial';
const isCalibrationPlanOrNull = (v: unknown): v is string | null =>
  v === null || (typeof v === 'string' && (v === 'unknown' || QUOTA_CALIBRATION_PLANS.some((p) => p === v)));

const SNAPSHOT_KEYS = ['version', 'machine', 'generatedAtMs', 'pools'] as const;
const POOL_KEYS = [
  'provider', 'pool', 'calibrationPlan', 'windowKey', 'asOfMs', 'usedBp', 'resetsAtMs', 'limitReached',
  'activeFixedCount', 'activeHelperCount', 'fixedRateBpPerHr', 'helperRateBpPerHr',
  'residualRateBpPerHr', 'totalRateBpPerHr', 'confidence', 'fiveHour',
] as const;
const FIVE_HOUR_KEYS = ['usedBp', 'resetsAtMs', 'limitReached'] as const;

function parsePeerFiveHour(raw: unknown): PeerFiveHourSnapshot {
  if (!isObj(raw) || !hasOnlyKeys(raw, FIVE_HOUR_KEYS) || !bp(raw.usedBp) || !nullableTimestamp(raw.resetsAtMs)
    || (raw.limitReached !== undefined && typeof raw.limitReached !== 'boolean')) {
    throw new Error('Invalid quota forecast response.');
  }
  return {
    usedBp: raw.usedBp,
    resetsAtMs: raw.resetsAtMs,
    ...(typeof raw.limitReached === 'boolean' && { limitReached: raw.limitReached }),
  };
}

function parsePeerPoolForecast(raw: unknown): PeerPoolForecast {
  if (!isObj(raw) || !hasOnlyKeys(raw, POOL_KEYS)
    || !publicKey(raw.provider) || !publicKey(raw.pool) || !publicKey(raw.windowKey)
    || !isCalibrationPlanOrNull(raw.calibrationPlan)
    || !nonNegInt(raw.asOfMs) || !bp(raw.usedBp) || !nullableTimestamp(raw.resetsAtMs)
    || (raw.limitReached !== undefined && typeof raw.limitReached !== 'boolean')
    || !nonNegInt(raw.activeFixedCount) || raw.activeFixedCount > 10_000
    || !nonNegInt(raw.activeHelperCount) || raw.activeHelperCount > 10_000
    || !nullableRate(raw.fixedRateBpPerHr) || !nullableRate(raw.helperRateBpPerHr)
    || (raw.residualRateBpPerHr !== undefined && !nullableRate(raw.residualRateBpPerHr))
    || (raw.totalRateBpPerHr !== undefined && !nullableRate(raw.totalRateBpPerHr))
    || (raw.confidence !== undefined && !isConfidence(raw.confidence))) {
    throw new Error('Invalid quota forecast response.');
  }
  const fiveHour = raw.fiveHour !== undefined ? parsePeerFiveHour(raw.fiveHour) : undefined;
  return {
    provider: raw.provider,
    pool: raw.pool,
    calibrationPlan: raw.calibrationPlan,
    windowKey: raw.windowKey,
    asOfMs: raw.asOfMs,
    usedBp: raw.usedBp,
    resetsAtMs: raw.resetsAtMs,
    ...(typeof raw.limitReached === 'boolean' && { limitReached: raw.limitReached }),
    activeFixedCount: raw.activeFixedCount,
    activeHelperCount: raw.activeHelperCount,
    fixedRateBpPerHr: raw.fixedRateBpPerHr,
    helperRateBpPerHr: raw.helperRateBpPerHr,
    ...(nullableRate(raw.residualRateBpPerHr) && { residualRateBpPerHr: raw.residualRateBpPerHr }),
    ...(nullableRate(raw.totalRateBpPerHr) && { totalRateBpPerHr: raw.totalRateBpPerHr }),
    ...(isConfidence(raw.confidence) && { confidence: raw.confidence }),
    ...(fiveHour && { fiveHour }),
  };
}

/** Reconstruct an allowlisted peer quota forecast snapshot; never spread peer-provided fields. */
export function parseAnnexQuotaForecastSnapshot(raw: unknown): AnnexQuotaForecastSnapshot {
  if (!isObj(raw) || !hasOnlyKeys(raw, SNAPSHOT_KEYS)
    || raw.version !== 1
    || typeof raw.machine !== 'string' || raw.machine !== raw.machine.toLowerCase() || !isMachineFingerprint(raw.machine)
    || !nonNegInt(raw.generatedAtMs)
    || !Array.isArray(raw.pools) || raw.pools.length > PEER_FORECAST_MAX_POOLS) {
    throw new Error('Invalid quota forecast response.');
  }
  return {
    version: 1,
    machine: raw.machine,
    generatedAtMs: raw.generatedAtMs,
    pools: raw.pools.map(parsePeerPoolForecast),
  };
}

/** Strictly normalize opt-in per-peer/per-provider shared quota pool settings. Default is empty (off). */
export function normalizeSharedQuotaPools(raw: unknown): SharedQuotaPoolsSetting {
  if (!isObj(raw)) return {};
  const out: SharedQuotaPoolsSetting = {};
  const entries = Object.keys(raw).sort();
  let peerCount = 0;
  for (const key of entries) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
    const normalizedMachine = key.trim().toLowerCase();
    if (!isMachineFingerprint(normalizedMachine)) continue;
    const value = raw[key];
    if (!Array.isArray(value)) continue;
    const providers = [...new Set(value.filter((p): p is string => publicKey(p)))].sort().slice(0, SHARED_QUOTA_MAX_PROVIDERS_PER_PEER);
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

const BURN_RECEIPT_KEYS = [
  'confidence', 'usedForRanking', 'pool', 'effectiveUsedBp', 'effectiveFiveHourUsedBp', 'usableWeeklyBp',
  'localFixedRateBpPerHr', 'localHelperRateBpPerHr', 'localResidualRateBpPerHr', 'localTotalRateBpPerHr',
  'combinedFixedRateBpPerHr', 'combinedTotalRateBpPerHr', 'combinedActiveHelperLoad',
  'projectedFixedToResetBp', 'steerableHeadroomBp', 'projectedUsedAtResetBp', 'projectedSurplusBp', 'projectedOvershootBp',
  'demotedNoSteerableHeadroom', 'coastScoreBp', 'peerCoverage', 'matchedPeerCount', 'mismatchedPeerCount',
] as const;

/** Strict allowlisted reader for persisted `AutoBurnPacingReceipt` entries in the decision ledger. */
export function readAutoBurnPacingReceipt(raw: unknown): AutoBurnPacingReceipt | undefined {
  if (!isObj(raw) || !hasOnlyKeys(raw, BURN_RECEIPT_KEYS)) return undefined;
  if (!isConfidence(raw.confidence) || typeof raw.usedForRanking !== 'boolean' || !publicKey(raw.pool)
    || !bp(raw.effectiveUsedBp) || (raw.effectiveFiveHourUsedBp !== undefined && !bp(raw.effectiveFiveHourUsedBp))
    || !bp(raw.usableWeeklyBp)
    || !nullableRate(raw.localFixedRateBpPerHr) || !nullableRate(raw.localHelperRateBpPerHr)
    || !nullableRate(raw.localResidualRateBpPerHr) || !nullableRate(raw.localTotalRateBpPerHr)
    || !nullableRate(raw.combinedFixedRateBpPerHr) || !nullableRate(raw.combinedTotalRateBpPerHr)
    || !nonNegInt(raw.combinedActiveHelperLoad) || raw.combinedActiveHelperLoad > 10_000
    || !nullableBpOrMore(raw.projectedFixedToResetBp) || !nullableBpOrMore(raw.steerableHeadroomBp)
    || !nullableBpOrMore(raw.projectedUsedAtResetBp) || !nullableBpOrMore(raw.projectedSurplusBp)
    || !nullableBpOrMore(raw.projectedOvershootBp)
    || (raw.demotedNoSteerableHeadroom !== undefined && typeof raw.demotedNoSteerableHeadroom !== 'boolean')
    || (raw.coastScoreBp !== undefined && (!finite(raw.coastScoreBp) || !Number.isInteger(raw.coastScoreBp)))
    || !isPeerCoverage(raw.peerCoverage)
    || !nonNegInt(raw.matchedPeerCount) || raw.matchedPeerCount > SHARED_QUOTA_MAX_PEERS
    || (raw.mismatchedPeerCount !== undefined && (!nonNegInt(raw.mismatchedPeerCount) || raw.mismatchedPeerCount > SHARED_QUOTA_MAX_PEERS))) {
    return undefined;
  }
  return {
    confidence: raw.confidence,
    usedForRanking: raw.usedForRanking,
    pool: raw.pool,
    effectiveUsedBp: raw.effectiveUsedBp,
    ...(bp(raw.effectiveFiveHourUsedBp) && { effectiveFiveHourUsedBp: raw.effectiveFiveHourUsedBp }),
    usableWeeklyBp: raw.usableWeeklyBp,
    localFixedRateBpPerHr: raw.localFixedRateBpPerHr,
    localHelperRateBpPerHr: raw.localHelperRateBpPerHr,
    localResidualRateBpPerHr: raw.localResidualRateBpPerHr,
    localTotalRateBpPerHr: raw.localTotalRateBpPerHr,
    combinedFixedRateBpPerHr: raw.combinedFixedRateBpPerHr,
    combinedTotalRateBpPerHr: raw.combinedTotalRateBpPerHr,
    combinedActiveHelperLoad: raw.combinedActiveHelperLoad,
    projectedFixedToResetBp: raw.projectedFixedToResetBp,
    steerableHeadroomBp: raw.steerableHeadroomBp,
    projectedUsedAtResetBp: raw.projectedUsedAtResetBp,
    projectedSurplusBp: raw.projectedSurplusBp,
    projectedOvershootBp: raw.projectedOvershootBp,
    ...(typeof raw.demotedNoSteerableHeadroom === 'boolean' && { demotedNoSteerableHeadroom: raw.demotedNoSteerableHeadroom }),
    ...(isInt(raw.coastScoreBp) && { coastScoreBp: raw.coastScoreBp }),
    peerCoverage: raw.peerCoverage,
    matchedPeerCount: raw.matchedPeerCount,
    ...(nonNegInt(raw.mismatchedPeerCount) && { mismatchedPeerCount: raw.mismatchedPeerCount }),
  };
}
