/**
 * Pure, replayable fixed-overhead vs. steerable-helper burn decomposition and
 * fail-closed Annex shared-pool aggregation (#5935 Phase 2).
 *
 * All burn rates are computed strictly from provider-reported basis points per
 * hour over same-epoch quota history intervals — zero token-to-quota conversion
 * and zero fabricated zero burn rates on cold start.
 */

import {
  BURN_RATE_BASELINE_HALF_LIFE_MS,
  BURN_RATE_HALF_LIFE_MS,
  BURN_RATE_MAX_BP_PER_HR,
  BURN_RATE_MAX_GAP_MS,
  BURN_RATE_MIN_INTERVALS,
  BURN_RATE_MIN_SPAN_MS,
  PEER_FORECAST_MAX_AGE_MS,
  PEER_FORECAST_USED_SKEW_BASE_BP,
  PEER_FORECAST_USED_SKEW_MAX_BP,
  PEER_FORECAST_USED_SKEW_RATE_BP_PER_HR,
  type AnnexQuotaForecastSnapshot,
  type BurnConfidence,
  type PeerCoverage,
  type PeerFiveHourSnapshot,
  type PeerPoolForecast,
  type PeerPoolRejectionReason,
  type ProviderBurnDecomposition,
} from '../../shared/helper-quota-pacing';
import {
  PROJECTION_JITTER_PERCENT,
  PROJECTION_START_MS,
  SAME_RESET_TOLERANCE_MS,
  sameReset,
  type QuotaHistorySampleV2,
} from '../../shared/quota-pace';
import type { AutoBurnInput } from './helper-auto-policy';

const HOUR_MS = 3_600_000;
const FAST_DECAY_WEIGHT = 0.7;
const BASELINE_DECAY_WEIGHT = 0.3;

export interface BurnDecompositionInput {
  provider: string;
  pool: string;
  windowKey: string;
  now: number;
  usedBp: number;
  ceilingBp: number;
  resetsAtMs: number | null;
  samples: readonly QuotaHistorySampleV2[];
  activeFixedCount: number;
  activeHelperCount: number;
  /** Optional provider-specific reset-jitter tolerance (defaults to SAME_RESET_TOLERANCE_MS). */
  resetToleranceMs?: number;
}

interface ClassifiedInterval {
  endAt: number;
  dtHr: number;
  deltaBp: number;
  rateBpPerHr: number;
  recencyWeight: number;
  kind: 'fixed_only' | 'helper_active' | 'idle_clubhouse' | 'untagged';
  fixedActive: number;
  helperActive: number;
}

function clampBp(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(10_000, Math.round(value)));
}

function clampRate(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.min(BURN_RATE_MAX_BP_PER_HR, Math.round(value));
}

function resetTolerance(ms: number | undefined): number {
  return typeof ms === 'number' && Number.isFinite(ms) ? Math.max(0, ms) : SAME_RESET_TOLERANCE_MS;
}

