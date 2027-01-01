import { describe, expect, it } from 'vitest';
import type { QuotaView } from './helper-routing';
import {
  FIVE_HOUR_WINDOW_MS, PROJECTION_LOOKBACKS, WEEKLY_WINDOW_MS, isProjectionCurrent, measureQuotaBurn, pacePercent, projectQuota, quotaBars, quotaProjections, quotaWindowKey, sameReset, queryQuotaHistory, type QuotaSample,
} from './quota-pace';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const [TWO_HOURS, ONE_DAY] = PROJECTION_LOOKBACKS;

const view = (over: Partial<QuotaView>): QuotaView => ({ state: 'known', source: 'cli_query', asOf: new Date(NOW).toISOString(), ...over });
/** Readings `[ago, used]` of a window that resets at `reset`. */
const readings = (reset: number, ...points: Array<[ago: number, used: number]>): QuotaSample[] => points.map(([ago, used]) => [NOW - ago, used, reset]);

describe('quotaBars', () => {
  it('lists weekly first, then 5-hour, model and other windows, with a length only where known', () => {
    const bars = quotaBars(view({
      weekly: { usedPercent: 40, resetsAt: null }, fiveHour: { usedPercent: 10, resetsAt: null, limitReached: true },
      modelWindows: [{ name: 'opus', usedPercent: 5, resetsAt: null }], otherWindows: [{ usedPercent: 1, resetsAt: null }],
    }));
    expect(bars.map((b) => [b.key, b.label, b.limitName, b.windowMs])).toEqual([
      ['weekly', 'Weekly', 'weekly limit', WEEKLY_WINDOW_MS],
      ['fiveHour', '5-hour', '5-hour limit', FIVE_HOUR_WINDOW_MS],
      ['model:opus', 'Weekly, Opus', 'Opus weekly limit', WEEKLY_WINDOW_MS],
      ['other:0', 'Other limit', 'limit', null],
    ]);
    expect(bars[1]).toMatchObject({ usedPercent: 10, limitReached: true });
  });

  it('shows a model group’s buckets by window, without repeating the bucket’s name', () => {
    const bars = quotaBars(view({ weekly: null, buckets: [
      { group: 'Gemini Models', bucket: 'Five Hour Limit Remaining', window: '5h', usedPercent: 2, resetsAt: null },
      { group: 'Gemini Models', bucket: 'Weekly Limit Remaining', window: 'weekly', usedPercent: 4, resetsAt: null },
      { group: 'Other Models', bucket: 'First', window: 'monthly', usedPercent: 25, resetsAt: null },
      { group: 'Other Models', bucket: 'Second', window: 'monthly', usedPercent: 30, resetsAt: null },
    ] }));
    expect(bars.map((b) => [b.group, b.label, b.windowMs, b.usedPercent])).toEqual([
      ['Gemini Models', 'Weekly', WEEKLY_WINDOW_MS, 4],
      ['Gemini Models', '5-hour', FIVE_HOUR_WINDOW_MS, 2],
      ['Other Models', 'monthly, First', null, 25],
      ['Other Models', 'monthly, Second', null, 30],
    ]);
  });

  it('keys a raw window the same way as the bar it becomes', () => {
    const at = { asOf: NOW };
    expect(quotaWindowKey({ name: 'week', ...at })).toBe('weekly');
    expect(quotaWindowKey({ name: '5h', ...at })).toBe('fiveHour');
    expect(quotaWindowKey({ name: 'week:Fable', ...at })).toBe('model:Fable');
    expect(quotaWindowKey({ name: 'week_opus', ...at })).toBe('model:opus');
    expect(quotaWindowKey({ name: '90m', ...at })).toBeUndefined();
    const bucket = { group: 'Gemini Models', bucket: 'Weekly Limit', window: 'weekly' };
    expect(quotaWindowKey({ name: 'agy_bucket', ...bucket, ...at })).toBe(quotaBars(view({ buckets: [{ ...bucket, usedPercent: 1, resetsAt: null }] }))[0].key);
  });
});

describe('pacePercent', () => {
  const resetsAt = new Date(NOW + 2 * DAY).toISOString();

  it('is the share of the window already gone', () => {
    expect(pacePercent({ windowMs: WEEKLY_WINDOW_MS, resetsAt }, NOW)).toBeCloseTo((5 / 7) * 100);
    expect(pacePercent({ windowMs: FIVE_HOUR_WINDOW_MS, resetsAt: new Date(NOW + 4 * HOUR).toISOString() }, NOW)).toBeCloseTo(20);
  });

  it('is unknown without a length or reset, past the reset, or before the window began', () => {
    expect(pacePercent({ windowMs: null, resetsAt }, NOW)).toBeUndefined();
    expect(pacePercent({ windowMs: WEEKLY_WINDOW_MS, resetsAt: null }, NOW)).toBeUndefined();
    expect(pacePercent({ windowMs: WEEKLY_WINDOW_MS, resetsAt }, NOW + 2 * DAY)).toBeUndefined();
    expect(pacePercent({ windowMs: FIVE_HOUR_WINDOW_MS, resetsAt }, NOW)).toBeUndefined();
  });
});

