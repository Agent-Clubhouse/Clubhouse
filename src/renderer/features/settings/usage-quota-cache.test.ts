import { afterEach, describe, expect, it } from 'vitest';
import type { QuotaView } from '../../../shared/helper-routing';
import { USAGE_QUOTA_CACHE_KEY, loadShownQuotas, nextShownQuota, saveShownQuotas, type ShownQuota } from './usage-quota-cache';

const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const iso = (fromNow: number) => new Date(NOW + fromNow).toISOString();
const view = (over: Partial<QuotaView>): QuotaView => ({
  state: 'known', source: 'cli_query', asOf: iso(0), weekly: { usedPercent: 40, resetsAt: iso(86_400_000) }, fiveHour: { usedPercent: 10, resetsAt: iso(3_600_000) }, ...over,
});
const shown = (): ShownQuota => nextShownQuota(undefined, view({ asOf: iso(-600_000) }), NOW)!;

afterEach(() => { localStorage.clear(); });

it('ignores v1 saved bars that may contain runtime cooldown exhaustion (#5870)', () => {
  const old = nextShownQuota(undefined, view({ weekly: { usedPercent: 42, limitReached: true, resetsAt: iso(60_000) } }), NOW)!;
  localStorage.setItem('clubhouse-usage-quota-v1', JSON.stringify({ 'codex-cli': old }));
  expect(loadShownQuotas()).toEqual({});
});

describe('nextShownQuota', () => {
  const MIN = 60_000;
  const windows = (next: ShownQuota | undefined) => next!.bars.map((b) => [b.key, b.usedPercent, b.asOf]);
  const noPlan = (asOf: string) => view({ state: 'unknown', unknownReason: 'not_applicable', asOf, weekly: undefined, fiveHour: undefined });
  const used = (weekly: number, fiveHour: number, asOf: string, over: Partial<QuotaView> = {}) => view({
    asOf, weekly: { usedPercent: weekly, resetsAt: iso(86_400_000) }, fiveHour: { usedPercent: fiveHour, resetsAt: iso(3_600_000) }, ...over,
  });

  it('keeps what was shown through a failed, unfinished or stale read', () => {
    const before = shown();
    for (const unknownReason of ['read_failed', 'not_read', 'stale'] as const) {
      expect(nextShownQuota(before, view({ state: 'unknown', unknownReason, asOf: null, weekly: null, fiveHour: null }), NOW)).toBe(before);
    }
    expect(nextShownQuota(before, undefined, NOW)).toBe(before);
  });

  it('takes a newer answer and ignores an older one that arrives late', () => {
    const fresh = nextShownQuota(shown(), used(50, 20, iso(0)), NOW)!;
    expect(fresh.bars[0].usedPercent).toBe(50);
    expect(nextShownQuota(fresh, used(1, 1, iso(-60 * MIN)), NOW)).toEqual(fresh);
    expect(nextShownQuota(fresh, noPlan(iso(-60 * MIN)), NOW)).toBe(fresh);
  });

  it('compares each window by its own reading time when a late answer follows a fresh partial one', () => {
    const partial = view({ asOf: iso(0), weekly: null, incompleteWindows: ['weekly'], fiveHour: { usedPercent: 30, resetsAt: iso(3_600_000) } });
    const fresh = nextShownQuota(shown(), partial, NOW)!;
    expect(fresh.asOf).toBe(iso(-10 * MIN));
    // Newer than the kept weekly reading, older than the fresh 5-hour one.
    const late = nextShownQuota(fresh, used(45, 11, iso(-5 * MIN)), NOW)!;
    expect(windows(late)).toEqual([['weekly', 45, iso(-5 * MIN)], ['fiveHour', 30, iso(0)]]);
    expect(late).toMatchObject({ asOf: iso(-5 * MIN), latest: iso(0) });
    expect(windows(nextShownQuota(late, used(1, 1, iso(-7 * MIN)), NOW))).toEqual(windows(late));
  });

  it('judges each window by its own time, not by the oldest one in the answer', () => {
    // Weekly still counts but is older than the 5-hour window, so the answer’s own `asOf` is the weekly one.
    const windowReadAt = { weekly: iso(-10 * MIN), fiveHour: iso(0) };
    const projections = { fiveHour: [{ lookback: '2h' as const, newestAt: NOW, outcome: 'left' as const, leftPercent: 7 }] };
    const fresh = nextShownQuota(undefined, used(40, 20, iso(-10 * MIN)), NOW, { windowReadAt, projections })!;
    expect(fresh).toMatchObject({ asOf: iso(-10 * MIN), latest: iso(0) });
    const late = nextShownQuota(fresh, used(45, 10, iso(-MIN)), NOW, { windowReadAt: { weekly: iso(-MIN), fiveHour: iso(-MIN) } })!;
    expect(windows(late)).toEqual([['weekly', 45, iso(-MIN)], ['fiveHour', 20, iso(0)]]);
    expect(late.bars[1].projections).toEqual(projections.fiveHour);
    expect(nextShownQuota(fresh, noPlan(iso(-5 * MIN)), NOW)).toBe(fresh);
  });

  it('neither removes nor brings back a window on a late answer', () => {
    const weeklyOnly = nextShownQuota(shown(), view({ asOf: iso(0), fiveHour: null }), NOW)!;
    expect(weeklyOnly.bars.map((b) => b.key)).toEqual(['weekly']);
    expect(nextShownQuota(weeklyOnly, used(1, 1, iso(-5 * MIN)), NOW)?.bars.map((b) => b.key)).toEqual(['weekly']);
    const both = shown();
    expect(nextShownQuota(both, view({ asOf: iso(-60 * MIN), fiveHour: null }), NOW)?.bars.map((b) => b.key)).toEqual(['weekly', 'fiveHour']);
  });

  it('clears on a newer answer with no plan limits, and stays clear when an older reading arrives', () => {
    const cleared = nextShownQuota(shown(), noPlan(iso(0)), NOW)!;
    expect(cleared.bars).toEqual([]);
    expect(nextShownQuota(cleared, used(1, 1, iso(-5 * MIN)), NOW)?.bars).toEqual([]);
    expect(nextShownQuota(cleared, used(2, 3, iso(MIN)), NOW + MIN)?.bars.map((b) => b.usedPercent)).toEqual([2, 3]);
  });

  it('doesn’t trust a saved time ahead of the clock', () => {
    const ahead = nextShownQuota(undefined, used(90, 90, iso(24 * 60 * MIN)), NOW)!;
    expect(nextShownQuota(ahead, used(5, 5, iso(0)), NOW)?.bars.map((b) => b.usedPercent)).toEqual([5, 5]);
  });

  it('keeps a window left out as too old, with the older age, until it resets', () => {
    const partial = view({ weekly: null, incompleteWindows: ['weekly'], fiveHour: { usedPercent: 20, resetsAt: iso(3_600_000) } });
    const next = nextShownQuota(shown(), partial, NOW)!;
    expect(next.bars.map((b) => [b.key, b.usedPercent])).toEqual([['weekly', 40], ['fiveHour', 20]]);
    expect(next.asOf).toBe(iso(-10 * MIN));
    expect(nextShownQuota(shown(), partial, NOW + 2 * 86_400_000)?.bars.map((b) => b.key)).toEqual(['fiveHour']);
  });

  it('drops a window a complete answer no longer lists', () => {
    expect(nextShownQuota(shown(), view({ fiveHour: null }), NOW)?.bars.map((b) => b.key)).toEqual(['weekly']);
  });
});

