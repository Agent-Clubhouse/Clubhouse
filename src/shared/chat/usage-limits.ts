/**
 * Scope provider-reported chat `UsageLimit` entries to the active model's quota
 * pool (#5906). Shared by desktop renderer (toolbar wheel, tooltip, Details),
 * main, and Annex/remote views without altering the `UsageLimit` wire shape.
 */

import { antigravityGroupForModel } from '../helper-routing';
import { providerDescriptor } from '../providers/descriptors';
import type { UsageLimit } from './events';

export interface LimitScopeOptions {
  /** Active model id (e.g. 'gemini-4-neon-high', 'claude-sonnet-4-6', 'sonnet', 'gpt-5'). */
  model?: string | null;
  /** Optional provider id (e.g. 'antigravity-cli', 'claude-code'). */
  provider?: string | null;
  /** Public model membership keyed by quota group, when available. */
  groupModels?: Readonly<Record<string, readonly string[]>>;
}

export interface ScopedUsageLimits {
  /** Limits that govern the active model (for quota wheel, status tone, and Details). */
  relevant: UsageLimit[];
  /** Limits belonging to other pools or model-specific windows that do not govern this model. */
  other: UsageLimit[];
}

/** Account-wide / non-model-specific windows that apply regardless of active model. */
const GENERAL_WINDOWS = new Set([
  '5h',
  'week',
  'overage',
  'week_oauth_apps',
  'week_overage_included',
  'limit',
  'window',
]);

const BARE_DURATION_RE = /^(?:5h|5-hour|5_hour|five_hour|fivehour|five-hour|week|weekly|\d+[mhdw]|daily|hourly)$/i;
const GROUP_DURATION_RE = /^(.+?)\s+(?:5h|5-hour|5_hour|five_hour|fivehour|five-hour|week|weekly|\d+[mhdw]|daily|hourly)(?:\s+\([^)]+\))?$/i;
const DEDUP_SUFFIX_RE = /^(.+?)\s+\([^)]+\)$/;

type ClassifiedLimit =
  | { kind: 'general'; limit: UsageLimit }
  | { kind: 'model'; tag: string; limit: UsageLimit }
  | { kind: 'week_colon'; group: string; limit: UsageLimit }
  | { kind: 'pool'; group: string; limit: UsageLimit };

type ParsedLimit =
  | ClassifiedLimit
  | { kind: 'unknown'; trimmed: string; limit: UsageLimit };

/** First concrete (non-empty, non-'default') model id from session or agent fallback. */
export function resolveActiveChatModel(
  sessionModel?: string | null,
  fallbackModel?: string | null,
): string | undefined {
  for (const candidate of [sessionModel, fallbackModel]) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (trimmed && trimmed.toLowerCase() !== 'default') return trimmed;
  }
  return undefined;
}

