/**
 * Quota pacing and 5-hour-to-weekly ratio learning (#4770, docs/auto-quota-pacing.md).
 *
 * Passively observes token-free quota readings already recorded by `provider-quota`
 * and `recordQuotaSample`, learning per-(provider, plan, modelGroup) ratios as
 * recency-weighted `sum(Δ5h) / sum(Δweekly)` over same-window pairs once at least
 * 50 percentage points of 5-hour movement have been observed (docs/auto-quota-window-ratios.md).
 *
 * The tracker stays deterministic; the shared service persists learned deltas atomically with quota history.
 */

import {
  antigravityBucketWindowName,
  antigravityGroupForModel,
  parseFiniteMs,
  QUOTA_LOW_PERCENT,
  type QuotaView,
} from '../../shared/helper-routing';
import { providerDescriptor } from '../../shared/providers/descriptors';
import {
  AUTO_FIVE_HOUR_MS,
  DEFAULT_FIVE_HOUR_WINDOWS_PER_WEEK,
  MIN_LEARNED_FIVE_HOUR_DELTA_BP,
  PACING_END_OF_WEEK_MS,
  PACING_URGENT_END_OF_WEEK_MS,
  PACING_COHORT_RETENTION_MS,
  PACING_MAX_COHORTS,
  PACING_MAX_PAIRS,
  normalizePacingCohorts,
  type PersistedPacingCohort,
  type AutoPacingReceipt,
  type AutoPacingUrgency,
  type QuotaPacingRatioEstimate,
} from '../../shared/helper-quota-pacing';
import { QuotaReadingSeries } from './quota-reading-series';

export { AUTO_FIVE_HOUR_MS };

export const AUTO_WEEK_MS = 7 * 24 * 60 * 60_000;

export function isQuotaBp(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 10_000;
}

/** Cumulative budget at a constant pace. Invalid inputs earn no calendar credit. */
export function linearWeeklyTargetBp(ceilingBp: number, leftMs: number): number {
  if (!isQuotaBp(ceilingBp) || !Number.isFinite(leftMs) || leftMs <= 0 || leftMs > AUTO_WEEK_MS) return 0;
  return Math.round(ceilingBp * (AUTO_WEEK_MS - leftMs) / AUTO_WEEK_MS);
}

const RATIO_HALF_LIFE_MS = 14 * 24 * 60 * 60_000;
const MIN_RATIO = 0.5;
const MAX_RATIO = 33.6;
const HIGH_UTILIZATION_THRESHOLD = 0.75;
const MEDIUM_UTILIZATION_THRESHOLD = 0.5;

interface ReadingSnapshot {
  asOfMs: number;
  weeklyUsedBp: number;
  weeklyResetsAtMs: number;
  fiveHourUsedBp: number;
  fiveHourResetsAtMs: number;
}

interface DeltaPair {
  atMs: number;
  delta5hBp: number;
  deltaWeeklyBp: number;
}

interface CohortState {
  provider: string;
  plan: string;
  modelGroup: string;
  pairs: DeltaPair[];
  touchedAtMs: number;
}