function activeCount(count: number): number {
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

function recencyDecay(ageMs: number): number {
  const clampedAge = Math.max(0, ageMs);
  const w24 = Math.pow(2, -clampedAge / BURN_RATE_HALF_LIFE_MS);
  const w72 = Math.pow(2, -clampedAge / BURN_RATE_BASELINE_HALF_LIFE_MS);
  return FAST_DECAY_WEIGHT * w24 + BASELINE_DECAY_WEIGHT * w72;
}

/** Whether `used` is further below `peak` than readers of one window disagree. Compared in whole basis points. */
function fellPastJitter(peak: number, used: number): boolean {
  return Math.round((peak - used) * 100) > PROJECTION_JITTER_PERCENT * 100;
}

/**
 * Burn (bp) each reading of a same-reset chain adds above the highest one before
 * it, so readers that alternate by a point or two don't add a point per cycle.
 * A fall past jitter (a reset, or another login) starts a new run with its own
 * high-water mark. `null` marks a run's first reading, which measures nothing.
 */
function burnAboveHighWater(chain: readonly QuotaHistorySampleV2[]): Array<number | null> {
  const burn = chain.map((): number | null => null);
  let start = 0;
  while (start < chain.length) {
    const first = chain[start];
    let peak = first.usedPercent;
    let dipped = false;
    let end = start + 1;
    for (; end < chain.length && !fellPastJitter(peak, chain[end].usedPercent); end++) {
      if (chain[end].usedPercent < chain[end - 1].usedPercent) dipped = true;
      peak = Math.max(peak, chain[end].usedPercent);
    }
    // Where a run's readers disagree, start from the higher one, as `measureQuotaBurn` does, so that their
    // difference isn't read as burn. Anything beyond jitter above the first reading is a real rise.
    let mark = first.usedPercent;
    if (dipped) {
      for (let i = start + 1; i < end && chain[i].at - first.at <= PROJECTION_START_MS; i++) {
        if (!fellPastJitter(chain[i].usedPercent, first.usedPercent)) mark = Math.max(mark, chain[i].usedPercent);
      }
    }
    for (let i = start + 1; i < end; i++) {
      burn[i] = Math.max(0, chain[i].usedPercent - mark) * 100;
      mark = Math.max(mark, chain[i].usedPercent);
    }
    start = end;
  }
  return burn;
}

export interface LocalBurnDecomposition extends ProviderBurnDecomposition {
  /** Fraction (0, 1] of recency-weighted tagged interval time with active fixed work. */
  fixedDutyCycle?: number;
}

/**
 * Decompose provider/pool burn rate into fixed overhead (`fixedRateBpPerHr`),
 * steerable helper excess (`helperRateBpPerHr`), external/idle residual
 * (`residualRateBpPerHr`), and aggregate observed burn (`totalRateBpPerHr`).
 *
 * Drops cross-reset boundaries, prior-epoch chains, falls past reader jitter, and gaps > 2h.
 * Smaller falls are zero burn, and only a rise above the run's highest reading counts.
 * Cold-start or stale histories return `confidence: 'insufficient'` with `null`
 * rates so callers never mistake missing evidence for zero burn.
 */
export function computeBurnDecomposition(input: BurnDecompositionInput): LocalBurnDecomposition {
  const tolerance = resetTolerance(input.resetToleranceMs);
  const usedBp = clampBp(input.usedBp);
  const ceilingBp = clampBp(input.ceilingBp);
  const activeFixedCount = activeCount(input.activeFixedCount);
  const activeHelperCount = activeCount(input.activeHelperCount);

  // Sort ascending and deduplicate timestamps (keeping the latest row at equal `at`).
  const byTime = new Map<number, QuotaHistorySampleV2>();
  for (const s of input.samples) {
    if (!Number.isFinite(s.at) || s.at < 0 || s.at > input.now) continue;
    if (!Number.isFinite(s.usedPercent) || s.usedPercent < 0 || s.usedPercent > 100) continue;
    if (s.resetsAt !== null && (!Number.isFinite(s.resetsAt) || s.resetsAt < 0)) continue;
    byTime.set(s.at, s);
  }
  const ordered = [...byTime.values()].sort((a, b) => a.at - b.at);

  // Segment ordered samples into same-reset chains. When the current epoch's
  // `resetsAtMs` is known, only chains matching that epoch contribute intervals
  // so prior-week burn never leaks across a weekly reset.
  const chains: QuotaHistorySampleV2[][] = [];
  for (const s of ordered) {
    const current = chains[chains.length - 1];
    if (current && sameReset(current[current.length - 1].resetsAt, s.resetsAt, tolerance)) {
      current.push(s);
    } else {
      chains.push([s]);
    }
  }
  const activeChains = input.resetsAtMs !== null
    ? chains.filter((chain) => chain.some((s) => sameReset(s.resetsAt, input.resetsAtMs, tolerance)))
    : chains;

  const intervals: ClassifiedInterval[] = [];
  let coveredDurationMs = 0;
  let earliestValidStart: number | null = null;
  let newestValidEnd: number | null = null;

  for (const chain of activeChains) {
    const burn = burnAboveHighWater(chain);
    for (let i = 1; i < chain.length; i++) {
      const prev = chain[i - 1];
      const curr = chain[i];
      const dtMs = curr.at - prev.at;
      if (dtMs <= 0 || dtMs > BURN_RATE_MAX_GAP_MS) continue;
      const deltaBp = burn[i];
      if (deltaBp === null) continue;

      const dtHr = dtMs / HOUR_MS;
      const rateBpPerHr = deltaBp / dtHr;
      const recencyWeight = recencyDecay(input.now - curr.at);

      let kind: ClassifiedInterval['kind'] = 'untagged';
      let fixedActive = 0;
      let helperActive = 0;
      if (curr.activity) {
        fixedActive = prev.activity
          ? Math.max(prev.activity.fixedActive, curr.activity.fixedActive)
          : curr.activity.fixedActive;
        helperActive = prev.activity
          ? Math.max(prev.activity.helperActive, curr.activity.helperActive)
          : curr.activity.helperActive;
        if (helperActive > 0) kind = 'helper_active';
        else if (fixedActive > 0) kind = 'fixed_only';
        else kind = 'idle_clubhouse';
      }

      intervals.push({
        endAt: curr.at,
        dtHr,
        deltaBp,
        rateBpPerHr,
        recencyWeight,
        kind,
        fixedActive,
        helperActive,
      });
      coveredDurationMs += dtMs;
      if (earliestValidStart === null) earliestValidStart = prev.at;
      newestValidEnd = curr.at;
    }
  }

  const sampleSpanMs = earliestValidStart !== null && newestValidEnd !== null
    ? Math.max(0, newestValidEnd - earliestValidStart)
    : 0;
  const fixedIntervals = intervals.filter((iv) => iv.kind === 'fixed_only');
  const helperIntervals = intervals.filter((iv) => iv.kind === 'helper_active');
  const idleIntervals = intervals.filter((iv) => iv.kind === 'idle_clubhouse');
  const residualPositiveIntervals = idleIntervals.filter((iv) => iv.deltaBp > 0);
  // Fixed consumers present now or in any interval without fixed-only baseline evidence
  // mean fixed vs. steerable burn cannot be separated; never substitute 0 for unknown fixed burn.
  const hasFixedPresence = activeFixedCount > 0 || intervals.some((iv) => iv.fixedActive > 0);
  const unknownFixedBaseline = hasFixedPresence && fixedIntervals.length === 0;

  const qualified = !unknownFixedBaseline
    && intervals.length >= BURN_RATE_MIN_INTERVALS
    && coveredDurationMs >= BURN_RATE_MIN_SPAN_MS
    && sampleSpanMs >= BURN_RATE_MIN_SPAN_MS
    && newestValidEnd !== null
    && input.now - newestValidEnd <= BURN_RATE_MAX_GAP_MS;

  const unrated: ProviderBurnDecomposition = {
    provider: input.provider,
    pool: input.pool,
    asOfMs: input.now,
    windowKey: input.windowKey,
    resetsAtMs: input.resetsAtMs,
    usedBp,
    ceilingBp,
    fixedRateBpPerHr: null,
    helperRateBpPerHr: null,
    residualRateBpPerHr: null,
    totalRateBpPerHr: null,
    activeFixedCount,
    activeHelperCount,
    confidence: 'insufficient',
    sampleSpanMs,
    sampleCount: ordered.length,
    fixedIntervalCount: fixedIntervals.length,
    helperIntervalCount: helperIntervals.length,
    residualIntervalCount: residualPositiveIntervals.length,
  };
  if (!qualified) return unrated;

  // Weighted mean rate: sum(recencyWeight * deltaBp) / sum(recencyWeight * dtHr)
  const weightedRate = (rows: readonly ClassifiedInterval[]): number | null => {
    let num = 0;
    let den = 0;
    for (const iv of rows) {
      num += iv.recencyWeight * iv.deltaBp;
      den += iv.recencyWeight * iv.dtHr;
    }
    return den > 0 ? clampRate(num / den) : null;
  };

  const totalRateBpPerHr = weightedRate(intervals);
  const fixedRateBpPerHr = fixedIntervals.length > 0 ? weightedRate(fixedIntervals) : null;

  // Helper-active intervals attribute only excess burn above the fixed baseline when fixed work is also present.
  let helperRateBpPerHr: number | null = null;
  if (helperIntervals.length > 0) {
    let num = 0;
    let den = 0;
    for (const iv of helperIntervals) {
      const baseline = iv.fixedActive > 0 && fixedRateBpPerHr !== null ? fixedRateBpPerHr : 0;
      const excessRate = Math.max(0, iv.rateBpPerHr - baseline);
      const w = iv.recencyWeight * iv.dtHr;
      num += w * excessRate;
      den += w;
    }
    helperRateBpPerHr = den > 0 ? clampRate(num / den) : null;
  }

  // External / idle-Clubhouse burn is reported only when positive delta occurred during idle intervals.
  const residualRateBpPerHr = residualPositiveIntervals.length > 0 ? weightedRate(idleIntervals) : null;

  // Measured fixed-activity duty cycle across recency-weighted tagged intervals.
  let taggedTimeWeight = 0;
  let fixedTimeWeight = 0;
  for (const iv of intervals) {
    if (iv.kind === 'untagged') continue;
    const w = iv.recencyWeight * iv.dtHr;
    taggedTimeWeight += w;
    if (iv.fixedActive > 0) fixedTimeWeight += w;
  }
  const fixedDutyCycle = taggedTimeWeight > 0 && fixedTimeWeight > 0
    ? Math.min(1, fixedTimeWeight / taggedTimeWeight)
    : undefined;

  return {
    ...unrated,
    fixedRateBpPerHr,
    helperRateBpPerHr,
    residualRateBpPerHr,
    totalRateBpPerHr,
    confidence: 'qualified',
    ...(fixedDutyCycle !== undefined && { fixedDutyCycle }),
  };
}

// ── Fail-closed Annex peer congruence & aggregation ──────────────────────

export interface ConfiguredPeerForecast {
  machine: string;
  status: 'fresh' | 'stale' | 'offline' | 'unsupported';
  snapshot?: AnnexQuotaForecastSnapshot;
}

export type PeerCongruenceCheck =
  | { ok: true; pool: PeerPoolForecast }
  | { ok: false; reason: PeerPoolRejectionReason };

/** Plausibility bound on `|local.usedBp - peer.usedBp|` accounting for reading timestamp skew. */
export function maxPlausibleUsedDiffBp(localAsOfMs: number, peerAsOfMs: number): number {
  const skewMs = Math.abs(localAsOfMs - peerAsOfMs);
  return Math.min(
    PEER_FORECAST_USED_SKEW_MAX_BP,
    PEER_FORECAST_USED_SKEW_BASE_BP + Math.round((skewMs / HOUR_MS) * PEER_FORECAST_USED_SKEW_RATE_BP_PER_HR),
  );
}

/**
 * Fail-closed structural congruence check before merging a configured peer's
 * `PeerPoolForecast` into the local pool:
 * 1. Freshness (`<= PEER_FORECAST_MAX_AGE_MS`, not future-dated beyond tolerance)
 * 2. `calibrationPlan` match when both are known
 * 3. `resetsAtMs` match within `SAME_RESET_TOLERANCE_MS`
 * 4. Plausible `usedBp` given timestamp skew (flags `pool_mismatch` on excessive divergence)
 */
export function evaluatePeerPoolCongruence(args: {
  local: Pick<ProviderBurnDecomposition, 'provider' | 'pool' | 'windowKey' | 'asOfMs' | 'usedBp' | 'resetsAtMs'>;
  localCalibrationPlan: string | null;
  peer: ConfiguredPeerForecast;
  now: number;
  resetToleranceMs?: number;
}): PeerCongruenceCheck {
  const { local, localCalibrationPlan, peer, now } = args;
  const tolerance = resetTolerance(args.resetToleranceMs);

  if (peer.status === 'offline') return { ok: false, reason: 'offline' };
  if (peer.status === 'unsupported') return { ok: false, reason: 'unsupported' };
  if (peer.status === 'stale' || !peer.snapshot) return { ok: false, reason: 'stale' };

  const snap = peer.snapshot;
  if (now - snap.generatedAtMs > PEER_FORECAST_MAX_AGE_MS || snap.generatedAtMs > now + tolerance) {
    return { ok: false, reason: 'stale' };
  }

  const entry = snap.pools.find((p) =>
    p.provider === local.provider && p.pool === local.pool && p.windowKey === local.windowKey);
  if (!entry) return { ok: false, reason: 'pool_mismatch' };

  if (now - entry.asOfMs > PEER_FORECAST_MAX_AGE_MS || entry.asOfMs > now + tolerance) {
    return { ok: false, reason: 'stale' };
  }

  const localPlanKnown = typeof localCalibrationPlan === 'string' && localCalibrationPlan.length > 0 && localCalibrationPlan !== 'unknown';
  const peerPlanKnown = typeof entry.calibrationPlan === 'string' && entry.calibrationPlan.length > 0 && entry.calibrationPlan !== 'unknown';
  // Fail closed whenever either side knows its plan and the other side differs or is unknown;
  // only allow both-unknown for providers that never report calibration plan names.
  if (localPlanKnown !== peerPlanKnown || (localPlanKnown && peerPlanKnown && localCalibrationPlan !== entry.calibrationPlan)) {
    return { ok: false, reason: 'plan_mismatch' };
  }

  if (!sameReset(local.resetsAtMs, entry.resetsAtMs, tolerance)) {
    return { ok: false, reason: 'reset_mismatch' };
  }

  if (Math.abs(local.usedBp - entry.usedBp) > maxPlausibleUsedDiffBp(local.asOfMs, entry.asOfMs)) {
    return { ok: false, reason: 'pool_mismatch' };
  }

  return { ok: true, pool: entry };
}

export interface AggregatedBurnForecast extends AutoBurnInput {
  effectiveUsedBp: number;
  peerLimitReached: boolean;
  activeFixedCount: number;
  unknownFixedBaseline: boolean;
  mismatchedPeerCount: number;
  peerRejections: Array<{ machine: string; reason: PeerPoolRejectionReason }>;
}

/**
 * Aggregate local burn decomposition with opt-in Annex shared-pool peers.
 * Unreachable, stale, unnegotiated, or incongruent peers are excluded fail-closed
 * and mark `peerCoverage: 'partial'`.
 */
export function aggregateLocalAndPeerForecasts(args: {
  local: LocalBurnDecomposition;
  localCalibrationPlan: string | null;
  localFiveHour?: PeerFiveHourSnapshot;
  configuredPeers: readonly ConfiguredPeerForecast[];
  now: number;
  resetToleranceMs?: number;
}): AggregatedBurnForecast {
  const { local, localCalibrationPlan, localFiveHour, configuredPeers, now } = args;
  const tolerance = resetTolerance(args.resetToleranceMs);

  let effectiveUsedBp = local.usedBp;
  let effectiveFiveHourUsedBp = localFiveHour?.usedBp;
  let peerLimitReached = false;
  let fixedSum = local.fixedRateBpPerHr ?? 0;
  let hasFixedRate = local.fixedRateBpPerHr !== null;
  let combinedActiveFixedCount = local.activeFixedCount;
  let unknownFixedBaseline = local.activeFixedCount > 0 && local.fixedRateBpPerHr === null;
  let combinedActiveHelperLoad = local.activeHelperCount;
  let maxTotalRate = local.totalRateBpPerHr;
  let matchedPeerCount = 0;
  let mismatchedPeerCount = 0;
  let hasUncoveredPeer = false;
  const peerRejections: Array<{ machine: string; reason: PeerPoolRejectionReason }> = [];

  for (const peer of configuredPeers) {
    const check = evaluatePeerPoolCongruence({
      local,
      localCalibrationPlan,
      peer,
      now,
      resetToleranceMs: tolerance,
    });
    if ('reason' in check) {
      hasUncoveredPeer = true;
      peerRejections.push({ machine: peer.machine, reason: check.reason });
      if (check.reason === 'plan_mismatch' || check.reason === 'reset_mismatch' || check.reason === 'pool_mismatch') {
        mismatchedPeerCount++;
      }
      continue;
    }

    const matched = check.pool;
    matchedPeerCount++;
    effectiveUsedBp = Math.max(effectiveUsedBp, matched.usedBp);
    if (matched.limitReached === true) peerLimitReached = true;

    if (matched.fiveHour) {
      const fiveHourCongruent = localFiveHour
        ? sameReset(localFiveHour.resetsAtMs, matched.fiveHour.resetsAtMs, tolerance)
        : (matched.fiveHour.resetsAtMs === null || matched.fiveHour.resetsAtMs > now);
      if (fiveHourCongruent) {
        effectiveFiveHourUsedBp = effectiveFiveHourUsedBp !== undefined
          ? Math.max(effectiveFiveHourUsedBp, matched.fiveHour.usedBp)
          : matched.fiveHour.usedBp;
        if (matched.fiveHour.limitReached === true) peerLimitReached = true;
      }
    }

    combinedActiveFixedCount += matched.activeFixedCount;
    if (matched.fixedRateBpPerHr !== null) {
      fixedSum += matched.fixedRateBpPerHr;
      hasFixedRate = true;
    } else if (matched.activeFixedCount > 0) {
      unknownFixedBaseline = true;
    }
    combinedActiveHelperLoad += matched.activeHelperCount;

    if (matched.confidence === 'qualified' && typeof matched.totalRateBpPerHr === 'number' && Number.isFinite(matched.totalRateBpPerHr)) {
      maxTotalRate = maxTotalRate !== null ? Math.max(maxTotalRate, matched.totalRateBpPerHr) : matched.totalRateBpPerHr;
    }
  }

  const confidence: BurnConfidence = local.confidence === 'qualified' && !unknownFixedBaseline
    ? 'qualified'
    : 'insufficient';
  const combinedFixedRateBpPerHr = !unknownFixedBaseline && hasFixedRate ? clampRate(fixedSum) : null;
  const fixedDutyCycle = matchedPeerCount === 0 ? local.fixedDutyCycle : undefined;
  const activeFixedFloor = combinedActiveFixedCount > 0 && combinedFixedRateBpPerHr !== null
    ? Math.round(combinedFixedRateBpPerHr * (fixedDutyCycle ?? 1))
    : 0;
  const combinedTotalRateBpPerHr = confidence === 'qualified' && maxTotalRate !== null
    ? clampRate(Math.max(maxTotalRate, activeFixedFloor))
    : null;
  const peerCoverage: PeerCoverage = configuredPeers.length === 0
    ? 'local_only'
    : hasUncoveredPeer
      ? 'partial'
      : 'complete';

  return {
    pool: local.pool,
    confidence,
    effectiveUsedBp,
    ...(effectiveFiveHourUsedBp !== undefined && { effectiveFiveHourUsedBp }),
    peerLimitReached,
    activeFixedCount: combinedActiveFixedCount,
    unknownFixedBaseline,
    ...(fixedDutyCycle !== undefined && { fixedDutyCycle }),
    localFixedRateBpPerHr: local.fixedRateBpPerHr,
    localHelperRateBpPerHr: local.helperRateBpPerHr,
    localResidualRateBpPerHr: local.residualRateBpPerHr,
    localTotalRateBpPerHr: local.totalRateBpPerHr,
    combinedFixedRateBpPerHr,
    combinedTotalRateBpPerHr,
    combinedActiveHelperLoad,
    peerCoverage,
    matchedPeerCount,
    mismatchedPeerCount,
    peerRejections,
  };
}

// ── Lightweight host bridge (avoids circular imports into annex-server) ──

export interface QuotaForecastHostBridge {
  readCachedPeerForecastsForProvider(provider: string, now?: number): ConfiguredPeerForecast[];
  localActivePoolCounts(provider: string, pool?: string, quota?: import('../../shared/helper-routing').QuotaView): { fixedActive: number; helperActive: number };
  triggerSharedPeerForecastRefresh?(): void;
}

let hostBridge: QuotaForecastHostBridge | undefined;

export function setQuotaForecastHostBridge(bridge: QuotaForecastHostBridge | undefined): void {
  hostBridge = bridge;
}

export function triggerSharedPeerForecastRefresh(): void {
  hostBridge?.triggerSharedPeerForecastRefresh?.();
}

export function peekCachedPeerForecastsForProvider(provider: string, now = Date.now()): ConfiguredPeerForecast[] {
  return hostBridge ? hostBridge.readCachedPeerForecastsForProvider(provider, now) : [];
}

export function peekLocalActivePoolCounts(
  provider: string,
  pool = 'default',
  quota?: import('../../shared/helper-routing').QuotaView,
): { fixedActive: number; helperActive: number } {
  return hostBridge ? hostBridge.localActivePoolCounts(provider, pool, quota) : { fixedActive: 0, helperActive: 0 };
}