/** Token-bounded match between a model id and a model-specific window tag (e.g. 'claude-sonnet-4-6' vs 'sonnet'). */
function matchesModelTag(model: string, tag: string): boolean {
  const norm = (s: string) => s.trim().toLowerCase().replace(/\[1m\]$/i, '').replace(/[\s_]+/g, '-');
  const m = norm(model);
  const t = norm(tag);
  if (!m || !t) return false;
  if (m === t) return true;
  const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[-/:.(])${escaped}(?:$|[-/:.)])`).test(m);
}

function classifyLimits(limits: readonly UsageLimit[]): ClassifiedLimit[] {
  const initial: ParsedLimit[] = limits.map((limit) => {
    const trimmed = limit.window.trim();
    const lower = trimmed.toLowerCase();
    if (!trimmed || GENERAL_WINDOWS.has(lower) || BARE_DURATION_RE.test(trimmed)) {
      return { kind: 'general', limit };
    }
    if (lower.startsWith('week_')) {
      const tag = trimmed.slice(5).trim();
      return tag ? { kind: 'model', tag, limit } : { kind: 'general', limit };
    }
    if (lower.startsWith('week:')) {
      const group = trimmed.slice(5).trim();
      return group ? { kind: 'week_colon', group, limit } : { kind: 'general', limit };
    }
    const groupDuration = GROUP_DURATION_RE.exec(trimmed);
    if (groupDuration) {
      return { kind: 'pool', group: groupDuration[1].trim(), limit };
    }
    return { kind: 'unknown', trimmed, limit };
  });

  // Collect canonical group names from pool and week:<group> entries so dedup
  // suffixes (`week:Group (Bucket)`) and custom group windows (`Group custom`)
  // map to the same group.
  const baseGroupsByLower = new Map<string, string>();
  for (const item of initial) {
    if (item.kind === 'pool' || item.kind === 'week_colon') {
      const lower = item.group.toLowerCase();
      if (!baseGroupsByLower.has(lower)) baseGroupsByLower.set(lower, item.group);
    }
  }

  const normalized: ParsedLimit[] = initial.map((item) => {
    if (item.kind === 'week_colon') {
      const dedup = DEDUP_SUFFIX_RE.exec(item.group);
      const base = dedup ? baseGroupsByLower.get(dedup[1].trim().toLowerCase()) : undefined;
      if (base) return { ...item, group: base };
      return { ...item, group: baseGroupsByLower.get(item.group.toLowerCase()) ?? item.group };
    }
    if (item.kind === 'pool') {
      return { ...item, group: baseGroupsByLower.get(item.group.toLowerCase()) ?? item.group };
    }
    return item;
  });

  const knownGroups = [...new Set(
    normalized
      .filter((item): item is Extract<ParsedLimit, { kind: 'pool' | 'week_colon' }> => item.kind === 'pool' || item.kind === 'week_colon')
      .map((item) => item.group),
  )].sort((a, b) => b.length - a.length);

  return normalized.map((item): ClassifiedLimit => {
    if (item.kind !== 'unknown') return item;
    const lower = item.trimmed.toLowerCase();
    const prefix = knownGroups.find((g) => lower.startsWith(`${g.toLowerCase()} `));
    return prefix ? { kind: 'pool', group: prefix, limit: item.limit } : { kind: 'general', limit: item.limit };
  });
}

/**
 * Partition `limits` into `relevant` (governing the active model) and `other`
 * (other model pools or unrelated model-specific windows).
 *
 * Falls back gracefully to returning all limits in `relevant` whenever the
 * active model is unknown/default or no limit matches the model's pool, so the
 * quota display never drops to blank.
 */
export function scopeUsageLimits(
  limits: readonly UsageLimit[],
  options: LimitScopeOptions = {},
): ScopedUsageLimits {
  if (limits.length === 0) return { relevant: [], other: [] };
  const activeModel = resolveActiveChatModel(options.model);
  if (!activeModel) return { relevant: [...limits], other: [] };

  const parsed = classifyLimits(limits);
  const hasPoolEntries = parsed.some((item) => item.kind === 'pool');
  const scopedGroups = [...new Set(
    parsed
      .filter((item): item is Extract<ClassifiedLimit, { kind: 'pool' | 'week_colon' }> => item.kind === 'pool' || item.kind === 'week_colon')
      .map((item) => item.group),
  )];

  const descriptor = providerDescriptor(options.provider);
  const suppressesPools = descriptor?.suppressesScopedUsagePools === true;
  const reportsQuotaPools = descriptor?.helperRouting.quotaPools === true;
  const canMatchPoolGroup = !suppressesPools
    && (hasPoolEntries || scopedGroups.length > 1 || reportsQuotaPools);

  const groupEntries = scopedGroups.map((group) => {
    const models = new Map<string, string>();
    const add = (entries: readonly string[] | undefined) => {
      for (const entry of entries ?? []) {
        const trimmed = entry.trim();
        if (trimmed && !models.has(trimmed.toLowerCase())) models.set(trimmed.toLowerCase(), trimmed);
      }
    };
    add(options.groupModels?.[group]);
    for (const item of parsed) {
      if ((item.kind === 'pool' || item.kind === 'week_colon') && item.group === group) add(item.limit.models);
    }
    return { group, ...(models.size > 0 && { models: [...models.values()] }) };
  });

  const matchedGroup = canMatchPoolGroup && scopedGroups.length > 0
    ? antigravityGroupForModel(activeModel, groupEntries)
    : undefined;

  // On a multi-pool provider (e.g. Antigravity), if the active model did not
  // resolve to any pool, keep all pool limits rather than dropping them all.
  const isPoolScoped = !suppressesPools && (hasPoolEntries || reportsQuotaPools);
  if (isPoolScoped && !matchedGroup) {
    return { relevant: [...limits], other: [] };
  }

  const relevant: UsageLimit[] = [];
  const other: UsageLimit[] = [];

  for (const item of parsed) {
    if (item.kind === 'general') {
      relevant.push(item.limit);
      continue;
    }
    if (item.kind === 'model') {
      if (matchesModelTag(activeModel, item.tag)) relevant.push(item.limit);
      else other.push(item.limit);
      continue;
    }
    if (matchedGroup) {
      if (item.group === matchedGroup) relevant.push(item.limit);
      else other.push(item.limit);
      continue;
    }
    // No pool-group match: treat `week:<name>` as a model-specific window (e.g. Claude `week:Fable`).
    if (item.kind === 'week_colon') {
      if (matchesModelTag(activeModel, item.group)) relevant.push(item.limit);
      else other.push(item.limit);
      continue;
    }
    relevant.push(item.limit);
  }

  if (relevant.length === 0) return { relevant: [...limits], other: [] };
  return { relevant, other };
}

/** Convenience accessor for only the limits relevant to the active model. */
export function relevantUsageLimits(
  limits: readonly UsageLimit[],
  options: LimitScopeOptions = {},
): UsageLimit[] {
  return scopeUsageLimits(limits, options).relevant;
}

/** Stable presentation order; secondary pressure never outranks Gemini pools. */
export function orderProviderQuotaGroups<T extends { group: string; bars: readonly { limitReached?: boolean; resetsAt: string | null }[] }>(
  providerId: string, groups: readonly T[], now: number,
): Array<T & { tier: 'primary' | 'secondary'; primary?: true }> {
  const reportsQuotaPools = providerDescriptor(providerId)?.helperRouting.quotaPools === true;
  const gemini = antigravityGroupForModel('gemini', groups);
  const classified = groups.map((group) => {
    const primary = !reportsQuotaPools || group.group === gemini || /gemini/i.test(group.group);
    return { ...group, tier: primary ? 'primary' as const : 'secondary' as const, ...(primary && { primary: true as const }) };
  });
  const reached = (g: T) => g.bars.some((b) => b.limitReached && (!b.resetsAt || !(Date.parse(b.resetsAt) <= now)));
  return classified.sort((a, b) => Number(a.tier === 'secondary') - Number(b.tier === 'secondary')
    || (reportsQuotaPools ? 0 : Number(reached(a)) - Number(reached(b))));
}
