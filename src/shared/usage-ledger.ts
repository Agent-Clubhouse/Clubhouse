import { BUILTIN_PROVIDER_IDS, type BuiltinProviderId } from './providers/descriptors';
import { isRecord, onlyKeys } from './records';
import type { ActionUsageThresholdSignal } from './actions/usage';

export const USAGE_TIMEFRAMES = ['today', '7d', '30d', '90d', 'ytd', 'all'] as const;
export const USAGE_DIMENSIONS = ['provider', 'model', 'projectId', 'agentId', 'sessionId'] as const;
export const USAGE_RETENTION: readonly UsageRetentionDays[] = [null, 30, 90, 365];
export const USAGE_CACHE_SEMANTICS = ['anthropic_additive', 'openai_inclusive', 'unknown'] as const;
export const USAGE_LEDGER_PROVIDERS = BUILTIN_PROVIDER_IDS;
/** What makes a session worth reviewing. The page explains each flag with these. */
export const USAGE_OUTLIER_LIMITS = {
  turns: 50,
  tokensPerTurn: 50_000,
  /** Times the selection's average tokens per turn. */
  averageMultiple: 3,
  cacheWriteRatio: 0.3,
  cacheHitRatio: 0.2,
} as const;
export type UsageTimeframe = (typeof USAGE_TIMEFRAMES)[number];
export type UsageDimension = (typeof USAGE_DIMENSIONS)[number];
export type UsageRetentionDays = null | 30 | 90 | 365;
export type UsageCacheSemantics = (typeof USAGE_CACHE_SEMANTICS)[number];
export type UsageLedgerProvider = BuiltinProviderId;
export type UsageInsightsQuery = { timeframe?: UsageTimeframe } & Partial<Record<UsageDimension, string>>;

const TOKEN = /^[A-Za-z0-9][\w.:+()[\]-]*$/;
const MODEL_VENDORS = new Set([
  'amazon', 'anthropic', 'azure', 'bedrock', 'cohere', 'copilot', 'deepseek', 'github-copilot', 'google',
  'meta-llama', 'mistralai', 'openai', 'openrouter', 'qwen', 'vertex', 'x-ai',
]);

/** A bounded identifier, optionally prefixed with a recognized model vendor. */
export function isUsageIdentifier(value: unknown, model = false): value is string {
  if (typeof value !== 'string' || value.length > 128 || value.includes('..') || /^[A-Za-z]:/.test(value)) return false;
  const slash = value.indexOf('/');
  return TOKEN.test(model && slash > 0 && MODEL_VENDORS.has(value.slice(0, slash).toLowerCase()) ? value.slice(slash + 1) : value);
}

export function isUsageInsightsQuery(value: unknown): value is UsageInsightsQuery {
  return isRecord(value) && Object.getPrototypeOf(value) === Object.prototype
    && onlyKeys(value, ['timeframe', ...USAGE_DIMENSIONS])
    && (!Object.prototype.hasOwnProperty.call(value, 'timeframe') || USAGE_TIMEFRAMES.some((frame) => frame === value.timeframe))
    && USAGE_DIMENSIONS.every((key) => !Object.prototype.hasOwnProperty.call(value, key) || isUsageIdentifier(value[key], key === 'model'));
}

export type UsageSourceKind = 'live' | 'backfill';
export interface UsageLedgerTurn {
  timestamp: string;
  recordId?: string;
  provider?: string;
  model?: string;
  sessionId?: string;
  nativeSessionId?: string;
  projectId?: string;
  agentId?: string;
  turnId?: string;
  kind?: 'turn' | 'run';
  /** Historical provider events can count model calls where native turn boundaries are unavailable. */
  turns: number;
  input?: number;
  output?: number;
  cachedInput?: number;
  cacheWrite?: number;
  reasoning?: number;
  durationMs?: number;
  costUsdEquiv?: number;
  cacheSemantics: UsageCacheSemantics;
  sourceKind: UsageSourceKind;
  completeness: 'complete' | 'partial' | 'unreported';
}

export interface UsageInsightTotals {
  turns: number;
  unreportedTurns: number;
  partialTurns: number;
  backfilledTurns: number;
  input: number | null;
  uncachedInput: number | null;
  output: number | null;
  cachedInput: number | null;
  cacheWrite: number | null;
  reasoning: number | null;
  tokensPerTurn: number | null;
  /** Turns behind `tokensPerTurn`: those that reported both input and output. */
  pairedTurns: number;
  /** Reported subtotal. Average uses only observations that report cost. */
  costUsdEquiv: number | null;
  costUsdPerTurn: number | null;
  costReportedTurns: number;
  cacheHitRatio: number | null;
  cacheWriteRatio: number | null;
  cacheHitReportedTurns: number;
  cacheWriteReportedTurns: number;
}