/** A percent used, in basis points. Undefined for one outside 0 to 100. */
export function toBp(percent: number | null | undefined): number | undefined {
  return typeof percent === 'number' && Number.isFinite(percent) && percent >= 0 && percent <= 100
    ? Math.round(percent * 100)
    : undefined;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function cohortKey(provider: string, plan: string, modelGroup: string): string {
  return JSON.stringify([provider, plan, modelGroup]);
}

function normalizePlan(plan: string | undefined): string {
  return plan && plan.trim() ? plan.trim() : 'unknown';
}

function normalizeGroup(group: string | undefined): string {
  return group && group.trim() ? group.trim() : 'default';
}

interface ExtractedGroupReading {
  modelGroup: string;
  snapshot: ReadingSnapshot;
}

/**
 * Extract per-model-group (weekly, 5h) pairs from a QuotaView.
 * For Antigravity, pairs buckets strictly within each `group` so ratios never leak across groups.
 * Plans with no 5-hour window yield nothing here (no ratio is learned or applied).
 */
function extractReadings(provider: string, quota: QuotaView): ExtractedGroupReading[] {
  if (quota.state === 'unknown') return [];
  const asOfMs = parseFiniteMs(quota.asOf);
  if (asOfMs === undefined) return [];

  if (providerDescriptor(provider)?.helperRouting.quotaPools && quota.buckets?.length) {
    const byGroup = new Map<string, { week?: { usedBp: number; resetsAtMs: number }; five?: { usedBp: number; resetsAtMs: number } }>();
    for (const bucket of quota.buckets) {
      const kind = antigravityBucketWindowName(bucket.window);
      if (!kind) continue;
      const usedBp = toBp(bucket.usedPercent);
      const resetsAtMs = parseFiniteMs(bucket.resetsAt);
      if (usedBp === undefined || resetsAtMs === undefined || resetsAtMs <= asOfMs) continue;
      const group = normalizeGroup(bucket.group);
      const slot = byGroup.get(group) ?? {};
      const key = kind === 'week' ? 'week' : 'five';
      const prev = slot[key];
      if (!prev || usedBp > prev.usedBp || (usedBp === prev.usedBp && resetsAtMs > prev.resetsAtMs)) {
        slot[key] = { usedBp, resetsAtMs };
      }
      byGroup.set(group, slot);
    }
    const out: ExtractedGroupReading[] = [];
    for (const [modelGroup, slot] of byGroup.entries()) {
      if (!slot.week || !slot.five) continue;
      out.push({
        modelGroup,
        snapshot: {
          asOfMs,
          weeklyUsedBp: slot.week.usedBp,
          weeklyResetsAtMs: slot.week.resetsAtMs,
          fiveHourUsedBp: slot.five.usedBp,
          fiveHourResetsAtMs: slot.five.resetsAtMs,
        },
      });
    }
    return out;
  }

  const weeklyUsedBp = toBp(quota.weekly?.usedPercent);
  const weeklyResetsAtMs = parseFiniteMs(quota.weekly?.resetsAt);
  const fiveHourUsedBp = toBp(quota.fiveHour?.usedPercent);
  const fiveHourResetsAtMs = parseFiniteMs(quota.fiveHour?.resetsAt);
  if (weeklyUsedBp === undefined || weeklyResetsAtMs === undefined || fiveHourUsedBp === undefined || fiveHourResetsAtMs === undefined) {
    return [];
  }
  if (weeklyResetsAtMs <= asOfMs || fiveHourResetsAtMs <= asOfMs) return [];
  return [{
    modelGroup: 'default',
    snapshot: { asOfMs, weeklyUsedBp, weeklyResetsAtMs, fiveHourUsedBp, fiveHourResetsAtMs },
  }];
}

/**
 * Pick the Antigravity model group backing the routed model (or the tightest 5-hour
 * bucket when unmapped), or `default` for non-bucket providers.
 */
export function primaryPacingModelGroup(provider: string, quota: QuotaView, model?: string): string {
  if (!providerDescriptor(provider)?.helperRouting.quotaPools || !quota.buckets?.length) return 'default';
  const matched = model ? antigravityGroupForModel(model, quota.buckets) : undefined;
  if (matched) return normalizeGroup(matched);
  let best: { group: string; usedBp: number; resetsAtMs: number } | undefined;
  for (const bucket of quota.buckets) {
    if (antigravityBucketWindowName(bucket.window) !== '5h') continue;
    const usedBp = toBp(bucket.usedPercent);
    const resetsAtMs = parseFiniteMs(bucket.resetsAt) ?? 0;
    if (usedBp === undefined) continue;
    if (!best || usedBp > best.usedBp || (usedBp === best.usedBp && resetsAtMs > best.resetsAtMs)) {
      best = { group: normalizeGroup(bucket.group), usedBp, resetsAtMs };
    }
  }
  return best?.group ?? 'default';
}

/**
 * True when an Antigravity candidate's scoped bucket group carries a 5-hour bucket
 * whose reading was dropped as null, malformed, stale, or expired by `classifyQuota`
 * or `antigravityAutoQuota`. A failed or expired 5-hour read is never proof that
 * the plan has no 5-hour window.
 */
export function hasUnusableAntigravityFiveHourBucket(provider: string, quota: QuotaView, model?: string): boolean {
  if (!providerDescriptor(provider)?.helperRouting.quotaPools) return false;
  const unusableGroups = quota.unusableFiveHourGroups ?? [];
  const allBuckets = quota.buckets ?? [];
  const groupEntries = [
    ...allBuckets.map((b) => ({ group: b.group, ...(b.models && { models: b.models }) })),
    ...unusableGroups.map((group) => ({ group })),
  ];
  const targetGroup = model && groupEntries.length > 0
    ? antigravityGroupForModel(model, groupEntries)
    : undefined;
  if (targetGroup) {
    if (unusableGroups.includes(targetGroup)) return true;
    return !quota.fiveHour && allBuckets.some((b) => b.group === targetGroup && antigravityBucketWindowName(b.window) === '5h');
  }
  if (unusableGroups.length > 0) return true;
  return !quota.fiveHour && allBuckets.some((b) => antigravityBucketWindowName(b.window) === '5h');
}

export class QuotaPacingTracker {
  private readonly cohorts = new Map<string, CohortState>();
  /** Each cohort's previous weekly and 5-hour readings. Per tracker, and never persisted. */
  private readonly readings = new QuotaReadingSeries();

  constructor(cohorts: readonly PersistedPacingCohort[] = [], now = Date.now()) {
    for (const cohort of normalizePacingCohorts(cohorts, now)) {
      this.cohorts.set(cohortKey(cohort.provider, cohort.plan, cohort.modelGroup), { ...cohort });
    }
  }

  /** Last readings are deliberately omitted: a restart must not invent an interval across downtime. */
  exportCohorts(now = Date.now()): PersistedPacingCohort[] {
    this.prune(now);
    return normalizePacingCohorts([...this.cohorts.values()], now);
  }

  private prune(now: number): void {
    for (const [key, state] of this.cohorts) {
      state.pairs = state.pairs.filter((p) => p.atMs <= now && p.atMs >= now - PACING_COHORT_RETENTION_MS).slice(-PACING_MAX_PAIRS);
      if (state.touchedAtMs < now - PACING_COHORT_RETENTION_MS) this.forget(key);
    }
  }

  private forget(key: string): void {
    this.cohorts.delete(key);
    this.readings.forget(key);
  }

  observe(provider: string, quota: QuotaView, plan?: string, now = Date.now()): void {
    this.prune(now);
    const normalizedPlan = normalizePlan(plan);
    for (const { modelGroup, snapshot } of extractReadings(provider, quota)) {
      const key = cohortKey(provider, normalizedPlan, modelGroup);
      let state = this.cohorts.get(key);
      if (!state) {
        if (this.cohorts.size >= PACING_MAX_COHORTS) {
          let oldestKey: string | undefined;
          let oldestAt = Infinity;
          for (const [k, v] of this.cohorts.entries()) {
            if (v.touchedAtMs < oldestAt) { oldestAt = v.touchedAtMs; oldestKey = k; }
          }
          if (oldestKey !== undefined) this.forget(oldestKey);
        }
        state = { provider, plan: normalizedPlan, modelGroup, pairs: [], touchedAtMs: now };
        this.cohorts.set(key, state);
      }
      // Identical or older timestamps add nothing, so calling from both provider-quota and recordQuotaSample is idempotent.
      const deltas = this.readings.recordTogether(key, snapshot.asOfMs, {
        weekly: { usedBp: snapshot.weeklyUsedBp, resetsAtMs: snapshot.weeklyResetsAtMs },
        fiveHour: { usedBp: snapshot.fiveHourUsedBp, resetsAtMs: snapshot.fiveHourResetsAtMs },
      });
      if (!deltas) continue;
      state.touchedAtMs = Math.max(state.touchedAtMs, now);
      const { weekly, fiveHour } = deltas;
      if (weekly?.sameWindow && fiveHour?.sameWindow) {
        const delta5hBp = fiveHour.deltaBp ?? 0;
        const deltaWeeklyBp = weekly.deltaBp ?? 0;
        if (delta5hBp >= 0 && deltaWeeklyBp >= 0 && (delta5hBp > 0 || deltaWeeklyBp > 0)) {
          state.pairs.push({ atMs: snapshot.asOfMs, delta5hBp, deltaWeeklyBp });
          if (state.pairs.length > PACING_MAX_PAIRS) {
            state.pairs.splice(0, state.pairs.length - PACING_MAX_PAIRS);
          }
        }
      }
    }
  }

  ratioFor(provider: string, plan?: string, modelGroup?: string, now = Date.now()): QuotaPacingRatioEstimate {
    const normalizedPlan = normalizePlan(plan);
    const normalizedGroup = normalizeGroup(modelGroup);
    const state = this.cohorts.get(cohortKey(provider, normalizedPlan, normalizedGroup));
    const recent = (state?.pairs ?? []).filter((p) => p.atMs <= now && now - p.atMs <= PACING_COHORT_RETENTION_MS);
    let observedFiveHourBp = 0;
    let weighted5h = 0;
    let weightedWeekly = 0;
    for (const pair of recent) {
      observedFiveHourBp += pair.delta5hBp;
      const weight = 2 ** (-(now - pair.atMs) / RATIO_HALF_LIFE_MS);
      weighted5h += pair.delta5hBp * weight;
      weightedWeekly += pair.deltaWeeklyBp * weight;
    }
    if (observedFiveHourBp >= MIN_LEARNED_FIVE_HOUR_DELTA_BP && weightedWeekly > 0) {
      return {
        ratio: round2(clamp(weighted5h / weightedWeekly, MIN_RATIO, MAX_RATIO)),
        source: 'learned',
        observedFiveHourBp,
        pairs: recent.length,
        plan: normalizedPlan,
        modelGroup: normalizedGroup,
      };
    }
    return {
      ratio: DEFAULT_FIVE_HOUR_WINDOWS_PER_WEEK,
      source: 'default',
      observedFiveHourBp,
      pairs: recent.length,
      plan: normalizedPlan,
      modelGroup: normalizedGroup,
    };
  }

  clear(): void {
    this.cohorts.clear();
    this.readings.clear();
  }
}

export interface PacingAssessmentInput {
  now: number;
  /** Active admission ceiling in basis points (e.g. `10000 - reserve*100` in budget mode, or `9500` in legacy mode). */
  ceilingBp: number;
  weekly?: { usedBp: number; resetsAtMs: number };
  /** Absent for plans with no 5-hour window (weekly-only degradation). */
  fiveHour?: { usedBp: number; resetsAtMs?: number };
  /** True when a 5-hour window is known to exist but its reading failed or expired; never treated as weekly-only. */
  fiveHourUnreadable?: boolean;
  /** Without a budget, preserve the original full-week share and 48-hour gate. */
  weeklyOnlyMode?: 'legacy' | 'linear';
  ratio?: QuotaPacingRatioEstimate;
}

/**
 * Assess whether a candidate's leftover weekly allowance is at risk of expiring unused
 * before its weekly reset, strictly within `ceilingBp` and never promoting a nearly spent
 * 5-hour window.
 */
export function computePacingAssessment(input: PacingAssessmentInput): AutoPacingReceipt | undefined {
  const { now, ceilingBp, weekly, fiveHour, fiveHourUnreadable } = input;
  if (fiveHourUnreadable || !Number.isFinite(now) || !isQuotaBp(ceilingBp)) return undefined;
  if (!weekly || !isQuotaBp(weekly.usedBp) || !Number.isFinite(weekly.resetsAtMs)) return undefined;
  const leftMs = weekly.resetsAtMs - now;
  if (leftMs <= 0 || leftMs > AUTO_WEEK_MS) return undefined;
  const usableWeeklyBp = Math.max(0, Math.round(ceilingBp - weekly.usedBp));

  if (fiveHour !== undefined) {
    if (!isQuotaBp(fiveHour.usedBp)) return undefined;
    const estimate = input.ratio ?? {
      ratio: DEFAULT_FIVE_HOUR_WINDOWS_PER_WEEK,
      source: 'default' as const,
      observedFiveHourBp: 0,
      pairs: 0,
      plan: 'unknown',
      modelGroup: 'default',
    };
    if (!Number.isFinite(estimate.ratio) || !Number.isFinite(estimate.observedFiveHourBp)) return undefined;
    const ratio = clamp(estimate.ratio, MIN_RATIO, MAX_RATIO);
    const currentFiveHourUsableBp = Math.max(0, ceilingBp - fiveHour.usedBp);
    const futureMs = fiveHour.resetsAtMs !== undefined && Number.isFinite(fiveHour.resetsAtMs) && fiveHour.resetsAtMs > now
      ? Math.max(0, weekly.resetsAtMs - fiveHour.resetsAtMs)
      : Math.max(0, leftMs - AUTO_FIVE_HOUR_MS);
    const remainingWindows = (ceilingBp > 0 ? currentFiveHourUsableBp / ceilingBp : 0) + (futureMs / AUTO_FIVE_HOUR_MS);
    const neededWindows = ceilingBp > 0 ? (usableWeeklyBp * ratio) / ceilingBp : 0;
    const maxSpendableWeeklyBp = Math.min(usableWeeklyBp, Math.round((remainingWindows * ceilingBp) / ratio));
    const atRiskWeeklyBp = Math.max(0, usableWeeklyBp - maxSpendableWeeklyBp);
    const utilization = remainingWindows > 0 ? neededWindows / remainingWindows : (neededWindows > 0 ? Infinity : 0);

    // Hold back when the 5-hour window is already in the low/nearly-spent band (>= 80%).
    const fiveHourLow = fiveHour.usedBp >= QUOTA_LOW_PERCENT * 100;
    let urgency: AutoPacingUrgency = 'none';
    if (usableWeeklyBp > 0 && !fiveHourLow) {
      if (atRiskWeeklyBp > 0 || (leftMs <= PACING_URGENT_END_OF_WEEK_MS && utilization >= HIGH_UTILIZATION_THRESHOLD)) {
        urgency = 'high';
      } else if (leftMs <= PACING_END_OF_WEEK_MS && utilization >= MEDIUM_UTILIZATION_THRESHOLD) {
        urgency = 'medium';
      }
    }
    return {
      mode: 'five_hour_ratio',
      windowsPerWeek: round2(ratio),
      ratioSource: estimate.source,
      observedFiveHourBp: estimate.observedFiveHourBp,
      plan: estimate.plan,
      modelGroup: estimate.modelGroup,
      usableWeeklyBp,
      atRiskWeeklyBp,
      remainingFiveHourWindows: round2(remainingWindows),
      neededFiveHourWindows: round2(neededWindows),
      urgency,
    };
  }

  // Weekly-only plan (no 5-hour window reported): apply NO 5-hour ratio.
  let atRiskWeeklyBp: number;
  if (input.weeklyOnlyMode === 'legacy') {
    const remainingWeekShareBp = Math.round(10_000 * (leftMs / AUTO_WEEK_MS));
    atRiskWeeklyBp = leftMs <= PACING_END_OF_WEEK_MS ? Math.max(0, usableWeeklyBp - remainingWeekShareBp) : 0;
  } else {
    atRiskWeeklyBp = Math.max(0, linearWeeklyTargetBp(ceilingBp, leftMs) - weekly.usedBp);
  }
  let urgency: AutoPacingUrgency = 'none';
  if (atRiskWeeklyBp > 0) {
    if (leftMs <= PACING_URGENT_END_OF_WEEK_MS) urgency = 'high';
    else if (leftMs <= PACING_END_OF_WEEK_MS) urgency = 'medium';
  }
  return {
    mode: 'weekly_only',
    ratioSource: 'none',
    usableWeeklyBp,
    atRiskWeeklyBp,
    urgency,
  };
}

export interface QuotaPacingPersistence {
  load(now: number): PersistedPacingCohort[];
  save(cohorts: readonly PersistedPacingCohort[], now: number): void;
}
let persistence: QuotaPacingPersistence | undefined;
let defaultTracker: QuotaPacingTracker | undefined;
let lastPersistedCohorts: string | undefined;

/** Installed by the app quota lifecycle; isolated trackers and existing readers stay deterministic. */
export function setQuotaPacingPersistence(store: QuotaPacingPersistence | undefined, now = Date.now()): void {
  persistence = store;
  lastPersistedCohorts = undefined;
  if (store) defaultTracker = new QuotaPacingTracker([...store.load(now), ...(defaultTracker?.exportCohorts(now) ?? [])], now);
}

function tracker(now: number): QuotaPacingTracker {
  defaultTracker ??= new QuotaPacingTracker(persistence?.load(now) ?? [], now);
  return defaultTracker;
}

export function observeQuotaPacingSample(provider: string, quota: QuotaView, plan?: string, now = Date.now()): void {
  const active = tracker(now);
  active.observe(provider, quota, plan, now);
  if (persistence) {
    const cohorts = active.exportCohorts(now);
    const serialized = JSON.stringify(cohorts);
    if (serialized !== lastPersistedCohorts) {
      persistence.save(cohorts, now);
      lastPersistedCohorts = serialized;
    }
  }
}

export function peekQuotaPacingRatio(provider: string, plan?: string, modelGroup?: string, now = Date.now()): QuotaPacingRatioEstimate {
  return tracker(now).ratioFor(provider, plan, modelGroup, now);
}

/** For testing. */
export function _resetQuotaPacingForTesting(): void {
  defaultTracker = undefined;
  lastPersistedCohorts = undefined;
}
