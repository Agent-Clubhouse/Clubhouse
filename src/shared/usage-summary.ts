/**
 * What Settings › Usage shows (docs/usage-attribution.md): each provider's
 * plan limits as the provider reports them, and the tokens Clubhouse's agents
 * used, from the local usage store and `core:usage` log lines. A limit a
 * provider can't report is `unknown`, never a percentage; a figure no turn
 * reported is `null`, never 0.
 */
import type { QuotaView } from './helper-routing';
import type { QuotaHistorySampleV2, QuotaProjection } from './quota-pace';
import type { UsageProjectRow } from './usage-projects';
import type { UsageRollupTotals } from './usage-rollup.mjs';

/** Days of usage the page can ask for: today (UTC) or the last seven. */
export const USAGE_SUMMARY_DAYS = [1, 7] as const;
export type UsageSummaryDays = (typeof USAGE_SUMMARY_DAYS)[number];

export interface UsageSummaryOptions {
  /** Ask each CLI for its limits now, whatever is cached. */
  refreshQuota: true;
}

export type UsageRoleRow = { role: string } & UsageRollupTotals;

export interface ProviderQuotaHistorySeries {
  /** Stable window key from quota-pace.ts (`weekly`, `fiveHour`, `bucket:...`, `model:...`). */
  windowKey: string;
  /** Human-readable window label (e.g. `Weekly`, `5-hour`). */
  label: string;
  /** Optional model group (e.g. `Gemini Models`). */
  group?: string;
  /** Ordered, bounded, detached numeric-only samples from the 15-day v2 store. */
  samples: QuotaHistorySampleV2[];
}

export interface UsageSummaryProvider {
  id: string;
  name: string;
  /** Whether Clubhouse can read the provider's plan limits without spending tokens. */
  quotaKind: 'reader' | 'unknown';
  /** Absent for a provider whose limits can't be read. */
  quota?: QuotaView;
  /** When each window of `quota` was read (ISO), by window key (quota-pace.ts): `quota.asOf` is only the oldest. */
  windowReadAt?: Record<string, string>;
  /** Where recent burn rates lead, by window key (quota-pace.ts). Absent with too few readings. */
  projections?: Record<string, QuotaProjection[]>;
  /** 15-day burn history per window from quota-history.ts v2 store. Absent when empty or unsupported. */
  quotaHistory?: ProviderQuotaHistorySeries[];
  /** Tokens its agents used in the period. Absent when none of its turns were logged. */
  usage?: UsageRollupTotals;
  /** Turns by agent role scoped to this provider. Empty when none were logged; absent on older hosts. */
  roles?: UsageRoleRow[];
  /** Its turns by project, most tokens first. This computer only: never sent to a paired one. */
  projects?: UsageProjectRow[];
}

export interface UsageSummary {
  days: UsageSummaryDays;
  /** First UTC day counted, `YYYY-MM-DD`. */
  since: string;
  /**
   * The UTC day, `YYYY-MM-DD`, from which usage history has no known hole. It
   * can be before `since`. Turns logged before it still count when they fall in
   * the period. Absent when no day can be named (nothing recorded, or a turn
   * just went unrecorded), and on older hosts.
   */
  coverageStart?: string;
  /**
   * The period isn't known to be recorded whole, so totals are a lower bound.
   * It can be true when `coverageStart` is `since` or earlier: recording began
   * partway through that day, is off now, or only the logs reach back that far.
   * Absent on older hosts, which can't say.
   */
  partialHistory?: boolean;
  providers: UsageSummaryProvider[];
  /** Turns by agent role (dispatcher, orchestrator, helper, quick, agent, unknown). */
  roles: UsageRoleRow[];
  /** Turns by project, most tokens first. This computer only: never sent to a paired one. */
  projects?: UsageProjectRow[];
  /** Every turn in the period: what `roles` and `projects` each add up to. Absent on older hosts. */
  totals?: UsageRollupTotals;
  /** Usage from providers with no descriptor (an id Clubhouse doesn't know). */
  otherProviders: Array<{ provider: string } & UsageRollupTotals>;
  /** No usage line was found for the period: logging off, nothing ran, or older builds. Not zero use. */
  noLines: boolean;
  /** Whether the logging settings let usage lines be written now (logging on, `core:usage` on, level info or lower). */
  linesRecorded: boolean;
}
