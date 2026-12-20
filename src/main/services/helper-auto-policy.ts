import { activeHelperAutoRule, type HelperAutoRule } from '../../shared/helper-auto-rules';
/**
 * How Auto picks a provider for a fresh helper (#2887, epic #2886,
 * docs/helper-auto-routing.md). Pure and deterministic, with the clock and the
 * rotation state passed in, so a decision can be explained, replayed and tested.
 *
 * Auto balances plan consumption: the provider whose own plan shows less of its
 * weekly limit used is generally favored. Nothing here knows who asked, which
 * provider was chosen last, or the order providers were registered in.
 *
 * Every number here is a tunable starting proposal, not a measured value. Each
 * decision records HELPER_ROUTING_POLICY_VERSION, so telemetry can tune them.
 * Percent used is only ever a share of a provider's own plan window. It is never
 * derived from tokens, cost or helper counts, and two plans' percents say nothing
 * about equal absolute capacity.
 */

import { QUOTA_LOW_PERCENT, QUOTA_NEAR_LIMIT_PERCENT, QUOTA_STALE_MS, isLastResortProvider, type HelperRoutingReason, type QuotaState, type QuotaUnknownReason, type QuotaWindowName } from '../../shared/helper-routing';
import { autoReserve, isRetainedPercent, AUTO_RESERVE_PROVIDERS, type AutoBudgetQuota, type AutoBudgetReceipt, type AutoBudgetRules } from '../../shared/helper-auto-budget';
import type { AutoBurnPacingReceipt, AutoPacingReceipt, BurnConfidence, PeerCoverage, QuotaPacingRatioEstimate } from '../../shared/helper-quota-pacing';
import { computePacingAssessment } from './helper-quota-pacing';

export const AUTO_COOLDOWN_AUTH_MS = 10 * 60_000;
export const AUTO_COOLDOWN_QUOTA_MS = 30 * 60_000;
export const AUTO_COOLDOWN_AVAILABILITY_MS = 5 * 60_000;

/**
 * The weekly window's length. Both readers name a window `week` only when the
 * provider declares it seven days (Claude's `seven_day`, Codex's 10080 minutes),
 * so this is the provider's figure, not a guess.
 */
export const AUTO_WEEK_MS = 7 * 24 * 60 * 60_000;

/** Pressures this close (basis points) count as a tie. 0: only an equal reading ties. */
export const AUTO_TIE_BAND_BP = 0;
/** Legacy interval-proxy inputs stay off. Production explicitly enables only qualified aggregate pressure. */
export const AUTO_USE_BURN_FORECASTS = false;

/**
 * - `weekly_used`: lower weekly percent used wins.
 * - `reset_schedule`: lower weekly percent used, less the share of the week
 *   already gone, wins: a plan that resets sooner has more left to use before
 *   it's lost. Used only when every measured candidate has a reset inside one
 *   week from now; otherwise the decision falls back to `weekly_used`. With equal
 *   resets it orders exactly as `weekly_used` does.
 */
export type AutoScoreBasis = 'weekly_used' | 'reset_schedule';

export interface AutoPolicyOptions {
  providerRules?: readonly HelperAutoRule[];
  basis?: AutoScoreBasis;
  tieBandBp?: number;
  useBurnForecasts?: boolean;
  /** Enable 5-hour-to-weekly ratio pacing and end-of-week spend-down within reserves (#4770). */
  usePacing?: boolean;
  /** Absent is byte-for-byte legacy behavior. Pending restrictions can enforce admission without enabling urgency. */
  budget?: AutoBudgetRules;
}

export type AutoSkipReason = 'cli_disabled' | 'cli_unavailable' | 'auto_disabled' | 'no_valid_mapping' | 'cooling_down' | 'quota_near_limit' | 'quota_exhausted';

/**
 * In order of preference. `headroom`: under the low mark on every counted window,
 * with a weekly reading. `unmeasured`: no weekly reading, so its capacity is
 * unknown; it's used only when no measured provider has headroom left, and is
 * never scored. `low`: some counted window, the 5-hour or the mapped model's
 * included, is past the low mark. Short and model windows constrain; they aren't
 * added to the weekly figure. `last_resort`: quota cannot be read at all
 * (`not_supported`), so it waits behind every other eligible tier.
 */
export const AUTO_TIERS = ['headroom', 'unmeasured', 'low', 'last_resort'] as const;
export type AutoTier = (typeof AUTO_TIERS)[number];

export interface AutoBurnInput {
  pool: string;
  confidence: BurnConfidence;
  /** Effective weekly used bp after merging congruent Annex shared-pool peers. */
  effectiveUsedBp?: number;
  /** Effective 5-hour used bp after merging congruent Annex shared-pool peers. */
  effectiveFiveHourUsedBp?: number;
  /** True when any congruent matched shared-pool peer reported a hard provider limit reached. */
  peerLimitReached?: boolean;
  /** Active fixed sessions (local + matched peers). Used to distinguish known-zero fixed overhead from unknown baseline. */
  activeFixedCount?: number;
  /** True when fixed activity occurred without a fixed-only baseline; prevents substituting 0 for unknown fixed burn. */
  unknownFixedBaseline?: boolean;
  localFixedRateBpPerHr: number | null;
  localHelperRateBpPerHr: number | null;
  localResidualRateBpPerHr: number | null;
  localTotalRateBpPerHr: number | null;
  combinedFixedRateBpPerHr: number | null;
  combinedTotalRateBpPerHr: number | null;
  combinedActiveHelperLoad: number;
  peerCoverage: PeerCoverage;
  matchedPeerCount: number;
  mismatchedPeerCount?: number;
}

