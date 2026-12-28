import { describe, expect, it } from 'vitest';
import type { QuotaView } from '../../shared/helper-routing';
import { exhaustedPoolText, mixedPoolSummary } from './provider-quota-summary';

const NOW = Date.parse('2026-12-28T18:00:00.000Z');
const AS_OF = new Date(NOW).toISOString();
const RESET = new Date(NOW + 5 * 86_400_000).toISOString();

describe('mixedPoolSummary', () => {
  it('projects the healthiest measured pool when one pool is near_limit and another is healthy', () => {
    const raw: QuotaView = {
      state: 'near_limit',
      source: 'cli_query',
      asOf: AS_OF,
      limitingWindow: 'other',
      resetsAt: RESET,
      unscopedLimitReached: false,
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly', window: 'weekly', usedPercent: 1, resetsAt: RESET },
        { group: 'Claude and GPT models', bucket: 'Weekly', window: 'weekly', usedPercent: 100, resetsAt: RESET },
      ],
    };

    const summary = mixedPoolSummary('antigravity-cli', raw, NOW);
    expect(summary).toBeDefined();
    const projected: QuotaView = summary!.quota;
    expect(projected.state).toBe('known');
    expect(projected.limitingWindow).toBeUndefined();
    expect(projected.resetsAt).toBeUndefined();
    expect(summary?.exhausted.map((p) => p.id)).toEqual(['Claude and GPT models']);
    expect(exhaustedPoolText(summary!.exhausted)).toContain('Claude and GPT models is close to its plan limit.');
  });

  it('keeps exhausted mixed-pool summary and stays conservative when all pools are near_limit or unscopedLimitReached is true', () => {
    const allNearLimit: QuotaView = {
      state: 'near_limit',
      source: 'cli_query',
      asOf: AS_OF,
      unscopedLimitReached: false,
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly', window: 'weekly', usedPercent: 96, resetsAt: RESET },
        { group: 'Claude and GPT models', bucket: 'Weekly', window: 'weekly', usedPercent: 100, resetsAt: RESET },
      ],
    };
    expect(mixedPoolSummary('antigravity-cli', allNearLimit, NOW)).toBeUndefined();

    const unscoped: QuotaView = {
      state: 'near_limit',
      source: 'cli_query',
      asOf: AS_OF,
      unscopedLimitReached: true,
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly', window: 'weekly', usedPercent: 1, resetsAt: RESET },
        { group: 'Claude and GPT models', bucket: 'Weekly', window: 'weekly', usedPercent: 100, resetsAt: RESET },
      ],
    };
    expect(mixedPoolSummary('antigravity-cli', unscoped, NOW)).toBeUndefined();

    const mixedExhausted: QuotaView = {
      state: 'exhausted',
      source: 'cli_query',
      asOf: AS_OF,
      limitingWindow: 'other',
      resetsAt: RESET,
      unscopedLimitReached: false,
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly', window: 'weekly', usedPercent: 10, resetsAt: RESET },
        { group: 'Claude and GPT models', bucket: 'Weekly', window: 'weekly', usedPercent: 100, limitReached: true, resetsAt: RESET },
      ],
    };
    const summary = mixedPoolSummary('antigravity-cli', mixedExhausted, NOW);
    expect(summary?.quota.state).toBe('known');
    expect(exhaustedPoolText(summary!.exhausted)).toContain('Limit reached for Claude and GPT models.');
  });
});
