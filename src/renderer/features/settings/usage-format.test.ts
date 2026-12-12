import { describe, expect, it } from 'vitest';
import type { QuotaBar } from '../../../shared/quota-pace';
import type { UsageRollupTotals } from '../../../shared/usage-rollup.mjs';
import { asOfText, groupPlanBars, projectionText, providerUsageText, remainingFill, remainingText, resetText, roleName, usageText } from './usage-format';

const totals = (over: Partial<UsageRollupTotals>): UsageRollupTotals => ({
  turns: 2, turnsWithoutUsage: 0, turnsWithoutId: 0, uncachedInput: 100, missing: {}, sources: {},
  input: 1_200_000, cachedInput: 1_100_000, cacheWrite: null, output: 40_000, reasoning: null, ...over,
});

const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const bar = (over: Partial<QuotaBar>): QuotaBar => ({ key: 'weekly', label: 'Weekly', limitName: 'weekly limit', windowMs: null, usedPercent: 61.6, resetsAt: null, ...over });

describe('plan limit text', () => {
  it('reads every window as percent remaining', () => {
    expect(remainingText(bar({}), NOW)).toBe('38% remaining');
    expect(remainingFill(bar({}), NOW)).toBe(38);
    expect(remainingText(bar({ usedPercent: 0 }), NOW)).toBe('100% remaining');
    expect(remainingText(bar({ usedPercent: 100 }), NOW)).toBe('0% remaining');
    expect(remainingText(bar({ usedPercent: 10, limitReached: true }), NOW)).toBe('Limit reached');
    expect(remainingFill(bar({ usedPercent: 10, limitReached: true }), NOW)).toBe(0);
  });

  it('says unknown, never a percentage, when there is none or the window has reset since', () => {
    expect(remainingText(bar({ usedPercent: null }), NOW)).toBe('unknown');
    const past = bar({ resetsAt: new Date(NOW - 1).toISOString() });
    expect(remainingText(past, NOW)).toBe('unknown');
    expect(resetText(past, NOW)).toBe('Reset since this reading');
  });

  it('picks the lowest-remaining model group as limiting and keeps the rest in others', () => {
    const grouped = [
      bar({ key: 'a-w', group: 'Gemini Models', usedPercent: 10 }),
      bar({ key: 'a-5h', group: 'Gemini Models', label: '5-hour', usedPercent: 5 }),
      bar({ key: 'b-w', group: 'Claude Models', usedPercent: 75 }),
      bar({ key: 'b-5h', group: 'Claude Models', label: '5-hour', usedPercent: 40 }),
      bar({ key: 'c-w', group: 'Flash Models', usedPercent: 20 }),
    ];
    const result = groupPlanBars(grouped, NOW);
    expect(result.ungrouped).toEqual([]);
    expect(result.limiting?.group).toBe('Claude Models');
    expect(result.limiting?.bars.map((b) => b.key)).toEqual(['b-w', 'b-5h']);
    expect(result.others.map((g) => g.group)).toEqual(['Gemini Models', 'Flash Models']);

    const reached = groupPlanBars([
      bar({ key: 'a-w', group: 'Gemini Models', usedPercent: 90 }),
      bar({ key: 'b-w', group: 'Claude Models', usedPercent: 10, limitReached: true }),
    ], NOW);
    expect(reached.limiting?.group).toBe('Claude Models');
  });

  it('names the reset’s day and time, and the date when it is more than a week off', () => {
    const soon = new Date(NOW + 2 * 86_400_000);
    expect(resetText(bar({ resetsAt: soon.toISOString() }), NOW)).toBe(`Resets ${soon.toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`);
    const far = new Date(NOW + 20 * 86_400_000);
    expect(resetText(bar({ resetsAt: far.toISOString() }), NOW)).toBe(`Resets ${far.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`);
    expect(resetText(bar({}), NOW)).toBeUndefined();
    expect(resetText(bar({ resetsAt: 'soon' }), NOW)).toBeUndefined();
  });

  it('says how old a reading is', () => {
    const at = (ms: number) => asOfText(new Date(NOW - ms).toISOString(), NOW);
    expect(at(-5_000)).toBe('as of just now');
    expect(at(2 * 60_000 + 30_000)).toBe('as of 2m ago');
    expect(at(3 * 3_600_000)).toBe('as of 3h ago');
    expect(at(3 * 86_400_000)).toBe('as of 3d ago');
    expect(asOfText(null, NOW)).toBeUndefined();
  });

  it('words a projection by its lookback and outcome', () => {
    expect(projectionText(bar({}), { lookback: '2h', newestAt: NOW, outcome: 'runs_out', earlyMs: 47 * 3_600_000 })).toBe('At the last 2 hours’ rate, weekly limit reached ~2 days early');
    expect(projectionText(bar({}), { lookback: '24h', newestAt: NOW, outcome: 'left', leftPercent: 20 })).toBe('At the last 24 hours’ rate, ~20% left at reset');
    const early = (earlyMs: number) => projectionText(bar({ limitName: '5-hour limit' }), { lookback: '2h', newestAt: NOW, outcome: 'runs_out', earlyMs });
    expect(early(30 * 3_600_000)).toBe('At the last 2 hours’ rate, 5-hour limit reached ~30 hours early');
    expect(early(44 * 60_000)).toBe('At the last 2 hours’ rate, 5-hour limit reached ~45 minutes early');
    expect(early(60_000)).toBe('At the last 2 hours’ rate, 5-hour limit reached about when it resets');
  });
});