describe('projectQuota', () => {
  const reset = NOW + 4 * DAY;

  it('says how early the limit is reached at the recent rate', () => {
    // 10 points an hour from 50%: the limit in 5 hours, 4 days less 5 hours early.
    const out = projectQuota(readings(reset, [HOUR, 40], [30 * MIN, 45], [0, 50]), reset, NOW, TWO_HOURS);
    expect(out).toEqual({ lookback: '2h', newestAt: NOW, outcome: 'runs_out', earlyMs: 4 * DAY - 5 * HOUR });
  });

  it('says what is left at reset when the rate does not reach the limit', () => {
    // 12 points in 24h from 32%: 48 more over 4 days, 20% left.
    const out = projectQuota(readings(reset, [DAY, 20], [12 * HOUR, 26], [0, 32]), reset, NOW, ONE_DAY);
    expect(out).toEqual({ lookback: '24h', newestAt: NOW, outcome: 'left', leftPercent: 20 });
    expect(projectQuota(readings(reset, [HOUR, 32], [30 * MIN, 32], [0, 32]), reset, NOW, TWO_HOURS)).toEqual({ lookback: '2h', newestAt: NOW, outcome: 'left', leftPercent: 68 });
  });

  it('counts the time since the last reading toward the reset, from that reading', () => {
    const out = projectQuota(readings(reset, [90 * MIN, 10], [60 * MIN, 10], [20 * MIN, 10]), reset, NOW, TWO_HOURS);
    expect(out).toEqual({ lookback: '2h', newestAt: NOW - 20 * MIN, outcome: 'left', leftPercent: 90 });
    expect(isProjectionCurrent(out!, NOW + 10 * MIN)).toBe(true);
    expect(isProjectionCurrent(out!, NOW + 10 * MIN + 1)).toBe(false);
  });

  it('says nothing with too few readings, too short a span or no recent one', () => {
    expect(projectQuota(readings(reset, [HOUR, 10], [0, 20]), reset, NOW, TWO_HOURS)).toBeUndefined();
    expect(projectQuota(readings(reset, [29 * MIN, 10], [15 * MIN, 15], [0, 20]), reset, NOW, TWO_HOURS)).toBeUndefined();
    expect(projectQuota(readings(reset, [5 * HOUR, 10], [3 * HOUR, 15], [0, 20]), reset, NOW, ONE_DAY)).toBeUndefined();
    expect(projectQuota(readings(reset, [110 * MIN, 10], [80 * MIN, 15], [31 * MIN, 20]), reset, NOW, TWO_HOURS)).toBeUndefined();
    expect(projectQuota([], reset, NOW, TWO_HOURS)).toBeUndefined();
  });

  it('ignores readings older than the lookback and from another window', () => {
    const old = readings(reset, [3 * HOUR, 0], [150 * MIN, 1]);
    const other = readings(reset - WEEKLY_WINDOW_MS, [100 * MIN, 2], [80 * MIN, 3]);
    expect(projectQuota([...old, ...other, ...readings(reset, [10 * MIN, 10], [0, 11])], reset, NOW, TWO_HOURS)).toBeUndefined();
  });

  it('takes a reset time restated a few minutes apart as the same window', () => {
    const samples: QuotaSample[] = [[NOW - HOUR, 40, reset - 2 * MIN], [NOW - 30 * MIN, 40, reset + MIN], [NOW, 40, reset]];
    expect(projectQuota(samples, reset, NOW, TWO_HOURS)).toMatchObject({ outcome: 'left', leftPercent: 60 });
  });

  it('counts only since used last fell by more than jitter', () => {
    expect(projectQuota(readings(reset, [100 * MIN, 80], [80 * MIN, 85], [40 * MIN, 10], [20 * MIN, 10], [0, 10]), reset, NOW, TWO_HOURS))
      .toMatchObject({ outcome: 'left', leftPercent: 90 });
    expect(projectQuota(readings(reset, [100 * MIN, 80], [80 * MIN, 85], [10 * MIN, 10], [0, 11]), reset, NOW, TWO_HOURS)).toBeUndefined();
  });

  it('keeps the run through a reading that rounds a point lower, and measures the rise', () => {
    const samples = readings(reset, [HOUR, 73], [40 * MIN, 72], [20 * MIN, 74], [0, 75]);
    expect(measureQuotaBurn(samples, reset, NOW, TWO_HOURS)).toEqual({ lastAt: NOW, lastUsed: 75, perMs: 2 / HOUR });
  });

  it('reads two readers a point apart, seconds between them, as one run without making up burn', () => {
    const pairs = (used: number) => [60, 40, 20, 0].flatMap((min): Array<[number, number]> => [[min * MIN + 4000, used], [min * MIN, used + 1]]);
    expect(measureQuotaBurn(readings(reset, ...pairs(76)), reset, NOW, TWO_HOURS)).toMatchObject({ lastUsed: 77, perMs: 0 });
  });

  it('rides out a reader lagging by the whole jitter allowance, and never reports a negative rate', () => {
    expect(measureQuotaBurn(readings(reset, [HOUR, 50], [40 * MIN, 52], [20 * MIN, 50], [0, 54]), reset, NOW, TWO_HOURS))
      .toMatchObject({ lastUsed: 54, perMs: 4 / HOUR });
    expect(measureQuotaBurn(readings(reset, [HOUR, 40], [30 * MIN, 39], [0, 38]), reset, NOW, TWO_HOURS))
      .toMatchObject({ lastUsed: 40, perMs: 0 });
  });

  it('measures a steady rise from its first reading, however closely the next one follows', () => {
    const samples = readings(reset, [HOUR, 40], [HOUR - MIN, 41], [30 * MIN, 45], [0, 50]);
    expect(measureQuotaBurn(samples, reset, NOW, TWO_HOURS)).toMatchObject({ lastUsed: 50, perMs: 10 / HOUR });
  });

  it.each([0, 5, 74])('starts over when used falls from 77 to %i', (after) => {
    const before: Array<[number, number]> = [[110 * MIN, 60], [90 * MIN, 77]];
    expect(measureQuotaBurn(readings(reset, ...before, [40 * MIN, after], [20 * MIN, after + 1], [0, after + 2]), reset, NOW, TWO_HOURS))
      .toMatchObject({ lastUsed: after + 2, perMs: 2 / (40 * MIN) });
    expect(measureQuotaBurn(readings(reset, ...before, [10 * MIN, after], [0, after + 1]), reset, NOW, TWO_HOURS)).toBeUndefined();
  });

  it('uses nothing from the window before a new reset time', () => {
    const previous = readings(reset - WEEKLY_WINDOW_MS, [110 * MIN, 75], [90 * MIN, 77]);
    const current = readings(reset, [40 * MIN, 76], [20 * MIN, 76], [0, 77]);
    expect(measureQuotaBurn([...previous, ...current], reset, NOW, TWO_HOURS)).toMatchObject({ lastUsed: 77, perMs: 1 / (40 * MIN) });
  });

  it('says nothing for a limit already reached', () => {
    expect(projectQuota(readings(reset, [HOUR, 90], [30 * MIN, 95], [0, 100]), reset, NOW, TWO_HOURS)).toBeUndefined();
  });
});

