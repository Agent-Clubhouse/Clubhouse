/**
 * Plain text for Settings › Usage. A limit the provider can't report, or a
 * figure no turn reported, reads "not reported": never a percentage, never 0.
 * Every CLI's limits read the same way, as percent remaining.
 */
import { formatTokenCount } from '../../../shared/dispatcher-settings-page';
import type { QuotaBar, QuotaProjection } from '../../../shared/quota-pace';
import type { UsageRollupFigure, UsageRollupTotals } from '../../../shared/usage-rollup.mjs';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** A reading from before its window's reset says nothing about the window now. */
export function hasReset(bar: Pick<QuotaBar, 'resetsAt'>, now: number): boolean {
  return !!bar.resetsAt && Date.parse(bar.resetsAt) <= now;
}

/** Percent remaining to fill a bar with (100 = full budget, 0 = depleted), or null when there is nothing to say. */
export function remainingFill(bar: QuotaBar, now: number): number | null {
  if (hasReset(bar, now)) return null;
  if (bar.limitReached) return 0;
  return bar.usedPercent === null ? null : Math.min(100, Math.max(0, Math.round(100 - bar.usedPercent)));
}

/** "62% remaining", "Limit reached" or "unknown". */
export function remainingText(bar: QuotaBar, now: number): string {
  const remaining = remainingFill(bar, now);
  if (remaining === null) return 'unknown';
  return bar.limitReached ? 'Limit reached' : `${remaining}% remaining`;
}

export interface BarGroup<T extends QuotaBar = QuotaBar> {
  group: string;
  bars: T[];
}

export interface GroupedBars<T extends QuotaBar = QuotaBar> {
  ungrouped: T[];
  limiting: BarGroup<T> | null;
  others: BarGroup<T>[];
}

/**
 * Partition normalized quota bars into ungrouped windows and model groups.
 * When multiple model groups are present, the group with the lowest remaining
 * budget is surfaced as `limiting` and the rest are returned in `others`.
 */
export function groupPlanBars<T extends QuotaBar>(bars: readonly T[], now: number): GroupedBars<T> {
  const ungrouped: T[] = [];
  const byGroup = new Map<string, T[]>();
  for (const bar of bars) {
    if (!bar.group) {
      ungrouped.push(bar);
      continue;
    }
    const list = byGroup.get(bar.group);
    if (list) list.push(bar);
    else byGroup.set(bar.group, [bar]);
  }
  const groups: BarGroup<T>[] = [...byGroup.entries()].map(([group, groupBars]) => ({ group, bars: groupBars }));
  if (groups.length <= 1) return { ungrouped, limiting: groups[0] ?? null, others: [] };

  let bestIndex = 0;
  let bestRemaining = Infinity;
  for (let i = 0; i < groups.length; i++) {
    let min = Infinity;
    for (const bar of groups[i].bars) {
      const remaining = remainingFill(bar, now);
      if (remaining !== null && remaining < min) min = remaining;
    }
    if (min < bestRemaining) {
      bestRemaining = min;
      bestIndex = i;
    }
  }
  return {
    ungrouped,
    limiting: groups[bestIndex],
    others: groups.filter((_, i) => i !== bestIndex),
  };
}

/** "Resets Mon 9:00 AM", with the date when it is more than a week away. */
export function resetText(bar: Pick<QuotaBar, 'resetsAt'>, now: number): string | undefined {
  if (!bar.resetsAt) return undefined;
  const at = new Date(bar.resetsAt);
  if (Number.isNaN(at.getTime())) return undefined;
  if (hasReset(bar, now)) return 'Reset since this reading';
  const far = at.getTime() - now > 7 * DAY_MS;
  return `Resets ${at.toLocaleString(undefined, { weekday: 'short', ...(far && { month: 'short', day: 'numeric' }), hour: 'numeric', minute: '2-digit' })}`;
}

