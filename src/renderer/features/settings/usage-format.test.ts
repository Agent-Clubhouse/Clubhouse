import { describe, expect, it } from 'vitest';
import type { QuotaBar } from '../../../shared/quota-pace';
import { rollupUsage, type UsageRollupTotals } from '../../../shared/usage-rollup.mjs';
import { asOfText, countdownText, partialHistoryText, periodText, tokenMix, WEIGHT, groupPlanBars, projectionText, usedFill, usedText, providerUsageText, resetText, roleName, usageText } from './usage-format';

const totals = (over: Partial<UsageRollupTotals>): UsageRollupTotals => ({
  turns: 2, turnsWithoutUsage: 0, turnsWithoutId: 0, uncachedInput: 100, missing: {}, sources: {},
  input: 1_200_000, cachedInput: 1_100_000, cacheWrite: null, output: 40_000, reasoning: null, ...over,
});

const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const bar = (over: Partial<QuotaBar>): QuotaBar => ({ key: 'weekly', label: 'Weekly', limitName: 'weekly limit', windowMs: null, usedPercent: 61.6, resetsAt: null, ...over });

describe('plan limit text', () => {
  it('reads every window as percent used', () => {
    expect(usedText(bar({}), NOW)).toBe('62% used');
    expect(usedFill(bar({}), NOW)).toBe(62);
    expect(usedText(bar({ usedPercent: 0 }), NOW)).toBe('0% used');
    expect(usedText(bar({ usedPercent: 100 }), NOW)).toBe('100% used');
    expect(usedText(bar({ usedPercent: 10, limitReached: true }), NOW)).toBe('100% used (Limit reached)');
    expect(usedFill(bar({ usedPercent: 10, limitReached: true }), NOW)).toBe(100);
  });

  it('says unknown, never a percentage, when there is none or the window has reset since', () => {
    expect(usedText(bar({ usedPercent: null }), NOW)).toBe('unknown');
    const past = bar({ resetsAt: new Date(NOW - 1).toISOString() });
    expect(usedText(past, NOW)).toBe('unknown');
    expect(resetText(past, NOW)).toBe('Reset since this reading');
  });

  it('keeps every model group together and moves only current reached limits to the end', () => {
    const grouped = [
      bar({ key: 'a-w', group: 'Gemini Models', usedPercent: 10 }),
      bar({ key: 'a-5h', group: 'Gemini Models', label: '5-hour', usedPercent: 5 }),
      bar({ key: 'b-w', group: 'Claude Models', usedPercent: 75 }),
      bar({ key: 'b-5h', group: 'Claude Models', label: '5-hour', usedPercent: 40 }),
      bar({ key: 'c-w', group: 'Flash Models', usedPercent: 20 }),
    ];
    const result = groupPlanBars(grouped, NOW);
    expect(result.ungrouped).toEqual([]);
    expect(result.groups.map((g) => g.group)).toEqual(['Gemini Models', 'Claude Models', 'Flash Models']);
    expect(result.groups[1].bars.map((b) => b.key)).toEqual(['b-w', 'b-5h']);

    const reached = groupPlanBars([
      bar({ key: 'b-w', group: 'Claude Models', usedPercent: 10 }),
      bar({ key: 'b-5h', group: 'Claude Models', usedPercent: 100, limitReached: true }),
      bar({ key: 'a-w', group: 'Gemini Models', usedPercent: 100 }),
      bar({ key: 'c-w', group: 'Flash Models', limitReached: true, resetsAt: new Date(NOW - 1).toISOString() }),
    ], NOW);
    expect(reached.groups.map((g) => g.group)).toEqual(['Gemini Models', 'Flash Models', 'Claude Models']);
    expect(reached.groups[2].bars.map((b) => b.key)).toEqual(['b-w', 'b-5h']);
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
    expect(projectionText(bar({}), { lookback: '24h', newestAt: NOW, outcome: 'left', leftPercent: 20 })).toBe('At the last 24 hours’ rate, projected ~80% used at reset');
    const early = (earlyMs: number) => projectionText(bar({ limitName: '5-hour limit' }), { lookback: '2h', newestAt: NOW, outcome: 'runs_out', earlyMs });
    expect(early(30 * 3_600_000)).toBe('At the last 2 hours’ rate, 5-hour limit reached ~30 hours early');
    expect(early(44 * 60_000)).toBe('At the last 2 hours’ rate, 5-hour limit reached ~45 minutes early');
    expect(early(60_000)).toBe('At the last 2 hours’ rate, 5-hour limit reached about when it resets');
  });
});

