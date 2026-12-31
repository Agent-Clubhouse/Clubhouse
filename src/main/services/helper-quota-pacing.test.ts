import { describe, expect, it } from 'vitest';
import { antigravityAutoQuota, classifyQuota, type QuotaView } from '../../shared/helper-routing';
import { AUTO_FIVE_HOUR_MS, DEFAULT_FIVE_HOUR_WINDOWS_PER_WEEK, MIN_LEARNED_FIVE_HOUR_DELTA_BP } from '../../shared/helper-quota-pacing';
import {
  QuotaPacingTracker,
  _resetQuotaPacingForTesting,
  computePacingAssessment,
  linearWeeklyTargetBp,
  hasUnusableAntigravityFiveHourBucket,
  observeQuotaPacingSample,
  peekQuotaPacingRatio,
  primaryPacingModelGroup,
  setQuotaPacingPersistence,
  toBp,
} from './helper-quota-pacing';

const T0 = Date.parse('2027-01-15T08:00:00.000Z');
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

function agyView(asOf: number, groups: Array<{ group: string; weeklyUsed: number; weeklyReset: number; fiveUsed?: number; fiveReset?: number }>): QuotaView {
  const buckets = groups.flatMap((g) => [
    { group: g.group, bucket: 'Weekly limit', window: 'weekly', usedPercent: g.weeklyUsed, resetsAt: new Date(g.weeklyReset).toISOString() },
    ...(g.fiveUsed !== undefined && g.fiveReset !== undefined
      ? [{ group: g.group, bucket: '5-hour limit', window: '5h', usedPercent: g.fiveUsed, resetsAt: new Date(g.fiveReset).toISOString() }]
      : []),
  ]);
  const primary = groups[0];
  return {
    state: 'known',
    source: 'cli_query',
    asOf: new Date(asOf).toISOString(),
    weekly: { usedPercent: primary.weeklyUsed, resetsAt: new Date(primary.weeklyReset).toISOString() },
    fiveHour: primary.fiveUsed !== undefined && primary.fiveReset !== undefined
      ? { usedPercent: primary.fiveUsed, resetsAt: new Date(primary.fiveReset).toISOString() }
      : null,
    buckets,
  };
}

function standardView(asOf: number, weeklyUsed: number, weeklyReset: number, fiveUsed?: number, fiveReset?: number): QuotaView {
  return {
    state: 'known',
    source: 'cli_query',
    asOf: new Date(asOf).toISOString(),
    weekly: { usedPercent: weeklyUsed, resetsAt: new Date(weeklyReset).toISOString() },
    fiveHour: fiveUsed !== undefined && fiveReset !== undefined
      ? { usedPercent: fiveUsed, resetsAt: new Date(fiveReset).toISOString() }
      : null,
  };
}

