import { activeHelperAutoRules, type HelperAutoRule } from '../../shared/helper-auto-rules';
/**
 * How Auto picks a provider for a fresh helper (#2887, epic #2886,
 * docs/helper-auto-routing.md). Pure and deterministic, with the clock and the
 * rotation state passed in, so a decision can be explained, replayed and tested.
 *
 * Auto balances plan consumption. Reset-aware decisions compare usage against
 * each plan's weekly schedule. Nothing here knows who asked, which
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
import {
  MAX_BURN_PROJECTION_BP, PACING_END_OF_WEEK_MS, PACING_URGENT_END_OF_WEEK_MS,
  type AutoBurnPacingReceipt, type AutoPacingReceipt, type QuotaPacingRatioEstimate,
} from '../../shared/helper-quota-pacing';
import { AUTO_WEEK_MS, computePacingAssessment, isQuotaBp, linearWeeklyTargetBp, toBp } from './helper-quota-pacing';

export const AUTO_COOLDOWN_AUTH_MS = 10 * 60_000;
export const AUTO_COOLDOWN_QUOTA_MS = 30 * 60_000;
export const AUTO_COOLDOWN_AVAILABILITY_MS = 5 * 60_000;

/**
 * The weekly window's length. Both readers name a window `week` only when the
 * provider declares it seven days (Claude's `seven_day`, Codex's 10080 minutes),
 * so this is the provider's figure, not a guess.
 */
export { AUTO_WEEK_MS };

/** Pressures this close (basis points) count as a tie. 0: only an equal reading ties. */
export const AUTO_TIE_BAND_BP = 0;

/**
 * - `weekly_used`: lower weekly percent used wins.
 * - `reset_schedule`: compare usage to the elapsed share of the week. Budget
 *   mode scales the target to each reserve and limits spend-down to steerable
 *   headroom. Legacy comparisons require a valid reset for every measured plan.
 */
export type AutoScoreBasis = 'weekly_used' | 'reset_schedule';

export interface AutoPolicyOptions {
  providerRules?: readonly HelperAutoRule[];
  basis?: AutoScoreBasis;
  tieBandBp?: number;
  /** Enable 5-hour-to-weekly ratio pacing and end-of-week spend-down within reserves (#4770). */
  usePacing?: boolean;
  /** Absent is byte-for-byte legacy behavior. Pending restrictions can enforce admission without enabling urgency. */
  budget?: AutoBudgetRules;
}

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

export interface AutoBurnInput extends Pick<AutoBurnPacingReceipt,
  | 'pool' | 'confidence' | 'peerCoverage' | 'matchedPeerCount' | 'mismatchedPeerCount'
  | 'localFixedRateBpPerHr' | 'localHelperRateBpPerHr' | 'localResidualRateBpPerHr' | 'localTotalRateBpPerHr'
  | 'combinedFixedRateBpPerHr' | 'combinedTotalRateBpPerHr' | 'combinedActiveHelperLoad'> {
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
  /** Fraction (0, 1] of recency-weighted tagged interval time with active fixed work (local-only). */
  fixedDutyCycle?: number;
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
  return linearWeeklyTargetBp(10_000, left);
}

/**
 * How close a candidate is to stalling a helper on its first turn: 2 when any
 * window that counts is near its limit, 1 when only the 5-hour window is past the
 * low mark, otherwise 0. Every source is read, since a peer on the same plan can
 * report 5-hour use this computer hasn't seen.
 */