export interface AutoCandidate {
  /**
   * The provider this would run under, on its one local login. A proxy for a
   * subscription, never more.
   */
  key: string;
  provider: string;
  /** From every window that counts for the mapped model: weekly, 5-hour and the model's own. */
  quotaState: QuotaState;
  quotaUnknownReason?: QuotaUnknownReason;
  /** The tightest counted window from quota classification, e.g. `fiveHour` or `weekly`. */
  quotaLimitingWindow?: QuotaWindowName;
  /** The provider's weekly window, as read. Absent when there is none. */
  weekly?: { usedPercent: number | null; resetsAtMs: number | null };
  /** The provider's 5-hour window, when the plan reports one. Absent on weekly-only plans. */
  fiveHour?: { usedPercent: number | null; resetsAtMs: number | null; unreadable?: boolean };
  /** Learned or default 5-hour windows per weekly allowance for this provider/plan/model-group cohort. */
  pacingRatio?: QuotaPacingRatioEstimate;
  /** False when the model list may be out of date, so the mapping couldn't be checked. Ranks behind one that could. */
  verified: boolean;
  /** Helpers on this provider now: live ones and reservations. Load, not consumption. */
  load: number;
  /** Qualified mean remaining pressure for this subscription group, including the proposed start. */
  expectedBurnBp?: number;
  /** One calibrated aggregate for active work plus this start, strictly beyond the quota sample. */
  remainingPressure?: Array<{ name?: AutoBudgetQuota['windows'][number]['name']; resetsAtMs?: number; usedBp: number; upperBp: number }>;
  budgetQuota?: AutoBudgetQuota;
  /** Pure burn-rate decomposition and optional Annex shared-pool aggregation (#5935 Phase 2). */
  burnForecast?: AutoBurnInput;
  /**
   * A plan-limit pool that hasn't been used yet (#5689): its 0% is unknown, not room.
   * It ranks with the unmeasured, behind every candidate known to have room.
   */
  untried?: true;
}

export interface AutoPolicyInput {
  now: number;
  /** Those still eligible after the checks that need no comparison. Order doesn't matter. */
  candidates: readonly AutoCandidate[];
  /** The last key chosen for each tie set, by {@link tieSetKey}. */
  cursors: Readonly<Record<string, string>>;
  options?: AutoPolicyOptions;
}

export interface AutoScore {
  basis: AutoScoreBasis | 'unmeasured';
  weeklyUsedBp?: number;
  cyclePhaseBp?: number;
  targetBp?: number;
  pressureBp?: number;
}

export interface AutoEvaluation {
  key: string;
  provider: string;
  excluded?: 'quota_exhausted' | 'quota_near_limit' | 'auto_reserve' | 'quota_incomplete' | 'auto_budget_invalid';
  /** Which quota window held this candidate back when excluded for quota or reserve limits. */
  blockingWindow?: QuotaWindowName;
  budget?: AutoBudgetReceipt;
  pacing?: AutoPacingReceipt;
  burnPacing?: AutoBurnPacingReceipt;
  tier?: AutoTier;
  verified: boolean;
  load: number;
  score: AutoScore;
  /** 0 = best, among those not excluded. */
  rank?: number;
}

export interface AutoTie {
  /** Every key that tied, sorted. */
  set: string[];
  bandBp: number;
  /** Load decided among them. */
  byLoad: boolean;
  /** Present when more than one stayed tied after load: the rotation decided. */
  cursorKey?: string;
  cursorBefore?: string;
  cursorAfter?: string;
}

export type AutoDecision =
  | { ok: true; appliedRule?: HelperAutoRule; pacing?: AutoPacingReceipt; burnPacing?: AutoBurnPacingReceipt; key: string; provider: string; reason: HelperRoutingReason; basis: AutoScoreBasis; tier: AutoTier; evaluations: AutoEvaluation[]; tie: AutoTie }
  | { ok: false; basis: AutoScoreBasis; evaluations: AutoEvaluation[] };

/** The rotation state's key for a set of tied candidates: the same set always gets the same key. */
export function tieSetKey(keys: readonly string[]): string {
  return JSON.stringify([...keys].sort());
}

function weeklyUsed(c: AutoCandidate): number | undefined {
  const used = c.weekly?.usedPercent;
  return typeof used === 'number' && Number.isFinite(used) ? used : undefined;
}

function tierOf(c: AutoCandidate): AutoTier {
  if (c.quotaState === 'unknown' && c.quotaUnknownReason === 'not_supported') return 'last_resort';
  if (c.quotaState === 'low') return 'low';
  return c.quotaState === 'known' && weeklyUsed(c) !== undefined ? 'headroom' : 'unmeasured';
}

/** The share of the week gone, when the reset is a real one inside the coming week. */
function cyclePhaseBp(c: AutoCandidate, now: number): number | undefined {
  const resetsAt = c.weekly?.resetsAtMs;
  if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt)) return undefined;
  const left = resetsAt - now;
  if (left <= 0 || left > AUTO_WEEK_MS) return undefined;
  return Math.round(10_000 * (1 - left / AUTO_WEEK_MS));
}