describe('QuotaPacingTracker (#4770)', () => {
  it('uses the cautious default ratio of 3 full 5-hour windows per week until 50 percentage points of 5h movement are observed', () => {
    const tracker = new QuotaPacingTracker();
    const weekReset = T0 + 5 * DAY;
    const fiveReset = T0 + 5 * HOUR;

    expect(tracker.ratioFor('antigravity-cli', 'pro', 'Gemini Models', T0)).toMatchObject({
      ratio: DEFAULT_FIVE_HOUR_WINDOWS_PER_WEEK,
      source: 'default',
      observedFiveHourBp: 0,
      pairs: 0,
    });
    expect(DEFAULT_FIVE_HOUR_WINDOWS_PER_WEEK).toBe(3);
    expect(MIN_LEARNED_FIVE_HOUR_DELTA_BP).toBe(5_000);

    // First real-world pair from #4775: 5h 15%->42% (+27pp), weekly 4%->11% (+7pp) => 2700 bp < 5000 bp threshold.
    tracker.observe('antigravity-cli', agyView(T0, [{ group: 'Gemini Models', weeklyUsed: 4, weeklyReset: weekReset, fiveUsed: 15, fiveReset }]), 'pro', T0);
    tracker.observe('antigravity-cli', agyView(T0 + HOUR, [{ group: 'Gemini Models', weeklyUsed: 11, weeklyReset: weekReset, fiveUsed: 42, fiveReset }]), 'pro', T0 + HOUR);
    expect(tracker.ratioFor('antigravity-cli', 'pro', 'Gemini Models', T0 + HOUR)).toMatchObject({
      ratio: 3,
      source: 'default',
      observedFiveHourBp: 2700,
      pairs: 1,
    });

    // Second same-window pair brings cumulative 5h delta to 5400 bp (>= 5000 bp): sum(Δ5h)/sum(Δweekly) = 5400/1400 ≈ 3.86.
    tracker.observe('antigravity-cli', agyView(T0 + 2 * HOUR, [{ group: 'Gemini Models', weeklyUsed: 18, weeklyReset: weekReset, fiveUsed: 69, fiveReset }]), 'pro', T0 + 2 * HOUR);
    const learned = tracker.ratioFor('antigravity-cli', 'pro', 'Gemini Models', T0 + 2 * HOUR);
    expect(learned.source).toBe('learned');
    expect(learned.observedFiveHourBp).toBe(5400);
    expect(learned.pairs).toBe(2);
    expect(learned.ratio).toBeCloseTo(54 / 14, 2);
  });

  it('uses sum(Δ5h)/sum(Δweekly) so quantized 0-point weekly pairs do not distort or divide by zero', () => {
    const tracker = new QuotaPacingTracker();
    const weekReset = T0 + 6 * DAY;
    const fiveReset = T0 + 5 * HOUR;
    // Codex Plus ~6.4 ratio: 5h moves +6, +7, +6, +7, +6, +7, +6, +7 (total +52pp), weekly moves 0, +2, 0, +2, 0, +2, 0, +2 (total +8pp).
    const steps: Array<[number, number]> = [[0, 0], [6, 0], [13, 2], [19, 2], [26, 4], [32, 4], [39, 6], [45, 6], [52, 8]];
    steps.forEach(([five, week], i) => {
      const at = T0 + i * 15 * 60_000;
      tracker.observe('codex-cli', standardView(at, week, weekReset, five, fiveReset), 'plus', at);
    });
    const learned = tracker.ratioFor('codex-cli', 'plus', 'default', T0 + 3 * HOUR);
    expect(learned.source).toBe('learned');
    expect(learned.ratio).toBeCloseTo(52 / 8, 2);
  });

  it('ignores cross-reset and decreasing pairs, and keeps CLI, plan and model group cohorts strictly separate', () => {
    const tracker = new QuotaPacingTracker();
    const weekReset = T0 + 5 * DAY;
    const fiveReset1 = T0 + 4 * HOUR;
    const fiveReset2 = T0 + 9 * HOUR;

    // Gemini Models learns ~4.0; Partner Models has no data and must stay at default 3.
    tracker.observe('antigravity-cli', agyView(T0, [
      { group: 'Gemini Models', weeklyUsed: 10, weeklyReset: weekReset, fiveUsed: 10, fiveReset: fiveReset1 },
      { group: 'Partner Models', weeklyUsed: 5, weeklyReset: weekReset, fiveUsed: 5, fiveReset: fiveReset1 },
    ]), 'pro', T0);
    tracker.observe('antigravity-cli', agyView(T0 + HOUR, [
      { group: 'Gemini Models', weeklyUsed: 25, weeklyReset: weekReset, fiveUsed: 70, fiveReset: fiveReset1 },
      { group: 'Partner Models', weeklyUsed: 5, weeklyReset: weekReset, fiveUsed: 5, fiveReset: fiveReset1 },
    ]), 'pro', T0 + HOUR);
    // Reset crosses between fiveReset1 and fiveReset2: this pair must NOT be counted.
    tracker.observe('antigravity-cli', agyView(T0 + 5 * HOUR, [
      { group: 'Gemini Models', weeklyUsed: 30, weeklyReset: weekReset, fiveUsed: 5, fiveReset: fiveReset2 },
      { group: 'Partner Models', weeklyUsed: 5, weeklyReset: weekReset, fiveUsed: 0, fiveReset: fiveReset2 },
    ]), 'pro', T0 + 5 * HOUR);

    expect(tracker.ratioFor('antigravity-cli', 'pro', 'Gemini Models', T0 + 5 * HOUR)).toMatchObject({
      source: 'learned',
      ratio: 4,
      observedFiveHourBp: 6000,
    });
    expect(tracker.ratioFor('antigravity-cli', 'pro', 'Partner Models', T0 + 5 * HOUR)).toMatchObject({
      source: 'default',
      ratio: 3,
      observedFiveHourBp: 0,
    });
    // Different plan class on the same CLI stays isolated.
    expect(tracker.ratioFor('antigravity-cli', 'max', 'Gemini Models', T0 + 5 * HOUR)).toMatchObject({
      source: 'default',
      ratio: 3,
      observedFiveHourBp: 0,
    });
  });

  it('deduplicates identical asOf timestamps so calling observe from both provider-quota and recordQuotaSample is idempotent', () => {
    const tracker = new QuotaPacingTracker();
    const weekReset = T0 + 5 * DAY;
    const fiveReset = T0 + 5 * HOUR;
    const first = standardView(T0, 10, weekReset, 10, fiveReset);
    const second = standardView(T0 + HOUR, 20, weekReset, 60, fiveReset);
    tracker.observe('claude-code', first, 'pro', T0);
    tracker.observe('claude-code', first, 'pro', T0);
    tracker.observe('claude-code', second, 'pro', T0 + HOUR);
    tracker.observe('claude-code', second, 'pro', T0 + HOUR);
    expect(tracker.ratioFor('claude-code', 'pro', 'default', T0 + HOUR)).toMatchObject({
      source: 'learned',
      ratio: 5,
      observedFiveHourBp: 5000,
      pairs: 1,
    });
  });

  it('validates toBp boundaries and normalizes blank plan/group names while filtering invalid readings', () => {
    expect(toBp(0)).toBe(0);
    expect(toBp(100)).toBe(10_000);
    expect(toBp(12.345)).toBe(1235);
    for (const bad of [-0.01, 100.01, Number.NaN, Number.POSITIVE_INFINITY, null, undefined]) {
      expect(toBp(bad)).toBeUndefined();
    }

    const tracker = new QuotaPacingTracker();
    const weekReset = T0 + 5 * DAY;
    const fiveReset = T0 + 5 * HOUR;

    // Unknown quota state, invalid asOf, missing window, and expired resets (<= asOf) are ignored even across pairs.
    const observePair = (v1: QuotaView, v2: QuotaView, plan: string, provider = 'claude-code') => {
      const t = new QuotaPacingTracker();
      t.observe(provider, v1, plan, T0);
      t.observe(provider, v2, plan, T0 + HOUR);
      return t.exportCohorts(T0 + HOUR);
    };
    expect(observePair(
      { ...standardView(T0, 10, weekReset, 10, fiveReset), state: 'unknown' },
      { ...standardView(T0 + HOUR, 20, weekReset, 60, fiveReset), state: 'unknown' },
      'pro',
    )).toEqual([]);
    expect(observePair(
      { ...standardView(T0, 10, weekReset, 10, fiveReset), asOf: 'not-a-date' },
      { ...standardView(T0 + HOUR, 20, weekReset, 60, fiveReset), asOf: 'not-a-date' },
      'pro',
    )).toEqual([]);
    expect(observePair(standardView(T0, 10, weekReset), standardView(T0 + HOUR, 20, weekReset), 'pro')).toEqual([]);
    expect(observePair(
      { ...standardView(T0, 10, weekReset, 10, fiveReset), weekly: null },
      { ...standardView(T0 + HOUR, 20, weekReset, 60, fiveReset), weekly: null },
      'pro',
    )).toEqual([]);
    // Same expired resetsAt across two readings (so QuotaReadingSeries sees same window) must still be rejected by L151:
    expect(observePair(standardView(T0, 10, T0, 10, fiveReset), standardView(T0 + 1000, 20, T0, 60, fiveReset), 'pro')).toEqual([]);
    expect(observePair(standardView(T0, 10, weekReset, 10, T0), standardView(T0 + 1000, 20, weekReset, 60, T0), 'pro')).toEqual([]);

    // Whitespace plan/group normalize to 'unknown'/'default', while padded names trim cleanly.
    tracker.observe('claude-code', standardView(T0, 10, weekReset, 10, fiveReset), '   ', T0);
    tracker.observe('claude-code', standardView(T0 + HOUR, 20, weekReset, 60, fiveReset), undefined, T0 + HOUR);
    expect(tracker.ratioFor('claude-code', '  ', '  ', T0 + HOUR)).toMatchObject({
      source: 'learned',
      ratio: 5,
      plan: 'unknown',
      modelGroup: 'default',
    });

    // Antigravity bucket extraction skips non-week/5h windows, expired buckets (<= asOf), invalid usedPercent,
    // incomplete groups, and picks the tightest (then latest-resetting) duplicate bucket EVEN WHEN THE WINNER APPEARS FIRST.
    const dupView: QuotaView = {
      state: 'known',
      source: 'cli_query',
      asOf: new Date(T0).toISOString(),
      weekly: { usedPercent: 10, resetsAt: new Date(weekReset).toISOString() },
      fiveHour: { usedPercent: 10, resetsAt: new Date(fiveReset).toISOString() },
      buckets: [
        { group: 'Gemini Models', bucket: 'Noise', window: 'daily', usedPercent: 99, resetsAt: new Date(fiveReset).toISOString() },
        { group: 'Gemini Models', bucket: 'Expired', window: 'weekly', usedPercent: 99, resetsAt: new Date(T0).toISOString() },
        { group: 'Gemini Models', bucket: 'Null', window: 'weekly', usedPercent: null, resetsAt: new Date(weekReset).toISOString() },
        { group: 'WeeklyOnly', bucket: 'Weekly', window: 'weekly', usedPercent: 20, resetsAt: new Date(weekReset).toISOString() },
        // Lower (5%) first, then Winner (10%, weekReset), then equal-used earlier reset so both > and >= tie paths are exercised:
        { group: 'Gemini Models', bucket: 'Weekly Lower', window: 'weekly', usedPercent: 5, resetsAt: new Date(weekReset + HOUR).toISOString() },
        { group: 'Gemini Models', bucket: 'Weekly Winner', window: 'weekly', usedPercent: 10, resetsAt: new Date(weekReset).toISOString() },
        { group: 'Gemini Models', bucket: 'Weekly Earlier', window: 'weekly', usedPercent: 10, resetsAt: new Date(weekReset - HOUR).toISOString() },
        { group: 'Gemini Models', bucket: '5h Winner', window: '5h', usedPercent: 10, resetsAt: new Date(fiveReset).toISOString() },
        { group: 'Gemini Models', bucket: '5h Lower', window: '5h', usedPercent: 2, resetsAt: new Date(fiveReset).toISOString() },
      ],
    };
    tracker.observe('antigravity-cli', dupView, 'pro', T0);
    // Pre-seed FirstGroup at T0 + HOUR so the multi-group observation at T0 + HOUR yields deltas=null for FirstGroup
    // (must continue to Gemini Models rather than break!):
    tracker.observe('antigravity-cli', agyView(T0 + HOUR, [
      { group: 'FirstGroup', weeklyUsed: 5, weeklyReset: weekReset, fiveUsed: 5, fiveReset },
    ]), 'pro', T0 + HOUR);
    tracker.observe('antigravity-cli', agyView(T0 + HOUR, [
      { group: 'FirstGroup', weeklyUsed: 5, weeklyReset: weekReset, fiveUsed: 5, fiveReset },
      { group: 'Gemini Models', weeklyUsed: 20, weeklyReset: weekReset, fiveUsed: 60, fiveReset },
    ]), 'pro', T0 + HOUR);
    expect(tracker.ratioFor('antigravity-cli', 'pro', 'Gemini Models', T0 + HOUR)).toMatchObject({
      source: 'learned',
      ratio: 5,
      observedFiveHourBp: 5000,
    });

    // Antigravity with empty buckets falls back to top-level weekly/fiveHour (default group):
    const emptyBucketTracker = new QuotaPacingTracker();
    emptyBucketTracker.observe('antigravity-cli', { ...standardView(T0, 10, weekReset, 10, fiveReset), buckets: [] }, 'pro', T0);
    emptyBucketTracker.observe('antigravity-cli', { ...standardView(T0 + HOUR, 20, weekReset, 60, fiveReset), buckets: [] }, 'pro', T0 + HOUR);
    expect(emptyBucketTracker.ratioFor('antigravity-cli', 'pro', 'default', T0 + HOUR)).toMatchObject({ source: 'learned', ratio: 5 });
  });

  it('applies 14-day recency weighting, clamps extreme ratios, rejects negative/zero/cross-reset pairs, and enforces live cohort/pair caps', () => {
    const tracker = new QuotaPacingTracker();
    const weekReset1 = T0 + 5 * DAY;
    const fiveReset1 = T0 + 5 * HOUR;

    // Pair 1 at T0: Δ5h=3000, Δw=1500 (ratio 2.0)
    tracker.observe('claude-code', standardView(T0, 10, weekReset1, 10, fiveReset1), 'pro', T0);
    tracker.observe('claude-code', standardView(T0 + HOUR, 25, weekReset1, 40, fiveReset1), 'pro', T0 + HOUR);
    // Zero-zero pair & decreasing pair must NOT be recorded:
    tracker.observe('claude-code', standardView(T0 + 2 * HOUR, 25, weekReset1, 40, fiveReset1), 'pro', T0 + 2 * HOUR);
    tracker.observe('claude-code', standardView(T0 + 3 * HOUR, 20, weekReset1, 35, fiveReset1), 'pro', T0 + 3 * HOUR);
    // Weekly reset changed while 5h stayed same -> cross-window pair rejected:
    tracker.observe('claude-code', standardView(T0 + 4 * HOUR, 30, weekReset1 + 7 * DAY, 55, fiveReset1), 'pro', T0 + 4 * HOUR);
    expect(tracker.ratioFor('claude-code', 'pro', 'default', T0 + 4 * HOUR).pairs).toBe(1);

    // Pair 2 exactly 14 days later: Δ5h=3000, Δw=500 (ratio 6.0).
    // At T0 + 14d + 1h: pair 1 weight = 0.5, pair 2 weight = 1.0 => weighted5h=4500, weightedWeekly=1250 => ratio=3.6.
    const tLater = T0 + 14 * DAY;
    const weekReset2 = tLater + 5 * DAY;
    const fiveReset2 = tLater + 5 * HOUR;
    tracker.observe('claude-code', standardView(tLater, 10, weekReset2, 10, fiveReset2), 'pro', tLater);
    tracker.observe('claude-code', standardView(tLater + HOUR, 15, weekReset2, 40, fiveReset2), 'pro', tLater + HOUR);
    expect(tracker.ratioFor('claude-code', 'pro', 'default', tLater + HOUR)).toMatchObject({
      source: 'learned',
      ratio: 3.6,
      observedFiveHourBp: 6000,
      pairs: 2,
    });

    // Exact 30-day retention boundary: pair & cohort retained at exact 30d, pruned at 30d + 1ms;
    // future pairs (atMs > now) are excluded on prune/export.
    expect(tracker.ratioFor('claude-code', 'pro', 'default', T0 + HOUR + 30 * DAY).pairs).toBe(2);
    expect(tracker.ratioFor('claude-code', 'pro', 'default', T0 + HOUR + 30 * DAY + 1).pairs).toBe(1);
    const pruneBoundary = new QuotaPacingTracker([{
      provider: 'claude-code', plan: 'pro', modelGroup: 'default', touchedAtMs: T0,
      pairs: [{ atMs: T0, delta5hBp: 5000, deltaWeeklyBp: 1000 }],
    }], T0);
    expect(pruneBoundary.exportCohorts(T0 + 30 * DAY)).toHaveLength(1);
    expect(pruneBoundary.exportCohorts(T0 + 30 * DAY + 1)).toEqual([]);
    // Zero 5h delta with positive weekly delta (delta5hBp === 0, deltaWeeklyBp > 0) IS recorded:
    const zeroFiveDelta = new QuotaPacingTracker();
    zeroFiveDelta.observe('claude-code', standardView(T0, 10, weekReset1, 20, fiveReset1), 'pro', T0);
    zeroFiveDelta.observe('claude-code', standardView(T0 + HOUR, 15, weekReset1, 20, fiveReset1), 'pro', T0 + HOUR);
    expect(zeroFiveDelta.ratioFor('claude-code', 'pro', 'default', T0 + HOUR).pairs).toBe(1);

    // Zero weekly delta with >= 5000 bp 5h movement stays on default ratio (never divides by zero).
    tracker.observe('codex-cli', standardView(T0, 10, weekReset1, 10, fiveReset1), 'plus', T0);
    tracker.observe('codex-cli', standardView(T0 + HOUR, 10, weekReset1, 65, fiveReset1), 'plus', T0 + HOUR);
    expect(tracker.ratioFor('codex-cli', 'plus', 'default', T0 + HOUR)).toMatchObject({
      source: 'default',
      ratio: 3,
      observedFiveHourBp: 5500,
    });

    // Clamp MIN_RATIO (0.5): Δ5h=5000, Δw=15000 across 2 pairs -> raw 0.33 -> clamped to 0.5.
    const lowClamp = new QuotaPacingTracker([{
      provider: 'claude-code', plan: 'pro', modelGroup: 'default', touchedAtMs: T0,
      pairs: [
        { atMs: T0 - HOUR, delta5hBp: 2500, deltaWeeklyBp: 7500 },
        { atMs: T0, delta5hBp: 2500, deltaWeeklyBp: 7500 },
      ],
    }], T0);
    expect(lowClamp.ratioFor('claude-code', 'pro', 'default', T0).ratio).toBe(0.5);

    // Clamp MAX_RATIO (33.6): Δ5h=5000, Δw=100 -> raw 50 -> clamped to 33.6.
    const highClamp = new QuotaPacingTracker([{
      provider: 'claude-code', plan: 'pro', modelGroup: 'default', touchedAtMs: T0,
      pairs: [{ atMs: T0, delta5hBp: 5000, deltaWeeklyBp: 100 }],
    }], T0);
    expect(highClamp.ratioFor('claude-code', 'pro', 'default', T0).ratio).toBe(33.6);

    // Live cohort cap (32) evicts the oldest touchedAtMs cohort when observing a 33rd cohort,
    // and refreshing cohort 0 updates its touchedAtMs so cohort 1 becomes oldest instead.
    const capTracker = new QuotaPacingTracker();
    for (let i = 0; i < 32; i++) {
      const at = T0 + i * 1000;
      capTracker.observe(`p${i}`, standardView(at, 10, weekReset1, 10, fiveReset1), 'pro', at);
      capTracker.observe(`p${i}`, standardView(at + 100, 20, weekReset1, 60, fiveReset1), 'pro', at + 100);
    }
    // Refresh p0 so p1 is now the oldest touched cohort.
    capTracker.observe('p0', standardView(T0 + 50_000, 25, weekReset1, 65, fiveReset1), 'pro', T0 + 50_000);
    // Add 33rd cohort -> p1 must be evicted while p0 survives.
    capTracker.observe('p32', standardView(T0 + 60_000, 10, weekReset1, 10, fiveReset1), 'pro', T0 + 60_000);
    capTracker.observe('p32', standardView(T0 + 60_100, 20, weekReset1, 60, fiveReset1), 'pro', T0 + 60_100);
    expect(capTracker.ratioFor('p0', 'pro', 'default', T0 + 60_100).source).toBe('learned');
    expect(capTracker.ratioFor('p1', 'pro', 'default', T0 + 60_100).source).toBe('default');
    expect(capTracker.ratioFor('p32', 'pro', 'default', T0 + 60_100).source).toBe('learned');

    // Live pair cap (128) trims oldest pairs during observe:
    const pairCap = new QuotaPacingTracker();
    pairCap.observe('claude-code', standardView(T0, 0, weekReset1, 0, fiveReset1), 'pro', T0);
    for (let i = 1; i <= 135; i++) {
      const at = T0 + i * 1000;
      // Pairs 1..7 have ratio 1, pairs 8..135 have ratio 2 -> after trimming oldest 7, ratio is exact 2!
      const w = i <= 7 ? i * 0.5 : 3.5 + (i - 7) * 0.25;
      const f = i * 0.5;
      pairCap.observe('claude-code', standardView(at, w, weekReset1, f, fiveReset1), 'pro', at);
    }
    const capped = pairCap.ratioFor('claude-code', 'pro', 'default', T0 + 200_000);
    expect(capped.pairs).toBe(128);
    expect(capped.ratio).toBe(2);

    // clear() resets cohorts and reading history completely:
    pairCap.clear();
    expect(pairCap.exportCohorts(T0 + 200_000)).toEqual([]);
  });
});