describe('usageText', () => {
  it('keeps unknown figures unknown and a reported zero as 0', () => {
    expect(usageText(totals({}))).toBe('2 turns, 1.2M input (1.1M cached), 40K output, unknown reasoning');
    expect(usageText(totals({ input: null, cachedInput: null, output: 0, turnsWithoutUsage: 1 }))).toBe('2 turns, unknown input, 0 output, unknown reasoning. 1 reported no usage');
  });

  it('says when turns had no id, since a repeat of one can’t be told apart', () => {
    expect(usageText(totals({ turnsWithoutId: 1 }))).toBe('2 turns, 1.2M input (1.1M cached), 40K output, unknown reasoning. 1 turn had no id and may be counted twice');
    expect(usageText(totals({ turnsWithoutUsage: 1, turnsWithoutId: 2 }))).toMatch(/1 reported no usage\. 2 turns had no id and may be counted twice$/);
  });

  it('says no usage was logged rather than 0', () => {
    expect(usageText(undefined)).toBe('No usage logged');
    expect(usageText(totals({ turns: 0 }))).toBe('No usage logged');
  });

  it('says token usage was not reported when no turn reported any', () => {
    const none = { input: null, cachedInput: null, output: null, missing: { input: 2, cachedInput: 2, cacheWrite: 2, output: 2, reasoning: 2 } };
    expect(usageText(totals({ ...none, turnsWithoutUsage: 2 }))).toBe('2 turns, token usage not reported');
    expect(usageText(totals({ ...none, turns: 1, turnsWithoutUsage: 1, turnsWithoutId: 1 }))).toBe('1 turn, token usage not reported. 1 turn had no id and may be counted twice');
  });

  it('adds cache writes when they were reported, a reported zero included', () => {
    expect(usageText(totals({ cacheWrite: 20_000 }))).toBe('2 turns, 1.2M input (1.1M cached, 20K written to cache), 40K output, unknown reasoning');
    expect(usageText(totals({ cachedInput: null, cacheWrite: 0 }))).toBe('2 turns, 1.2M input (0 written to cache), 40K output, unknown reasoning');
  });

  it('names each total that leaves some turns out, beyond the turns that reported nothing', () => {
    expect(usageText(totals({ turns: 5, turnsWithoutUsage: 1, reasoning: 9_000, missing: { input: 1, cachedInput: 2, cacheWrite: 5, output: 1, reasoning: 3 } })))
      .toBe('5 turns, 1.2M input (1.1M cached), 40K output, 9K reasoning. 1 reported no usage. Totals are partial: 1 turn didn’t report cached input, 2 turns didn’t report reasoning');
    expect(usageText(totals({ turns: 5, turnsWithoutUsage: 2, missing: { input: 2, cachedInput: 2, cacheWrite: 5, output: 2, reasoning: 5 } }))).not.toContain('partial');
  });

  it('agrees with what the rollup counts as missing', () => {
    const line = (turnId: string, figures: Record<string, number>) => ({ ts: '2026-12-05T10:00:00.000Z', ns: 'core:usage', msg: 'Usage turn', meta: { agentId: 'a', sessionId: 's', turnId, ...figures } });
    const { totals: rolled } = rollupUsage([line('1', { input: 100, cacheWrite: 7, output: 5 }), line('2', { input: 200 }), line('3', {})]);
    expect(usageText(rolled)).toBe('3 turns, 300 input (7 written to cache), 5 output, unknown reasoning. 1 reported no usage. Totals are partial: 1 turn didn’t report cache writes, 1 turn didn’t report output');
  });

  it('gives a provider with nothing logged its reason, by whether usage is being recorded', () => {
    expect(providerUsageText(undefined, true)).toBe('No usage logged');
    expect(providerUsageText(undefined, false)).toBe('No usage logged. Usage recording is off, so new turns aren’t counted');
    expect(providerUsageText(totals({}), false)).toBe(usageText(totals({})));
  });

  it('names roles plainly', () => {
    expect(roleName('helper')).toBe('Helpers');
    expect(roleName('something-new')).toBe('something-new');
  });
});

it('projects Gemini-first tiers through groupPlanBars', () => {
  const result = groupPlanBars([
    bar({ group: 'Claude and GPT models', limitReached: true }),
    bar({ group: 'Gemini Models', usedPercent: 15 }),
  ], NOW, 'antigravity-cli');
  expect(result.groups.map((g) => [g.group, g.tier])).toEqual([
    ['Gemini Models', 'primary'], ['Claude and GPT models', 'secondary'],
  ]);
});

