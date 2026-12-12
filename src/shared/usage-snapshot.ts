/** Staged usage contract and pure projections. No collection, routing policy or export. */
import { QUOTA_STALE_MS, type QuotaSource, type QuotaState, type QuotaUnknownReason, type QuotaView, type QuotaWindowName } from './helper-routing';
import { PROVIDER_DESCRIPTORS, type BuiltinProviderId } from './providers/descriptors';
import { FIVE_HOUR_WINDOW_MS, WEEKLY_WINDOW_MS, quotaBars, type QuotaBar } from './quota-pace';
import type { ProviderUsageReport } from './provider-usage';
import { projectProviderUsage } from './provider-usage-report';
import type { UsageRollupFigure, UsageRollupTotals } from './usage-rollup.mjs';
import type { UsageSummary, UsageSummaryDays, UsageSummaryProvider } from './usage-summary';
import type { UsageBaseline, UsageCompleteness, UsageDedup, UsageFigures, UsageScope, UsageSource } from './telemetry/helper-usage-contract';

export const USAGE_SNAPSHOT_VERSION = 1;
export type UsageUnit = 'tokens' | 'percent' | 'credits' | 'requests' | 'records' | 'turns' | 'calls' | 'runs' | 'unknown';
export type UsageValueSource = 'local_rollup' | 'cli_query' | 'session_event' | 'none' | UsageSource;
export type UsageValueReason = 'not_reported' | 'incomplete' | 'invalid_reading' | 'no_usage_logged' | 'logging_disabled' | 'pool_attribution_unavailable' | 'not_in_legacy_summary';

export interface UsageFreshness {
  /** Evaluated at the containing snapshot's readAt. Null means unknown, not fresh. */
  stale: boolean | null;
  reason: 'stale' | 'reset' | 'incomplete' | 'missing_timestamp' | 'future_timestamp' | 'collection_watermark_missing' | null;
}

interface UsageValueEvidence<U extends UsageUnit> {
  unit: U;
  observedAt: string | null;
  source: UsageValueSource;
  derivation: 'sum' | 'provider' | 'complement' | 'cumulative_delta' | 'unavailable';
  coverage: {
    state: 'complete' | 'partial' | 'unknown';
    reportedRecords: number | null;
    missingRecords: number | null;
    scope: 'local_logged' | 'provider_account' | UsageScope;
  };
  freshness: UsageFreshness;
}

/** Missing values have no numerical payload; estimates must carry their method and range. */
export type UsageValue<U extends UsageUnit = UsageUnit> = UsageValueEvidence<U> & (
  | { status: 'reported'; value: number; reason: null }
  | { status: 'estimated'; value: number; reason: null; estimate: { method: string; lower: number; upper: number } }
  | { status: 'not_reported'; value: null; reason: UsageValueReason }
);

export type UsageTokenFigures = Record<UsageRollupFigure | 'total', UsageValue<'tokens'>>;
export interface UsageWindowSnapshot {
  id: string;
  label: string;
  /** Structural window duration from its public name, not an absolute allowance. */
  durationMs: number | null;
  /** The existing quota summary does not report the window's start. */
  startsAt: string | null;
  observedAt: string | null;
  resetsAt: string | null;
  freshness: UsageFreshness;
  /** The classifier knew this window, but its measurement is unusable for an unspecified cause. */
  incomplete: boolean;
  used: UsageValue<'percent'>;
  remaining: UsageValue<'percent'>;
  /** Legacy quota contains no absolute token/credit/request allowance. */
  allowance: UsageValue<'unknown'>;
  limitReached: boolean | null;
}

export interface UsagePoolSnapshot {
  id: string;
  name: string;
  kind: 'implicit' | 'reported_group';
  windows: UsageWindowSnapshot[];
  tokens: UsageTokenFigures;
}

export interface UsageProviderSnapshot {
  id: BuiltinProviderId;
  name: string;
  quota: {
    status: 'reported' | 'not_reported';
    /** Original provider-wide state only; never inherited by individual pools. */
    state: QuotaState;
    reason: QuotaUnknownReason | null;
    source: QuotaSource;
    observedAt: string | null;
    freshness: UsageFreshness;
    /** Includes broad categories that cannot be assigned to a particular remaining window. */
    incompleteWindows: QuotaWindowName[];
  };
  tokens: UsageTokenFigures;
  counts: {
    /** The legacy turn count also includes completed terminal/headless runs. */
    loggedRecords: UsageValue<'records'>;
    userTurns: UsageValue<'turns'>;
    modelCalls: UsageValue<'calls'>;
    completedRuns: UsageValue<'runs'>;
  };
  pools: UsagePoolSnapshot[];
  /** Grouped quota does not establish which pool generated the logged tokens. */
  unattributedTokens: UsageTokenFigures | null;
}