describe('computePacingAssessment (#4770)', () => {
  it('flags high urgency when leftover weekly allowance would be stranded by the 5-hour cap', () => {
    // 10h left in week, weekly 25% (usable 65% under 10% reserve -> ceiling 90%), 5h 10% (resets in 4h), ratio 3.8.
    // remainingWindows = (80/90) + (6h/5h) = 2.09; neededWindows = (65*3.8)/90 = 2.74 -> atRiskWeeklyBp > 0!
    const assessment = computePacingAssessment({
      now: T0,
      ceilingBp: 9000,
      weekly: { usedBp: 2500, resetsAtMs: T0 + 10 * HOUR },
      fiveHour: { usedBp: 1000, resetsAtMs: T0 + 4 * HOUR },
      ratio: { ratio: 3.8, source: 'learned', observedFiveHourBp: 6000, pairs: 3, plan: 'pro', modelGroup: 'Gemini Models' },
    });
    expect(assessment).toMatchObject({
      mode: 'five_hour_ratio',
      windowsPerWeek: 3.8,
      ratioSource: 'learned',
      urgency: 'high',
      usableWeeklyBp: 6500,
    });
    expect(assessment!.atRiskWeeklyBp).toBeGreaterThan(1000);
    expect(assessment!.neededFiveHourWindows!).toBeGreaterThan(assessment!.remainingFiveHourWindows!);
  });

  it('returns none urgency mid-week when plenty of 5-hour windows remain, and never promotes a nearly spent 5-hour window', () => {
    const midWeek = computePacingAssessment({
      now: T0,
      ceilingBp: 9000,
      weekly: { usedBp: 2500, resetsAtMs: T0 + 5 * DAY },
      fiveHour: { usedBp: 1000, resetsAtMs: T0 + AUTO_FIVE_HOUR_MS },
      ratio: { ratio: 3, source: 'default', observedFiveHourBp: 0, pairs: 0, plan: 'pro', modelGroup: 'default' },
    });
    expect(midWeek).toMatchObject({ mode: 'five_hour_ratio', urgency: 'none', atRiskWeeklyBp: 0 });

    const nearlySpent5h = computePacingAssessment({
      now: T0,
      ceilingBp: 9500,
      weekly: { usedBp: 2500, resetsAtMs: T0 + 10 * HOUR },
      fiveHour: { usedBp: 8500, resetsAtMs: T0 + 4 * HOUR },
      ratio: { ratio: 3.8, source: 'learned', observedFiveHourBp: 6000, pairs: 3, plan: 'pro', modelGroup: 'Gemini Models' },
    });
    expect(nearlySpent5h?.urgency).toBe('none');
  });

  it('degrades cleanly to weekly-only with NO ratio when a plan has no 5-hour window, and refuses on unreadable 5-hour reads', () => {
    const weeklyOnly = computePacingAssessment({
      now: T0,
      ceilingBp: 9500,
      weekly: { usedBp: 3000, resetsAtMs: T0 + 12 * HOUR },
      fiveHour: undefined,
    });
    expect(weeklyOnly).toMatchObject({
      mode: 'weekly_only',
      ratioSource: 'none',
      urgency: 'high',
      usableWeeklyBp: 6500,
    });
    expect(weeklyOnly!.windowsPerWeek).toBeUndefined();
    expect(weeklyOnly!.atRiskWeeklyBp).toBeGreaterThan(0);

    // A failed/incomplete 5-hour read is NOT proof that the 5-hour window is absent.
    const failedFiveHour = computePacingAssessment({
      now: T0,
      ceilingBp: 9500,
      weekly: { usedBp: 3000, resetsAtMs: T0 + 12 * HOUR },
      fiveHour: undefined,
      fiveHourUnreadable: true,
    });
    expect(failedFiveHour).toBeUndefined();
  });

  it('scopes primaryPacingModelGroup and unusable 5h detection to the routed Antigravity model group', () => {
    const weekReset = T0 + 5 * DAY;
    const fiveReset = T0 + 4 * HOUR;
    const multiGroup = agyView(T0, [
      { group: 'Gemini Models', weeklyUsed: 15, weeklyReset: weekReset, fiveUsed: 20, fiveReset },
      { group: 'Partner Models', weeklyUsed: 10, weeklyReset: weekReset, fiveUsed: 90, fiveReset },
    ]);
    // Routed Gemini model uses Gemini Models even though Partner Models has a higher 5h percent.
    expect(primaryPacingModelGroup('antigravity-cli', multiGroup, 'gemini-3-pro')).toBe('Gemini Models');
    // Unmapped model falls back to the tightest 5h group.
    expect(primaryPacingModelGroup('antigravity-cli', multiGroup)).toBe('Partner Models');

    // Weekly-only fallback dropped a null/expired 5h bucket: fiveHour is null, but buckets still carry a 5h entry.
    const droppedFiveHour: QuotaView = {
      state: 'known',
      source: 'cli_query',
      asOf: new Date(T0).toISOString(),
      weekly: { usedPercent: 25, resetsAt: new Date(T0 + 10 * HOUR).toISOString() },
      fiveHour: null,
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 25, resetsAt: new Date(T0 + 10 * HOUR).toISOString() },
        { group: 'Gemini Models', bucket: '5-hour limit', window: '5h', usedPercent: null, resetsAt: new Date(fiveReset).toISOString() },
      ],
    };
    expect(hasUnusableAntigravityFiveHourBucket('antigravity-cli', droppedFiveHour, 'gemini-3-pro')).toBe(true);

    // A plan genuinely without a 5h bucket (e.g. Antigravity Free / AI Plus) returns false -> clean weekly-only pacing.
    const trueWeeklyOnly: QuotaView = {
      state: 'known',
      source: 'cli_query',
      asOf: new Date(T0).toISOString(),
      weekly: { usedPercent: 25, resetsAt: new Date(T0 + 10 * HOUR).toISOString() },
      fiveHour: null,
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 25, resetsAt: new Date(T0 + 10 * HOUR).toISOString() },
      ],
    };
    expect(hasUnusableAntigravityFiveHourBucket('antigravity-cli', trueWeeklyOnly, 'gemini-3-pro')).toBe(false);

    // Real classifyQuota drops an expired 5h agy_bucket from `buckets`, but per-group provenance survives through antigravityAutoQuota.
    const classifiedExpired = classifyQuota([
      { name: 'agy_bucket', group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 35, resetsAt: T0 + 10 * HOUR, asOf: T0 },
      { name: 'agy_bucket', group: 'Gemini Models', bucket: '5-hour limit', window: '5h', usedPercent: 95, resetsAt: T0 - 1, asOf: T0 },
      { name: 'agy_bucket', group: 'Partner Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 10, resetsAt: T0 + 10 * HOUR, asOf: T0 },
      { name: 'agy_bucket', group: 'Partner Models', bucket: '5-hour limit', window: '5h', usedPercent: 20, resetsAt: T0 + 4 * HOUR, asOf: T0 },
    ], T0);
    const geminiProjected = antigravityAutoQuota('antigravity-cli', { ...classifiedExpired, source: 'cli_query' }, T0, { model: 'gemini-3-pro' });
    expect(geminiProjected.fiveHour).toBeNull();
    expect(geminiProjected.incompleteWindows).toBeUndefined();
    expect(hasUnusableAntigravityFiveHourBucket('antigravity-cli', geminiProjected, 'gemini-3-pro')).toBe(true);
    // Unmapped model falls back across groups and still sees Gemini Models' unusable 5h.
    const unmappedProjected = antigravityAutoQuota('antigravity-cli', { ...classifiedExpired, source: 'cli_query' }, T0);
    expect(hasUnusableAntigravityFiveHourBucket('antigravity-cli', unmappedProjected)).toBe(true);
    // An unrelated group's expired 5h does not poison Partner Models, whose own 5h is valid.
    const partnerProjected = antigravityAutoQuota('antigravity-cli', { ...classifiedExpired, source: 'cli_query' }, T0, { model: 'partner-model' });
    expect(partnerProjected.fiveHour).toMatchObject({ usedPercent: 20 });
    expect(hasUnusableAntigravityFiveHourBucket('antigravity-cli', partnerProjected, 'partner-model')).toBe(false);

    // Genuinely weekly-only raw windows through real classifyQuota + antigravityAutoQuota carry no unusable 5h marker.
    const classifiedWeeklyOnly = classifyQuota([
      { name: 'agy_bucket', group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 35, resetsAt: T0 + 10 * HOUR, asOf: T0 },
    ], T0);
    const weeklyOnlyProjected = antigravityAutoQuota('antigravity-cli', { ...classifiedWeeklyOnly, source: 'cli_query' }, T0, { model: 'gemini-3-pro' });
    expect(hasUnusableAntigravityFiveHourBucket('antigravity-cli', weeklyOnlyProjected, 'gemini-3-pro')).toBe(false);

    // Non-pool providers always return 'default' and false, and tie-breaking by later resetsAtMs works when 5h usedPercent ties.
    expect(primaryPacingModelGroup('claude-code', multiGroup, 'gemini-3-pro')).toBe('default');
    expect(hasUnusableAntigravityFiveHourBucket('claude-code', droppedFiveHour, 'gemini-3-pro')).toBe(false);
    expect(primaryPacingModelGroup('antigravity-cli', { ...multiGroup, buckets: [] })).toBe('default');
    expect(hasUnusableAntigravityFiveHourBucket('antigravity-cli', { ...trueWeeklyOnly, buckets: [] }, 'gemini-3-pro')).toBe(false);
    const tied5h: QuotaView = {
      state: 'known',
      source: 'cli_query',
      asOf: new Date(T0).toISOString(),
      weekly: { usedPercent: 10, resetsAt: new Date(weekReset).toISOString() },
      fiveHour: { usedPercent: 50, resetsAt: new Date(fiveReset).toISOString() },
      buckets: [
        { group: 'NullGroup', bucket: '5h', window: '5h', usedPercent: null, resetsAt: new Date(fiveReset).toISOString() },
        { group: 'WeeklyHigh', bucket: 'Weekly', window: 'weekly', usedPercent: 99, resetsAt: new Date(weekReset).toISOString() },
        // Earlier appears BEFORE Later (tests resetsAtMs tie-break), and Lower appears AFTER Later (tests last-wins fails):
        { group: 'Earlier', bucket: '5h', window: '5h', usedPercent: 50, resetsAt: new Date(fiveReset - HOUR).toISOString() },
        { group: 'Later', bucket: '5h', window: '5h', usedPercent: 50, resetsAt: new Date(fiveReset + HOUR).toISOString() },
        { group: 'Lower', bucket: '5h', window: '5h', usedPercent: 20, resetsAt: new Date(fiveReset + 2 * HOUR).toISOString() },
      ],
    };
    expect(primaryPacingModelGroup('antigravity-cli', tied5h)).toBe('Later');
    expect(hasUnusableAntigravityFiveHourBucket('antigravity-cli', tied5h)).toBe(false);
    expect(hasUnusableAntigravityFiveHourBucket('antigravity-cli', trueWeeklyOnly)).toBe(false);
  });

  it('returns no target credit or assessment for invalid clocks, ceilings, usage and reset spans', () => {
    const weekly = { usedBp: 1000, resetsAtMs: T0 + HOUR };
    const input = { now: T0, ceilingBp: 9000, weekly };
    for (const bad of [NaN, Infinity, -Infinity]) {
      expect(linearWeeklyTargetBp(bad, HOUR)).toBe(0);
      expect(linearWeeklyTargetBp(9000, bad)).toBe(0);
      expect(computePacingAssessment({ ...input, now: bad })).toBeUndefined();
      expect(computePacingAssessment({ ...input, ceilingBp: bad })).toBeUndefined();
      expect(computePacingAssessment({ ...input, weekly: { ...weekly, usedBp: bad } })).toBeUndefined();
      expect(computePacingAssessment({ ...input, fiveHour: { usedBp: bad } })).toBeUndefined();
    }
    for (const left of [-1, 0, 7 * DAY + 1]) {
      expect(linearWeeklyTargetBp(9000, left)).toBe(0);
      expect(computePacingAssessment({ ...input, weekly: { ...weekly, resetsAtMs: T0 + left } })).toBeUndefined();
    }
    expect(linearWeeklyTargetBp(-1, HOUR)).toBe(0);
  });

  it('tracks positive weekly slack for the whole cycle at the configured ceiling', () => {
    const risk = (hours: number, usedBp: number, ceilingBp = 9000) => computePacingAssessment({
      now: T0, ceilingBp, weekly: { usedBp, resetsAtMs: T0 + hours * HOUR },
    })?.atRiskWeeklyBp;
    expect([168, 144, 84, 1].map(hours => risk(hours, 0))).toEqual([0, 1286, 4500, 8946]);
    expect([49, 48, 47].map(hours => risk(hours, 6000))).toEqual([375, 429, 482]);
    expect(risk(68, 5100)).toBe(257);
    expect(risk(68, 5100, 8000)).toBe(0);
    expect(risk(144, 1600)).toBe(0);
  });

  it('enforces input guards, utilization urgency thresholds, fallback 5h reset math, and weekly-only boundaries', () => {
    const ratio = { ratio: 3, source: 'default' as const, observedFiveHourBp: 0, pairs: 0, plan: 'pro', modelGroup: 'default' };
    // Invalid weekly/fiveHour inputs return undefined:
    expect(computePacingAssessment({ now: T0, ceilingBp: 9000 })).toBeUndefined();
    expect(computePacingAssessment({ now: T0, ceilingBp: 9000, weekly: { usedBp: Number.NaN, resetsAtMs: T0 + HOUR } })).toBeUndefined();
    expect(computePacingAssessment({ now: T0, ceilingBp: 9000, weekly: { usedBp: 1000, resetsAtMs: Number.NaN } })).toBeUndefined();
    expect(computePacingAssessment({ now: T0, ceilingBp: 9000, weekly: { usedBp: 1000, resetsAtMs: T0 } })).toBeUndefined();
    expect(computePacingAssessment({ now: T0, ceilingBp: 9000, weekly: { usedBp: 1000, resetsAtMs: T0 + 7 * DAY + 1 } })).toBeUndefined();
    expect(computePacingAssessment({ now: T0, ceilingBp: 9000, weekly: { usedBp: 1000, resetsAtMs: T0 + HOUR }, fiveHour: { usedBp: Number.NaN } })).toBeUndefined();
    // Exact 7-day boundary IS valid:
    expect(computePacingAssessment({ now: T0, ceilingBp: 9000, weekly: { usedBp: 1000, resetsAtMs: T0 + 7 * DAY } })).toBeDefined();

    // Missing or expired fiveHour.resetsAtMs falls back to Math.max(0, leftMs - 5h):
    // leftMs=10h -> futureMs=5h -> 1.0 future window + (4500/9000)=0.5 current window = 1.5 remaining windows.
    const noFiveReset = computePacingAssessment({
      now: T0,
      ceilingBp: 9000,
      weekly: { usedBp: 6000, resetsAtMs: T0 + 10 * HOUR },
      fiveHour: { usedBp: 4500 },
      ratio,
    });
    expect(noFiveReset?.remainingFiveHourWindows).toBe(1.5);
    expect(noFiveReset?.neededFiveHourWindows).toBe(1);
    const expiredFiveReset = computePacingAssessment({
      now: T0,
      ceilingBp: 9000,
      weekly: { usedBp: 6000, resetsAtMs: T0 + 10 * HOUR },
      fiveHour: { usedBp: 4500, resetsAtMs: T0 },
      ratio,
    });
    expect(expiredFiveReset?.remainingFiveHourWindows).toBe(1.5);

    // Exact 80% 5-hour low boundary: 7999 promotes, 8000 does not.
    expect(computePacingAssessment({
      now: T0, ceilingBp: 9500, weekly: { usedBp: 2500, resetsAtMs: T0 + 10 * HOUR },
      fiveHour: { usedBp: 7999, resetsAtMs: T0 + 4 * HOUR }, ratio,
    })?.urgency).toBe('high');
    expect(computePacingAssessment({
      now: T0, ceilingBp: 9500, weekly: { usedBp: 2500, resetsAtMs: T0 + 10 * HOUR },
      fiveHour: { usedBp: 8000, resetsAtMs: T0 + 4 * HOUR }, ratio,
    })?.urgency).toBe('none');

    // Utilization thresholds with atRiskWeeklyBp === 0:
    // At leftMs=24h, fiveReset=4h -> futureMs=20h (4 windows) + current (1 window at 5h=0%) = 5.0 remaining windows.
    // ratio=3, ceilingBp=9000: neededWindows = usable*3/9000.
    // For utilization = 0.75 (needed=3.75): usable = 11250 -> too big, use ratio=10:
    // neededWindows = usable*10/9000; 3.75 => usable=3375 (used=5625), 3.70 => usable=3330 (used=5670).
    const r10 = { ...ratio, ratio: 10, source: 'learned' as const };
    expect(computePacingAssessment({
      now: T0, ceilingBp: 9000, weekly: { usedBp: 5625, resetsAtMs: T0 + 24 * HOUR },
      fiveHour: { usedBp: 0, resetsAtMs: T0 + 4 * HOUR }, ratio: r10,
    })).toMatchObject({ atRiskWeeklyBp: 0, urgency: 'high' });
    // Just below 0.75 utilization (0.74) at 24h -> medium:
    expect(computePacingAssessment({
      now: T0, ceilingBp: 9000, weekly: { usedBp: 5670, resetsAtMs: T0 + 24 * HOUR },
      fiveHour: { usedBp: 0, resetsAtMs: T0 + 4 * HOUR }, ratio: r10,
    })).toMatchObject({ atRiskWeeklyBp: 0, urgency: 'medium' });
    // At 24h + 1ms with utilization >= 0.75 -> medium (past 24h urgent cutoff):
    expect(computePacingAssessment({
      now: T0, ceilingBp: 9000, weekly: { usedBp: 5625, resetsAtMs: T0 + 24 * HOUR + 1 },
      fiveHour: { usedBp: 0, resetsAtMs: T0 + 4 * HOUR }, ratio: r10,
    })).toMatchObject({ atRiskWeeklyBp: 0, urgency: 'medium' });
    // At exact 48h, fiveReset=3h -> futureMs=45h (9 windows) + current 1 = 10.0 remaining windows.
    // utilization = 0.50 (needed=5.0) => usable=4500 (used=4500) -> medium; usable=4410 (util=0.49) -> none; 48h+1ms -> none.
    expect(computePacingAssessment({
      now: T0, ceilingBp: 9000, weekly: { usedBp: 4500, resetsAtMs: T0 + 48 * HOUR },
      fiveHour: { usedBp: 0, resetsAtMs: T0 + 3 * HOUR }, ratio: r10,
    })).toMatchObject({ atRiskWeeklyBp: 0, urgency: 'medium' });
    expect(computePacingAssessment({
      now: T0, ceilingBp: 9000, weekly: { usedBp: 4590, resetsAtMs: T0 + 48 * HOUR },
      fiveHour: { usedBp: 0, resetsAtMs: T0 + 3 * HOUR }, ratio: r10,
    })).toMatchObject({ atRiskWeeklyBp: 0, urgency: 'none' });
    expect(computePacingAssessment({
      now: T0, ceilingBp: 9000, weekly: { usedBp: 4500, resetsAtMs: T0 + 48 * HOUR + 1 },
      fiveHour: { usedBp: 0, resetsAtMs: T0 + 3 * HOUR }, ratio: r10,
    })).toMatchObject({ atRiskWeeklyBp: 0, urgency: 'none' });

    // ceilingBp = 0 and remainingWindows = 0 edge cases:
    expect(computePacingAssessment({
      now: T0, ceilingBp: 0, weekly: { usedBp: 0, resetsAtMs: T0 + 10 * HOUR },
      fiveHour: { usedBp: 0, resetsAtMs: T0 + 4 * HOUR }, ratio,
    })).toMatchObject({ usableWeeklyBp: 0, remainingFiveHourWindows: 1.2, neededFiveHourWindows: 0, urgency: 'none' });
    // remainingWindows = 0 (5h at ceiling 7000 < 80% so not fiveHourLow, leftMs=4h <= 5h) with usableWeeklyBp > 0 -> high urgency!
    expect(computePacingAssessment({
      now: T0, ceilingBp: 7000, weekly: { usedBp: 2000, resetsAtMs: T0 + 4 * HOUR },
      fiveHour: { usedBp: 7000, resetsAtMs: T0 + 4 * HOUR }, ratio,
    })).toMatchObject({ remainingFiveHourWindows: 0, atRiskWeeklyBp: 5000, urgency: 'high' });

    // The 48h label changes, but the reserve-scaled target remains 6429 bp.
    expect(computePacingAssessment({
      now: T0, ceilingBp: 9000, weekly: { usedBp: 6000, resetsAtMs: T0 + 48 * HOUR },
    })).toMatchObject({ mode: 'weekly_only', usableWeeklyBp: 3000, atRiskWeeklyBp: 429, urgency: 'medium' });
    expect(computePacingAssessment({
      now: T0, ceilingBp: 9000, weekly: { usedBp: 6000, resetsAtMs: T0 + 48 * HOUR + 1 },
    })).toMatchObject({ mode: 'weekly_only', atRiskWeeklyBp: 429, urgency: 'none' });
    expect(computePacingAssessment({
      now: T0, ceilingBp: 9000, weekly: { usedBp: 6429, resetsAtMs: T0 + 48 * HOUR },
    })).toMatchObject({ mode: 'weekly_only', usableWeeklyBp: 2571, atRiskWeeklyBp: 0, urgency: 'none' });
    // At 24h + 1ms -> medium; at exact 24h -> high:
    expect(computePacingAssessment({
      now: T0, ceilingBp: 9000, weekly: { usedBp: 6000, resetsAtMs: T0 + 24 * HOUR + 1 },
    })).toMatchObject({ mode: 'weekly_only', urgency: 'medium' });
    expect(computePacingAssessment({
      now: T0, ceilingBp: 9000, weekly: { usedBp: 6000, resetsAtMs: T0 + 24 * HOUR },
    })).toMatchObject({ mode: 'weekly_only', urgency: 'high' });
  });
});