function scoreOf(c: AutoCandidate, now: number, basis: AutoScoreBasis, useForecasts: boolean): AutoScore {
  const used = weeklyUsed(c);
  if (used === undefined) return { basis: 'unmeasured' };
  const weeklyUsedBp = Math.round(used * 100);
  // Excluded, or without a usable state: the reading is kept, but nothing ranks on it.
  if (tierOf(c) === 'unmeasured' || tierOf(c) === 'last_resort') return { basis: 'unmeasured', weeklyUsedBp };
  const expected = useForecasts ? c.expectedBurnBp : undefined;
  const burn = useForecasts && typeof expected === 'number' && Number.isFinite(expected) && expected >= 0 && expected <= 10_000 ? Math.round(expected) : 0;
  if (basis === 'weekly_used') return { basis, weeklyUsedBp, pressureBp: weeklyUsedBp + burn };
  const phase = cyclePhaseBp(c, now)!;
  return { basis, weeklyUsedBp, cyclePhaseBp: phase, targetBp: phase, pressureBp: weeklyUsedBp - phase + burn };
}

/**
 * Exhausted and near the limit are out. Then the best tier, verified mappings
 * ahead of unverified ones. In it, the lowest pressure wins; candidates within
 * the tie band of it tie, and so do all unmeasured ones, since nothing ranks them.
 * Among a tie the lowest load wins, then the rotation: the key after the one this
 * same set chose last, in sorted order.
 */
export function decideAutoProvider(input: AutoPolicyInput): AutoDecision {
  const decision = input.options?.budget ? decideBudgetAutoProvider(input, input.options.budget) : decideLegacyAutoProvider(input);
  if (!decision.ok) return decision;
  const rule = activeHelperAutoRule(input.options?.providerRules ?? [], input.now);
  if (!rule) return decision;
  const eligible = decision.evaluations.filter((e) => !e.excluded && e.provider === rule.provider);
  if (!eligible.length) return decision;
  // Reuse the ordinary comparison only within admitted candidates of the preferred provider.
  const keys = new Set(eligible.map((e) => e.key));
  const preferred = decideLegacyAutoProvider({ ...input, candidates: input.candidates.filter((c) => keys.has(c.key)).map((c) => ({ ...c,
    quotaState: eligible.find((e) => e.key === c.key)!.tier === 'low' ? 'low' : c.quotaState === 'near_limit' ? 'known' : c.quotaState })),
    options: { ...input.options, useBurnForecasts: false, usePacing: false } });
  if (!preferred.ok) return decision;
  const preferredEval = decision.evaluations.find((e) => e.key === preferred.key);
  const preferredPacing = preferredEval?.pacing;
  const preferredBurnPacing = preferredEval?.burnPacing;
  return {
    ...preferred,
    evaluations: decision.evaluations,
    reason: 'scheduled_provider',
    appliedRule: { ...rule },
    ...(preferredPacing && { pacing: { ...preferredPacing, promoted: false } }),
    ...(preferredBurnPacing && { burnPacing: { ...preferredBurnPacing, usedForRanking: false } }),
  };
}

function budgetWindowToQuotaName(
  name: AutoBudgetQuota['windows'][number]['name'] | undefined,
  fallback?: QuotaWindowName,
): QuotaWindowName | undefined {
  if (!name) return fallback;
  if (name === 'model') return fallback?.startsWith('model:') ? fallback : 'other';
  return name;
}

function tightestWindow<T extends { pressure: number; resetsAtMs?: number }>(items: readonly T[]): T | undefined {
  if (items.length === 0) return undefined;
  return [...items].sort((a, b) => b.pressure - a.pressure || (b.resetsAtMs ?? 0) - (a.resetsAtMs ?? 0))[0];
}

function pacingUrgencyRank(pacing: AutoPacingReceipt | undefined): number {
  return pacing?.urgency === 'high' ? 2 : pacing?.urgency === 'medium' ? 1 : 0;
}

function assessCandidatePacing(
  c: AutoCandidate,
  now: number,
  ceilingBp: number,
  effectiveWeeklyUsedBp?: number,
  effectiveFiveHourUsedBp?: number,
): AutoPacingReceipt | undefined {
  if (!c.verified) return undefined;
  const used = weeklyUsed(c);
  const resetsAtMs = c.weekly?.resetsAtMs;
  if (used === undefined || typeof resetsAtMs !== 'number' || !Number.isFinite(resetsAtMs)) return undefined;
  const weeklyBp = effectiveWeeklyUsedBp !== undefined ? Math.max(Math.round(used * 100), effectiveWeeklyUsedBp) : Math.round(used * 100);
  if (c.fiveHour?.unreadable) {
    return computePacingAssessment({ now, ceilingBp, weekly: { usedBp: weeklyBp, resetsAtMs }, fiveHourUnreadable: true });
  }
  const fiveUsed = c.fiveHour?.usedPercent;
  const localFiveBp = typeof fiveUsed === 'number' && Number.isFinite(fiveUsed) ? Math.round(fiveUsed * 100) : undefined;
  const mergedFiveBp = localFiveBp !== undefined
    ? (effectiveFiveHourUsedBp !== undefined ? Math.max(localFiveBp, effectiveFiveHourUsedBp) : localFiveBp)
    : effectiveFiveHourUsedBp;
  const fiveHour = mergedFiveBp !== undefined
    ? {
      usedBp: mergedFiveBp,
      ...(typeof c.fiveHour?.resetsAtMs === 'number' && Number.isFinite(c.fiveHour.resetsAtMs) && { resetsAtMs: c.fiveHour.resetsAtMs }),
    }
    : undefined;
  return computePacingAssessment({
    now,
    ceilingBp,
    weekly: { usedBp: weeklyBp, resetsAtMs },
    fiveHour,
    ratio: c.pacingRatio,
  });
}