type QuotaHazard = 0 | 1 | 2;
function quotaHazard(c: AutoCandidate): QuotaHazard {
  const windows = c.budgetQuota?.windows ?? [];
  const highest = (...values: Array<number | undefined>) => Math.max(0, ...values.filter((v): v is number => v !== undefined && Number.isFinite(v)));
  const fiveHour = highest(toBp(c.fiveHour?.usedPercent), c.burnForecast?.effectiveFiveHourUsedBp,
    ...windows.filter((w) => w.name === 'fiveHour').map((w) => w.usedBp));
  const any = highest(fiveHour, toBp(c.weekly?.usedPercent), c.burnForecast?.effectiveUsedBp, ...windows.map((w) => w.usedBp));
  if (c.quotaState === 'near_limit' || c.burnForecast?.peerLimitReached === true || any >= QUOTA_NEAR_LIMIT_PERCENT * 100) return 2;
  return fiveHour >= QUOTA_LOW_PERCENT * 100 ? 1 : 0;
}

function scoreOf(c: AutoCandidate, now: number, basis: AutoScoreBasis): AutoScore {
  const used = weeklyUsed(c);
  if (used === undefined) return { basis: 'unmeasured' };
  const weeklyUsedBp = Math.round(used * 100);
  // Excluded, or without a usable state: the reading is kept, but nothing ranks on it.
  if (tierOf(c) === 'unmeasured' || tierOf(c) === 'last_resort') return { basis: 'unmeasured', weeklyUsedBp };
  if (basis === 'weekly_used') return { basis, weeklyUsedBp, pressureBp: weeklyUsedBp };
  const phase = cyclePhaseBp(c, now)!;
  return { basis, weeklyUsedBp, cyclePhaseBp: phase, targetBp: phase, pressureBp: weeklyUsedBp - phase };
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
  // Active rules are ordered fallbacks: the first whose provider has an admitted
  // candidate applies. With none admitted, the ordinary decision above stands.
  for (const rule of activeHelperAutoRules(input.options?.providerRules ?? [], input.now)) {
    const eligible = decision.evaluations.filter((e) => !e.excluded && e.provider === rule.provider);
    if (!eligible.length) continue;
    // Reuse the ordinary comparison only within admitted candidates of the preferred provider,
    // and only among its safest ones: weekly room never makes up for a pool about to stall.
    const eligibleKeys = new Set(eligible.map((e) => e.key));
    const hazards = new Map(input.candidates.filter((c) => eligibleKeys.has(c.key)).map((c) => [c.key, quotaHazard(c)]));
    const safest = Math.min(...hazards.values());
    const keys = new Set([...hazards].filter(([, hazard]) => hazard === safest).map(([key]) => key));
    const preferred = decideLegacyAutoProvider({ ...input, candidates: input.candidates.filter((c) => keys.has(c.key)).map((c) => ({ ...c,
      quotaState: eligible.find((e) => e.key === c.key)!.tier === 'low' ? 'low' : c.quotaState === 'near_limit' ? 'known' : c.quotaState })),
      options: { ...input.options, usePacing: false } });
    if (!preferred.ok) continue;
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
  return decision;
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

function validForecastUsage(burn: AutoBurnInput): boolean {
  return (burn.effectiveUsedBp === undefined || isQuotaBp(burn.effectiveUsedBp))
    && (burn.effectiveFiveHourUsedBp === undefined || isQuotaBp(burn.effectiveFiveHourUsedBp));
}

function assessCandidatePacing(
  c: AutoCandidate,
  now: number,
  ceilingBp: number,
  weeklyOnlyMode: 'linear' | 'legacy',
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
    weeklyOnlyMode,
    fiveHour,
    ratio: c.pacingRatio,
  });
}

/**
 * Lower pressure wins. Credit only slack we can steer. A binding short-window
 * cap can strand more than the linear gap, but the two estimates overlap.
 * Never credit a held pool or turn ahead-of-schedule use into a spend-down.
 */