describe('period coverage text', () => {
  const since = '2026-12-16';
  const lead = 'Some turns since 2026-12-16 (UTC) may be missing, so these totals are a lower bound.';

  it('keeps the period’s first day, and marks it partial only on partialHistory', () => {
    for (const coverageStart of ['2026-12-22', since, '2026-12-01', undefined]) {
      expect(periodText({ since, partialHistory: true, coverageStart })).toBe('Since 2026-12-16 (UTC) · partial');
    }
    for (const coverage of [{ since, partialHistory: false, coverageStart: '2026-12-22' }, { since }]) {
      expect(periodText(coverage)).toBe('Since 2026-12-16 (UTC)');
      expect(partialHistoryText(coverage)).toBeUndefined();
    }
  });

  it('names a continuity date only when it falls inside the period', () => {
    expect(partialHistoryText({ since, partialHistory: true, coverageStart: '2026-12-22' }))
      .toBe(`${lead} Usage history has no known gap from 2026-12-22 (UTC). Turns recorded before then are still counted.`);
    for (const coverageStart of [since, '2026-12-01', undefined]) expect(partialHistoryText({ since, partialHistory: true, coverageStart })).toBe(lead);
  });
});

describe('token mix', () => {
  const turn = (meta: Record<string, unknown>, id: string) => ({ ns: 'core:usage', msg: 'Usage turn', ts: '2026-12-16T10:00:00.000Z', meta: { recordId: id, ...meta } });

  it('takes cached input and cache writes out of input when every turn reported them', () => {
    expect(tokenMix(totals({ cacheWrite: 20_000 })).parts).toEqual([
      { kind: 'input', value: 80_000 }, { kind: 'cachedInput', value: 1_100_000 }, { kind: 'cacheWrite', value: 20_000 }, { kind: 'output', value: 40_000 },
    ]);
  });

  it('doesn’t split input when the input and cached totals come from different turns', () => {
    const rolled = rollupUsage([turn({ input: 100, cachedInput: 0 }, 'a'), turn({ cachedInput: 30 }, 'b')]).totals;
    expect(tokenMix(rolled).parts).toEqual([{ kind: 'allInput', value: 100 }]);
    expect(tokenMix(rolled).unknown).toContain('cache breakdown');
  });

  it('doesn’t call input uncached when no cache figure was reported', () => {
    const rolled = rollupUsage([turn({ input: 100, output: 5 }, 'a')]).totals;
    expect(tokenMix(rolled).parts).toEqual([{ kind: 'allInput', value: 100 }, { kind: 'output', value: 5 }]);
  });

  it('leaves cache writes inside input when only some turns reported them', () => {
    const rolled = rollupUsage([turn({ input: 100, cachedInput: 40, cacheWrite: 10 }, 'a'), turn({ input: 100, cachedInput: 40 }, 'b')]).totals;
    expect(tokenMix(rolled).parts).toEqual([{ kind: 'input', value: 120 }, { kind: 'cachedInput', value: 80 }]);
    expect(tokenMix(rolled).unknown).toContain('cache writes');
  });

  it('names unknown figures instead of counting them as 0', () => {
    expect(tokenMix(totals({ input: null, cachedInput: null, output: null }))).toEqual({ parts: [], weight: 0, unknown: ['input', 'output'] });
    expect(tokenMix(undefined)).toEqual({ parts: [], weight: 0, unknown: [] });
  });

  it('keeps proportions finite for totals too large to add', () => {
    const { parts, weight } = tokenMix(totals({ input: 1e308, cachedInput: 0, output: 1e308 }));
    expect(parts.map((part) => ((part.value * WEIGHT) / weight) * 100)).toEqual([50, 50]);
    expect(tokenMix(totals({ input: Infinity, output: 1 })).parts).toEqual([{ kind: 'output', value: 1 }]);
  });
});

describe('reset countdown', () => {
  const at = (ms: number) => countdownText(bar({ resetsAt: new Date(NOW + ms).toISOString() }), NOW);

  it('counts down in the largest two units, and says nothing once reset', () => {
    expect(at(45 * 60_000)).toBe('resets in 45m');
    expect(at(200 * 60_000)).toBe('resets in 3h 20m');
    expect(at(52 * 3_600_000)).toBe('resets in 2d 4h');
    expect(at(-1)).toBeUndefined();
    expect(countdownText(bar({}), NOW)).toBeUndefined();
  });
});