describe('quotaProjections', () => {
  const reset = NOW + 4 * DAY;
  const bars = quotaBars(view({ weekly: { usedPercent: 32, resetsAt: new Date(reset).toISOString() }, fiveHour: { usedPercent: 5, resetsAt: null } }));

  it('gives each bar every lookback that has enough readings, and nothing for the rest', () => {
    const samples = { weekly: readings(reset, [DAY, 20], [12 * HOUR, 26], [HOUR, 31], [30 * MIN, 31.5], [0, 32]), fiveHour: readings(reset, [HOUR, 1], [30 * MIN, 2], [0, 5]) };
    const out = quotaProjections(bars, samples, NOW);
    expect(Object.keys(out)).toEqual(['weekly']);
    expect(out.weekly.map((p) => p.lookback)).toEqual(['2h', '24h']);
    expect(quotaProjections(bars, {}, NOW)).toEqual({});
  });
});


describe('nullable quota history', () => {
  it('excludes untimed samples from timed projections without interpreting null as an epoch', () => {
    const reset = NOW + DAY;
    const samples: QuotaSample[] = [[NOW - HOUR, 10, null], [NOW - 30 * MIN, 20, null], [NOW, 30, null]];
    expect(projectQuota(samples, reset, NOW, TWO_HOURS)).toBeUndefined();
    expect(sameReset(null, null)).toBe(true);
    expect(sameReset(null, 0)).toBe(false);
    expect(sameReset(reset, reset + 8 * MIN, 10 * MIN)).toBe(true);
  });

  it('queries untimed/timed epochs and ranges without changing the source', () => {
    const samples = [
      { at: NOW - MIN, usedPercent: 10, resetsAt: null, activity: { fixedActive: 1, helperActive: 0 } },
      { at: NOW, usedPercent: 20, resetsAt: NOW + DAY },
    ];
    const untimed = queryQuotaHistory(samples, { resetsAt: null });
    expect(untimed).toHaveLength(1);
    untimed[0].activity!.fixedActive = 9;
    expect(samples[0].activity!.fixedActive).toBe(1);
    expect(queryQuotaHistory(samples, { since: NOW, until: NOW })).toEqual([samples[1]]);
  });
});