function resetPressureBp(
  usedBp: number,
  targetBp: number,
  fiveHourLow: boolean,
  pacing: AutoPacingReceipt | undefined,
  steerableHeadroomBp: number,
): number {
  if (fiveHourLow) return usedBp;
  const gap = targetBp - usedBp;
  if (gap <= 0) return usedBp - targetBp;
  if (steerableHeadroomBp === 0) return 0;
  // Bound extra short-window credit by the gap itself so crossing the
  // linear target by one bp cannot suddenly award a large ratio bonus.
  const extraRisk = pacing?.mode === 'five_hour_ratio' ? Math.max(0, pacing.atRiskWeeklyBp - gap) : 0;
  return -Math.min(steerableHeadroomBp, gap + Math.min(gap, extraRisk));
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
  const fixedRate = bf.activeFixedCount === 0 ? 0 : bf.combinedFixedRateBpPerHr;
  let projectedFixedRaw = 0;
  if (fixedRate !== null && fixedRate > 0) {
    const dutyCycle = typeof bf.fixedDutyCycle === 'number' && Number.isFinite(bf.fixedDutyCycle) && bf.fixedDutyCycle > 0
      ? Math.min(1, bf.fixedDutyCycle)
      : 1;
    const activeFixedRate = fixedRate * dutyCycle;
    const autoWeekHours = AUTO_WEEK_MS / 3_600_000;
    const fixedActiveHorizonHours = 24;
    const fixedEvidenceHours = 4;
    const nearHours = Math.min(hoursLeft, fixedActiveHorizonHours);
    const farHours = Math.max(0, hoursLeft - fixedActiveHorizonHours);
    const elapsedHours = Math.max(0, autoWeekHours - hoursLeft);
    // Multi-day tails cannot extrapolate an active-only burst faster than the
    // observed wall-clock epoch average; near-term active projection ramps smoothly
    // with how many active-rate hours of actual usage exist in this epoch.
    const observedWallRate = effectiveWeeklyUsedBp / Math.max(elapsedHours, fixedActiveHorizonHours);
    const farRate = Math.min(activeFixedRate, observedWallRate);
    const evidenceHours = activeFixedRate > 0 ? effectiveWeeklyUsedBp / activeFixedRate : 0;
    const evidenceWeight = Math.min(1, evidenceHours / fixedEvidenceHours);
    const nearRate = farRate + evidenceWeight * (activeFixedRate - farRate);
    projectedFixedRaw = Math.max(0, Math.round(nearRate * nearHours + farRate * farHours));
  }
  const projectedFixedToResetBp = Math.min(usableWeeklyBp, projectedFixedRaw);
  const steerableHeadroomBp = Math.max(0, usableWeeklyBp - projectedFixedToResetBp);
  const demotedNoSteerableHeadroom = steerableHeadroomBp <= 0;

  // Diagnostic only: what if today's total rate persisted? Helper work can be
  // redirected on the next decision, so this extrapolation never ranks pools.
  const totalRate = bf.combinedTotalRateBpPerHr!;
  const projectedUsedAtResetBp = Math.min(MAX_BURN_PROJECTION_BP,
    effectiveWeeklyUsedBp + Math.max(0, Math.round(totalRate * hoursLeft)));
  const projectedSurplusBp = Math.max(0, ceilingBp - projectedUsedAtResetBp);
  const projectedOvershootBp = Math.max(0, projectedUsedAtResetBp - ceilingBp);

  const coastScoreBp = resetPressureBp(
    effectiveWeeklyUsedBp, linearWeeklyTargetBp(ceilingBp, leftMs!),
    effectiveFiveHourUsedBp !== undefined && effectiveFiveHourUsedBp >= QUOTA_LOW_PERCENT * 100,
    pacing, steerableHeadroomBp,
  );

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

/** The lightest of the tied candidates, taking turns between those that are equally light. */
function breakTie(
  tied: readonly AutoEvaluation[],
  bandBp: number,
  cursors: AutoPolicyInput['cursors'],
  loadOf: (e: AutoEvaluation) => number,
): { chosen: AutoEvaluation; tie: AutoTie } {
  const lightest = Math.min(...tied.map(loadOf));
  const light = tied.filter((e) => loadOf(e) === lightest);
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
  return { chosen, tie };
}

/** `hazards` is passed by budget decisions, whose own reserve can admit what this comparison would exclude. */
function decideLegacyAutoProvider(input: AutoPolicyInput, hazards?: ReadonlyMap<string, QuotaHazard>): AutoDecision {
  const { now, candidates, cursors } = input;
  const usePacing = input.options?.usePacing === true;
  const bandBp = Math.max(0, input.options?.tieBandBp ?? AUTO_TIE_BAND_BP);
  const measured = candidates.filter((c) => tierOf(c) !== 'unmeasured' && tierOf(c) !== 'last_resort');
  const wanted = input.options?.basis ?? 'weekly_used';
  const basis: AutoScoreBasis = wanted === 'reset_schedule' && measured.every((c) => cyclePhaseBp(c, now) !== undefined) ? 'reset_schedule' : 'weekly_used';
  const resetByKey = new Map(candidates.map((c) => [c.key, c.weekly?.resetsAtMs ?? Infinity]));

  const evaluations: AutoEvaluation[] = candidates.map((c) => {
    const base = { key: c.key, provider: c.provider, verified: c.verified, load: c.load, score: scoreOf(c, now, basis) };
    if (c.quotaState === 'exhausted') return { ...base, excluded: 'quota_exhausted' as const, ...(c.quotaLimitingWindow && { blockingWindow: c.quotaLimitingWindow }) };
    if (c.quotaState === 'near_limit') return { ...base, excluded: 'quota_near_limit' as const, ...(c.quotaLimitingWindow && { blockingWindow: c.quotaLimitingWindow }) };
    const tier = tierOf(c);
    const pacing = usePacing && (tier === 'headroom' || tier === 'low')
      ? assessCandidatePacing(c, now, QUOTA_NEAR_LIMIT_PERCENT * 100, 'legacy')
      : undefined;
    const used = weeklyUsed(c);
    const burnPacing = c.burnForecast && validForecastUsage(c.burnForecast) && used !== undefined && (tier === 'headroom' || tier === 'low')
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

  const order = (e: AutoEvaluation) => {
    const hazard = hazards?.get(e.key) ?? 0;
    return AUTO_TIERS.indexOf(e.tier!) * 8 + (hazard === 2 ? 4 : 0) + (e.verified ? 0 : 2) + (hazard === 1 ? 1 : 0);
  };
  const ranked = [...pool].sort((a, b) => order(a) - order(b) || (a.score.pressureBp ?? 0) - (b.score.pressureBp ?? 0) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  ranked.forEach((e, i) => { e.rank = i; });
  const best = ranked[0];
  const group = ranked.filter((e) => order(e) === order(best));
  const tied = best.tier === 'unmeasured' || best.tier === 'last_resort'
    ? group
    : group.filter((e) => (e.score.pressureBp ?? 0) - (best.score.pressureBp ?? 0) <= bandBp);

  const { chosen, tie } = breakTie(tied, bandBp, cursors, (e) => e.load);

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
  const bandBp = Math.max(0, input.options?.tieBandBp ?? AUTO_TIE_BAND_BP);
  const invalid = rules.mode === 'invalid' || AUTO_RESERVE_PROVIDERS.some((p) => !isRetainedPercent(autoReserve(rules.reserves, p)));
  const evaluations: AutoEvaluation[] = [];
  const admitted: AutoCandidate[] = [];
  const hazards = new Map<string, QuotaHazard>();
  const fiveHourHeld = new Set<string>();
  const nearLimitHeld = new Set<string>();
  for (const c of input.candidates) {
    const e: AutoEvaluation = { key: c.key, provider: c.provider, verified: c.verified, load: c.load,
      score: scoreOf(c, input.now, 'weekly_used') };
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
    const provider = AUTO_RESERVE_PROVIDERS.find((p) => p === c.provider);
    const retained = provider ? autoReserve(rules.reserves, provider) : undefined;
    e.budget = { mode: rules.mode, ...(retained !== undefined && { retainedPercent: retained, ceilingBp: 10_000 - retained * 100 }),
      urgency: 'none', forecast: 'unavailable' };
    // A fully retained plan has no trial budget even without a first reading.
    if (c.untried && e.budget.ceilingBp === 0) {
      e.excluded = 'auto_reserve'; e.budget.block = 'observed_reserve'; continue;
    }
    if (!Number.isFinite(input.now) || (c.burnForecast && !validForecastUsage(c.burnForecast))) {
      e.excluded = 'quota_incomplete'; e.budget.block = 'incomplete_quota'; continue;
    }
    if (c.untried && provider) {
      e.tier = 'unmeasured'; e.score = { basis: 'unmeasured' }; admitted.push({ ...c, quotaState: 'unknown' }); continue;
    }
    if (!provider || !quota || !quota.complete || c.quotaState === 'unknown'
      || !Number.isFinite(quota.asOfMs) || quota.asOfMs! > input.now || input.now - quota.asOfMs! > QUOTA_STALE_MS
      || !quota.windows.length || quota.windows.some((w) => !isQuotaBp(w.usedBp)
        || (w.resetsAtMs !== undefined && (!Number.isFinite(w.resetsAtMs) || w.resetsAtMs <= input.now)))) {
      e.excluded = 'quota_incomplete'; e.budget.block = 'incomplete_quota'; continue;
    }
    const ceiling = e.budget.ceilingBp!;
    const observedChecks = quota.windows.map((w) => ({
      name: w.name, resetsAtMs: w.resetsAtMs,
      pressure: w.name === 'weekly' ? Math.max(w.usedBp!, c.burnForecast?.effectiveUsedBp ?? 0) : w.usedBp!,
    }));
    // A short-window reading from either the local plan or a shared peer
    // constrains admission even if the other source has no such window.
    const localFive = toBp(c.fiveHour?.usedPercent);
    const peerFive = c.burnForecast?.effectiveFiveHourUsedBp;
    if (localFive !== undefined || peerFive !== undefined) {
      observedChecks.push({ name: 'fiveHour', pressure: Math.max(localFive ?? 0, peerFive ?? 0),
        resetsAtMs: c.fiveHour?.resetsAtMs ?? undefined });
    }
    const observedBlocker = tightestWindow(observedChecks.filter((w) => w.pressure >= ceiling));
    if (observedBlocker) {
      e.excluded = 'auto_reserve';
      e.budget.block = 'observed_reserve';
      e.budget.blockingWindow = observedBlocker.name;
      e.blockingWindow = budgetWindowToQuotaName(observedBlocker.name, c.quotaLimitingWindow);
      continue;
    }
    const weekly = tightestWindow(observedChecks.filter((w) => w.name === 'weekly'));
    const effectiveWeeklyBp = weekly?.pressure;
    const effectiveFiveHourBp = tightestWindow(observedChecks.filter((w) => w.name === 'fiveHour'))?.pressure;
    const fiveHourLow = effectiveFiveHourBp !== undefined && effectiveFiveHourBp >= QUOTA_LOW_PERCENT * 100;
    if (fiveHourLow) fiveHourHeld.add(c.key);
    const hazard = quotaHazard(c);
    hazards.set(c.key, hazard);
    // Only a reserve under 5% admits one of these.
    if (hazard === 2) nearLimitHeld.add(c.key);
    const left = weekly?.resetsAtMs === undefined ? undefined : weekly.resetsAtMs - input.now;
    if (effectiveWeeklyBp !== undefined) e.budget.usableBp = Math.max(0, ceiling - effectiveWeeklyBp);
    if (left !== undefined && left > 0 && left <= AUTO_WEEK_MS) {
      e.budget.resetsAtMs = weekly!.resetsAtMs;
      if (rules.mode === 'reset_aware' && c.verified && !c.fiveHour?.unreadable && !fiveHourLow && e.budget.usableBp! > 0) {
        e.budget.urgency = left <= PACING_URGENT_END_OF_WEEK_MS ? 'within_24h' : left <= PACING_END_OF_WEEK_MS ? 'within_48h' : 'none';
      }
    }
    if (input.options?.usePacing === true && rules.mode === 'reset_aware') {
      const pacing = assessCandidatePacing(c, input.now, ceiling, 'linear', effectiveWeeklyBp, effectiveFiveHourBp);
      if (pacing) e.pacing = pacing;
    }
    if (c.burnForecast && effectiveWeeklyBp !== undefined) {
      const pacingForBurn = e.pacing ?? assessCandidatePacing(c, input.now, ceiling, 'linear', effectiveWeeklyBp, effectiveFiveHourBp);
      const burnPacing = buildBurnPacingReceipt(c, input.now, ceiling, pacingForBurn, effectiveWeeklyBp, effectiveFiveHourBp);
      if (burnPacing) e.burnPacing = burnPacing;
    }
    const low = hazard === 2 || observedChecks.some((w) => w.pressure >= QUOTA_LOW_PERCENT * 100);
    const measured = effectiveWeeklyBp !== undefined && weeklyUsed(c) !== undefined;
    e.tier = low ? 'low' : measured ? 'headroom' : 'unmeasured';
    if (!measured) e.score = { basis: 'unmeasured' };
    if (measured && rules.mode === 'reset_aware') {
      // A missing or implausible reset earns no calendar credit. It must not
      // cancel valid schedules for other pools or discard peer observations.
      if (e.budget.resetsAtMs !== undefined) {
        const leftMs = e.budget.resetsAtMs - input.now;
        const targetBp = linearWeeklyTargetBp(ceiling, leftMs);
        e.score = {
          basis: 'reset_schedule', weeklyUsedBp: effectiveWeeklyBp,
          cyclePhaseBp: linearWeeklyTargetBp(10_000, leftMs), targetBp,
          pressureBp: resetPressureBp(effectiveWeeklyBp, targetBp, fiveHourLow, e.pacing, ceiling - effectiveWeeklyBp),
        };
      } else {
        e.score = { basis: 'weekly_used', weeklyUsedBp: effectiveWeeklyBp, pressureBp: effectiveWeeklyBp };
      }
    }
    // Admission has already enforced the user's configured reserve. Do not reapply legacy's different 95% reserve.
    admitted.push({ ...c, quotaState: low ? 'low' : 'known' });
  }

  const eligible = evaluations.filter((e) => !e.excluded);
  const measured = eligible.filter((e) => e.score.basis !== 'unmeasured');
  const allQualifiedBurnPacing = measured.every((e) =>
    e.score.basis === 'reset_schedule' && e.burnPacing?.confidence === 'qualified' && e.burnPacing.coastScoreBp !== undefined);
  const unreadable = new Set(admitted.filter((c) => c.fiveHour?.unreadable).map((c) => c.key));
  // Missing resets still use the reset-aware tiers with usage-only pressure.
  // Keep ordinary tiers for unmeasured fallbacks and reserve-only decisions.
  // A pool near its limit never holds back a trial of an untried one.
  const tryUnmeasured = eligible.some((e) => e.tier === 'unmeasured') && (measured.every((e) => nearLimitHeld.has(e.key))
    || (!allQualifiedBurnPacing && !measured.some((e) => e.tier === 'headroom'
      || (!nearLimitHeld.has(e.key) && !unreadable.has(e.key) && e.score.pressureBp! < 0))));
  if (rules.mode !== 'reset_aware' || measured.length === 0 || tryUnmeasured) {
    const decision = decideLegacyAutoProvider({ ...input, candidates: admitted,
      options: { ...input.options, basis: 'weekly_used', usePacing: false } }, hazards);
    for (const comparison of decision.evaluations) {
      const original = evaluations.find((e) => e.key === comparison.key)!;
      original.score = comparison.score;
      if (comparison.rank !== undefined) original.rank = comparison.rank;
    }
    if (!decision.ok) return { ...decision, evaluations };
    const chosen = evaluations.find((e) => e.key === decision.key)!;
    return { ...decision, evaluations, tier: chosen.tier!, ...(chosen.burnPacing && { burnPacing: chosen.burnPacing }) };
  }

  // A dropped short-window bucket can still be admitted on observed usage.
  // Give it no reset advantage over any other pool, even with a burn history.
  const commonTarget = Math.min(...measured.map((e) => e.score.targetBp ?? 0));
  // A known lack of steerable headroom still demotes a pool when another
  // forecast is cold. Otherwise compare fixed projections only like for like.
  for (const e of measured) {
    const burn = e.burnPacing;
    if (burn && (allQualifiedBurnPacing || burn.demotedNoSteerableHeadroom)) {
      burn.usedForRanking = true;
      if (e.score.basis === 'reset_schedule') e.score.pressureBp = burn.coastScoreBp!;
    }
    if (unreadable.has(e.key)) {
      e.score.pressureBp = Math.max(e.score.pressureBp!, e.score.weeklyUsedBp! - commonTarget);
      if (burn?.usedForRanking) burn.coastScoreBp = e.score.pressureBp;
    }
  }
  // A pool near its limit ranks behind every other. Then verified mappings rank
  // first, with or without forecasts. Within each group prefer normal pools,
  // then short-window holds, then fixed exhaustion.
  const subTier = (e: AutoEvaluation): number => {
    const held = fiveHourHeld.has(e.key);
    return (nearLimitHeld.has(e.key) ? 6 : 0) + (e.verified ? 0 : 3) + (e.burnPacing?.demotedNoSteerableHeadroom ? 2 : held ? 1 : 0);
  };
  const ranked = [...measured].sort((a, b) =>
    subTier(a) - subTier(b)
    || (a.score.pressureBp! - b.score.pressureBp!)
    || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  ranked.forEach((e, i) => { e.rank = i; });
  const best = ranked[0];
  const group = ranked.filter((e) => subTier(e) === subTier(best));
  const tied = group.filter((e) => e.score.pressureBp! - best.score.pressureBp! <= bandBp);
  const { chosen, tie } = breakTie(tied, bandBp, input.cursors,
    (e) => allQualifiedBurnPacing ? e.burnPacing!.combinedActiveHelperLoad : e.load);

  const canPromote = chosen.verified && !unreadable.has(chosen.key) && !fiveHourHeld.has(chosen.key) && !chosen.burnPacing?.demotedNoSteerableHeadroom;
  const reset = chosen.budget?.resetsAtMs;
  const earlier = reset !== undefined && group.some((e) => (e.budget?.resetsAtMs ?? 0) > reset);
  const beatLowerUsed = group.some((e) => e.score.weeklyUsedBp! < chosen.score.weeklyUsedBp!);
  if (chosen.pacing && canPromote && tied.length < measured.length && (allQualifiedBurnPacing || earlier)) {
    chosen.pacing = { ...chosen.pacing, promoted: true };
  }
  const reason: HelperRoutingReason = tie.cursorKey ? 'fair_rotation'
    : tie.byLoad ? 'lower_load'
      : group.length < measured.length ? 'better_quota_tier'
        : !allQualifiedBurnPacing && canPromote && chosen.budget!.urgency !== 'none' ? 'reset_urgency'
          : input.candidates.length === 1 ? 'only_candidate'
            : canPromote && beatLowerUsed && chosen.score.pressureBp! < 0 ? 'pacing_end_of_week'
              : 'lower_pressure';
  return {
    ok: true, key: chosen.key, provider: chosen.provider, reason,
    basis: measured.some((e) => e.score.basis === 'reset_schedule') ? 'reset_schedule' : 'weekly_used',
    tier: chosen.tier!, evaluations, tie,
    ...(chosen.pacing && { pacing: chosen.pacing }),
    ...(chosen.burnPacing && { burnPacing: chosen.burnPacing }),
  };
}
