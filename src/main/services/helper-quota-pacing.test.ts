import { describe, expect, it } from 'vitest';
import { antigravityAutoQuota, classifyQuota, type QuotaView } from '../../shared/helper-routing';
import { AUTO_FIVE_HOUR_MS, DEFAULT_FIVE_HOUR_WINDOWS_PER_WEEK, MIN_LEARNED_FIVE_HOUR_DELTA_BP } from '../../shared/helper-quota-pacing';
import {
  QuotaPacingTracker,
  computePacingAssessment,
  hasUnusableAntigravityFiveHourBucket,
  primaryPacingModelGroup,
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
