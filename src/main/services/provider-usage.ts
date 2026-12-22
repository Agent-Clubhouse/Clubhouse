/** Explicit, bounded projection of Settings > Usage; no extra probes or credentials. */
import { PROVIDER_DESCRIPTORS } from '../../shared/providers/descriptors';
import { QUOTA_SOURCES, QUOTA_STATES, QUOTA_UNKNOWN_REASONS, type QuotaView, type QuotaWindowView } from '../../shared/helper-routing';
import {
  PROVIDER_USAGE_FIGURES, PROVIDER_USAGE_INCOMPLETE_KINDS, PROVIDER_USAGE_MAX_MODEL_WINDOWS, PROVIDER_USAGE_MAX_OTHER_WINDOWS,
  type ProviderUsageModel, type ProviderUsageReport, type ProviderUsageUnknown, type ProviderUsageWindow,
} from '../../shared/provider-usage';
import type { UsageSummaryDays } from '../../shared/usage-summary';
import { readUsageSummary } from './usage-summary';

const count = (value: unknown): number | null => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
function timestamp(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Never export an arbitrary provider label: it can contain account data. */
function modelLabel(value: unknown): ProviderUsageModel | null {
  if (typeof value !== 'string') return null;
  switch (value.toLowerCase()) {
    case 'fable': return 'Fable';
    case 'opus': return 'Opus';
    case 'sonnet': return 'Sonnet';
    case 'haiku': return 'Haiku';
    default: return null;
  }
}

function windowView(value: QuotaWindowView | null | undefined, missing: ProviderUsageUnknown): ProviderUsageWindow {
  // The classifier already established unusable evidence, without a specific cause.
  if (missing === 'incomplete') value = undefined;
  const percent = value?.usedPercent;
  const usedPercent = typeof percent === 'number' && Number.isFinite(percent) && percent >= 0 && percent <= 100 ? percent : null;
  return {
    state: usedPercent === null ? 'unknown' : 'reported',
    reason: usedPercent !== null ? null : !value ? missing : percent == null ? 'not_reported' : 'invalid_reading',
    usedPercent,
    remainingPercent: usedPercent === null ? null : 100 - usedPercent,
    resetsAt: timestamp(value?.resetsAt),
    limitReached: typeof value?.limitReached === 'boolean' ? value.limitReached : null,
  };
}

function quotaView(quota: QuotaView | undefined, supported: boolean): ProviderUsageReport['providers'][number]['quota'] {
  if (!supported) quota = undefined;
  const state = quota && QUOTA_STATES.includes(quota.state) ? quota.state : 'unknown';
  const reason: ProviderUsageUnknown | null = !supported ? 'not_supported' : state !== 'unknown' ? null
    : quota?.unknownReason && QUOTA_UNKNOWN_REASONS.includes(quota.unknownReason) ? quota.unknownReason : 'read_failed';
  const missing = reason ?? 'not_reported';
  const incomplete = Array.isArray(quota?.incompleteWindows) ? quota.incompleteWindows : [];
  const incompleteWindows = PROVIDER_USAGE_INCOMPLETE_KINDS.filter((kind) => kind === 'model'
    ? incomplete.some((name) => typeof name === 'string' && name.startsWith('model:')) : incomplete.includes(kind));
  const models = Array.isArray(quota?.modelWindows) ? quota.modelWindows : [];
  const others = Array.isArray(quota?.otherWindows) ? quota.otherWindows : [];
  return {
    state: supported ? state : 'unknown', reason,
    source: quota && QUOTA_SOURCES.includes(quota.source) ? quota.source : 'none',
    asOf: timestamp(quota?.asOf),
    incompleteWindows,
    weekly: windowView(quota?.weekly, incompleteWindows.includes('weekly') ? 'incomplete' : missing),
    fiveHour: windowView(quota?.fiveHour, incompleteWindows.includes('fiveHour') ? 'incomplete' : missing),
    modelWindows: {
      state: models.length ? 'reported' : 'unknown', reason: incompleteWindows.includes('model') ? 'incomplete' : models.length ? null : 'not_reported',
      items: models.slice(0, PROVIDER_USAGE_MAX_MODEL_WINDOWS).map((item) => {
        const model = modelLabel(item?.name);
        return { ...windowView(item, incomplete.includes(`model:${item?.name}`) ? 'incomplete' : missing), model, modelNameReason: model === null ? 'unrecognized_public_family' as const : null };
      }),
    },
    // "other" collapses several durations; keep current windows without claiming
    // which duration the separate incomplete-category marker belongs to.
    otherWindows: others.slice(0, PROVIDER_USAGE_MAX_OTHER_WINDOWS).map((item) => windowView(item, missing)),
    ...(quota?.buckets && { buckets: quota.buckets.slice(0, PROVIDER_USAGE_MAX_OTHER_WINDOWS).map((item) => ({ ...windowView(item, missing), group: item.group, bucket: item.bucket, window: item.window })) }),
    truncated: (quota?.buckets?.length ?? 0) > PROVIDER_USAGE_MAX_OTHER_WINDOWS || models.length > PROVIDER_USAGE_MAX_MODEL_WINDOWS || others.length > PROVIDER_USAGE_MAX_OTHER_WINDOWS,
  };
}

export async function readProviderUsage(days: UsageSummaryDays): Promise<ProviderUsageReport> {
  // This is the Usage page's existing read, including normal quota cache/backoff.
  const summary = await readUsageSummary(days);
  if (typeof summary.since !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(summary.since)) throw new Error('invalid_usage_period');
  const readAt = new Date().toISOString();
  return {
    version: 1, readAt, days,
    since: summary.since,
    ...(typeof summary.coverageStart === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(summary.coverageStart) && { coverageStart: summary.coverageStart }),
    ...(typeof summary.partialHistory === 'boolean' && { partialHistory: summary.partialHistory }),
    linesRecorded: summary.linesRecorded === true, noLines: summary.noLines === true,
    providers: Object.values(PROVIDER_DESCRIPTORS).map((descriptor) => {
      const provider = summary.providers.find((item) => item.id === descriptor.id);
      const usage = provider?.usage;
      const figures = Object.fromEntries(PROVIDER_USAGE_FIGURES.map((key) => [key, count(usage?.[key])])) as ProviderUsageReport['providers'][number]['usage']['figures'];
      return {
        provider: descriptor.id,
        quota: quotaView(provider?.quota, descriptor.helperRouting.quota === 'reader'),
        usage: {
          state: usage ? 'reported' : 'unknown',
          reason: usage ? null : summary.linesRecorded === false ? 'logging_disabled' : 'no_usage_logged',
          asOf: readAt, turns: count(usage?.turns), turnsWithoutUsage: count(usage?.turnsWithoutUsage), turnsWithoutId: count(usage?.turnsWithoutId), figures,
        },
      };
    }),
  };
}