describe('saved quotas', () => {
  it('come back as saved, without projections or a provider with nothing to show', () => {
    const projected = nextShownQuota(undefined, view({}), NOW, { projections: { weekly: [{ lookback: '2h', newestAt: NOW, outcome: 'left', leftPercent: 1 }] } })!;
    expect(projected.bars[0].projections).toHaveLength(1);
    saveShownQuotas({ 'codex-cli': projected, 'claude-code': { bars: [], asOf: null, latest: iso(0) } });
    expect(loadShownQuotas()).toEqual({ 'codex-cli': nextShownQuota(undefined, view({}), NOW) });
  });

  it('are ignored when they aren’t what was saved', () => {
    for (const saved of ['not json', '[]', '{"codex-cli":{"asOf":null,"bars":[{"key":1}]}}', '{"codex-cli":3}']) {
      localStorage.setItem(USAGE_QUOTA_CACHE_KEY, saved);
      expect(loadShownQuotas()).toEqual({});
    }
  });
});

it('keeps existing v2 percentages canonical when upgrading the count-up display', () => {
  const cached = shown();
  localStorage.setItem(USAGE_QUOTA_CACHE_KEY, JSON.stringify({ 'codex-cli': cached }));
  expect(loadShownQuotas()['codex-cli']).toEqual(cached);
  expect(loadShownQuotas()['codex-cli'].bars[0].usedPercent).toBe(40);
});