function buildBurnPacingReceipt(
  c: AutoCandidate,
  now: number,
  ceilingBp: number,
  pacing: AutoPacingReceipt | undefined,
  effectiveWeeklyUsedBp: number,
  effectiveFiveHourUsedBp: number | undefined,
): AutoBurnPacingReceipt | undefined {
  const bf = c.burnForecast;
  if (!bf) return undefined;
  const usableWeeklyBp = Math.max(0, Math.round(ceilingBp - effectiveWeeklyUsedBp));
  const resetsAtMs = c.weekly?.resetsAtMs;
  const leftMs = typeof resetsAtMs === 'number' && Number.isFinite(resetsAtMs) ? resetsAtMs - now : undefined;
  const hasValidWindow = leftMs !== undefined && leftMs > 0 && leftMs <= AUTO_WEEK_MS;
  const hasKnownZeroFixed = bf.combinedFixedRateBpPerHr === null
    && bf.activeFixedCount === 0
    && bf.unknownFixedBaseline !== true;
  const hasKnownFixedRate = (bf.combinedFixedRateBpPerHr !== null && Number.isFinite(bf.combinedFixedRateBpPerHr))
    || hasKnownZeroFixed;
  const isQualified = bf.confidence === 'qualified'
    && bf.unknownFixedBaseline !== true
    && hasKnownFixedRate
    && hasValidWindow
    && bf.combinedTotalRateBpPerHr !== null
    && Number.isFinite(bf.combinedTotalRateBpPerHr);

  const base: AutoBurnPacingReceipt = {
    confidence: isQualified ? 'qualified' : 'insufficient',
    usedForRanking: false,
    pool: bf.pool,
    effectiveUsedBp: effectiveWeeklyUsedBp,
    ...(effectiveFiveHourUsedBp !== undefined && { effectiveFiveHourUsedBp }),
    usableWeeklyBp,
    localFixedRateBpPerHr: bf.localFixedRateBpPerHr,
    localHelperRateBpPerHr: bf.localHelperRateBpPerHr,
    localResidualRateBpPerHr: bf.localResidualRateBpPerHr,
    localTotalRateBpPerHr: bf.localTotalRateBpPerHr,
    combinedFixedRateBpPerHr: bf.combinedFixedRateBpPerHr,
    combinedTotalRateBpPerHr: bf.combinedTotalRateBpPerHr,
    combinedActiveHelperLoad: Math.max(c.load, bf.combinedActiveHelperLoad),
    projectedFixedToResetBp: null,
    steerableHeadroomBp: null,
    projectedUsedAtResetBp: null,
    projectedSurplusBp: null,
    projectedOvershootBp: null,
    peerCoverage: bf.peerCoverage,
    matchedPeerCount: bf.matchedPeerCount,
    ...(bf.mismatchedPeerCount ? { mismatchedPeerCount: bf.mismatchedPeerCount } : {}),
  };
  if (!isQualified) return base;

  const hoursLeft = leftMs! / 3_600_000;
  const fixedRate = bf.combinedFixedRateBpPerHr;
  const projectedFixedRaw = fixedRate !== null ? Math.max(0, Math.round(fixedRate * hoursLeft)) : 0;
  const projectedFixedToResetBp = Math.min(usableWeeklyBp, projectedFixedRaw);
  const steerableHeadroomBp = Math.max(0, usableWeeklyBp - projectedFixedToResetBp);
  const demotedNoSteerableHeadroom = steerableHeadroomBp <= 0;

  const totalRate = bf.combinedTotalRateBpPerHr!;
  const projectedUsedAtResetBp = Math.max(effectiveWeeklyUsedBp, Math.round(effectiveWeeklyUsedBp + totalRate * hoursLeft));
  const projectedSurplusBp = Math.max(0, ceilingBp - projectedUsedAtResetBp);
  const projectedOvershootBp = Math.max(0, projectedUsedAtResetBp - ceilingBp);

  // Five-hour >= 80% is never promoted for spend-down.
  const fiveHourLow = effectiveFiveHourUsedBp !== undefined && effectiveFiveHourUsedBp >= QUOTA_LOW_PERCENT * 100;
  const remaining5h = pacing?.remainingFiveHourWindows;
  const needed5h = pacing?.neededFiveHourWindows;
  const fiveHourSaturation = remaining5h !== undefined && needed5h !== undefined
    ? (remaining5h > 0 ? Math.min(2, needed5h / remaining5h) : (needed5h > 0 ? 2 : 0))
    : 0;
  const timeUrgency = 1 + (1 - Math.min(1, Math.max(0, leftMs! / AUTO_WEEK_MS)));

  let coastScoreBp: number;
  if (fiveHourLow) {
    coastScoreBp = projectedOvershootBp + effectiveWeeklyUsedBp;
  } else {
    const surplusCredit = Math.round(projectedSurplusBp * timeUrgency);
    const fiveHourBoost = Math.round(projectedSurplusBp * Math.min(1, fiveHourSaturation) * 0.5)
      + (pacing?.atRiskWeeklyBp ?? 0);
    coastScoreBp = projectedOvershootBp - surplusCredit - fiveHourBoost;
  }

  return {
    ...base,
    projectedFixedToResetBp,
    steerableHeadroomBp,
    projectedUsedAtResetBp,
    projectedSurplusBp,
    projectedOvershootBp,
    ...(demotedNoSteerableHeadroom && { demotedNoSteerableHeadroom: true }),
    coastScoreBp,
  };
}

