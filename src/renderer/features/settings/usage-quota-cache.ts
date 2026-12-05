/**
 * The plan limits Settings › Usage last showed, so the page opens with them
 * while each CLI is asked again (#4788). Kept in this window's local storage:
 * window names, percentages and times only, nothing about an account or login.
 */
import type { QuotaView } from '../../../shared/helper-routing';
import { quotaBars, type QuotaBar } from '../../../shared/quota-pace';

export const USAGE_QUOTA_CACHE_KEY = 'clubhouse-usage-quota-v1';

export interface ShownQuota {
  bars: QuotaBar[];
  /** The oldest reading behind the bars. */
  asOf: string | null;
}

export type ShownQuotas = Record<string, ShownQuota>;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const textOrNull = (v: unknown): boolean => v === null || typeof v === 'string';
const numberOrNull = (v: unknown): boolean => v === null || (typeof v === 'number' && Number.isFinite(v));

function isBar(v: unknown): v is QuotaBar {
  return isObj(v) && typeof v.key === 'string' && typeof v.label === 'string' && typeof v.limitName === 'string'
    && (v.group === undefined || typeof v.group === 'string') && numberOrNull(v.windowMs) && numberOrNull(v.usedPercent) && textOrNull(v.resetsAt);
}

export function loadShownQuotas(): ShownQuotas {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(USAGE_QUOTA_CACHE_KEY) ?? '{}');
    if (!isObj(saved)) return {};
    return Object.fromEntries(Object.entries(saved).filter((entry): entry is [string, ShownQuota] => {
      const quota = entry[1];
      return isObj(quota) && textOrNull(quota.asOf) && Array.isArray(quota.bars) && quota.bars.every(isBar);
    }));
  } catch {
    // telemetry-exempt: a cache; the page reads the limits again anyway
    return {};
  }
}

export function saveShownQuotas(quotas: ShownQuotas): void {
  try {
    localStorage.setItem(USAGE_QUOTA_CACHE_KEY, JSON.stringify(quotas));
  } catch {
    // telemetry-exempt: a cache; without it the next open waits for the read
  }
}

/** Whether an answer says what the limits are: readings, or that this login has none. */
export function isQuotaAnswer(quota: QuotaView | undefined): boolean {
  if (quota?.unknownReason === 'not_applicable' || quota?.unknownReason === 'not_supported') return true;
  return quotaBars(quota).some((bar) => bar.usedPercent !== null || bar.limitReached);
}

/**
 * What to show for a provider after an answer. A failed, unfinished or stale
 * read keeps what was shown, with its own age. An older answer arriving late
 * changes nothing. Undefined: nothing to show.
 */
export function nextShownQuota(shown: ShownQuota | undefined, quota: QuotaView | undefined, now: number): ShownQuota | undefined {
  if (!isQuotaAnswer(quota)) return shown;
  const bars = quotaBars(quota);
  if (!bars.some((bar) => bar.usedPercent !== null || bar.limitReached)) return undefined;
  if (shown?.asOf && quota!.asOf && Date.parse(shown.asOf) > Date.parse(quota!.asOf)) return shown;
  // A window left out as too old to count keeps its last reading until it resets.
  const kept = quota!.incompleteWindows?.length ? (shown?.bars ?? []).filter((old) => !!old.resetsAt && Date.parse(old.resetsAt) > now && !bars.some((b) => b.key === old.key)) : [];
  if (!kept.length) return { bars, asOf: quota!.asOf };
  const merged = shown!.bars.flatMap((old) => bars.find((b) => b.key === old.key) ?? (kept.includes(old) ? [old] : []));
  const added = bars.filter((b) => !shown!.bars.some((old) => old.key === b.key));
  const ages = [shown!.asOf, quota!.asOf].filter((at): at is string => !!at).sort();
  return { bars: [...merged, ...added], asOf: ages[0] ?? null };
}
