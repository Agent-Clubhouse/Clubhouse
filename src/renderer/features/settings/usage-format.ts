/**
 * Plain text for Settings › Usage. A limit the provider can't report, or a
 * figure no turn reported, reads "unknown": never a percentage, never 0.
 * Every CLI's limits read the same way, as percent used.
 */
import { orderProviderQuotaGroups } from '../../../shared/chat/usage-limits';
import { formatTokenCount } from '../../../shared/dispatcher-settings-page';
import type { QuotaBar, QuotaProjection } from '../../../shared/quota-pace';
import { knownTokens, tokensPartial, type UsageProjectRow } from '../../../shared/usage-projects';
import type { UsageSummary } from '../../../shared/usage-summary';
import type { UsageRollupFigure, UsageRollupTotals } from '../../../shared/usage-rollup.mjs';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** A reading from before its window's reset says nothing about the window now. */
export function hasReset(bar: Pick<QuotaBar, 'resetsAt'>, now: number): boolean {
  return !!bar.resetsAt && Date.parse(bar.resetsAt) <= now;
}

/** Percent used to fill a bar with (0 = fresh, 100 = depleted), or null when there is nothing to say. */
export function usedFill(bar: QuotaBar, now: number): number | null {
  if (hasReset(bar, now)) return null;
  if (bar.limitReached) return 100;
  return bar.usedPercent === null ? null : Math.min(100, Math.max(0, Math.round(bar.usedPercent)));
}

/** "62% used", "100% used (Limit reached)" or "unknown". */
export function usedText(bar: QuotaBar, now: number): string {
  const used = usedFill(bar, now);
  if (used === null) return 'unknown';
  return bar.limitReached ? '100% used (Limit reached)' : `${used}% used`;
}

export interface BarGroup<T extends QuotaBar = QuotaBar> {
  group: string;
  bars: T[];
  primary?: true;
  tier?: 'primary' | 'secondary';
}

export interface GroupedBars<T extends QuotaBar = QuotaBar> {
  ungrouped: T[];
  groups: BarGroup<T>[];
}

/** Show all groups, keeping the CLI's order within each set and reached groups last. */
export function groupPlanBars<T extends QuotaBar>(bars: readonly T[], now: number, providerId = ''): GroupedBars<T> {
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
  const groups: BarGroup<T>[] = [];
  const reached: BarGroup<T>[] = [];
  for (const [group, windows] of byGroup) {
    const limited = windows.some((bar) => bar.limitReached && !hasReset(bar, now));
    (limited ? reached : groups).push({ group, bars: windows });
  }
  return { ungrouped, groups: orderProviderQuotaGroups(providerId, [...groups, ...reached], now) };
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
  if (projection.outcome === 'left') return `${rate}, projected ~${100 - projection.leftPercent}% used at reset`;
  if (projection.earlyMs < 5 * MINUTE_MS) return `${rate}, ${bar.limitName} reached about when it resets`;
  return `${rate}, ${bar.limitName} reached ${early(projection.earlyMs)}`;
}

const tokens = (n: number | null): string => (n === null ? 'unknown' : formatTokenCount(n));

const FIGURE_NAMES: ReadonlyArray<readonly [UsageRollupFigure, string]> = [
  ['input', 'input'], ['cachedInput', 'cached input'], ['cacheWrite', 'cache writes'], ['output', 'output'], ['reasoning', 'reasoning'],
];

/**
 * "2 turns didn’t report output" for each total that leaves some turns out.
 * `missing` also counts the turns that reported nothing, which the row names
 * on their own. A figure no turn reported has no total to call partial.
 */
function gaps(t: UsageRollupTotals): string[] {
  return FIGURE_NAMES.flatMap(([key, name]) => {
    const left = (t.missing[key] ?? 0) - t.turnsWithoutUsage;
    return left > 0 && typeof t[key] === 'number' ? [`${plural(left, 'turn')} didn’t report ${name}`] : [];
  });
}