describe('module-level pacing persistence lifecycle', () => {
  it('loads persisted cohorts, merges pre-existing samples, saves only on change, and detaches cleanly', () => {
    const weekReset = T0 + 5 * DAY;
    const fiveReset = T0 + 5 * HOUR;
    const saved: Array<ReturnType<QuotaPacingTracker['exportCohorts']>> = [];
    const persisted = [{
      provider: 'codex-cli', plan: 'plus', modelGroup: 'default', touchedAtMs: T0,
      pairs: [{ atMs: T0, delta5hBp: 6000, deltaWeeklyBp: 1000 }],
    }];
    try {
      _resetQuotaPacingForTesting();
      // Observe before persistence is installed; installing persistence merges both.
      observeQuotaPacingSample('claude-code', standardView(T0, 10, weekReset, 10, fiveReset), 'pro', T0);
      observeQuotaPacingSample('claude-code', standardView(T0 + HOUR, 20, weekReset, 60, fiveReset), 'pro', T0 + HOUR);

      setQuotaPacingPersistence({
        load: () => persisted,
        save: (cohorts) => { saved.push([...cohorts]); },
      }, T0 + HOUR);
      expect(peekQuotaPacingRatio('codex-cli', 'plus', 'default', T0 + HOUR)).toMatchObject({ source: 'learned', ratio: 6 });
      expect(peekQuotaPacingRatio('claude-code', 'pro', 'default', T0 + HOUR)).toMatchObject({ source: 'learned', ratio: 5 });

      // Observing a new sample persists once; repeating the exact same observation does NOT trigger a redundant save.
      observeQuotaPacingSample('claude-code', standardView(T0 + 2 * HOUR, 25, weekReset, 85, fiveReset), 'pro', T0 + 2 * HOUR);
      expect(saved).toHaveLength(1);
      observeQuotaPacingSample('claude-code', standardView(T0 + 2 * HOUR, 25, weekReset, 85, fiveReset), 'pro', T0 + 2 * HOUR);
      expect(saved).toHaveLength(1);

      // Lazy tracker initialization loads from installed persistence when defaultTracker is reset:
      _resetQuotaPacingForTesting();
      expect(peekQuotaPacingRatio('codex-cli', 'plus', 'default', T0 + HOUR)).toMatchObject({ source: 'learned', ratio: 6 });
    } finally {
      setQuotaPacingPersistence(undefined);
      _resetQuotaPacingForTesting();
    }
    expect(peekQuotaPacingRatio('codex-cli', 'plus', 'default', T0).source).toBe('default');
  });
});


