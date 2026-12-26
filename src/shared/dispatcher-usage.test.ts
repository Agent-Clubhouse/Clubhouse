import { describe, expect, it } from 'vitest';
import { DISPATCHER_USAGE_KINDS, emptyUsageSplit, emptyUsageTotals } from './dispatcher-usage';

const zero = {
  turns: 0,
  turnsWithoutUsage: 0,
  input: 0,
  cachedInput: 0,
  cacheWrite: 0,
  output: 0,
  reasoning: 0,
  costUsd: 0,
  costIsEstimate: false,
};

describe('dispatcher usage', () => {
  it('lists conversations before background work', () => {
    expect(DISPATCHER_USAGE_KINDS).toStrictEqual(['conversations', 'background']);
  });

  it('creates independent zero totals with no estimated cost', () => {
    const totals = emptyUsageTotals();
    expect(totals).toStrictEqual(zero);
    totals.turns++;
    totals.costIsEstimate = true;
    const fresh = emptyUsageTotals();
    expect(fresh).not.toBe(totals);
    expect(fresh).toStrictEqual(zero);
  });

  it('keeps both sides independent within and across daily splits', () => {
    const day = '2024-02-29';
    const split = emptyUsageSplit(day);
    expect(split).toStrictEqual({ day, conversations: zero, background: zero });
    expect(split.conversations).not.toBe(split.background);
    split.conversations.input = 42;
    expect(split.background).toStrictEqual(zero);
    split.background.costUsd = 1;
    expect(split.conversations.costUsd).toBe(0);

    for (const date of [day, '2024-03-01']) {
      const fresh = emptyUsageSplit(date);
      expect(fresh).not.toBe(split);
      expect(fresh.conversations).not.toBe(split.conversations);
      expect(fresh.background).not.toBe(split.background);
      expect(fresh).toStrictEqual({ day: date, conversations: zero, background: zero });
    }
  });
});