/** "12 turns, 1.2M input (1.1M cached, 20K written to cache), 40K output, 9K reasoning", or "No usage logged". */
export function usageText(t: UsageRollupTotals | undefined): string {
  if (!t || t.turns === 0) return 'No usage logged';
  const turns = plural(t.turns, 'turn');
  const cache = [
    ...(t.cachedInput !== null ? [`${tokens(t.cachedInput)} cached`] : []),
    ...(typeof t.cacheWrite === 'number' ? [`${tokens(t.cacheWrite)} written to cache`] : []),
  ];
  const parts = [
    `${tokens(t.input)} input${cache.length > 0 ? ` (${cache.join(', ')})` : ''}`,
    `${tokens(t.output)} output`,
    `${tokens(t.reasoning)} reasoning`,
  ];
  const none = t.turnsWithoutUsage > 0 ? `. ${t.turnsWithoutUsage} reported no usage` : '';
  const noId = t.turnsWithoutId > 0 ? `. ${plural(t.turnsWithoutId, 'turn')} had no id and may be counted twice` : '';
  if (t.turnsWithoutUsage === t.turns) return `${turns}, token usage not reported${noId}`;
  const left = gaps(t);
  const partial = left.length > 0 ? `. Totals are partial: ${left.join(', ')}` : '';
  return `${turns}, ${parts.join(', ')}${none}${partial}${noId}`;
}

