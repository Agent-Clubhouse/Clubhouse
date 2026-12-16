/**
 * The plan limits Settings › Usage last showed, so the page opens with them
 * while each CLI is asked again (#4788). Kept in this window's local storage:
 * window names, percentages and times only, nothing about an account or login.
 */
import type { QuotaView } from '../../../shared/helper-routing';
import { quotaBars, type QuotaBar, type QuotaProjection } from '../../../shared/quota-pace';
import type { UsageSummaryProvider } from '../../../shared/usage-summary';

// v1 could contain runtime cooldowns saved as exhausted plan windows (#5870).
export const USAGE_QUOTA_CACHE_KEY = 'clubhouse-usage-quota-v2';

export type ShownBar = QuotaBar & {
  /** When this window was read. */
  asOf: string | null;
  /** Where recent rates led, as of that answer. Never saved. */
  projections?: QuotaProjection[];
};

export interface ShownQuota {
  /** Empty once an answer said there are no plan limits. */
  bars: ShownBar[];
  /** The oldest reading behind the bars. */
  asOf: string | null;
  /** The newest reading in any answer taken, so an older answer can be told apart. */
  latest: string | null;
}

export type ShownQuotas = Record<string, ShownQuota>;

/** How far ahead of the clock a saved time may be before it is distrusted. */
const CLOCK_SLACK_MS = 60_000;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const textOrNull = (v: unknown): boolean => v === null || typeof v === 'string';
const numberOrNull = (v: unknown): boolean => v === null || (typeof v === 'number' && Number.isFinite(v));

function isBar(v: unknown): v is ShownBar {
  return isObj(v) && typeof v.key === 'string' && typeof v.label === 'string' && typeof v.limitName === 'string'
    && (v.group === undefined || typeof v.group === 'string') && numberOrNull(v.windowMs) && numberOrNull(v.usedPercent)
    && textOrNull(v.resetsAt) && textOrNull(v.asOf);
}

export function loadShownQuotas(): ShownQuotas {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(USAGE_QUOTA_CACHE_KEY) ?? '{}');
    if (!isObj(saved)) return {};
    return Object.fromEntries(Object.entries(saved).filter((entry): entry is [string, ShownQuota] => {
      const quota = entry[1];
      return isObj(quota) && textOrNull(quota.asOf) && textOrNull(quota.latest) && Array.isArray(quota.bars) && quota.bars.every(isBar);
    }));
  } catch {
    // telemetry-exempt: a cache; the page reads the limits again anyway
    return {};
  }
}

export function saveShownQuotas(quotas: ShownQuotas): void {
  try {
    const saved = Object.entries(quotas).filter(([, quota]) => quota.bars.length > 0)
      .map(([id, quota]) => [id, { ...quota, bars: quota.bars.map(({ projections: _p, ...bar }) => bar) }]);
    localStorage.setItem(USAGE_QUOTA_CACHE_KEY, JSON.stringify(Object.fromEntries(saved)));
  } catch {
    // telemetry-exempt: a cache; without it the next open waits for the read
  }
}

const hasReading = (bar: QuotaBar): boolean => bar.usedPercent !== null || !!bar.limitReached;

/** Whether an answer says what the limits are: readings, or that this login has none. */
export function isQuotaAnswer(quota: QuotaView | undefined): boolean {
  if (quota?.unknownReason === 'not_applicable' || quota?.unknownReason === 'not_supported') return true;
  return quotaBars(quota).some(hasReading);
}

/** Whether something held was read after an answer. A time ahead of the clock proves nothing. */
function readAfter(held: string | null | undefined, answered: string | null, now: number): boolean {
  if (!held || !answered) return false;
  const at = Date.parse(held);
  return at > Date.parse(answered) && at <= now + CLOCK_SLACK_MS;
}

function shownFrom(bars: ShownBar[], latest: string | null): ShownQuota {
  const ages = bars.map((b) => b.asOf).filter((at): at is string => !!at).sort();
  return { bars, asOf: ages[0] ?? null, latest };
}

/**
 * What to show for a provider after an answer. A failed, unfinished or stale
 * read keeps what was shown. Each window is compared by its own reading time,
 * so an answer arriving late never replaces, removes or brings back anything a
 * newer one settled. Undefined: nothing known yet.
 */
export function nextShownQuota(
  shown: ShownQuota | undefined, quota: QuotaView | undefined, now: number,
  { windowReadAt = {}, projections = {} }: Pick<UsageSummaryProvider, 'windowReadAt' | 'projections'> = {},
): ShownQuota | undefined {
  if (!quota || !isQuotaAnswer(quota)) return shown;
  // A window with no time of its own takes the answer's, which is its oldest.
  const read: ShownBar[] = quotaBars(quota).map((bar) => ({ ...bar, asOf: windowReadAt[bar.key] ?? quota.asOf, ...(projections[bar.key] && { projections: projections[bar.key] }) }));
  // The answer as a whole is as new as the newest thing in it.
  const at = [quota.asOf, ...read.map((b) => b.asOf)].filter((t): t is string => !!t).sort().pop() ?? null;
  const late = readAfter(shown?.latest, at, now);
  // No plan limits: that answer only counts if nothing newer has been taken.
  if (!read.some(hasReading)) return late ? shown : shownFrom([], at ?? shown?.latest ?? null);
  const before = shown?.bars ?? [];
  const bars = before.flatMap((old) => {
    const next = read.find((b) => b.key === old.key);
    if (next) return [readAfter(old.asOf, next.asOf, now) ? old : next];
    if (late) return [old];
    // A window left out as too old to count keeps its last reading until it resets.
    return quota.incompleteWindows?.length && old.resetsAt && Date.parse(old.resetsAt) > now ? [old] : [];
  });
  if (!late) bars.push(...read.filter((b) => !before.some((old) => old.key === b.key)));
  return shownFrom(bars, late ? shown!.latest : at ?? shown?.latest ?? null);
}
