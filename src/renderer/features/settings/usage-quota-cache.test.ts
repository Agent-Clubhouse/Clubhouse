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

describe('nextShownQuota', () => {
  it('keeps what was shown through a failed, unfinished or stale read', () => {
    const before = shown();
    for (const unknownReason of ['read_failed', 'not_read', 'stale'] as const) {
      expect(nextShownQuota(before, view({ state: 'unknown', unknownReason, asOf: null, weekly: null, fiveHour: null }), NOW)).toBe(before);
    }
    expect(nextShownQuota(before, undefined, NOW)).toBe(before);
  });

  it('takes a newer answer and ignores an older one that arrives late', () => {
    const before = shown();
    expect(nextShownQuota(before, view({ weekly: { usedPercent: 50, resetsAt: iso(86_400_000) } }), NOW)?.bars[0].usedPercent).toBe(50);
    expect(nextShownQuota(before, view({ asOf: iso(-3_600_000) }), NOW)).toBe(before);
  });

  it('keeps a window left out as too old, with the older age, until it resets', () => {
    const partial = view({ weekly: null, incompleteWindows: ['weekly'], fiveHour: { usedPercent: 20, resetsAt: iso(3_600_000) } });
    const next = nextShownQuota(shown(), partial, NOW)!;
    expect(next.bars.map((b) => [b.key, b.usedPercent])).toEqual([['weekly', 40], ['fiveHour', 20]]);
    expect(next.asOf).toBe(iso(-600_000));
    expect(nextShownQuota(shown(), partial, NOW + 2 * 86_400_000)?.bars.map((b) => b.key)).toEqual(['fiveHour']);
  });

  it('drops a window a complete answer no longer lists', () => {
    expect(nextShownQuota(shown(), view({ fiveHour: null }), NOW)?.bars.map((b) => b.key)).toEqual(['weekly']);
  });
});

describe('saved quotas', () => {
  it('come back as saved', () => {
    saveShownQuotas({ 'codex-cli': shown() });
    expect(loadShownQuotas()).toEqual({ 'codex-cli': shown() });
  });

  it('are ignored when they aren’t what was saved', () => {
    for (const saved of ['not json', '[]', '{"codex-cli":{"asOf":null,"bars":[{"key":1}]}}', '{"codex-cli":3}']) {
      localStorage.setItem(USAGE_QUOTA_CACHE_KEY, saved);
      expect(loadShownQuotas()).toEqual({});
    }
  });
});