describe('persistable pacing cohorts', () => {
  it('imports only bounded numeric deltas and known plan classes, without any last snapshot', () => {
    const good = { provider: 'codex-cli', plan: 'plus', modelGroup: 'default', touchedAtMs: T0,
      pairs: [{ atMs: T0, delta5hBp: 6000, deltaWeeklyBp: 1000 }] };
    const tracker = new QuotaPacingTracker([
      { ...good, account: 'person@example.com', last: { weeklyUsedBp: 1 } } as typeof good,
      { ...good, plan: 'person@example.com' },
      { ...good, plan: 'pro', pairs: [{ atMs: T0, delta5hBp: -1, deltaWeeklyBp: 1000 }] },
      { ...good, plan: 'max', touchedAtMs: T0 - 31 * DAY },
    ], T0);
    expect(tracker.ratioFor('codex-cli', 'plus', 'default', T0)).toMatchObject({ source: 'learned', ratio: 6 });
    expect(tracker.exportCohorts(T0)).toEqual([good]);
    expect(tracker.exportCohorts(T0 + 31 * DAY)).toEqual([]);
  });

  it('caps imported cohorts and pairs and falls back cleanly when restored evidence is corrupt', () => {
    const cohorts = Array.from({ length: 40 }, (_, i) => ({ provider: 'codex-cli', plan: 'plus', modelGroup: `group:${i}`, touchedAtMs: T0,
      pairs: Array.from({ length: 200 }, (_, j) => ({ atMs: T0 - 200 + j, delta5hBp: 50, deltaWeeklyBp: 10 })) }));
    const restored = new QuotaPacingTracker(cohorts, T0).exportCohorts(T0);
    expect(restored).toHaveLength(32);
    expect(restored.every((c) => c.pairs.length === 128)).toBe(true);
    const corrupt = new QuotaPacingTracker([{ ...cohorts[0], pairs: [{ atMs: NaN, delta5hBp: Infinity, deltaWeeklyBp: 1 }] }], T0);
    expect(corrupt.exportCohorts(T0)).toEqual([]);
    expect(corrupt.ratioFor('codex-cli', 'plus', 'default', T0).source).toBe('default');
  });
});

it.each(['gemini-helium-high', 'gemini-future-codename', 'helium', 'argon'])('scopes pacing and unusable evidence for %s', (model) => {
  const quota = agyView(T0, [
    { group: 'Gemini Models', weeklyUsed: 10, weeklyReset: T0 + DAY },
    { group: 'Claude Models', weeklyUsed: 90, weeklyReset: T0 + DAY },
  ]);
  quota.buckets = quota.buckets?.map((b) => ({ ...b, ...(b.group === 'Gemini Models' && { models: ['Gemini Helium', 'Gemini Argon'] }) }));
  quota.unusableFiveHourGroups = ['Gemini Models'];
  expect(primaryPacingModelGroup('antigravity-cli', quota, model)).toBe('Gemini Models');
  expect(hasUnusableAntigravityFiveHourBucket('antigravity-cli', quota, model)).toBe(true);
  quota.unusableFiveHourGroups = ['Claude Models'];
  expect(hasUnusableAntigravityFiveHourBucket('antigravity-cli', quota, model)).toBe(false);
});