/** A provider's row in Tokens used: its totals, or why there are none. `recorded`: whether usage lines are written now. */
export function providerUsageText(t: UsageRollupTotals | undefined, recorded: boolean): string {
  if (recorded || (t && t.turns > 0)) return usageText(t);
  return `${usageText(t)}. Usage recording is off, so new turns aren’t counted`;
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

/** "resets in 45m", "resets in 3h 20m" or "resets in 2d 4h"; nothing without a reset still to come. */
export function countdownText(bar: Pick<QuotaBar, 'resetsAt'>, now: number): string | undefined {
  const left = bar.resetsAt ? Date.parse(bar.resetsAt) - now : NaN;
  if (!(left > 0)) return undefined;
  const minutes = Math.ceil(left / MINUTE_MS);
  if (minutes < 60) return `resets in ${minutes}m`;
  if (minutes < 24 * 60) return `resets in ${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `resets in ${Math.floor(minutes / (24 * 60))}d ${Math.floor((minutes % (24 * 60)) / 60)}h`;
}

type Coverage = Pick<UsageSummary, 'since' | 'coverageStart' | 'partialHistory'> & { linesRecorded?: boolean };

/**
 * The period the token totals were asked for. Only `partialHistory` says whether
 * it is whole: `coverageStart` can be on or before `since` and it still isn't.
 */
export function periodText(summary: Coverage): string {
  return `Since ${summary.since} (UTC)${summary.partialHistory ? ' · partial' : ''}`;
}

/**
 * Why the totals are a lower bound, or nothing when history covers the period.
 * Turns before `coverageStart` still count; it only says where known holes end.
 */
export function partialHistoryText({ since, coverageStart, partialHistory, linesRecorded }: Coverage): string | undefined {
  if (!partialHistory) return undefined;
  const lead = `Some turns since ${since} (UTC) may be missing, so these totals are a lower bound.`;
  // With recording off there is no unbroken run up to now to point at.
  if (!coverageStart || coverageStart <= since || linesRecorded === false) return lead;
  return `${lead} Usage history has no known gap from ${coverageStart} (UTC). Turns recorded before then are still counted.`;
}

/** `allInput` is input whose cached share isn't known for the same turns, so it isn't split. */
export type TokenKind = 'allInput' | 'input' | 'cachedInput' | 'cacheWrite' | 'output';

/** Keeps a sum of finite figures finite. Weights are only ever compared with each other. */
export const WEIGHT = 1 / 1024;

export const figure = (n: number | null): n is number => typeof n === 'number' && Number.isFinite(n);

/** Every turn that reported anything reported this figure, so its total lines up with the other such totals. */
export const complete = (t: UsageRollupTotals, key: UsageRollupFigure): boolean => (t.missing[key] ?? 0) <= t.turnsWithoutUsage;

/**
 * The token mix to draw. Input includes cached input and cache writes, but each
 * total adds up only the turns that reported it, so they are taken out of input
 * only when the same turns reported both. A figure no turn reported is left out,
 * never drawn as 0; `unknown` names those. `weight` is for proportions only.
 */
export function tokenMix(t: UsageRollupTotals | undefined): { parts: Array<{ kind: TokenKind; value: number }>; weight: number; unknown: string[] } {
  const parts: Array<{ kind: TokenKind; value: number }> = [];
  const unknown: string[] = [];
  if (!t || t.turns === 0) return { parts, weight: 0, unknown };
  const add = (kind: TokenKind, value: number) => { if (value > 0) parts.push({ kind, value }); };
  const { input, cachedInput, cacheWrite, output } = t;
  if (!figure(input)) unknown.push('input');
  else if (figure(cachedInput) && complete(t, 'input') && complete(t, 'cachedInput') && cachedInput <= input) {
    const written = figure(cacheWrite) && complete(t, 'cacheWrite') && cacheWrite <= input - cachedInput ? cacheWrite : undefined;
    add('input', input - cachedInput - (written ?? 0));
    add('cachedInput', cachedInput);
    if (written === undefined) unknown.push('cache writes');
    else add('cacheWrite', written);
  } else {
    add('allInput', input);
    unknown.push('cache breakdown');
  }
  if (figure(output)) add('output', output);
  else unknown.push('output');
  return { parts, weight: parts.reduce((sum, part) => sum + part.value * WEIGHT, 0), unknown };
}

/**
 * Input as new and reused (cached) tokens. `uncachedInput` counts only turns
 * that reported both, so the two add up to all input only when no turn's split
 * is missing. New input includes cache writes.
 */
export function inputSplit(t: UsageRollupTotals): { fresh: number; reused: number } | undefined {
  const { input, cachedInput, uncachedInput } = t;
  if (!figure(cachedInput) || !figure(uncachedInput) || uncachedInput + cachedInput !== input) return undefined;
  return { fresh: uncachedInput, reused: cachedInput };
}

/** "4.2M tokens", "At least 15 tokens" when a turn left some out, or "Tokens unknown". A custom `format` gives the bare figure unless `unit` is set. */
export function knownTokensText(t: UsageRollupTotals, format?: (n: number) => string, unit = !format, partialHistory = false): string {
  const n = knownTokens(t);
  if (n === null) return unit ? 'Tokens unknown' : 'unknown';
  return `${partialHistory || tokensPartial(t) ? 'At least ' : ''}${(format ?? formatTokenCount)(n)}${unit ? (n === 1 ? ' token' : ' tokens') : ''}`;
}

/** "Partial: 2 turns reported no usage, 1 turn didn’t report input", or nothing when every turn reported both sides. */
export function partialText(t: UsageRollupTotals): string | undefined {
  if (!tokensPartial(t)) return undefined;
  const left = (key: 'input' | 'output') => (t.missing[key] ?? 0) - t.turnsWithoutUsage;
  return `Partial: ${[
    ...(t.turnsWithoutUsage > 0 ? [`${plural(t.turnsWithoutUsage, 'turn')} reported no usage`] : []),
    ...(['input', 'output'] as const).flatMap((key) => (left(key) > 0 ? [`${plural(left(key), 'turn')} didn’t report ${key}`] : [])),
  ].join(', ')}`;
}

export const shareText = (percent: number): string => (percent > 0 && percent < 1 ? '<1%' : `${Math.round(percent)}%`);

/** How By project names a role, alone and after "Mostly". */
const PROJECT_ROLES: Record<string, readonly [name: string, mostly?: string]> = {
  dispatcher: ['Dispatcher', 'the Dispatcher'],
  orchestrator: ['Lead', 'the lead'],
  helper: ['Helpers', 'helpers'],
  quick: ['Quick agents', 'quick agents'],
  agent: ['Other agents', 'other agents'],
  unknown: ['Unknown'],
};

export const projectRoleName = (role: string): string => PROJECT_ROLES[role]?.[0] ?? role;

/** "Mostly helpers (66%)": one of several roles used most of it, and no turn left tokens out. */
export function mostlyText(row: UsageProjectRow): string | undefined {
  const total = knownTokens(row);
  if (row.roles.length < 2 || !total || tokensPartial(row)) return undefined;
  const [top] = row.roles;
  const percent = Math.round(((knownTokens(top) ?? 0) / total) * 100);
  const name = PROJECT_ROLES[top.role]?.[1];
  return percent > 50 && name ? `Mostly ${name} (${percent}%)` : undefined;
}

/** "Codex is turned off, so its usage isn’t included here." */
export function turnedOffText(names: readonly string[]): string {
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
  return `${list} ${names.length > 1 ? 'are turned off, so their' : 'is turned off, so its'} usage isn’t included here.`;
}