type Immutable<T> = T extends object ? { readonly [K in keyof T]: Immutable<T[K]> } : T;

export type UsageSnapshot = Immutable<{
  version: typeof USAGE_SNAPSHOT_VERSION;
  id: string;
  readAt: string;
  period: { days: UsageSummaryDays; since: string; timeZone: 'UTC' };
  collection: {
    /** Existing summary does not supply collection watermarks or last-event times. */
    watermark: string | null;
    lastEventAt: string | null;
    coverage: 'unknown';
  };
  providers: UsageProviderSnapshot[];
}>;

/** Local companion views retain existing contracts. These are not a telemetry export payload. */
export type UsageSnapshotBundle = Immutable<{
  snapshot: UsageSnapshot;
  settings: { snapshotId: string; value: UsageSummary };
  dispatcher: { snapshotId: string; value: ProviderUsageReport };
  /** Raw evidence only: no model/pool projection, exhaustion inference or policy. */
  quota: { snapshotId: string; value: Array<{ provider: BuiltinProviderId; quota: QuotaView | null }> };
}>;

const FIGURES: readonly UsageRollupFigure[] = ['input', 'cachedInput', 'cacheWrite', 'output', 'reasoning'];
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const timestamp = (value: string | null | undefined): string | null => {
  if (!value || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
};

function quotaFreshness(observedAt: string | null, resetsAt: string | null, now: number): UsageFreshness {
  if (!observedAt) return { stale: null, reason: 'missing_timestamp' };
  if (Date.parse(observedAt) > now) return { stale: null, reason: 'future_timestamp' };
  if (resetsAt && Date.parse(resetsAt) <= now) return { stale: true, reason: 'reset' };
  if (now - Date.parse(observedAt) > QUOTA_STALE_MS) return { stale: true, reason: 'stale' };
  return { stale: false, reason: null };
}

function unavailable<U extends UsageUnit>(unit: U, reason: UsageValueReason): UsageValue<U> {
  return { status: 'not_reported', value: null, reason, unit, observedAt: null, source: 'none', derivation: 'unavailable',
    coverage: { state: 'unknown', reportedRecords: null, missingRecords: null, scope: 'unscoped' },
    freshness: { stale: null, reason: 'collection_watermark_missing' } };
}

function loggedValue<U extends 'tokens' | 'records'>(value: unknown, unit: U, usage: UsageRollupTotals | undefined, missing: number | null, reason: UsageValueReason): UsageValue<U> {
  const turns = usage && count(usage.turns) ? usage.turns : null;
  const knownCoverage = turns !== null && missing !== null && missing <= turns;
  const evidence: UsageValueEvidence<U> = { unit, observedAt: null, source: usage ? 'local_rollup' : 'none', derivation: usage ? 'sum' : 'unavailable',
    coverage: { state: knownCoverage ? missing > 0 ? 'partial' : 'complete' : 'unknown',
      reportedRecords: knownCoverage ? turns - missing : null, missingRecords: knownCoverage ? missing : null, scope: 'local_logged' },
    freshness: { stale: null, reason: 'collection_watermark_missing' } };
  return count(value) ? { ...evidence, status: 'reported', value, reason: null }
    : { ...evidence, status: 'not_reported', value: null, reason: value == null ? reason : 'invalid_reading' };
}

function tokens(usage: UsageRollupTotals | undefined, reason: UsageValueReason): UsageTokenFigures {
  const figures = {} as UsageTokenFigures;
  for (const key of FIGURES) {
    const missing = usage?.[key] == null && usage && count(usage.turns) ? usage.turns
      : usage && count(usage.missing[key] ?? 0) && count(usage.turnsWithoutUsage)
        ? Math.max(usage.missing[key] ?? 0, usage.turnsWithoutUsage) : null;
    figures[key] = loggedValue(usage?.[key], 'tokens', usage, missing, reason);
  }
  // Rollup does not preserve a provider's own total. Do not add cache/reasoning subsets.
  figures.total = unavailable('tokens', 'not_in_legacy_summary');
  return figures;
}

/** Restore only identities the classifier actually names; "other" identifies a category, not one window. */
function snapshotQuotaBars(provider: UsageSummaryProvider): QuotaBar[] {
  const bars = quotaBars(provider.quota);
  for (const name of new Set(provider.quota?.incompleteWindows ?? [])) {
    if (name === 'other' || bars.some((bar) => bar.key === name)) continue;
    if (name !== 'weekly' && name !== 'fiveHour' && !name.startsWith('model:')) continue;
    const model = name.startsWith('model:') ? name.slice('model:'.length) : null;
    bars.push({ key: name, label: name === 'weekly' ? 'Weekly' : name === 'fiveHour' ? '5-hour' : `Weekly, ${model}`,
      limitName: name === 'weekly' ? 'weekly limit' : name === 'fiveHour' ? '5-hour limit' : `${model} weekly limit`,
      windowMs: name === 'fiveHour' ? FIVE_HOUR_WINDOW_MS : WEEKLY_WINDOW_MS, usedPercent: null, resetsAt: null });
  }
  return bars;
}

function windowSnapshot(bar: QuotaBar, provider: UsageSummaryProvider, now: number): UsageWindowSnapshot {
  const incomplete = provider.quota?.incompleteWindows?.some((name) => name === bar.key) === true;
  // A fresh sibling's top-level asOf cannot vouch for a window the classifier omitted.
  const observedAt = timestamp(provider.windowReadAt?.[bar.key] ?? (incomplete ? null : provider.quota?.asOf));
  const resetsAt = incomplete ? null : timestamp(bar.resetsAt);
  const freshness: UsageFreshness = incomplete ? { stale: null, reason: 'incomplete' } : quotaFreshness(observedAt, resetsAt, now);
  const source = provider.quota?.source ?? 'none';
  const valid = !incomplete && typeof bar.usedPercent === 'number' && Number.isFinite(bar.usedPercent) && bar.usedPercent >= 0 && bar.usedPercent <= 100;
  const metric = (complement: boolean): UsageValue<'percent'> => {
    const evidence: UsageValueEvidence<'percent'> = { unit: 'percent', observedAt, source,
      derivation: complement ? 'complement' : 'provider', freshness,
      coverage: { state: valid ? 'complete' : 'unknown', reportedRecords: null, missingRecords: null, scope: 'provider_account' } };
    return valid ? { ...evidence, status: 'reported', value: complement ? 100 - bar.usedPercent! : bar.usedPercent!, reason: null }
      : { ...evidence, status: 'not_reported', value: null, reason: incomplete ? 'incomplete' : bar.usedPercent == null ? 'not_reported' : 'invalid_reading' };
  };
  return { id: bar.key, label: bar.label, durationMs: bar.windowMs, startsAt: null, observedAt, resetsAt, freshness,
    incomplete, used: metric(false), remaining: metric(true), allowance: unavailable('unknown', 'not_in_legacy_summary'),
    limitReached: !incomplete && bar.limitReached === true ? true : null };
}

/** Detach caller-owned objects before freezing every nested value and compatibility view. */
function immutable<T>(value: T): Immutable<T> {
  const copy = structuredClone(value);
  const freeze = (item: unknown): void => {
    if (!item || typeof item !== 'object' || Object.isFrozen(item)) return;
    for (const child of Object.values(item)) freeze(child);
    Object.freeze(item);
  };
  freeze(copy);
  return copy as Immutable<T>;
}

/** Structural subset of RunUsageTracker's public UsageSample; no tracker or collector dependency. */
export interface UsageSampleInput {
  kind: 'turn' | 'final';
  source: UsageSource;
  dedup: UsageDedup;
  scope: UsageScope;
  figures: UsageFigures;
  completeness: UsageCompleteness;
  measuredAtMs: number;
  baseline?: UsageBaseline;
  reset?: boolean;
  subagentExcluded?: boolean;
}

/** Wrap existing samples without changing arithmetic, dropping baselines, or adding final totals to turns. */
export function projectUsageSample(sample: UsageSampleInput) {
  const observedAt = Number.isFinite(sample.measuredAtMs) && Math.abs(sample.measuredAtMs) <= 8.64e15
    ? new Date(sample.measuredAtMs).toISOString() : null;
  const figures = {} as UsageTokenFigures;
  for (const key of FIGURES) {
    const value = sample.figures[key];
    const evidence: UsageValueEvidence<'tokens'> = { unit: 'tokens', observedAt, source: sample.source,
      derivation: sample.source === 'summed_calls' ? 'sum' : sample.source === 'cumulative_delta' ? 'cumulative_delta' : sample.source === 'unknown' ? 'unavailable' : 'provider',
      coverage: { state: count(value) ? 'complete' : 'unknown', reportedRecords: count(value) ? 1 : 0, missingRecords: count(value) ? 0 : 1, scope: sample.scope },
      freshness: { stale: null, reason: 'collection_watermark_missing' } };
    figures[key] = count(value) ? { ...evidence, status: 'reported', value, reason: null }
      : { ...evidence, status: 'not_reported', value: null, reason: value == null ? 'not_reported' : 'invalid_reading' };
  }
  figures.total = unavailable('tokens', 'not_in_legacy_summary');
  return immutable({ kind: sample.kind, source: sample.source, dedup: sample.dedup, scope: sample.scope,
    completeness: sample.completeness, baseline: sample.baseline ?? null, reset: sample.reset ?? false,
    subagentExcluded: sample.subagentExcluded ?? false, aggregation: sample.kind === 'final' ? 'cross_check' as const : 'turn_sample' as const,
    observedAt, tokens: figures });
}

/** Pure adaptation of one existing read; callers supply an identity and materialization time. */
export function createUsageSnapshot(summary: UsageSummary, options: { id: string; readAt: string }): UsageSnapshotBundle {
  const readAt = timestamp(options.readAt);
  if (!options.id || !readAt) throw new Error('invalid_usage_snapshot_identity');
  if (summary.days !== 1 && summary.days !== 7) throw new Error('invalid_usage_period');
  const dispatcher = projectProviderUsage(summary, readAt);
  const providers: UsageProviderSnapshot[] = Object.values(PROVIDER_DESCRIPTORS).map((descriptor): UsageProviderSnapshot => {
    const row = summary.providers.find((provider) => provider.id === descriptor.id);
    const usage = row?.usage;
    const reason = usage ? 'not_reported' : summary.linesRecorded === false ? 'logging_disabled' : 'no_usage_logged';
    const figures = tokens(usage, reason);
    const bars = row ? snapshotQuotaBars(row) : [];
    const groups = [...new Set(bars.flatMap((bar) => bar.group === undefined ? [] : [bar.group]))];
    const pools: UsagePoolSnapshot[] = groups.map((group): UsagePoolSnapshot => ({
      id: `group:${group}`, name: group, kind: 'reported_group',
      windows: bars.filter((bar) => bar.group === group).map((bar) => windowSnapshot(bar, row!, Date.parse(readAt))),
      tokens: tokens(undefined, 'pool_attribution_unavailable'),
    }));
    // Keep provider-wide evidence separate if a future reader mixes it with grouped windows.
    const ungrouped = bars.filter((bar) => bar.group === undefined);
    if (groups.length === 0 || ungrouped.length > 0) pools.unshift({
      id: 'provider', name: descriptor.displayName, kind: 'implicit',
      windows: ungrouped.map((bar) => windowSnapshot(bar, row!, Date.parse(readAt))),
      tokens: groups.length === 0 ? figures : tokens(undefined, 'pool_attribution_unavailable'),
    });
    const quotaObservedAt = timestamp(row?.quota?.asOf);
    return { id: descriptor.id, name: descriptor.displayName, tokens: figures,
      quota: { status: row?.quota && row.quota.state !== 'unknown' ? 'reported' : 'not_reported',
        state: row?.quota?.state ?? 'unknown',
        reason: row?.quota?.unknownReason ?? (row?.quota ? null : descriptor.helperRouting.quota === 'unknown' ? 'not_supported' : 'not_read'),
        source: row?.quota?.source ?? 'none', observedAt: quotaObservedAt,
        freshness: quotaFreshness(quotaObservedAt, timestamp(row?.quota?.resetsAt), Date.parse(readAt)),
        incompleteWindows: [...new Set(row?.quota?.incompleteWindows ?? [])] },
      counts: { loggedRecords: loggedValue(usage?.turns, 'records', usage, usage ? 0 : null, reason),
        userTurns: unavailable('turns', 'not_in_legacy_summary'), modelCalls: unavailable('calls', 'not_in_legacy_summary'),
        completedRuns: unavailable('runs', 'not_in_legacy_summary') },
      pools, unattributedTokens: groups.length > 0 ? figures : null };
  });
  return immutable<UsageSnapshotBundle>({
    snapshot: { version: USAGE_SNAPSHOT_VERSION, id: options.id, readAt,
      period: { days: summary.days, since: summary.since, timeZone: 'UTC' },
      collection: { watermark: null, lastEventAt: null, coverage: 'unknown' }, providers },
    settings: { snapshotId: options.id, value: summary },
    dispatcher: { snapshotId: options.id, value: dispatcher },
    quota: { snapshotId: options.id, value: Object.values(PROVIDER_DESCRIPTORS).map((descriptor) => ({
      provider: descriptor.id, quota: summary.providers.find((row) => row.id === descriptor.id)?.quota ?? null,
    })) },
  });
}