describe('usageText', () => {
  it('labels missing figures as not reported and keeps reported zeros', () => {
    expect(usageText(totals({}))).toBe('2 turns, 1.2M input, 1.1M cached input, cache writes not reported, 40K output, reasoning not reported');
    expect(usageText(totals({ input: null, cachedInput: null, output: 0, turnsWithoutUsage: 1 }))).toBe('2 turns, input not reported, cached input not reported, cache writes not reported, 0 output (partial), reasoning not reported. 1 reported no usage');
    expect(usageText(totals({ cacheWrite: 0, reasoning: 0 }))).toContain('0 cache writes, 40K output, 0 reasoning');
  });

  it('marks each incomplete subtotal partial without hiding other missing figures', () => {
    expect(usageText(totals({ cacheWrite: 7, missing: { input: 1, cachedInput: 1, cacheWrite: 1, output: 1, reasoning: 2 } })))
      .toBe('2 turns, 1.2M input (partial), 1.1M cached input (partial), 7 cache writes (partial), 40K output (partial), reasoning not reported');
  });

  it('keeps turns with no token figures explicit rather than zero', () => {
    const text = usageText(totals({ input: null, cachedInput: null, cacheWrite: null, output: null, reasoning: null, turnsWithoutUsage: 2 }));
    expect(text).toBe('2 turns, input not reported, cached input not reported, cache writes not reported, output not reported, reasoning not reported. 2 reported no usage');
    expect(text).not.toMatch(/\b0\b/);
  });

  it('names unsupported terminal coverage without hiding supported chat figures', () => {
    expect(providerUsageText('antigravity-cli', undefined, false)).toBe('Tokens not reported. No usage logged. Usage logging is off. Terminal usage is unsupported.');
    expect(providerUsageText('copilot-cli', totals({}), true)).toBe(`${usageText(totals({}))}. Terminal usage is unsupported.`);
    expect(providerUsageText('codex-cli', totals({}), false)).toBe(usageText(totals({})));
  });

  it('says when turns had no id, since a repeat of one can’t be told apart', () => {
    expect(usageText(totals({ turnsWithoutId: 1 }))).toBe('2 turns, 1.2M input, 1.1M cached input, cache writes not reported, 40K output, reasoning not reported. 1 turn had no id and may be counted twice');
    expect(usageText(totals({ turnsWithoutUsage: 1, turnsWithoutId: 2 }))).toMatch(/1 reported no usage\. 2 turns had no id and may be counted twice$/);
  });

  it('says no usage was logged rather than 0', () => {
    expect(usageText(undefined)).toBe('Tokens not reported. No usage logged.');
    expect(usageText(totals({ turns: 0 }))).toBe('Tokens not reported. No usage logged.');
  });

  it('names roles plainly', () => {
    expect(roleName('helper')).toBe('Helpers');
    expect(roleName('something-new')).toBe('something-new');
  });
});
