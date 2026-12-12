import { PROVIDER_DESCRIPTORS } from '../providers/descriptors';
import type { UsageRollupTotals } from '../usage-rollup.mjs';
import type { UsageSummary, UsageSummaryProvider } from '../usage-summary';

export const SNAPSHOT_READ_AT = '2026-12-12T12:05:00.000Z';
export const SNAPSHOT_OBSERVED_AT = '2026-12-12T12:00:00.000Z';
export const SNAPSHOT_RESET_AT = '2026-12-13T12:00:00.000Z';

export function usageTotals(over: Partial<UsageRollupTotals> = {}): UsageRollupTotals {
  return { turns: 2, turnsWithoutUsage: 0, turnsWithoutId: 0, input: 150, cachedInput: 100, cacheWrite: 20,
    output: 30, reasoning: null, uncachedInput: 50, missing: { reasoning: 2 }, sources: { provider_turn: 2 }, ...over };
}

/** One numeric-only fixture shared by pure projection and service tests. */
export function usageSummaryFixture(): UsageSummary {
  return { days: 1, since: '2026-12-12', noLines: false, linesRecorded: true, roles: [], otherProviders: [],
    providers: Object.values(PROVIDER_DESCRIPTORS).map((descriptor): UsageSummaryProvider => {
      const common = { id: descriptor.id, name: descriptor.displayName, quotaKind: descriptor.helperRouting.quota };
      if (descriptor.id === 'claude-code') return { ...common, usage: usageTotals(), quota: {
        state: 'known', source: 'cli_query', asOf: SNAPSHOT_OBSERVED_AT, weekly: { usedPercent: 40, resetsAt: SNAPSHOT_RESET_AT },
      } };
      if (descriptor.id === 'codex-cli') return { ...common,
        usage: usageTotals({ input: 0, cachedInput: 0, cacheWrite: 0, output: 0, reasoning: 0, uncachedInput: 0, missing: {} }),
        quota: { state: 'low', source: 'session_event', asOf: '2026-12-12T11:00:00.000Z', fiveHour: { usedPercent: 80, resetsAt: SNAPSHOT_RESET_AT } },
      };
      if (descriptor.id === 'antigravity-cli') return { ...common,
        usage: usageTotals({ input: 400, cachedInput: null, cacheWrite: null, output: 10, missing: { input: 1, cachedInput: 2, cacheWrite: 2, reasoning: 2 } }),
        quota: { state: 'exhausted', source: 'cli_query', asOf: SNAPSHOT_OBSERVED_AT, buckets: [
          { group: 'Gemini Models', bucket: 'weekly', window: 'weekly', usedPercent: 100, resetsAt: SNAPSHOT_RESET_AT, limitReached: true },
          { group: 'Claude and GPT models', bucket: 'weekly', window: 'weekly', usedPercent: 2, resetsAt: SNAPSHOT_RESET_AT },
        ] },
      };
      return common;
    }),
  };
}