function decideLegacyAutoProvider(input: AutoPolicyInput): AutoDecision {
  const { now, candidates, cursors } = input;
  const useForecasts = input.options?.useBurnForecasts ?? AUTO_USE_BURN_FORECASTS;
  const usePacing = input.options?.usePacing === true;
  const bandBp = Math.max(0, input.options?.tieBandBp ?? AUTO_TIE_BAND_BP);
  const measured = candidates.filter((c) => tierOf(c) !== 'unmeasured' && tierOf(c) !== 'last_resort');
  // Missing mean coverage cannot be treated as zero burn against another provider's qualified mean.
  const comparableForecasts = useForecasts && measured.filter((c) => c.quotaState !== 'exhausted' && c.quotaState !== 'near_limit')
    .every((c) => typeof c.expectedBurnBp === 'number' && Number.isFinite(c.expectedBurnBp) && c.expectedBurnBp >= 0 && c.expectedBurnBp <= 10_000);
  const wanted = input.options?.basis ?? 'weekly_used';
  const basis: AutoScoreBasis = wanted === 'reset_schedule' && measured.every((c) => cyclePhaseBp(c, now) !== undefined) ? 'reset_schedule' : 'weekly_used';
  const resetByKey = new Map(candidates.map((c) => [c.key, c.weekly?.resetsAtMs ?? Infinity]));

  const evaluations: AutoEvaluation[] = candidates.map((c) => {
    const base = { key: c.key, provider: c.provider, verified: c.verified, load: c.load, score: scoreOf(c, now, basis, comparableForecasts) };
    if (c.quotaState === 'exhausted') return { ...base, excluded: 'quota_exhausted' as const, ...(c.quotaLimitingWindow && { blockingWindow: c.quotaLimitingWindow }) };
    if (c.quotaState === 'near_limit') return { ...base, excluded: 'quota_near_limit' as const, ...(c.quotaLimitingWindow && { blockingWindow: c.quotaLimitingWindow }) };
    if (useForecasts && c.remainingPressure) {
      const tripping = c.remainingPressure
        .filter((w) => Number.isFinite(w.usedBp) && Number.isFinite(w.upperBp)
          && w.upperBp >= 0 && w.upperBp <= 10_000 && w.usedBp >= 0 && w.usedBp <= 10_000 && w.usedBp + w.upperBp >= QUOTA_NEAR_LIMIT_PERCENT * 100)
        .map((w) => ({ name: w.name, pressure: w.usedBp + w.upperBp, resetsAtMs: w.resetsAtMs }));
      const blocker = tightestWindow(tripping);
      if (blocker) {
        const blockingWindow = budgetWindowToQuotaName(blocker.name, c.quotaLimitingWindow);
        return { ...base, excluded: 'quota_near_limit' as const, ...(blockingWindow && { blockingWindow }) };
      }
    }
    const tier = tierOf(c);
    const pacing = usePacing && (tier === 'headroom' || tier === 'low')
      ? assessCandidatePacing(c, now, QUOTA_NEAR_LIMIT_PERCENT * 100)
      : undefined;
    const used = weeklyUsed(c);
    const burnPacing = c.burnForecast && used !== undefined && (tier === 'headroom' || tier === 'low')
      ? buildBurnPacingReceipt(
        c,
        now,
        QUOTA_NEAR_LIMIT_PERCENT * 100,
        pacing,
        Math.max(Math.round(used * 100), c.burnForecast.effectiveUsedBp ?? 0),
        c.burnForecast.effectiveFiveHourUsedBp ?? (typeof c.fiveHour?.usedPercent === 'number' && Number.isFinite(c.fiveHour.usedPercent) ? Math.round(c.fiveHour.usedPercent * 100) : undefined),
      )
      : undefined;
    return { ...base, tier, ...(pacing && { pacing }), ...(burnPacing && { burnPacing }) };
  });
  const usable = evaluations.filter((e) => !e.excluded);
  if (usable.length === 0) return { ok: false, basis, evaluations };

  let pool = usable;
  let pacingPromoted = false;
  if (usePacing) {
    const maxUrgency = Math.max(0, ...usable.map((e) => pacingUrgencyRank(e.pacing)));
    if (maxUrgency > 0) {
      const urgent = usable.filter((e) => pacingUrgencyRank(e.pacing) === maxUrgency);
      const earliestReset = Math.min(...urgent.map((e) => resetByKey.get(e.key) ?? Infinity));
      const narrowed = urgent.filter((e) => (resetByKey.get(e.key) ?? Infinity) === earliestReset);
      if (narrowed.length > 0 && narrowed.length < usable.length) {
        pool = narrowed;
        pacingPromoted = true;
      }
    }
  }

  const order = (e: AutoEvaluation) => AUTO_TIERS.indexOf(e.tier!) * 2 + (e.verified ? 0 : 1);
  const ranked = [...pool].sort((a, b) => order(a) - order(b) || (a.score.pressureBp ?? 0) - (b.score.pressureBp ?? 0) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  ranked.forEach((e, i) => { e.rank = i; });
  const best = ranked[0];
  const group = ranked.filter((e) => order(e) === order(best));
  const tied = best.tier === 'unmeasured' || best.tier === 'last_resort'
    ? group
    : group.filter((e) => (e.score.pressureBp ?? 0) - (best.score.pressureBp ?? 0) <= bandBp);

  const lightest = Math.min(...tied.map((e) => e.load));
  const light = tied.filter((e) => e.load === lightest);
  const set = tied.map((e) => e.key).sort();
  const tie: AutoTie = { set, bandBp, byLoad: light.length < tied.length };
  let chosen = light[0];
  if (light.length > 1) {
    const cursorKey = tieSetKey(set);
    const before = cursors[cursorKey];
    const from = before === undefined ? -1 : set.indexOf(before);
    const lightKeys = new Set(light.map((e) => e.key));
    const next = [...set.slice(from + 1), ...set.slice(0, from + 1)].find((key) => lightKeys.has(key))!;
    chosen = light.find((e) => e.key === next)!;
    Object.assign(tie, { cursorKey, ...(before !== undefined && { cursorBefore: before }), cursorAfter: next });
  }

  const chosenPacing = chosen.pacing ? { ...chosen.pacing, ...(pacingPromoted && { promoted: true }) } : undefined;
  if (chosenPacing) chosen.pacing = chosenPacing;

  const reason: HelperRoutingReason = pacingPromoted ? 'pacing_end_of_week'
    : best.tier === 'last_resort' ? 'last_resort_unmeasured'
      : candidates.length === 1 ? 'only_candidate'
        : best.tier === 'unmeasured' && measured.some((c) => c.quotaState !== 'exhausted' && c.quotaState !== 'near_limit') ? 'unknown_fallback'
          : tie.cursorKey ? 'fair_rotation'
            : tie.byLoad ? 'lower_load'
              : group.length > tied.length ? 'lower_pressure'
                : 'better_quota_tier';
  return {
    ok: true,
    key: chosen.key,
    provider: chosen.provider,
    reason,
    basis,
    tier: chosen.tier!,
    evaluations,
    tie,
    ...(chosenPacing && { pacing: chosenPacing }),
    ...(chosen.burnPacing && { burnPacing: chosen.burnPacing }),
  };
}

/** Calendar- and burn-rate-aware opt-in policy (#5935 Phase 2). Sacred user reserves are strictly enforced first. */
function decideBudgetAutoProvider(input: AutoPolicyInput, rules: AutoBudgetRules): AutoDecision {
  const validBp = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 10_000;
  const enabledForecasts = input.options?.useBurnForecasts ?? AUTO_USE_BURN_FORECASTS;
  const bandBp = Math.max(0, input.options?.tieBandBp ?? AUTO_TIE_BAND_BP);
  const invalid = rules.mode === 'invalid' || AUTO_RESERVE_PROVIDERS.some((p) => !isRetainedPercent(autoReserve(rules.reserves, p)));
  const evaluations: AutoEvaluation[] = [];
  const admitted: AutoCandidate[] = [];
  const candidateByKey = new Map(input.candidates.map((c) => [c.key, c]));
  for (const c of input.candidates) {
    const e: AutoEvaluation = { key: c.key, provider: c.provider, verified: c.verified, load: c.load,
      score: scoreOf(c, input.now, 'weekly_used', false) };
    evaluations.push(e);
    if (invalid) {
      e.excluded = 'auto_budget_invalid';
      e.budget = { mode: 'invalid', urgency: 'none', forecast: 'unavailable', block: 'invalid_policy' };
      continue;
    }
    const quota = c.budgetQuota;
    if (c.quotaState === 'exhausted' || quota?.windows.some((w) => w.limitReached) || c.burnForecast?.peerLimitReached === true) {
      e.excluded = 'quota_exhausted';
      const reached = tightestWindow((quota?.windows ?? []).filter((w) => w.limitReached).map((w) => ({ name: w.name, pressure: w.usedBp ?? 0, resetsAtMs: w.resetsAtMs })));
      const blockingWindow = budgetWindowToQuotaName(reached?.name, c.quotaLimitingWindow);
      if (blockingWindow) e.blockingWindow = blockingWindow;
      continue;
    }
    // A provider declared quota `unknown` (Copilot) has no reader. Preserve its distinct, unscored last-resort status and saved allowance.
    if (isLastResortProvider(c.provider) && c.quotaState === 'unknown' && c.quotaUnknownReason === 'not_supported') {
      e.tier = 'last_resort'; e.score = { basis: 'unmeasured' }; admitted.push(c); continue;
    }
    // An untried pool has no reading to hold against the reserve. It's admitted as unmeasured, never as headroom.
    if (c.untried) {
      e.tier = 'unmeasured'; e.score = { basis: 'unmeasured' }; admitted.push({ ...c, quotaState: 'unknown' }); continue;
    }
    const provider = AUTO_RESERVE_PROVIDERS.find((p) => p === c.provider);
    const retained = provider ? autoReserve(rules.reserves, provider) : undefined;
    e.budget = { mode: rules.mode, ...(retained !== undefined && { retainedPercent: retained, ceilingBp: 10_000 - retained * 100 }),
      urgency: 'none', forecast: 'unavailable' };
    if (!provider || !quota || !quota.complete || c.quotaState === 'unknown'
      || !Number.isFinite(quota.asOfMs) || quota.asOfMs! > input.now || input.now - quota.asOfMs! > QUOTA_STALE_MS
      || !quota.windows.length || quota.windows.some((w) => !validBp(w.usedBp)
        || (w.resetsAtMs !== undefined && (!Number.isFinite(w.resetsAtMs) || w.resetsAtMs <= input.now)))) {
      e.excluded = 'quota_incomplete'; e.budget.block = 'incomplete_quota'; continue;
    }
    const ceiling = e.budget.ceilingBp!;
    const effectiveWindowBp = (w: AutoBudgetQuota['windows'][number]): number => {
      if (w.name === 'weekly' && c.burnForecast?.effectiveUsedBp !== undefined) {
        return Math.max(w.usedBp!, c.burnForecast.effectiveUsedBp);
      }
      if (w.name === 'fiveHour' && c.burnForecast?.effectiveFiveHourUsedBp !== undefined) {
        return Math.max(w.usedBp!, c.burnForecast.effectiveFiveHourUsedBp);
      }
      return w.usedBp!;
    };
    const observedChecks = quota.windows.map((w) => ({ name: w.name, pressure: effectiveWindowBp(w), resetsAtMs: w.resetsAtMs }));
    if (!quota.windows.some((w) => w.name === 'fiveHour') && c.burnForecast?.effectiveFiveHourUsedBp !== undefined) {
      observedChecks.push({ name: 'fiveHour', pressure: c.burnForecast.effectiveFiveHourUsedBp, resetsAtMs: undefined });
    }
    const observedBlocker = tightestWindow(observedChecks.filter((w) => w.pressure >= ceiling));
    if (observedBlocker) {
      e.excluded = 'auto_reserve';
      e.budget.block = 'observed_reserve';
      e.budget.blockingWindow = observedBlocker.name;
      e.blockingWindow = budgetWindowToQuotaName(observedBlocker.name, c.quotaLimitingWindow);
      continue;
    }
    // A single aggregate beyond this exact sample must cover EVERY applicable window. Unknown is not zero.
    const bounds = c.remainingPressure;
    const qualified = enabledForecasts && !!bounds?.length && quota.windows.every((w) =>
      bounds.some((b) => b.name === w.name && b.usedBp === w.usedBp && w.resetsAtMs !== undefined && b.resetsAtMs === w.resetsAtMs && validBp(b.upperBp)));
    if (qualified) {
      e.budget.forecast = 'qualified';
      const predictedBlocker = tightestWindow(quota.windows.flatMap((w) => {
        const bound = bounds!.find((b) => b.name === w.name && b.usedBp === w.usedBp && b.resetsAtMs === w.resetsAtMs)!;
        const pressure = effectiveWindowBp(w) + bound.upperBp;
        return pressure >= ceiling ? [{ name: w.name, pressure, resetsAtMs: w.resetsAtMs }] : [];
      }));
      if (predictedBlocker) {
        e.excluded = 'auto_reserve';
        e.budget.block = 'predicted_reserve';
        e.budget.blockingWindow = predictedBlocker.name;
        e.blockingWindow = budgetWindowToQuotaName(predictedBlocker.name, c.quotaLimitingWindow);
        continue;
      }
    }
    const weekly = quota.windows.find((w) => w.name === 'weekly');
    const fiveHourWindow = quota.windows.find((w) => w.name === 'fiveHour');
    const effectiveWeeklyBp = weekly ? effectiveWindowBp(weekly) : undefined;
    const effectiveFiveHourBp = fiveHourWindow
      ? effectiveWindowBp(fiveHourWindow)
      : c.burnForecast?.effectiveFiveHourUsedBp;
    const left = weekly?.resetsAtMs === undefined ? undefined : weekly.resetsAtMs - input.now;
    if (effectiveWeeklyBp !== undefined) e.budget.usableBp = Math.max(0, ceiling - effectiveWeeklyBp);
    if (left !== undefined && left > 0 && left <= AUTO_WEEK_MS) {
      e.budget.resetsAtMs = weekly!.resetsAtMs;
      if (rules.mode === 'reset_aware' && c.verified && e.budget.usableBp! > 0) {
        e.budget.urgency = left <= 24 * 60 * 60_000 ? 'within_24h' : left <= 48 * 60 * 60_000 ? 'within_48h' : 'none';
      }
    }
    if (input.options?.usePacing === true && rules.mode === 'reset_aware') {
      const pacing = assessCandidatePacing(c, input.now, ceiling, effectiveWeeklyBp, effectiveFiveHourBp);
      if (pacing) e.pacing = pacing;
    }
    if (c.burnForecast && effectiveWeeklyBp !== undefined) {
      const pacingForBurn = e.pacing ?? assessCandidatePacing(c, input.now, ceiling, effectiveWeeklyBp, effectiveFiveHourBp);
      const burnPacing = buildBurnPacingReceipt(c, input.now, ceiling, pacingForBurn, effectiveWeeklyBp, effectiveFiveHourBp);
      if (burnPacing) e.burnPacing = burnPacing;
    }
    const low = observedChecks.some((w) => w.pressure >= QUOTA_LOW_PERCENT * 100);
    const measured = weekly !== undefined && weeklyUsed(c) !== undefined;
    e.tier = low ? 'low' : measured ? 'headroom' : 'unmeasured';
    admitted.push({ ...c, quotaState: low ? 'low' : 'known',
      // Admission has already enforced the user's configured reserve. Do not reapply legacy's different 95% reserve.
      remainingPressure: undefined, expectedBurnBp: qualified ? c.expectedBurnBp : undefined });
  }

  const eligible = evaluations.filter((e) => !e.excluded);
  const measuredEligible = eligible.filter((e) => e.tier === 'headroom' || e.tier === 'low');
  const allQualifiedBurnPacing = rules.mode === 'reset_aware'
    && measuredEligible.length > 0
    && measuredEligible.every((e) => e.burnPacing?.confidence === 'qualified' && e.burnPacing.coastScoreBp !== undefined);

  if (allQualifiedBurnPacing) {
    // Pure burn-rate coast-to-reset ranking: demote steerableHeadroomBp <= 0 below positive-headroom candidates
    // and never promote 5-hour >= 80% for spend-down; single-provider setups remain admitted until reserve is hit.
    const subTier = (e: AutoEvaluation): number => {
      const bp = e.burnPacing!;
      const fiveHourLow = bp.effectiveFiveHourUsedBp !== undefined && bp.effectiveFiveHourUsedBp >= QUOTA_LOW_PERCENT * 100;
      const baseGroup = bp.demotedNoSteerableHeadroom ? 2 : fiveHourLow ? 1 : 0;
      return (e.verified ? 0 : 3) + baseGroup;
    };
    for (const e of measuredEligible) {
      const bp = e.burnPacing!;
      bp.usedForRanking = true;
      const cand = candidateByKey.get(e.key)!;
      const phase = cyclePhaseBp(cand, input.now);
      e.score = {
        basis: 'reset_schedule',
        weeklyUsedBp: bp.effectiveUsedBp,
        ...(phase !== undefined && { cyclePhaseBp: phase, targetBp: phase }),
        pressureBp: bp.coastScoreBp!,
      };
    }
    const ranked = [...measuredEligible].sort((a, b) =>
      subTier(a) - subTier(b)
      || (a.burnPacing!.coastScoreBp! - b.burnPacing!.coastScoreBp!)
      || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    ranked.forEach((e, i) => { e.rank = i; });
    const best = ranked[0];
    const bestSubTier = subTier(best);
    const group = ranked.filter((e) => subTier(e) === bestSubTier);
    const tied = group.filter((e) => (e.burnPacing!.coastScoreBp! - best.burnPacing!.coastScoreBp!) <= bandBp);

    const loadOf = (e: AutoEvaluation) => e.burnPacing!.combinedActiveHelperLoad;
    const lightest = Math.min(...tied.map(loadOf));
    const light = tied.filter((e) => loadOf(e) === lightest);
    const set = tied.map((e) => e.key).sort();
    const tie: AutoTie = { set, bandBp, byLoad: light.length < tied.length };
    let chosen = light[0];
    if (light.length > 1) {
      const cursorKey = tieSetKey(set);
      const before = input.cursors[cursorKey];
      const from = before === undefined ? -1 : set.indexOf(before);
      const lightKeys = new Set(light.map((e) => e.key));
      const next = [...set.slice(from + 1), ...set.slice(0, from + 1)].find((key) => lightKeys.has(key))!;
      chosen = light.find((e) => e.key === next)!;
      Object.assign(tie, { cursorKey, ...(before !== undefined && { cursorBefore: before }), cursorAfter: next });
    }
    const chosenPacing = chosen.pacing
      ? { ...chosen.pacing, ...(group.length < measuredEligible.length || group.length > tied.length ? { promoted: true } : {}) }
      : undefined;
    if (chosenPacing) chosen.pacing = chosenPacing;

    const beatLowerUsedWithSurplus = (chosen.burnPacing!.projectedSurplusBp ?? 0) > 0
      && group.some((other) => other.key !== chosen.key && other.burnPacing!.effectiveUsedBp < chosen.burnPacing!.effectiveUsedBp);
    const reason: HelperRoutingReason = input.candidates.length === 1 ? 'only_candidate'
      : tie.cursorKey ? 'fair_rotation'
        : tie.byLoad ? 'lower_load'
          : group.length < measuredEligible.length ? 'better_quota_tier'
            : beatLowerUsedWithSurplus ? 'pacing_end_of_week'
              : 'lower_pressure';
    return {
      ok: true,
      key: chosen.key,
      provider: chosen.provider,
      reason,
      basis: 'reset_schedule',
      tier: chosen.tier!,
      evaluations,
      tie,
      ...(chosenPacing && { pacing: chosenPacing }),
      burnPacing: chosen.burnPacing,
    };
  }

  const urgency = (e: AutoEvaluation) => Math.max(
    e.budget?.urgency === 'within_24h' ? 2 : e.budget?.urgency === 'within_48h' ? 1 : 0,
    pacingUrgencyRank(e.pacing),
  );
  const band = Math.max(0, ...eligible.map(urgency));
  let peers = admitted;
  let narrowedByUrgency = false;
  if (band > 0) {
    const urgent = eligible.filter((e) => urgency(e) === band);
    const reset = Math.min(...urgent.map((e) => e.budget!.resetsAtMs!));
    const keys = new Set(urgent.filter((e) => e.budget!.resetsAtMs === reset).map((e) => e.key));
    peers = admitted.filter((c) => keys.has(c.key)).map((c) => ({ ...c, quotaState: 'known' }));
    narrowedByUrgency = peers.length < admitted.length;
  }
  const decision = decideLegacyAutoProvider({ ...input, candidates: peers,
    options: { ...input.options, basis: 'weekly_used', usePacing: false } });
  for (const comparison of decision.evaluations) {
    const original = evaluations.find((e) => e.key === comparison.key)!;
    original.score = comparison.score;
    if (comparison.rank !== undefined) original.rank = comparison.rank;
  }
  if (!decision.ok) return { ...decision, evaluations };
  const chosenEval = evaluations.find((e) => e.key === decision.key)!;
  const chosenPacing = chosenEval.pacing
    ? { ...chosenEval.pacing, ...(narrowedByUrgency && pacingUrgencyRank(chosenEval.pacing) === band && { promoted: true }) }
    : undefined;
  if (chosenPacing) chosenEval.pacing = chosenPacing;
  return {
    ...decision,
    evaluations,
    tier: chosenEval.tier!,
    reason: band > 0 ? 'reset_urgency' : decision.reason,
    ...(chosenPacing && { pacing: chosenPacing }),
    ...(chosenEval.burnPacing && { burnPacing: chosenEval.burnPacing }),
  };
}
