import { describe, expect, it } from 'vitest';
import {
  DECISION_QUOTA_WINDOW_NAMES, HELPER_TASK_PROFILES, HELPER_TELEMETRY_LIMITS,
  HELPER_TELEMETRY_SCHEMA_VERSION, USAGE_BASELINES, USAGE_SCOPES, USAGE_SOURCES, usageCompleteness,
} from './helper-usage-contract';

describe('helper usage contract', () => {
  it('distinguishes missing figures from reported zero, even for cache and reasoning alone', () => {
    expect(usageCompleteness({ input: undefined, output: undefined })).toBe('none');
    expect(usageCompleteness({ input: 0, output: 0 })).toBe('complete');
    for (const key of ['input', 'output', 'cachedInput', 'cacheWrite', 'reasoning']) {
      expect(usageCompleteness({ [key]: 0 }), key).toBe('partial');
    }
    expect(usageCompleteness({ input: 10, cachedInput: 4, reasoning: 2 })).toBe('partial');
    expect(usageCompleteness({ output: 3, cacheWrite: 1 })).toBe('partial');
  });

  it('keeps attribution and reset boundaries distinct in schema v1', () => {
    expect(HELPER_TELEMETRY_SCHEMA_VERSION).toBe(1);
    expect(USAGE_SOURCES).toEqual(['provider_turn', 'provider_session_cumulative', 'summed_calls', 'cumulative_delta', 'unknown']);
    expect(USAGE_SCOPES).toEqual(['main', 'inclusive', 'unscoped']);
    expect(USAGE_BASELINES).toEqual(['run', 'lifetime', 'after_reset']);
  });

  it('limits task and quota labels to categories with a fallback for unspecified input', () => {
    expect(HELPER_TASK_PROFILES).toEqual(['unspecified', 'small', 'medium', 'large', 'implementation', 'review', 'research']);
    expect(DECISION_QUOTA_WINDOW_NAMES).toEqual(['weekly', 'fiveHour', 'other', 'model']);
  });

  it('bounds event volume and retention of inactive helpers', () => {
    expect(HELPER_TELEMETRY_LIMITS).toMatchObject({
      maxCandidatesPerDecision: 8, maxUsageSamplesPerRun: 200, maxEventsPerHour: 2000,
      maxInactiveLedgerEntries: 500, ledgerInactiveRetentionMs: 2_592_000_000,
    });
  });

  it('expresses the quota sampling policy in milliseconds and basis points', () => {
    expect(HELPER_TELEMETRY_LIMITS).toMatchObject({
      maxQuotaSamplesPerProviderPerHour: 12,
      quotaSampleMinGapMs: 300_000, quotaSampleIntervalMs: 900_000, quotaSampleChangeBp: 100,
    });
  });
});