/** "as of just now", "as of 2m ago", "as of 3h ago". */
export function asOfText(asOf: string | null, now: number): string | undefined {
  const age = asOf ? now - Date.parse(asOf) : NaN;
  if (Number.isNaN(age)) return undefined;
  if (age < MINUTE_MS) return 'as of just now';
  if (age < HOUR_MS) return `as of ${Math.floor(age / MINUTE_MS)}m ago`;
  if (age < 2 * DAY_MS) return `as of ${Math.floor(age / HOUR_MS)}h ago`;
  return `as of ${Math.floor(age / DAY_MS)}d ago`;
}

const plural = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? '' : 's'}`;

function early(ms: number): string {
  if (ms >= 36 * HOUR_MS) return `~${plural(Math.round(ms / DAY_MS), 'day')} early`;
  if (ms >= 90 * MINUTE_MS) return `~${plural(Math.round(ms / HOUR_MS), 'hour')} early`;
  return `~${plural(Math.round(ms / (5 * MINUTE_MS)) * 5, 'minute')} early`;
}

/** "At the last 2 hours' rate, weekly limit reached ~2 days early". */
export function projectionText(bar: Pick<QuotaBar, 'limitName'>, projection: QuotaProjection): string {
  const rate = `At the last ${projection.lookback === '2h' ? '2 hours' : '24 hours'}’ rate`;
  if (projection.outcome === 'left') return `${rate}, ~${projection.leftPercent}% left at reset`;
  if (projection.earlyMs < 5 * MINUTE_MS) return `${rate}, ${bar.limitName} reached about when it resets`;
  return `${rate}, ${bar.limitName} reached ${early(projection.earlyMs)}`;
}

const TOKEN_LABELS: ReadonlyArray<readonly [UsageRollupFigure, string]> = [
  ['input', 'input'], ['cachedInput', 'cached input'], ['cacheWrite', 'cache writes'], ['output', 'output'], ['reasoning', 'reasoning'],
];

/** Missing counts stay explicit; each subtotal with missing turns is marked partial. */
export function usageText(t: UsageRollupTotals | undefined): string {
  if (!t || t.turns === 0) return 'Tokens not reported. No usage logged.';
  const turns = t.turns === 1 ? '1 turn' : `${t.turns} turns`;
  const parts = TOKEN_LABELS.map(([key, label]) => {
    const value = t[key];
    if (value === null || value === undefined) return `${label} not reported`;
    const partial = (t.missing[key] ?? 0) > 0 || t.turnsWithoutUsage > 0;
    return `${formatTokenCount(value)} ${label}${partial ? ' (partial)' : ''}`;
  });
  const none = t.turnsWithoutUsage > 0 ? `. ${t.turnsWithoutUsage} reported no usage` : '';
  const noId = t.turnsWithoutId > 0 ? `. ${t.turnsWithoutId === 1 ? '1 turn' : `${t.turnsWithoutId} turns`} had no id and may be counted twice` : '';
  return `${turns}, ${parts.join(', ')}${none}${noId}`;
}

/** Current terminal coverage; SDK/headless figures remain visible when reported. */
export function providerUsageText(providerId: string, usage: UsageRollupTotals | undefined, linesRecorded: boolean): string {
  const text = usageText(usage);
  const logging = (!usage || usage.turns === 0) && !linesRecorded ? ' Usage logging is off.' : '';
  const terminal = providerId === 'copilot-cli' || providerId === 'antigravity-cli' ? ' Terminal usage is unsupported.' : '';
  return `${text}${(logging || terminal) && !text.endsWith('.') ? '.' : ''}${logging}${terminal}`;
}

const ROLE_NAMES: Record<string, string> = {
  dispatcher: 'Dispatcher',
  orchestrator: 'Orchestrators',
  helper: 'Helpers',
  quick: 'Quick agents',
  agent: 'Other agents',
  unknown: 'Not yet identified',
};

export function roleName(role: string): string {
  return ROLE_NAMES[role] ?? role;
}