export interface UsageInsightRow {
  id: string;
  totals: UsageInsightTotals;
  /** Set on session and agent rows, from the turns that recorded them. */
  provider?: string;
  agentId?: string;
  projectId?: string;
  /** Session and agent rows: the latest turn in this selection. */
  lastTimestamp?: string;
}

export interface UsageTimelinePoint {
  start: string;
  end: string;
  turns: number;
  /** Null when there is no token evidence in this interval. */
  tokens: number | null;
}

export interface UsageOutlier extends UsageInsightRow {
  reasons: Array<'high_turn_count' | 'cache_write_heavy' | 'high_tokens_per_turn'>;
}

export interface UsageQuotaPacing {
  provider: UsageLedgerProvider;
  window: 'weekly' | 'fiveHour';
  usedPercent: number;
  observedAt: number;
  resetsAt: number;
  pacePercent: number | null;
  /** Percentage points per hour over a qualified recent lookback. */
  burnPerHour: number | null;
  projectedExhaustionAt: number | null;
  projectedRemainingPercent: number | null;
  lookback: '2h' | '24h' | null;
}

export interface UsageAdvisorySignals {
  thresholds: ActionUsageThresholdSignal[];
  autoRuleHints: Array<{
    kind: 'review_preference' | 'review_expiring_headroom';
    provider: UsageLedgerProvider;
    resetsAt: number;
  }>;
}

/**
 * Versioned Annex-compatible read body. Times are ISO instants. Timeframes and
 * buckets begin at local midnight on the host, and `since` is that local day.
 */
export interface UsageInsights {
  version: 1;
  query: UsageInsightsQuery;
  readAt: string;
  since: string | null;
  coverageStart: string | null;
  partialHistory: boolean;
  /** Files or counters omitted from bounded breakdowns, never from the total. */
  truncated: boolean;
  totals: UsageInsightTotals;
  cache: Array<{ semantics: UsageCacheSemantics; totals: UsageInsightTotals }>;
  timeline: UsageTimelinePoint[];
  breakdowns: Record<UsageDimension, UsageInsightRow[]>;
  outliers: UsageOutlier[];
  quotaPacing: UsageQuotaPacing[];
  advisorySignals: UsageAdvisorySignals;
}

export interface UsageBackfillProviderResult {
  provider: UsageLedgerProvider;
  status: 'complete' | 'partial' | 'unavailable' | 'skipped';
  eligible: number;
  skipped: number;
  /** Claude assistant sidechain usage records excluded from import. */
  excludedSidechainRecords?: number;
  /** Codex subagent rollout files excluded from import. */
  excludedSubagentRollouts?: number;
  /** Watermark for the latest admitted event, not a claim of continuous coverage. */
  through: string | null;
  reason?: 'no_source' | 'no_usage_events' | 'unsupported_format' | 'bounded_or_unreadable' | 'logging_disabled' | 'cancelled';
}

export type UsageBackfillPhase = 'indexing' | 'scanning' | 'writing' | 'cancelling';

export interface UsageBackfillProgress {
  running: boolean;
  phase: UsageBackfillPhase;
  provider?: UsageLedgerProvider;
  filesScanned: number;
  bytesScanned: number;
  turnsImported: number;
  skipped: number;
}

export interface UsageBackfillState {
  finishedAt: string;
  /** Malformed or torn ledger rows ignored while indexing existing records. */
  skippedLedgerLines?: number;
  providers: UsageBackfillProviderResult[];
}

export interface UsageDashboard {
  insights: UsageInsights;
  retentionDays: UsageRetentionDays;
  backfill: UsageBackfillState | null;
}

export type UsageExportFormat = 'json' | 'csv';

export type UsageLedgerCommand =
  | { operation: 'read'; query: UsageInsightsQuery }
  | { operation: 'retention'; retentionDays: UsageRetentionDays }
  | { operation: 'backfill' }
  | { operation: 'cancel_backfill' }
  | { operation: 'clear'; confirm: 'clear_usage_history' }
  | { operation: 'export'; format: UsageExportFormat; query: UsageInsightsQuery };

export function isUsageLedgerCommand(value: unknown): value is UsageLedgerCommand {
  if (!isRecord(value)) return false;
  switch (value.operation) {
    case 'read': return onlyKeys(value, ['operation', 'query']) && isUsageInsightsQuery(value.query);
    case 'retention': return onlyKeys(value, ['operation', 'retentionDays']) && USAGE_RETENTION.some((days) => days === value.retentionDays);
    case 'backfill': return onlyKeys(value, ['operation']);
    case 'cancel_backfill': return onlyKeys(value, ['operation']);
    case 'clear': return onlyKeys(value, ['operation', 'confirm']) && value.confirm === 'clear_usage_history';
    case 'export': return onlyKeys(value, ['operation', 'format', 'query']) && (value.format === 'json' || value.format === 'csv') && isUsageInsightsQuery(value.query);
    default: return false;
  }
}

export interface UsageLedgerReply {
  dashboard?: UsageDashboard;
  backfill?: UsageBackfillState;
  saved?: boolean;
}
