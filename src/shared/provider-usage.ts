/** Provider token conversion and the bounded Dispatcher view of the existing Usage summary. */
import type { BuiltinProviderId } from './providers/descriptors';
import type { QuotaSource, QuotaState, QuotaUnknownReason } from './helper-routing';
import type { UsageSummaryDays } from './usage-summary';
import type { TokenUsage } from './chat';

/** A reported token count. Missing or invalid is unknown, rather than zero. */
export const tokenCount = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Claude reports input without cache reads and writes. */
export function readClaudeUsage(record: unknown): TokenUsage | undefined {
  if (!isRecord(record)) return undefined;
  const base = tokenCount(record.input_tokens);
  const cachedInput = tokenCount(record.cache_read_input_tokens);
  const cacheWrite = tokenCount(record.cache_creation_input_tokens);
  const out: TokenUsage = {};
  // Total input only when input_tokens itself was reported: cache parts alone would make a lower bound look like a total.
  if (base !== undefined) out.input = base + (cachedInput ?? 0) + (cacheWrite ?? 0);
  if (cachedInput !== undefined) out.cachedInput = cachedInput;
  if (cacheWrite !== undefined) out.cacheWrite = cacheWrite;
  const output = tokenCount(record.output_tokens);
  if (output !== undefined) out.output = output;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Codex input already includes cached input; reasoning is part of output. */
export function readCodexUsage(record: unknown): TokenUsage | undefined {
  if (!isRecord(record)) return undefined;
  const out: TokenUsage = {};
  const fields = {
    input: 'input_tokens', cachedInput: 'cached_input_tokens', cacheWrite: 'cache_write_input_tokens',
    output: 'output_tokens', reasoning: 'reasoning_output_tokens',
  } as const;
  for (const key of Object.keys(fields) as Array<keyof typeof fields>) {
    const value = tokenCount(record[fields[key]]);
    if (value !== undefined) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Sum reported figures only: absent stays absent and reported zero stays zero. */
export function addTokenUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  const out: TokenUsage = {};
  for (const key of ['input', 'cachedInput', 'cacheWrite', 'output', 'reasoning', 'total'] as const) {
    if (a[key] !== undefined || b[key] !== undefined) out[key] = (a[key] ?? 0) + (b[key] ?? 0);
  }
  return out;
}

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
  /** The UTC day from which usage history has no known hole; absent when not established. */
  coverageStart?: string;
  /** The period isn't known to be recorded whole: token counts are a lower bound. Absent when not established. */
  partialHistory?: boolean;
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
      buckets?: Array<ProviderUsageWindow & { group: string; bucket: string; window: string }>;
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
