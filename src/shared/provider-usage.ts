/** Bounded Dispatcher view of the existing Usage summary. No account or raw provider data. */
import type { BuiltinProviderId } from './providers/descriptors';
import type { QuotaSource, QuotaState, QuotaUnknownReason } from './helper-routing';
import type { UsageSummaryDays } from './usage-summary';

export const PROVIDER_USAGE_MAX_BYTES = 64 * 1024;
export const PROVIDER_USAGE_MAX_MODEL_WINDOWS = 20;
export const PROVIDER_USAGE_MAX_OTHER_WINDOWS = 8;
export const PROVIDER_USAGE_INCOMPLETE_KINDS = ['weekly', 'fiveHour', 'model', 'other'] as const;
export const PROVIDER_USAGE_FIGURES = ['input', 'cachedInput', 'cacheWrite', 'uncachedInput', 'output', 'reasoning'] as const;
export type ProviderUsageFigure = (typeof PROVIDER_USAGE_FIGURES)[number];
export type ProviderUsageModel = 'Fable' | 'Opus' | 'Sonnet' | 'Haiku';
export type ProviderUsageUnknown = QuotaUnknownReason | 'not_reported' | 'invalid_reading' | 'incomplete';

export interface ProviderUsageWindow {
  state: 'reported' | 'unknown';
  reason: ProviderUsageUnknown | null;
  usedPercent: number | null;
  /** Complement of the reported used percentage, never an absolute credit/token allowance. */
  remainingPercent: number | null;
  resetsAt: string | null;
  limitReached: boolean | null;
}

export interface ProviderUsageReport {
  version: 1;
  /** Time the local summary was read, not the time provider evidence was acquired. */
  readAt: string;
  days: UsageSummaryDays;
  since: string;
  linesRecorded: boolean;
  noLines: boolean;
  providers: Array<{
    provider: BuiltinProviderId;
    quota: {
      state: QuotaState;
      reason: ProviderUsageUnknown | null;
      source: QuotaSource;
      asOf: string | null;
      /** Existing but unusable window evidence; at most four categories, no provider labels. */
      incompleteWindows: Array<(typeof PROVIDER_USAGE_INCOMPLETE_KINDS)[number]>;
      weekly: ProviderUsageWindow;
      fiveHour: ProviderUsageWindow;
      modelWindows: {
        state: 'reported' | 'unknown';
        reason: 'not_reported' | 'incomplete' | null;
        /** Only recognized public model-family labels are exposed. Unknown labels stay null. */
        items: Array<ProviderUsageWindow & { model: ProviderUsageModel | null; modelNameReason: 'unrecognized_public_family' | null }>;
      };
      otherWindows: ProviderUsageWindow[];
      truncated: boolean;
    };
    usage: {
      state: 'reported' | 'unknown';
      reason: 'no_usage_logged' | 'logging_disabled' | null;
      /** Snapshot time; the log rollup doesn't provide the last turn's timestamp. */
      asOf: string;
      turns: number | null;
      turnsWithoutUsage: number | null;
      turnsWithoutId: number | null;
      /** Local logged token counts. Null means unreported, never zero use. */
      figures: Record<ProviderUsageFigure, number | null>;
    };
  }>;
}
